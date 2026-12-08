import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  extOf,
  IMAGE_ID_RE,
  imageRefusal,
  MAX_IMAGES,
  MAX_IMAGES_TOTAL_BYTES,
  mediaTypeOfExt,
  sniffImage,
  type ImageMediaType,
  type ImageRef,
} from "../../shared/agent-images";

/**
 * Images sent to agents (#308), kept in AnviDeck's own folder: `<dir>/images/<agent>/<hash>.<ext>`.
 * The folder holds a `.gitignore` of `*`, written before any image is, so a screenshot (which can
 * show a secret) never goes into the store's commits; the transcript records only each image's
 * reference (shared/agent-images.ts ImageRef). Nothing outside AnviDeck's folder is read or written.
 */

const IGNORE_ALL = "# Images sent to agents (#308): may show secrets; never committed.\n*\n";
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export type CheckedImage = { ref: ImageRef; bytes: Uint8Array };

/**
 * Read a request's `images`: each must be base64 of a PNG, JPEG, GIF or WebP within the limits.
 * The format and size come from the bytes; a declared media type that differs is refused, so the
 * page and the agent never disagree on what was sent. Errors are plain words, naming the image.
 */
export function checkImages(raw: unknown): CheckedImage[] | { error: string } {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return { error: "images must be a list of { mediaType, data }" };
  if (raw.length > MAX_IMAGES) return { error: `${raw.length} images; a message may carry at most ${MAX_IMAGES}` };
  const out: CheckedImage[] = [];
  let total = 0;
  for (const [i, x] of raw.entries()) {
    const o = (x ?? {}) as Record<string, unknown>;
    const name = typeof o.name === "string" && o.name.trim() ? o.name.trim().slice(0, 120) : undefined;
    const label = name ?? `image ${i + 1}`;
    if (typeof o.data !== "string" || !o.data || o.data.length % 4 !== 0 || !B64_RE.test(o.data)) return { error: `${label} is not base64 data` };
    const bytes = new Uint8Array(Buffer.from(o.data, "base64"));
    const found = sniffImage(bytes);
    const why = imageRefusal(bytes.length, found, label);
    if (why) return { error: why };
    if (o.mediaType !== found!.mediaType) return { error: `${label} says it is ${String(o.mediaType)} but its bytes are ${found!.mediaType}` };
    total += bytes.length;
    if (total > MAX_IMAGES_TOTAL_BYTES) return { error: `the images together are over ${MAX_IMAGES_TOTAL_BYTES / 1_000_000} MB; send fewer at once` };
    const id = `${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}.${extOf(found!.mediaType)}`;
    out.push({ ref: { id, mediaType: found!.mediaType, bytes: bytes.length, width: found!.width, height: found!.height, ...(name ? { name } : {}) }, bytes });
  }
  return out;
}

/** The image blocks of a user message, as Claude Code takes them (before the message's text). */
export function imageBlocks(images: CheckedImage[]): { type: "image"; source: { type: "base64"; media_type: ImageMediaType; data: string } }[] {
  return images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.ref.mediaType, data: Buffer.from(i.bytes).toString("base64") } }));
}

export class ImageStore {
  readonly root: string;
  constructor(agentDir: string) {
    this.root = join(agentDir, "images");
  }

  private folder(agent: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(agent)) throw new Error(`bad agent id ${JSON.stringify(agent)}`);
    return join(this.root, agent);
  }

  /** `images/` exists and ignores everything in it before any image is written; throws if it cannot. */
  private ensureIgnored(): void {
    mkdirSync(this.root, { recursive: true });
    const f = join(this.root, ".gitignore");
    let now: string | null = null;
    try {
      now = readFileSync(f, "utf8");
    } catch {
      now = null;
    }
    if (now !== IGNORE_ALL) writeFileSync(f, IGNORE_ALL);
    if (readFileSync(f, "utf8") !== IGNORE_ALL) throw new Error(`${f} could not be written`);
  }

  /** Keep each image (once per agent and content); written whole or not at all. */
  save(agent: string, images: CheckedImage[]): void {
    if (!images.length) return;
    this.ensureIgnored();
    const dir = this.folder(agent);
    mkdirSync(dir, { recursive: true });
    for (const i of images) {
      const p = join(dir, i.ref.id);
      if (existsSync(p)) continue;
      const tmp = `${p}.${process.pid}.tmp`;
      writeFileSync(tmp, i.bytes);
      renameSync(tmp, p);
    }
  }

  /** An image this agent was sent, or null (unknown name, or not kept). */
  read(agent: string, id: string): { bytes: Uint8Array; mediaType: ImageMediaType } | null {
    if (!IMAGE_ID_RE.test(id)) return null;
    const mediaType = mediaTypeOfExt(id.split(".")[1]!);
    if (!mediaType) return null;
    try {
      return { bytes: new Uint8Array(readFileSync(join(this.folder(agent), id))), mediaType };
    } catch {
      return null;
    }
  }

  /** The images kept for this agent on this machine and the disk they use (#325). */
  usage(agent: string): { count: number; bytes: number; ids: string[] } {
    let names: string[];
    try {
      names = readdirSync(this.folder(agent));
    } catch {
      return { count: 0, bytes: 0, ids: [] };
    }
    const ids: string[] = [];
    let bytes = 0;
    for (const n of names) {
      if (!IMAGE_ID_RE.test(n)) continue;
      try {
        bytes += lstatSync(join(this.folder(agent), n)).size;
        ids.push(n);
      } catch {
        /* gone meanwhile */
      }
    }
    return { count: ids.length, bytes, ids };
  }

  /** The tombstone a clear leaves beside the agent's folder, so a reference reads as removed. */
  private tombstone(agent: string): string {
    return `${this.folder(agent)}.cleared`;
  }

  /**
   * Remove this agent's images (#325): its folder goes; a line in a small note beside it says
   * which, when and why, so the log can say an image was removed rather than that it could not be
   * read. The note is written before anything is removed.
   */
  clear(agent: string, reason: string): { count: number; bytes: number } {
    const was = this.usage(agent);
    const dir = this.folder(agent);
    if (!existsSync(dir)) return { count: 0, bytes: 0 };
    this.ensureIgnored();
    appendFileSync(this.tombstone(agent), `${JSON.stringify({ at: new Date().toISOString(), reason, ids: was.ids })}\n`);
    rmSync(dir, { recursive: true, force: true });
    return { count: was.count, bytes: was.bytes };
  }

  /** When and why this image of the agent's was cleared, or null if it never was. */
  cleared(agent: string, id: string): { at: string; reason: string } | null {
    let text: string;
    try {
      text = readFileSync(this.tombstone(agent), "utf8");
    } catch {
      return null;
    }
    let hit: { at: string; reason: string } | null = null;
    for (const line of text.split("\n")) {
      try {
        const o = JSON.parse(line) as { at?: unknown; reason?: unknown; ids?: unknown };
        if (typeof o.at === "string" && typeof o.reason === "string" && Array.isArray(o.ids) && o.ids.includes(id)) hit = { at: o.at, reason: o.reason };
      } catch {
        /* a blank or cut line */
      }
    }
    return hit;
  }
}
