// Run: npm test
// The ID photos a customer sends to fix a card holder: only real JPEG / PNG, 4 MB at most, 600 x 400 px at least.
import test from "node:test";
import assert from "node:assert/strict";
import { MAX_ID_PHOTO_BYTES, imageSize, readIdPhoto } from "../src/idphoto.js";

export function png(width: number, height: number, extra = 0): Buffer {
  const b = Buffer.alloc(33 + extra);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write("IHDR", 12, "ascii"); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20);
  return b;
}
export function jpeg(width: number, height: number): Buffer {
  const b = Buffer.alloc(32);
  b[0] = 0xff; b[1] = 0xd8;
  b[2] = 0xff; b[3] = 0xe0; b.writeUInt16BE(6, 4); // an APP0 segment first, skipped by its length
  b[10] = 0xff; b[11] = 0xc0; b.writeUInt16BE(17, 12); b[14] = 8; b.writeUInt16BE(height, 15); b.writeUInt16BE(width, 17);
  return b;
}
const url = (b: Buffer, mime = "image/png") => `data:${mime};base64,${b.toString("base64")}`;

test("the size of a PNG and a JPEG is read from the header; anything else is not an image", () => {
  assert.deepEqual(imageSize(png(1200, 800)), { mime: "image/png", width: 1200, height: 800 });
  assert.deepEqual(imageSize(jpeg(1600, 1000)), { mime: "image/jpeg", width: 1600, height: 1000 });
  assert.equal(imageSize(Buffer.from("not an image at all, just text")), null);
  assert.equal(imageSize(Buffer.alloc(0)), null);
});

test("a good photo is accepted; a screenshot-sized, tiny, huge, empty or fake one is refused with a clear message", () => {
  const ok = readIdPhoto(url(jpeg(1600, 1000), "image/jpeg"), "front");
  assert.ok(ok.ok && ok.photo.ext === "jpg" && ok.photo.width === 1600);
  const okPng = readIdPhoto(url(png(900, 600)), "back");
  assert.ok(okPng.ok && okPng.photo.mime === "image/png");
  assert.ok(readIdPhoto(url(png(700, 1000)), "front").ok, "a phone held upright is fine");
  const tiny = readIdPhoto(url(png(300, 200)), "front");
  assert.ok(!tiny.ok && /too small.*600 x 400/.test(tiny.message));
  const huge = readIdPhoto(url(png(1200, 800, MAX_ID_PHOTO_BYTES)), "front");
  assert.ok(!huge.ok && /too large/.test(huge.message));
  assert.ok(!readIdPhoto("data:image/png;base64,", "front").ok);
  assert.ok(!readIdPhoto("data:image/gif;base64,AAAA", "front").ok, "only JPEG and PNG");
  assert.ok(!readIdPhoto(url(Buffer.from("<script>alert(1)</script>"), "image/png"), "front").ok, "a file that says image/png but is not one");
  assert.ok(!readIdPhoto(undefined, "back").ok);
  assert.match((readIdPhoto("nope", "back") as any).message, /back photo/);
});
