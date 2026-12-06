// Admin panel API. Every endpoint needs: an entry in the `admins` table, a verified 2FA factor and an aal2 session.
// Moving customer money and suspending customers need the 'super' role and re-check the password (see STEP_UP in
// stepup.ts). Money adjustments and suspensions are written to the append-only admin_audit log.
// There is no profit calculation here on purpose: what the partner really charged is recorded per operation (see ledger.ts),
// and a profit figure will only be shown once the rules for it are agreed.
import { z } from "zod";
import * as L from "./ledger.js";
import { describeFredaError, freda, fredaConfigured, fredaMode, readFredaBalances, readMasterWallet, type MasterWallet } from "./freda.js";
import { RATE_MAX, RATE_MIN, envRate, getConfig, getRateOverride, round2, setRateOverride } from "./config.js";
import { supabaseAdmin } from "./supabase.js";
import { FEE_OPERATIONS, TIERED_OPERATIONS, rowToRule, validateRule, type FeeOperation, type FeeRule } from "./fees.js";
import type { Ctx, Handler } from "./types.js";
import { adminRequire2fa } from "./stepup.js";
import * as H from "./holders.js";
import { readIdPhoto } from "./idphoto.js";
import { PARTNER_OPERATIONS, PROFIT_KINDS, computeProfit, rowToPartnerRule } from "./profit.js";
import { checkFredaWebhook, fixFredaWebhook, lastWebhookCheck } from "./webhookcheck.js";

const hasTotp = (u: any): boolean => (u?.factors ?? []).some((f: any) => f?.factor_type === "totp" && f?.status === "verified");

export const ADMIN_MFA_MESSAGE = "Turn on two-factor authentication to use the admin tools.";
const NEEDS_MIGRATION = "The admin tables are not installed yet. Run supabase/migrations/20261101000000_admin_panel.sql in the Supabase SQL editor.";
export type AdminRole = "super" | "admin";
const REPLY_MIGRATION = "Replies are not installed yet. Run supabase/migrations/20261110000000_support_replies.sql in the Supabase SQL editor.";
const REPLY_COLUMNS = /\breply\b|replied_(at|by)/i;

/** Admin access needs a verified TOTP factor AND an aal2 session only when ADMIN_REQUIRE_2FA=true; by default it does not. */
export function adminMfaOk(c: Pick<Ctx, "mfa" | "aal">): boolean {
  if (!adminRequire2fa()) return true; // the admin site does not ask for 2FA (ADMIN_REQUIRE_2FA=true brings it back)
  return c.mfa === true && c.aal === "aal2";
}

/**
 * Only users listed in the `admins` table (server-only) get in, and only with 2FA. `need: "super"` is for the actions
 * that move customer money. A row without a role (before the migration) is a plain admin.
 */
export async function requireAdmin(c: Ctx, need: AdminRole = "admin"): Promise<AdminRole> {
  if (!adminMfaOk(c)) throw new L.AppError(ADMIN_MFA_MESSAGE);
  const { data } = await L.db.from("admins").select("*").eq("user_id", c.userId).maybeSingle();
  if (!data) throw new L.AppError("You do not have access to this.");
  const role: AdminRole = data.role === "super" ? "super" : "admin";
  if (need === "super" && role !== "super") throw new L.AppError("Only a super administrator can do this.");
  return role;
}

/** True when a database error means "the admin migration has not been run". */
export function missingAdminObject(e: any): boolean {
  const code = String(e?.code ?? "");
  return code === "42P01" || code === "42883" || code === "PGRST205" || code === "PGRST202"
    || /does not exist|schema cache|could not find the (table|function)/i.test(String(e?.message ?? ""));
}

/** Awaits a Supabase query and returns its data; a missing admin table or function becomes the "run the SQL" message. */
async function q<T = any>(query: PromiseLike<{ data: T | null; error: any }>): Promise<T | null> {
  const { data, error } = await query;
  if (error) {
    if (missingAdminObject(error)) throw new L.AppError(NEEDS_MIGRATION);
    throw error;
  }
  return data;
}

async function audit(c: Ctx, action: string, details: Record<string, unknown>, target?: string) {
  const { error } = await L.db.from("admin_audit").insert({
    admin_id: c.userId, admin_email: c.email || null, action, target_user: target ?? null, details, ip: c.ip,
  });
  if (error && !missingAdminObject(error)) console.error("[admin-audit]", error.message);
}

/** Reads the exchange rate an administrator set (app_settings.htg_per_usd) into memory. Without a row, or before the migration, the environment rate stays. */
export async function loadRate(): Promise<void> {
  try {
    const { data, error } = await L.db.from("app_settings").select("value").eq("key", "htg_per_usd").maybeSingle();
    if (error) return;
    const v = Number((data?.value as any)?.rate ?? data?.value);
    setRateOverride(Number.isFinite(v) ? v : null);
  } catch { /* keep the current rate */ }
}

async function rateInfo() {
  const { data } = await L.db.from("app_settings").select("value, updated_at, updated_by").eq("key", "htg_per_usd").maybeSingle();
  let by: string | null = null;
  if (data?.updated_by) by = (await supabaseAdmin.auth.admin.getUserById(String(data.updated_by)).catch(() => null))?.data?.user?.email ?? null;
  return {
    rate: getConfig().htgPerUsd, source: (getRateOverride() === null ? "environment" : "admin") as "admin" | "environment", envRate: envRate(),
    min: RATE_MIN, max: RATE_MAX, updatedAt: (data?.updated_at as string | undefined) ?? null, updatedBy: by,
  };
}

const money = (n: number) => `$${Number(n).toFixed(2)}`;

// ------------------------------------------------------------------ Freda funds (Master Wallet and Gateway)
export type FredaSnapshot = {
  configured: boolean; mode: "live" | "sandbox" | null; ok: boolean; message?: string; fetchedAt: string;
  master: MasterWallet | null; gateway: { htg: number | null; usd: number | null } | null;
};
const SNAPSHOT_TTL_MS = 15_000; // Freda allows 100 calls a minute per key: a refresh button must not burn them
let snapshotCache: { at: number; mode: string | null; value: FredaSnapshot } | null = null;
export const resetFredaSnapshotCache = () => { snapshotCache = null; };

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);

