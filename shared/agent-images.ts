/**
 * Images sent to an agent (#308): pasted, dropped or attached in the message box, the resume box or
 * the start form, and sent to Claude Code as image blocks of the user message, before its text.
 *
 * Limits, from Anthropic's vision docs (platform.claude.com/docs/en/build-with-claude/vision, read
 * 2026-12-07), for the Claude API that Claude Code uses on a claude.ai login:
 *  - formats: JPEG, PNG, GIF, WebP (only a GIF's first frame is read);
 *  - at most 10 MB per image, base64-encoded (7.5 MB of bytes); at most 8000 px a side;
 *  - a request holding more than 20 images (earlier turns' included) takes no image with a side
 *    over a stricter limit; 3000 px a side stays under it on every platform.
 * An agent's session keeps every image it was sent, so a long session passes 20. AnviDeck therefore
 * takes no image over 3000 px a side, and the window scales a larger one down to 2576 px on its
 * long side first: no current model reads more than that (the docs' high-resolution tier, Claude
 * 4.7 and later; older ones read 1568 px), so the scaling loses nothing the agent would see.
 *
 * The format and the size are read from the image's own bytes, never from what the page says it is.
 */

export type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** One image as the page sends it. */
export interface ImageUpload {
  mediaType: string;
  /** Base64, no `data:` prefix. */
  data: string;
  /** What it was called on your machine, shown on its thumbnail only (never sent to the agent). */
  name?: string;
}

/** An image the host kept: what the transcript records. The bytes are in AnviDeck's own folder. */
export interface ImageRef {
  /** Content hash + extension: names the file in AnviDeck's folder and the GET that serves it. */
  id: string;
  mediaType: ImageMediaType;
  bytes: number;
  width: number;
  height: number;
  name?: string;
}

export const MAX_IMAGES = 10;
/** 10 MB once base64-encoded, the API's per-image limit. */
export const MAX_IMAGE_BYTES = 7_500_000;
/** A message's images together. */
export const MAX_IMAGES_TOTAL_BYTES = 20_000_000;
/** Per side: under the API's stricter limit for requests with more than 20 images. */
export const MAX_IMAGE_SIDE = 3000;
/** What the window scales a larger image down to on its long side. */
export const SCALE_TO_SIDE = 2576;

export const IMAGE_ID_RE = /^[0-9a-f]{32}\.(png|jpg|gif|webp)$/;

const EXT: Record<ImageMediaType, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
export const extOf = (t: ImageMediaType): string => EXT[t];
export const mediaTypeOfExt = (ext: string): ImageMediaType | null =>
  (Object.entries(EXT).find(([, e]) => e === ext)?.[0] as ImageMediaType | undefined) ?? null;

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u24le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) >>> 0) + ((b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!);
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));

/** The image's format and size, read from its header; null when it is none of the four formats or its header is cut. */
export function sniffImage(b: Uint8Array): { mediaType: ImageMediaType; width: number; height: number } | null {
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 3) === "PNG" && ascii(b, 12, 4) === "IHDR") {
    return sized("image/png", u32be(b, 16), u32be(b, 20));
  }
  if (b.length >= 10 && (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a")) return sized("image/gif", u16le(b, 6), u16le(b, 8));
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    // Walk the JPEG's segments to its frame header (SOFn), which carries the size.
    let i = 2;
    while (i + 3 < b.length) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1]!;
      if (m === 0xff) { i++; continue; }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      if (m === 0xd9 || m === 0xda) return null; // end, or image data, before any frame header
      if (i + 9 > b.length) return null;
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return sized("image/jpeg", u16be(b, i + 7), u16be(b, i + 5));
      i += 2 + u16be(b, i + 2);
    }
    return null;
  }
  if (b.length >= 30 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") {
    const chunk = ascii(b, 12, 4);
    if (chunk === "VP8 " && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return sized("image/webp", u16le(b, 26) & 0x3fff, u16le(b, 28) & 0x3fff);
    if (chunk === "VP8L" && b[20] === 0x2f) {
      const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
      return sized("image/webp", (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (chunk === "VP8X") return sized("image/webp", u24le(b, 24) + 1, u24le(b, 27) + 1);
  }
  return null;
}

function sized(mediaType: ImageMediaType, width: number, height: number) {
  return width > 0 && height > 0 ? { mediaType, width, height } : null;
}

/** Bytes in words: kB below a megabyte, so a small image never reads "0.0 MB". */
const mb = (n: number) => (n < 1_000_000 ? `${Math.max(0.1, n / 1000).toFixed(1)} kB` : `${(n / 1_000_000).toFixed(1)} MB`);

/** Why AnviDeck would not send this image, in plain words; null when it can. */
export function imageRefusal(bytes: number, found: { width: number; height: number } | null, name?: string): string | null {
  const what = name ? `${name}` : "the image";
  if (!found) return `${what} is not a PNG, JPEG, GIF or WebP image Claude can read`;
  if (bytes > MAX_IMAGE_BYTES) return `${what} is ${mb(bytes)}; an image may be at most ${mb(MAX_IMAGE_BYTES)} (Claude takes 10 MB once it is encoded)`;
  if (found.width > MAX_IMAGE_SIDE || found.height > MAX_IMAGE_SIDE) {
    return `${what} is ${found.width}×${found.height} px; AnviDeck sends at most ${MAX_IMAGE_SIDE} px a side, so a session holding more than 20 images still takes it (no model reads more than ${SCALE_TO_SIDE} px anyway)`;
  }
  return null;
}

/** The long side scaled to SCALE_TO_SIDE, when it is over it. */
export function scaledSize(width: number, height: number): { width: number; height: number } | null {
  const long = Math.max(width, height);
  if (long <= SCALE_TO_SIDE) return null;
  const k = SCALE_TO_SIDE / long;
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

/** "png, 1200×800, 0.3 MB": an image's line on its thumbnail and in the log. */
export function imageLabel(r: { mediaType: string; width: number; height: number; bytes: number; name?: string }): string {
  return `${r.name ? `${r.name}: ` : ""}${r.mediaType.replace("image/", "")}, ${r.width}×${r.height}, ${mb(r.bytes)}`;
}
