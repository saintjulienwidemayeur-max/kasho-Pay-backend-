// Photos of an ID document sent by the customer (the card holder fix): checked against what Freda asks of them
// (https://issuing.fredapay.com/docs/titulaires-de-cartes, "Photo de la pièce d'identité"): a real JPEG or PNG, 4 MB at most, at least
// 600 x 400 px. Pure functions, no I/O.

export const MAX_ID_PHOTO_BYTES = 4 * 1024 * 1024;
export const MIN_ID_PHOTO_WIDTH = 600;
export const MIN_ID_PHOTO_HEIGHT = 400;

export type IdPhoto = { buffer: Buffer; mime: "image/jpeg" | "image/png"; ext: "jpg" | "png"; width: number; height: number };

/** Width and height of a PNG or JPEG from its header, or null when it is neither. */
export function imageSize(buf: Buffer): { mime: "image/jpeg" | "image/png"; width: number; height: number } | null {
  if (buf.length > 24 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && buf.subarray(12, 16).toString("ascii") === "IHDR") {
    return { mime: "image/png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i += 1; continue; }
      const marker = buf[i + 1]!;
      if (marker === 0xff) { i += 1; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      // Start Of Frame (not DHT 0xC4, JPG 0xC8, DAC 0xCC): height then width
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { mime: "image/jpeg", height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      if (len < 2) return null;
      i += 2 + len;
    }
  }
  return null;
}

/** A browser data URL (data:image/jpeg;base64,...) -> the checked photo, or the reason (in the customer's words) why it cannot be used. */
export function readIdPhoto(dataUrl: unknown, side: "front" | "back"): { ok: true; photo: IdPhoto } | { ok: false; message: string } {
  const which = side === "front" ? "front" : "back";
  const m = typeof dataUrl === "string" ? /^data:image\/(?:jpeg|jpg|png);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl) : null;
  if (!m) return { ok: false, message: `The ${which} photo must be a JPEG or PNG image.` };
  const buffer = Buffer.from(m[1]!.replace(/\s+/g, ""), "base64");
  if (buffer.length === 0) return { ok: false, message: `The ${which} photo is empty.` };
  if (buffer.length > MAX_ID_PHOTO_BYTES) return { ok: false, message: `The ${which} photo is too large (4 MB at most).` };
  const size = imageSize(buffer);
  if (!size) return { ok: false, message: `The ${which} photo must be a JPEG or PNG image.` };
  // 600 x 400 px at least, whichever way the phone was held
  if (Math.max(size.width, size.height) < MIN_ID_PHOTO_WIDTH || Math.min(size.width, size.height) < MIN_ID_PHOTO_HEIGHT) {
    return { ok: false, message: `The ${which} photo is too small (at least ${MIN_ID_PHOTO_WIDTH} x ${MIN_ID_PHOTO_HEIGHT} pixels). Take it again closer, with the whole document in the frame.` };
  }
  return { ok: true, photo: { buffer, mime: size.mime, ext: size.mime === "image/png" ? "png" : "jpg", width: size.width, height: size.height } };
}