/** What Freda says about one card right now (read only), or why it could not be read. Never a card number. */
export type LiveCard = { status: string; failureReason: string | null } | { error: { code: string; status: number; message: string } };
async function liveCard(fredaCardId: string): Promise<LiveCard> {
  try {
    const g: any = await withTimeout(freda.getCard(fredaCardId), 10_000);
    const c = g?.card ?? g ?? {};
    return { status: String(c.status ?? "").slice(0, 40), failureReason: typeof c.failure_reason === "string" && c.failure_reason.trim() ? c.failure_reason.trim().slice(0, 300) : null };
  } catch (e) {
    const x = describeFredaError(e);
    return { error: { code: x.code, status: x.status, message: x.message } };
  }
}

export async function fredaSnapshot(): Promise<FredaSnapshot> {
  if (!fredaConfigured()) return { configured: false, mode: null, ok: false, message: "Freda is not configured (FREDA_API_KEY).", fetchedAt: new Date().toISOString(), master: null, gateway: null };
  const mode = fredaMode();
  if (snapshotCache && snapshotCache.mode === mode && Date.now() - snapshotCache.at < SNAPSHOT_TTL_MS) return snapshotCache.value;
  const [mw, bal] = await Promise.allSettled([withTimeout(freda.masterWallet(), 10_000), withTimeout(freda.balance(), 10_000)]);
  const master = mw.status === "fulfilled" ? readMasterWallet(mw.value) : null;
  const balances = bal.status === "fulfilled" ? readFredaBalances(bal.value) : null;
  for (const r of [mw, bal]) if (r.status === "rejected") console.error("[admin] Freda balance:", (r.reason as Error)?.message);
  const value: FredaSnapshot = {
    configured: true, mode, ok: !!master || !!balances, fetchedAt: new Date().toISOString(),
    master: master ?? (balances?.masterWallet != null ? { balance: balances.masterWallet, guarantee: 0, spendable: balances.masterWallet, low: false, reservedOnCards: 0, activeCards: 0, mode } : null),
    gateway: balances ? { htg: balances.gatewayHtg, usd: balances.gatewayUsd } : null,
    ...(master || balances ? {} : { message: "Could not reach Freda right now. Try again in a moment." }),
  };
  snapshotCache = { at: Date.now(), mode, value };
  return value;
}

// ------------------------------------------------------------------ reading many rows
/** Reads a query page by page (the API returns at most 1000 rows per call), up to `cap` rows. */
async function fetchPaged<T>(make: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>, cap = 50_000) {
  const rows: T[] = [];
  let truncated = false;
  for (let from = 0; ; from += 1000) {
    const { data, error } = await make(from, from + 999);
    if (error) {
      if (missingAdminObject(error)) throw new L.AppError(NEEDS_MIGRATION);
      throw error;
    }
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
    if (rows.length >= cap) { truncated = true; break; }
  }
  return { rows, truncated };
}

/** Customer names for a list of user ids (no e-mails: those are read one customer at a time). */
async function namesFor(ids: string[]): Promise<Map<string, { name: string; kashoId: string | null }>> {
  const out = new Map<string, { name: string; kashoId: string | null }>();
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return out;
  const rows = (await q<any[]>(L.db.from("profiles").select("id, display_name, username, kasho_id").in("id", uniq))) ?? [];
  for (const r of rows) out.set(r.id, { name: String(r.display_name || `@${r.username}`), kashoId: r.kasho_id ?? null });
  return out;
}

const uuid = z.string().uuid();
const CARD_STATUSES = ["pending", "active", "disabled", "failed", "terminated"] as const;
const feeRuleInput = z.object({
  id: uuid.optional(),
  operation: z.enum(FEE_OPERATIONS),
  label: z.string().trim().max(80).default(""),
  feeType: z.enum(["flat", "percent"]),
  minAmount: z.number().min(0).max(100000).nullable().default(null),
  maxAmount: z.number().min(0).max(100000).nullable().default(null),
  feeValue: z.number().min(0).max(100000),
  active: z.boolean().default(true),
});
/** Free text from the browser that goes into a PostgREST filter: letters, digits and a few separators only. */
const safeSearch = (s: string | undefined) => (s ?? "").replace(/[^A-Za-z0-9 _.@-]/g, "").trim().slice(0, 60);

export const adminHandlers: Record<string, Handler> = {
  // ---------------------------------------------------------------- who am I (no 2FA needed: the page explains what is missing)
  adminStatus: {
    schema: z.object({}).passthrough(),
    run: async (_d, c) => {
      const { data } = await L.db.from("admins").select("*").eq("user_id", c.userId).maybeSingle();
      return {
        isAdmin: !!data,
        role: data ? ((data.role === "super" ? "super" : "admin") as AdminRole) : null,
        hasTotp: c.mfa === true,
        mfaOk: adminMfaOk(c),
        email: c.email,
      };
    },
  },

  // ---------------------------------------------------------------- overview: Freda funds and customers
  adminOverview: {
    schema: z.object({ days: z.number().int().min(1).max(366).default(30) }),
    run: async (d, c) => {
      await requireAdmin(c);
      const to = new Date();
      const from = new Date(to.getTime() - d.days * 86_400_000);
      const cfg = getConfig();
      const [stats, snapshot] = await Promise.all([
        q<any>(L.db.rpc("kasho_admin_stats", { p_from: from.toISOString(), p_to: to.toISOString() })),
        fredaSnapshot(),
      ]);

      // Money owed to customers against money held at Freda (indicative: the HTG balance is converted at our fixed rate).
      const owed = Number(stats?.wallets_total ?? 0);
      const gHtg = snapshot.gateway?.htg ?? null;
      const gUsd = snapshot.gateway?.usd ?? null;
      const held = gHtg === null && gUsd === null ? null : round2((gHtg ?? 0) / cfg.htgPerUsd + (gUsd ?? 0));
      return {
        period: { from: from.toISOString(), to: to.toISOString(), days: d.days },
        freda: snapshot,
        stats: {
          usersTotal: Number(stats?.users_total ?? 0), usersNew: Number(stats?.users_new ?? 0), usersVerified: Number(stats?.users_verified ?? 0),
          usersKycPending: Number(stats?.users_kyc_pending ?? 0), walletsTotal: owed, walletsFunded: Number(stats?.wallets_funded ?? 0),
          cardsTotal: Number(stats?.cards_total ?? 0), cardsActive: Number(stats?.cards_active ?? 0), cardsBalance: Number(stats?.cards_balance ?? 0),
          txPending: Number(stats?.tx_pending ?? 0), txPendingOld: Number(stats?.tx_pending_old ?? 0), txFailed: Number(stats?.tx_failed ?? 0),
          adjustCredits: Number(stats?.adjust_credits ?? 0), adjustDebits: Number(stats?.adjust_debits ?? 0),
          cardPurchases: Number(stats?.card_purchases ?? 0),
        },
        funds: { owedToUsers: owed, heldAtFreda: held, coverage: held !== null && owed > 0 ? Math.round((held / owed) * 1000) / 1000 : null, rate: cfg.htgPerUsd },
      };
    },
  },

  /** Fresh Master Wallet and Gateway balances (the overview refresh button). */
  adminFredaFunds: {
    schema: z.object({}).passthrough(),
    run: async (_d, c) => { await requireAdmin(c); return fredaSnapshot(); },
  },

  // ---------------------------------------------------------------- customer fees (the schedule users pay)
  /** Every fee rule, including inactive ones. */
  adminListFees: {
    schema: z.object({}).passthrough(),
    run: async (_d, c) => {
      await requireAdmin(c);
      const { data, error } = await L.db.from("fee_rules").select("*").order("operation").order("min_amount", { nullsFirst: true });
      if (error) throw error;
      return { operations: FEE_OPERATIONS, tiered: TIERED_OPERATIONS, rules: (data ?? []).map(rowToRule) };
    },
  },

  /** Creates a rule (no id) or updates one (id). Password is checked by the step-up middleware. */
  adminSaveFee: {
    schema: feeRuleInput.extend({ confirmPassword: z.string().optional() }),
    run: async (d, c) => {
      await requireAdmin(c);
      const { data: all, error: listErr } = await L.db.from("fee_rules").select("*");
      if (listErr) throw listErr;
      const others: FeeRule[] = (all ?? []).map(rowToRule);
      const rule = {
        ...(d.id ? { id: d.id } : {}), operation: d.operation as FeeOperation, feeType: d.feeType,
        minAmount: d.minAmount, maxAmount: d.maxAmount, feeValue: Math.round(d.feeValue * 10000) / 10000, active: d.active,
      };
      if (d.id && !others.some((o) => o.id === d.id)) throw new L.AppError("Fee rule not found.");
      const problem = validateRule(rule, others);
      if (problem) throw new L.AppError(problem);
      const row = {
        operation: rule.operation, label: d.label, fee_type: rule.feeType, min_amount: rule.minAmount, max_amount: rule.maxAmount,
        fee_value: rule.feeValue, active: rule.active, updated_by: c.userId,
      };
      const { data, error } = d.id
        ? await L.db.from("fee_rules").update(row).eq("id", d.id).select("*").single()
        : await L.db.from("fee_rules").insert(row).select("*").single();
      if (error) throw error;
      const detail = `${rule.operation} ${rule.feeType} ${rule.feeValue} [${rule.minAmount ?? ""}-${rule.maxAmount ?? ""}] active=${rule.active}`;
      await L.db.from("activity_log").insert({ user_id: c.userId, event: "Fee rule changed", detail, ip: c.ip, user_agent: c.ua });
      await audit(c, "fee_rule_saved", { operation: rule.operation, feeType: rule.feeType, feeValue: rule.feeValue, minAmount: rule.minAmount, maxAmount: rule.maxAmount, active: rule.active, created: !d.id });
      return rowToRule(data);
    },
  },

  adminDeleteFee: {
    schema: z.object({ id: uuid, confirmPassword: z.string().optional() }),
    run: async (d, c) => {
      await requireAdmin(c);
      const { data, error } = await L.db.from("fee_rules").delete().eq("id", d.id).select("operation");
      if (error) throw error;
      if (!data?.length) throw new L.AppError("Fee rule not found.");
      await L.db.from("activity_log").insert({ user_id: c.userId, event: "Fee rule deleted", detail: String(data[0].operation), ip: c.ip, user_agent: c.ua });
      await audit(c, "fee_rule_deleted", { operation: String(data[0].operation) });
      return { ok: true };
    },
  },

  // ---------------------------------------------------------------- exchange rate (HTG per 1 USD)
  adminGetRate: {
    schema: z.object({}).passthrough(),
    run: async (_d, c) => {
      await requireAdmin(c);
      await loadRate();
      return rateInfo();
    },
  },

  /** Sets the rate used for every top-up and withdrawal from now on (operations already started keep the rate saved on them). */
  adminSetRate: {
    schema: z.object({ rate: z.number().min(RATE_MIN).max(RATE_MAX), confirmPassword: z.string().optional() }),
    run: async (d, c) => {
      await requireAdmin(c, "super");
      const rate = round2(d.rate);
      const before = getConfig().htgPerUsd;
      const { error } = await L.db.from("app_settings").upsert({ key: "htg_per_usd", value: { rate }, updated_at: new Date().toISOString(), updated_by: c.userId });
      if (error) {
        if (missingAdminObject(error)) throw new L.AppError(NEEDS_MIGRATION);
        throw error;
      }
      setRateOverride(rate);
      await L.db.from("activity_log").insert({ user_id: c.userId, event: "Exchange rate changed", detail: `${before} -> ${rate} HTG per USD`, ip: c.ip, user_agent: c.ua });
      await audit(c, "rate_changed", { from: before, to: rate });
      return rateInfo();
    },
  },

  // ---------------------------------------------------------------- administrators (super only)
  adminListAdmins: {
    schema: z.object({}).passthrough(),
    run: async (_d, c) => {
      await requireAdmin(c, "super");
      const rows = (await q<any[]>(L.db.from("admins").select("*").order("created_at"))) ?? [];
      const items = await Promise.all(rows.map(async (r) => {
        const u = (await supabaseAdmin.auth.admin.getUserById(String(r.user_id)).catch(() => null))?.data?.user as any;
        const { data: p } = await L.db.from("profiles").select("first_name, last_name, display_name").eq("id", r.user_id).maybeSingle();
        return {
          userId: String(r.user_id), email: String(u?.email ?? ""), name: String(p?.display_name || `${p?.first_name ?? ""} ${p?.last_name ?? ""}`.trim() || ""),
          role: (r.role === "super" ? "super" : "admin") as AdminRole, createdAt: String(r.created_at ?? ""), lastSignInAt: (u?.last_sign_in_at as string | undefined) ?? null,
          has2fa: hasTotp(u), you: String(r.user_id) === c.userId,
        };
      }));
      return { items };
    },
  },

  /**
   * Creates a new account and makes it an administrator ('admin' or 'super'). The new person signs in with the password given here,
   * is asked to set up 2FA at once (the site refuses everything without it) and should change that password in "My account".
   */
  adminCreateAdmin: {
    schema: z.object({
      email: z.string().trim().toLowerCase().email().max(120),
      password: z.string().min(12).max(72),
      role: z.enum(["admin", "super"]),
      firstName: z.string().trim().max(60).optional(),
      lastName: z.string().trim().max(60).optional(),
      confirmPassword: z.string().optional(),
    }),
    run: async (d, c) => {
      await requireAdmin(c, "super");
      if (d.password.toLowerCase().includes(d.email.split("@")[0]!)) throw new L.AppError("The password must not contain the e-mail address.");
      const { data: created, error } = await supabaseAdmin.auth.admin.createUser({
        email: d.email, password: d.password, email_confirm: true,
        user_metadata: { first_name: d.firstName ?? "", last_name: d.lastName ?? "" },
      });
      if (error || !created?.user) {
        const m = String(error?.message ?? "");
        if (/already|registered|exists/i.test(m)) throw new L.AppError("An account with this e-mail already exists. Use another e-mail.");
        if (/password/i.test(m)) throw new L.AppError("This password is refused. Use a longer, harder one.");
        console.error("[admin] create admin:", m);
        throw new L.AppError("Could not create this administrator. Try again.");
      }
      const id = created.user.id;
      const { error: insErr } = await L.db.from("admins").insert({ user_id: id, role: d.role });
      if (insErr) {
        await supabaseAdmin.auth.admin.deleteUser(id).catch(() => undefined); // never leave an account without its admin row
        if (missingAdminObject(insErr)) throw new L.AppError(NEEDS_MIGRATION);
        console.error("[admin] create admin row:", insErr.message);
        throw new L.AppError("Could not create this administrator. Try again.");
      }
      await L.db.from("activity_log").insert({ user_id: c.userId, event: "Administrator created", detail: `${d.email} (${d.role})`, ip: c.ip, user_agent: c.ua });
      await audit(c, "admin_created", { email: d.email, role: d.role }, id);
      return { userId: id, email: d.email, role: d.role as AdminRole };
    },
  },

  // ---------------------------------------------------------------- customers
  adminListUsers: {
    schema: z.object({ q: z.string().max(80).optional(), page: z.number().int().min(1).max(100000).default(1), pageSize: z.number().int().min(5).max(50).default(25) }),
    run: async (d, c) => {
      await requireAdmin(c);
      const rows = (await q<any[]>(L.db.rpc("kasho_admin_users", { p_q: (d.q ?? "").trim(), p_limit: d.pageSize, p_offset: (d.page - 1) * d.pageSize }))) ?? [];
      return {
        total: Number(rows[0]?.total ?? 0), page: d.page, pageSize: d.pageSize,
        users: rows.map((r) => ({
          id: r.id as string, email: (r.email ?? "") as string, name: (r.display_name || `@${r.username}`) as string, username: r.username as string,
          kashoId: (r.kasho_id ?? null) as string | null, phone: String(r.phone ?? ""), kycStatus: r.kyc_status as string, balance: Number(r.balance ?? 0),
          cards: Number(r.cards ?? 0), createdAt: r.created_at as string, lastSignInAt: (r.last_sign_in_at ?? null) as string | null,
          banned: r.banned === true, adminRole: (r.admin_role ?? null) as AdminRole | null,
        })),
      };
    },
  },

  adminGetUser: {
    schema: z.object({ userId: uuid }),
    run: async (d, c) => {
      await requireAdmin(c);
      const { data: au, error: auErr } = await L.db.auth.admin.getUserById(d.userId);
      if (auErr || !au?.user) throw new L.AppError("Customer not found.");
      const [profile, wallet, cards, txs, role] = await Promise.all([
        q<any>(L.db.from("profiles").select("display_name, username, kasho_id, first_name, last_name, phone_code, phone_number, country, kyc_status, created_at").eq("id", d.userId).maybeSingle()),
        q<any>(L.db.from("wallets").select("balance").eq("user_id", d.userId).maybeSingle()),
        q<any[]>(L.db.from("cards").select("id, label, brand, last4, status, balance, created_at").eq("user_id", d.userId).neq("status", "failed").order("created_at", { ascending: false }).limit(20)),
        q<any[]>(L.db.from("transactions").select("id, reference, kind, title, category, method, amount, fee, status, created_at, meta").eq("user_id", d.userId).order("created_at", { ascending: false }).limit(50)),
        q<any>(L.db.from("admins").select("*").eq("user_id", d.userId).maybeSingle()),
      ]);
      if (!profile) throw new L.AppError("Customer not found.");
      const u = au.user;
      return {
        id: d.userId, email: u.email ?? "", createdAt: u.created_at, lastSignInAt: u.last_sign_in_at ?? null,
        banned: !!u.banned_until && Date.parse(u.banned_until) > Date.now(), adminRole: role ? (role.role === "super" ? "super" : "admin") : null,
        profile: {
          name: profile.display_name || `@${profile.username}`, username: profile.username, kashoId: profile.kasho_id ?? null,
          firstName: profile.first_name ?? "", lastName: profile.last_name ?? "", phone: `${profile.phone_code ?? ""}${profile.phone_number ?? ""}`,
          country: profile.country ?? "", kycStatus: profile.kyc_status,
        },
        balance: Number(wallet?.balance ?? 0),
        cards: (cards ?? []).map((k) => ({ id: k.id, label: k.label, brand: k.brand, last4: k.last4 ?? "", status: k.status, balance: Number(k.balance ?? 0), createdAt: k.created_at })),
        transactions: (txs ?? []).map((t) => ({
          id: t.id, reference: t.reference, kind: t.kind, title: t.title, category: t.category, method: t.method,
          amount: Number(t.amount), fee: Number(t.fee), status: t.status, createdAt: t.created_at, note: (t.meta?.note ?? null) as string | null,
        })),
      };
    },
  },

  /** Adds money to / removes money from a customer wallet. Atomic, logged in the ledger and the audit log, the customer is told. */
  adminAdjustBalance: {
    schema: z.object({
      userId: uuid, direction: z.enum(["credit", "debit"]), amountUsd: z.number().positive().max(1_000_000),
      note: z.string().trim().min(3).max(200), confirmPassword: z.string().optional(),
    }),
    run: async (d, c) => {
      await requireAdmin(c, "super");
      const amount = round2(d.amountUsd);
      const max = getConfig().adminMaxAdjustUsd;
      if (amount < 0.01) throw new L.AppError("Enter an amount of at least $0.01.");
      if (max > 0 && amount > max) throw new L.AppError(`One adjustment is limited to ${money(max)}.`);
      if (d.userId === c.userId) throw new L.AppError("You cannot adjust your own account.");
      // Administrators are not customers: no money is moved on their accounts from the panel (same rule as suspending).
      if (await q<any>(L.db.from("admins").select("*").eq("user_id", d.userId).maybeSingle())) throw new L.AppError("Administrator accounts cannot be adjusted here.");
      const credit = d.direction === "credit";
      const { data, error } = await L.db.rpc("kasho_admin_adjust", {
        p_admin: c.userId, p_user: d.userId, p_credit: credit, p_amount: amount, p_note: d.note, p_ip: c.ip,
      });
      if (error) {
        const m = String(error.message ?? "");
        if (missingAdminObject(error)) throw new L.AppError(NEEDS_MIGRATION);
        if (m.includes("INSUFFICIENT_FUNDS")) throw new L.AppError("That is more than the customer's balance.");
        if (m.includes("NO_WALLET")) throw new L.AppError("Customer not found.");
        if (m.includes("SELF_ADJUST")) throw new L.AppError("You cannot adjust your own account.");
        if (m.includes("NOT_ALLOWED")) throw new L.AppError("Only a super administrator can do this.");
        if (m.includes("NOTE_REQUIRED")) throw new L.AppError("Write a reason (at least 3 characters).");
        if (m.includes("INVALID_AMOUNT")) throw new L.AppError("Enter a valid amount.");
        throw error;
      }
      await L.notify(d.userId, "Balance adjusted", credit ? `${money(amount)} was added to your wallet by Kasho Pay.` : `${money(amount)} was removed from your wallet by Kasho Pay.`);
      return {
        reference: String(data?.reference ?? ""), balanceBefore: Number(data?.balance_before ?? 0), balanceAfter: Number(data?.balance_after ?? 0),
      };
    },
  },

  /** Suspends / reactivates a customer: the API refuses their requests at once and they cannot sign in again. */
  adminSetUserBlocked: {
    schema: z.object({ userId: uuid, blocked: z.boolean(), confirmPassword: z.string().optional() }),
    run: async (d, c) => {
      await requireAdmin(c, "super");
      if (d.userId === c.userId) throw new L.AppError("You cannot suspend your own account.");
      const target = await q<any>(L.db.from("admins").select("*").eq("user_id", d.userId).maybeSingle());
      if (target) throw new L.AppError("Administrators cannot be suspended here.");
      const { error } = await L.db.auth.admin.updateUserById(d.userId, { ban_duration: d.blocked ? "876000h" : "none" });
      if (error) {
        console.error("[admin] suspend:", error.message);
        throw new L.AppError("Could not update this customer. Try again.");
      }
      await audit(c, d.blocked ? "user_suspended" : "user_reactivated", {}, d.userId);
      return { blocked: d.blocked };
    },
  },

  // ---------------------------------------------------------------- cards (read only)
  /** Every card the platform issued, newest first, with its owner. Search: label, last 4 digits, reference, customer name / @username / Kasho ID. */
  adminListCards: {
    schema: z.object({
      q: z.string().max(60).optional(),
      status: z.enum(CARD_STATUSES).optional(),
      brand: z.enum(["VISA", "MASTERCARD"]).optional(),
      page: z.number().int().min(1).max(100000).default(1),
      pageSize: z.number().int().min(10).max(100).default(25),
    }),
    run: async (d, c) => {
      await requireAdmin(c);
      const s = safeSearch(d.q);
      let query = L.db.from("cards").select("id, user_id, label, brand, status, last4, expiry, balance, hidden, created_at", { count: "exact" });
      if (d.status) query = query.eq("status", d.status);
      if (d.brand) query = query.eq("brand", d.brand);
      if (s) {
        const owners = (await q<any[]>(L.db.from("profiles").select("id").or(`display_name.ilike.%${s}%,username.ilike.%${s}%,kasho_id.ilike.%${s}%`).limit(200))) ?? [];
        const parts = [`label.ilike.%${s}%`, `reference.ilike.%${s}%`, `freda_card_id.ilike.%${s}%`];
        if (/^\d{4}$/.test(s)) parts.push(`last4.eq.${s}`);
        if (owners.length) parts.push(`user_id.in.(${owners.map((o) => o.id).join(",")})`);
        query = query.or(parts.join(","));
      }
      const from = (d.page - 1) * d.pageSize;
      const [{ data, error, count }, all] = await Promise.all([
        query.order("created_at", { ascending: false }).range(from, from + d.pageSize - 1),
        fetchPaged<any>((a, b) => L.db.from("cards").select("id, status, balance").order("created_at").order("id").range(a, b), 20_000),
      ]);
      if (error) throw error;
      const rows = (data ?? []) as any[];
      const names = await namesFor(rows.map((r) => r.user_id));
      // The whole fleet, whatever the filters: how many cards, in which state, and how much money sits on them.
      const summary = { total: all.rows.length, active: 0, frozen: 0, pending: 0, failed: 0, terminated: 0, balance: 0 };
      for (const r of all.rows) {
        if (r.status === "active") summary.active++;
        else if (r.status === "disabled") summary.frozen++;
        else if (r.status === "pending") summary.pending++;
        else if (r.status === "failed") summary.failed++;
        else if (r.status === "terminated") summary.terminated++;
        if (r.status === "active" || r.status === "disabled") summary.balance += Number(r.balance ?? 0);
      }
      summary.balance = round2(summary.balance);
      return {
        total: count ?? rows.length, page: d.page, pageSize: d.pageSize, summary, truncated: all.truncated,
        items: rows.map((r) => ({
          id: r.id as string, label: String(r.label ?? ""), brand: String(r.brand ?? ""), status: String(r.status ?? ""), last4: String(r.last4 ?? ""), expiry: String(r.expiry ?? ""),
          balance: Number(r.balance ?? 0), hidden: !!r.hidden, createdAt: r.created_at as string,
          userId: r.user_id as string, customer: names.get(r.user_id)?.name ?? "", kashoId: names.get(r.user_id)?.kashoId ?? null,
        })),
      };
    },
  },

  /** One card: its owner, the ledger rows that moved money to / from it and the purchases reported by Freda. Never a card number or CVV (we do not store them). */
  adminGetCard: {
    schema: z.object({ cardId: uuid }),
    run: async (d, c) => {
      await requireAdmin(c);
      const card = await q<any>(L.db.from("cards").select("id, user_id, freda_card_id, creation_tx_id, reference, label, brand, color, status, last4, expiry, balance, hidden, created_at, updated_at").eq("id", d.cardId).maybeSingle());
      if (!card) throw new L.AppError("Card not found.");
      const [profile, txs, events, au, creationTx, live] = await Promise.all([
        q<any>(L.db.from("profiles").select("display_name, username, kasho_id, kyc_status").eq("id", card.user_id).maybeSingle()),
        q<any[]>(L.db.from("transactions").select("id, reference, kind, title, amount, fee, status, created_at, meta").eq("card_id", d.cardId).order("created_at", { ascending: false }).limit(50)),
        q<any[]>(L.db.from("card_events").select("id, type, amount, created_at").eq("card_id", d.cardId).order("created_at", { ascending: false }).limit(50)),
        L.db.auth.admin.getUserById(card.user_id),
        card.creation_tx_id ? q<any>(L.db.from("transactions").select("status, meta, created_at").eq("id", card.creation_tx_id).maybeSingle()) : Promise.resolve(null),
        // A card still "pending": ask Freda what it says right now, so the panel shows the real reason it does not move.
        card.status === "pending" && card.freda_card_id && fredaConfigured() ? liveCard(card.freda_card_id as string) : Promise.resolve(null),
      ]);
      const pb = creationTx?.meta?.card_problem;
      return {
        id: card.id as string, label: String(card.label ?? ""), brand: String(card.brand ?? ""), color: String(card.color ?? ""), status: String(card.status ?? ""),
        last4: String(card.last4 ?? ""), expiry: String(card.expiry ?? ""), balance: Number(card.balance ?? 0), hidden: !!card.hidden,
        createdAt: card.created_at as string, updatedAt: card.updated_at as string, reference: String(card.reference ?? ""), fredaCardId: (card.freda_card_id as string | null) ?? null,
        owner: {
          id: card.user_id as string, name: String(profile?.display_name || (profile?.username ? `@${profile.username}` : "")), username: String(profile?.username ?? ""),
          kashoId: (profile?.kasho_id as string | null) ?? null, kycStatus: String(profile?.kyc_status ?? ""), email: au?.data?.user?.email ?? "",
        },
        transactions: (txs ?? []).map((t) => ({
          id: t.id as string, reference: String(t.reference ?? ""), kind: String(t.kind ?? ""), title: String(t.title ?? ""), amount: Number(t.amount ?? 0), fee: Number(t.fee ?? 0),
          status: String(t.status ?? ""), createdAt: t.created_at as string, note: typeof t.meta?.note === "string" ? (t.meta.note as string) : null,
        })),
        purchases: (events ?? []).map((e) => ({ id: String(e.id), type: String(e.type ?? ""), amount: Number(e.amount ?? 0), createdAt: e.created_at as string })),
        // How the creation went: what we last asked Freda and what it answered. For a card that stays "in creation".
        creation: creationTx ? {
          status: String(creationTx.status ?? ""), needsReview: creationTx.meta?.needs_review === true,
          freda: typeof creationTx.meta?.card_freda_status === "string" ? (creationTx.meta.card_freda_status as string) : null,
          checkedAt: typeof creationTx.meta?.card_checked_at === "string" ? (creationTx.meta.card_checked_at as string) : null,
          problem: pb && typeof pb === "object" ? { code: String(pb.code ?? ""), status: Number(pb.status ?? 0), message: String(pb.message ?? ""), at: String(pb.at ?? "") } : null,
          failureReason: typeof creationTx.meta?.card_failure_reason === "string" ? (creationTx.meta.card_failure_reason as string) : null,
        } : null,
        live,
      };
    },
  },

  // ---------------------------------------------------------------- transactions, support, audit
  adminListTransactions: {
    schema: z.object({
      q: z.string().max(60).optional(), kind: z.string().regex(/^[a-z_]{1,30}$/).optional(), status: z.enum(["pending", "completed", "failed"]).optional(),
      userId: uuid.optional(), page: z.number().int().min(1).max(100000).default(1), pageSize: z.number().int().min(10).max(100).default(30),
    }),
    run: async (d, c) => {
      await requireAdmin(c);
      let query = L.db.from("transactions")
        .select("id, reference, user_id, kind, title, category, method, amount, fee, status, provider_ref, created_at, meta", { count: "exact" })
        .order("created_at", { ascending: false }).order("id");
      if (d.kind) query = query.eq("kind", d.kind);
      if (d.status) query = query.eq("status", d.status);
      if (d.userId) query = query.eq("user_id", d.userId);
      const text = safeSearch(d.q);
      if (text) query = query.or(`reference.ilike.%${text}%,title.ilike.%${text}%,provider_ref.ilike.%${text}%`);
      const from = (d.page - 1) * d.pageSize;
      const { data, error, count } = await query.range(from, from + d.pageSize - 1);
      if (error) throw error;
      const names = await namesFor((data ?? []).map((t: any) => t.user_id));
      return {
        total: count ?? 0, page: d.page, pageSize: d.pageSize,
        items: (data ?? []).map((t: any) => ({
          id: t.id, reference: t.reference, userId: t.user_id, customer: names.get(t.user_id)?.name ?? "", kashoId: names.get(t.user_id)?.kashoId ?? null,
          kind: t.kind, title: t.title, category: t.category, method: t.method, amount: Number(t.amount), fee: Number(t.fee), status: t.status,
          providerRef: t.provider_ref ?? null, createdAt: t.created_at, note: (t.meta?.note ?? t.meta?.failure_reason ?? null) as string | null,
        })),
      };
    },
  },

  adminListSupport: {
    schema: z.object({}).passthrough(),
    run: async (_d, c) => {
      await requireAdmin(c);
      // The reply columns come from 20261110000000_support_replies.sql: until it is run, the lists still load, without replies.
      const list = async (table: string, cols: string) => {
        const withReply = await L.db.from(table).select(`${cols}, reply, replied_at`).order("created_at", { ascending: false }).limit(100);
        if (!withReply.error) return (withReply.data ?? []) as any[];
        if (!REPLY_COLUMNS.test(String(withReply.error.message ?? ""))) throw withReply.error;
        return (await q<any[]>(L.db.from(table).select(cols).order("created_at", { ascending: false }).limit(100))) ?? [];
      };
      const [disputes, messages] = await Promise.all([
        list("disputes", "id, user_id, transaction_ref, title, amount, reason, note, reference, created_at"),
        list("support_messages", "id, user_id, email, message, created_at"),
      ]);
      const names = await namesFor([...(disputes ?? []), ...(messages ?? [])].map((r) => r.user_id));
      return {
        disputes: (disputes ?? []).map((r) => ({ ...r, amount: Number(r.amount), customer: names.get(r.user_id)?.name ?? "" })),
        messages: (messages ?? []).map((r) => ({ ...r, customer: names.get(r.user_id)?.name ?? "" })),
      };
    },
  },

  /** Answers a customer's help message or dispute: the reply is saved on it and the customer is notified (in the app, and by push). */
  adminReplySupport: {
    schema: z.object({ kind: z.enum(["message", "dispute"]), id: uuid, reply: z.string().trim().min(2).max(2000) }),
    run: async (d, c) => {
      await requireAdmin(c);
      const table = d.kind === "message" ? "support_messages" : "disputes";
      const { data: row, error: readErr } = await L.db.from(table).select("id, user_id").eq("id", d.id).maybeSingle();
      if (readErr) throw readErr;
      if (!row) throw new L.AppError("This message was not found.");
      const repliedAt = new Date().toISOString();
      const { error } = await L.db.from(table).update({ reply: d.reply, replied_at: repliedAt, replied_by: c.userId }).eq("id", d.id);
      if (error) {
        if (REPLY_COLUMNS.test(String(error.message ?? "")) || missingAdminObject(error)) throw new L.AppError(REPLY_MIGRATION);
        throw error;
      }
      const to = String(row.user_id);
      await L.notify(to, "Reply from Kasho Pay support", d.reply);
      await audit(c, "support_replied", { kind: d.kind, id: d.id }, String(row.user_id));
      return { ok: true as const, repliedAt };
    },
  },

  /** The customers with a verified KYC and where their card holder is (new card program): never sent, waiting, verified, refused. */
  adminListHolders: {
    schema: z.object({}).passthrough(),
    run: async (_d, c) => {
      await requireAdmin(c);
      return { ...(await H.holderOverview()), bulk: H.bulkProgress(), toSend: (await H.holdersToSend()).length };
    },
  },

  /**
   * Sends one customer's card holder to Freda NOW (no waiting for the background pass): `new` makes a holder with a slightly different
   * e-mail, `restart` restarts the verification of the holder the customer already has. The answer says what Freda did.
   */
  adminSendHolder: {
    schema: z.object({ userId: uuid, how: z.enum(["new", "restart"]).default("new") }),
    run: async (d, c) => {
      await requireAdmin(c, "super");
      const info = await H.enrollHolder(d.userId, "customer", { fresh: d.how === "new" });
      await audit(c, "holder_sent", { how: d.how, state: info.state }, d.userId);
      return { state: info.state, reason: info.reason, holderId: info.holderId };
    },
  },

  /** Is Freda's webhook reaching this server? (the last check, or a new one with `refresh`: Freda sends a signed test event) */
  adminWebhookStatus: {
    schema: z.object({ refresh: z.boolean().optional() }).passthrough(),
    run: async (d, c) => {
      await requireAdmin(c);
      return (d.refresh ? await checkFredaWebhook() : null) ?? lastWebhookCheck() ?? (await checkFredaWebhook());
    },
  },

  /**
   * Points Freda's webhook at this server (it points elsewhere or its secret is wrong), keeps the new secret, tests it, and submits again
   * the holders that wait. Super administrator; the password is asked again (this changes where Freda sends payment messages).
   */
  adminFixWebhook: {
    schema: z.object({ confirmPassword: z.string().optional() }).passthrough(),
    run: async (_d, c) => {
      await requireAdmin(c, "super");
      const check = await fixFredaWebhook(c.userId);
      const resubmitted = check.ok ? await H.resubmitWaitingHolders() : 0;
      await audit(c, "webhook_fixed", { url: check.url, ok: check.ok, resubmitted });
      return { check, resubmitted };
    },
  },

  /**
   * Benefits over the last `days` days: what customers paid in fees, minus what Freda charged. The charge is exact where it was recorded
   * on the operation and estimated from the price list (below) for the rest: both are shown apart.
   */
  adminGetProfit: {
    schema: z.object({ days: z.number().int().min(1).max(366).default(30) }),
    run: async (d, c) => {
      await requireAdmin(c);
      const from = new Date(Date.now() - d.days * 24 * 3600_000).toISOString();
      const rules = ((await q<any[]>(L.db.from("partner_costs").select("*").order("operation"))) ?? []).map(rowToPartnerRule);
      // Pages of 1000 rows, at most 30 pages: a period with more says so (`truncated`) instead of showing a wrong total.
      let truncated = false;
      const txs: any[] = [];
      for (let page = 0; page < 30; page++) {
        const { data, error } = await L.db.from("transactions").select("kind, amount, fee, meta, created_at").in("kind", [...PROFIT_KINDS])
          .eq("status", "completed").gte("created_at", from).order("created_at").range(page * 1000, page * 1000 + 999);
        if (error) throw error;
        txs.push(...(data ?? []));
        if ((data ?? []).length < 1000) break;
        if (page === 29) truncated = true;
      }
      const events: any[] = [];
      for (let page = 0; page < 30; page++) {
        const { data, error } = await L.db.from("card_events").select("type, amount").gte("created_at", from).order("created_at").range(page * 1000, page * 1000 + 999);
        if (error) { if (missingAdminObject(error)) break; throw error; }
        events.push(...(data ?? []));
        if ((data ?? []).length < 1000) break;
        if (page === 29) truncated = true;
      }
      const rate = getConfig().htgPerUsd;
      return { period: { from, to: new Date().toISOString(), days: d.days }, rate, truncated, rules, ...computeProfit(txs, events, rules, rate) };
    },
  },

  /** Edits what Freda charges us for one operation (the price list the estimates use). Super administrator; password asked again; audit log. */
  adminSavePartnerCost: {
    schema: z.object({
      operation: z.enum(PARTNER_OPERATIONS),
      percent: z.number().min(0).max(100), flatUsd: z.number().min(0).max(1000), flatHtg: z.number().min(0).max(100000),
      thresholdUsd: z.number().min(0).max(100000).nullable().default(null), active: z.boolean().default(true),
      note: z.string().trim().max(200).default(""), confirmPassword: z.string().optional(),
    }),
    run: async (d, c) => {
      await requireAdmin(c, "super");
      const { error } = await L.db.from("partner_costs").upsert({
        operation: d.operation, percent: d.percent, flat_usd: d.flatUsd, flat_htg: d.flatHtg, threshold_usd: d.thresholdUsd, active: d.active, note: d.note, updated_by: c.userId,
      }, { onConflict: "operation" });
      if (error) {
        if (missingAdminObject(error)) throw new L.AppError(NEEDS_MIGRATION);
        throw error;
      }
      await audit(c, "partner_cost_saved", { operation: d.operation, percent: d.percent, flatUsd: d.flatUsd, flatHtg: d.flatHtg, thresholdUsd: d.thresholdUsd, active: d.active });
      const rules = ((await q<any[]>(L.db.from("partner_costs").select("*").order("operation"))) ?? []).map(rowToPartnerRule);
      return { rules };
    },
  },

  /**
   * Sends every customer whose holder never reached Freda, now (in the background, one at a time): their ID is read again from Didit,
   * the holder is registered and its ID submitted. Those who lack the back of their ID are told once. Super administrator; password again.
   */
  adminSendAllHolders: {
    schema: z.object({ confirmPassword: z.string().optional() }).passthrough(),
    run: async (_d, c) => {
      await requireAdmin(c, "super");
      const r = await H.startBulkSend();
      await audit(c, "holders_sent_all", { queued: r.queued, alreadyRunning: r.alreadyRunning });
      return { ...r, progress: H.bulkProgress() };
    },
  },

  /** What Freda needs for one customer, and what is missing (phone, address, ID number, photos of the ID). Super administrator (personal data). */
  adminHolderDetail: {
    schema: z.object({ userId: uuid }),
    run: async (d, c) => {
      await requireAdmin(c, "super");
      return H.holderChecklist(d.userId);
    },
  },

  /** Asks Didit again for this customer's ID: fills what is missing in the profile and the photos (never over a photo someone sent). */
  adminRefreshFromDidit: {
    schema: z.object({ userId: uuid }),
    run: async (d, c) => {
      await requireAdmin(c, "super");
      const didit = await L.refillProfileFromDidit(d.userId);
      await audit(c, "holder_didit_refreshed", { filled: didit.filled, front: didit.front, back: didit.back }, d.userId);
      return { didit, checklist: await H.holderChecklist(d.userId) };
    },
  },

  /** An administrator completes what Freda needs: phone, address, ID number, document type. Password again; audit log (field names only). */
  adminSaveHolderDetails: {
    schema: z.object({
      userId: uuid, phoneCode: z.string().trim().max(6).optional(), phone: z.string().trim().max(20).optional(),
      street: z.string().trim().max(120).optional(), city: z.string().trim().max(80).optional(), state: z.string().trim().max(80).optional(), postalCode: z.string().trim().max(20).optional(),
      idNumber: z.string().trim().max(40).optional(), docType: z.enum(["NIN", "PASSPORT", "DRIVERS_LICENSE", "VOTERS_CARD"]).optional(), confirmPassword: z.string().optional(),
    }),
    run: async (d, c) => {
      await requireAdmin(c, "super");
      const { userId, confirmPassword: _pw, ...fields } = d;
      const changed = await H.saveHolderDetails(userId, fields);
      await audit(c, "holder_details_saved", { fields: changed }, userId);
      return { changed, checklist: await H.holderChecklist(userId) };
    },
  },

  /** An administrator sends the photos of the customer's ID (front and back) on their behalf (got by WhatsApp, say). Password again; audit log. */
  adminUploadHolderId: {
    schema: z.object({
      userId: uuid, docType: z.enum(["NIN", "PASSPORT", "DRIVERS_LICENSE", "VOTERS_CARD"]),
      front: z.string().max(6_000_000), back: z.string().max(6_000_000).optional(), send: z.boolean().optional(), confirmPassword: z.string().optional(),
    }),
    run: async (d, c) => {
      await requireAdmin(c, "super");
      const front = readIdPhoto(d.front, "front");
      if (!front.ok) throw new L.AppError(front.message);
      let back: { buffer: Buffer; mime: string; ext: string } | null = null;
      if (d.docType !== "PASSPORT") {
        if (!d.back) throw new L.AppError("Add the back of the document too: only a passport has no back.");
        const b = readIdPhoto(d.back, "back");
        if (!b.ok) throw new L.AppError(b.message);
        back = b.photo;
      }
      await L.saveCardIdDocument(d.userId, { docType: d.docType, front: front.photo, back });
      await audit(c, "holder_id_uploaded", { docType: d.docType, back: !!back, send: !!d.send }, d.userId);
      const sent = d.send ? await H.enrollHolder(d.userId, "customer", { fresh: false }) : null;
      return { sent: sent ? { state: sent.state, reason: sent.reason, holderId: sent.holderId } : null, checklist: await H.holderChecklist(d.userId) };
    },
  },

  adminListAudit: {
    schema: z.object({ page: z.number().int().min(1).max(100000).default(1), pageSize: z.number().int().min(10).max(100).default(50) }),
    run: async (d, c) => {
      await requireAdmin(c);
      const from = (d.page - 1) * d.pageSize;
      const { data, error, count } = await L.db.from("admin_audit").select("id, admin_email, action, target_user, details, ip, created_at", { count: "exact" })
        .order("created_at", { ascending: false }).order("id").range(from, from + d.pageSize - 1);
      if (error) {
        if (missingAdminObject(error)) throw new L.AppError(NEEDS_MIGRATION);
        throw error;
      }
      const names = await namesFor((data ?? []).map((r: any) => r.target_user));
      return {
        total: count ?? 0, page: d.page, pageSize: d.pageSize,
        items: (data ?? []).map((r: any) => ({ ...r, target: names.get(r.target_user)?.name ?? null })),
      };
    },
  },
};
