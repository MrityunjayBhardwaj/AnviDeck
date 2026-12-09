/**
 * Images for an agent (#308): pasted, dropped or attached in a message, resume or start box, shown
 * as thumbnails before sending, and shown again in the agent's log.
 *
 * Each image is read from its bytes with the same check the server makes (shared/agent-images.ts):
 * a PNG, JPEG, GIF or WebP within the limits. One larger than SCALE_TO_SIDE on its long side is
 * scaled down to it first (no model reads more), and its thumbnail says so. Previews and the log's
 * thumbnails are `data:` URLs, which the desktop window's content policy allows; the log's are read
 * from AnviDeck's own copy (GET /api/agents/:id/images/:imageId), never from a path on your disk.
 */
import { imageLabel, imageRefusal, MAX_IMAGES, scaledSize, sniffImage, SCALE_TO_SIDE, type ImageRef, type ImageUpload } from "../../shared/agent-images";

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", ...kids: (Node | string | null | undefined | false)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  for (const k of kids) if (k !== null && k !== undefined && k !== false) e.append(k);
  return e;
}

const ACCEPT = "image/png,image/jpeg,image/gif,image/webp";

interface Held extends ImageUpload {
  url: string;
  width: number;
  height: number;
  bytes: number;
  scaledFrom?: string;
}

function toBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error("the window could not draw it"));
    img.src = url;
  });
}

function canvasBytes(c: HTMLCanvasElement, type: string, quality?: number): Promise<Uint8Array> {
  return new Promise((res, rej) =>
    c.toBlob((b) => (b ? b.arrayBuffer().then((a) => res(new Uint8Array(a)), rej) : rej(new Error("the window could not encode it"))), type, quality),
  );
}

/** Read one file into an image AnviDeck can send, scaled down when larger than any model reads; or why not. */
export async function readImageFile(file: Blob, name?: string): Promise<Held | { error: string }> {
  const label = name || "the image";
  let bytes: Uint8Array = new Uint8Array(await file.arrayBuffer());
  let found = sniffImage(bytes);
  if (!found) return { error: `${label} is not a PNG, JPEG, GIF or WebP image Claude can read` };
  let scaledFrom: string | undefined;
  const to = scaledSize(found.width, found.height);
  if (to) {
    try {
      const from = found;
      const img = await loadImage(`data:${from.mediaType};base64,${toBase64(bytes)}`);
      const c = document.createElement("canvas");
      c.width = to.width;
      c.height = to.height;
      c.getContext("2d")!.drawImage(img, 0, 0, to.width, to.height);
      // A photo stays a JPEG; anything else becomes a PNG (a GIF keeps only its first frame, which is all Claude reads).
      const type = from.mediaType === "image/jpeg" ? "image/jpeg" : "image/png";
      bytes = await canvasBytes(c, type, 0.92);
      scaledFrom = `${from.width}×${from.height}`;
      found = sniffImage(bytes);
      if (!found) return { error: `${label} could not be scaled down to send` };
    } catch (e) {
      const f = sniffImage(bytes)!;
      return { error: `${label} is ${f.width}×${f.height} px and could not be scaled down to ${SCALE_TO_SIDE} px: ${(e as Error).message}` };
    }
  }
  const why = imageRefusal(bytes.length, found, label);
  if (why) return { error: why };
  const data = toBase64(bytes);
  return { mediaType: found.mediaType, data, ...(name ? { name } : {}), url: `data:${found.mediaType};base64,${data}`, width: found.width, height: found.height, bytes: bytes.length, ...(scaledFrom ? { scaledFrom } : {}) };
}

export interface ImageTray {
  /** The thumbnails, the Attach button and what was refused; put it under the box. */
  element: HTMLElement;
  /** What a request sends: `{ images }`, or nothing when none are held. */
  body(): { images?: ImageUpload[] };
  count(): number;
  /** Still reading or scaling a file: wait before sending. */
  busy(): boolean;
  clear(): void;
}

/**
 * A tray of images for `box`: a paste into `input`, a drop on `box`, or Attach adds one. `changed`
 * runs whenever the tray changes (to enable Send with images and no text, for instance).
 */
export function createImageTray(box: HTMLElement, input: HTMLTextAreaElement | HTMLInputElement, changed: () => void = () => {}): ImageTray {
  const held: Held[] = [];
  let reading = 0;
  const thumbs = h("div", "aw-imgs");
  const note = h("div", "aw-note aw-img-note");
  const file = h("input");
  file.type = "file";
  file.accept = ACCEPT;
  file.multiple = true;
  file.hidden = true;
  const attach = h("button", "aw-btn sm", "Attach image");
  attach.type = "button";
  attach.dataset.act = "attach-image";
  attach.title = `PNG, JPEG, GIF or WebP; you can also paste or drop one. At most ${MAX_IMAGES} a message.`;
  attach.onclick = () => file.click();
  const element = h("div", "aw-img-tray", thumbs, h("div", "", attach, " ", note), file);
  element.dataset.imageTray = "";

  const draw = () => {
    thumbs.replaceChildren(
      ...held.map((im, i) => {
        const img = h("img");
        img.src = im.url;
        img.alt = im.name ?? "image";
        const x = h("button", "aw-img-x", "×");
        x.type = "button";
        x.title = "Remove this image";
        x.onclick = () => {
          held.splice(i, 1);
          draw();
        };
        const t = h("div", "aw-img", h("span", "aw-img-pic", img, x), h("div", "aw-note", imageLabel(im), im.scaledFrom ? ` (scaled from ${im.scaledFrom}: no model reads more than ${SCALE_TO_SIDE} px)` : ""));
        t.dataset.image = String(i);
        return t;
      }),
    );
    changed();
  };

  const add = async (files: File[]) => {
    const errs: string[] = [];
    for (const f of files) {
      if (held.length + reading >= MAX_IMAGES) {
        errs.push(`${f.name || "an image"} was left out: at most ${MAX_IMAGES} images a message`);
        continue;
      }
      reading++;
      changed();
      try {
        const r = await readImageFile(f, f.name && f.name !== "image.png" ? f.name : undefined);
        if ("error" in r) errs.push(r.error);
        else held.push(r);
      } finally {
        reading--;
      }
    }
    note.className = errs.length ? "aw-err aw-img-note" : "aw-note aw-img-note";
    note.textContent = errs.join(". ");
    draw();
  };

  file.onchange = () => {
    void add([...(file.files ?? [])]);
    file.value = "";
  };
  input.addEventListener("paste", (e) => {
    const ev = e as ClipboardEvent;
    const files = [...(ev.clipboardData?.items ?? [])].filter((i) => i.kind === "file" && i.type.startsWith("image/")).map((i) => i.getAsFile()).filter((f): f is File => !!f);
    if (!files.length) return;
    ev.preventDefault();
    void add(files);
  });
  box.addEventListener("dragover", (ev) => {
    if ([...(ev.dataTransfer?.items ?? [])].some((i) => i.kind === "file")) ev.preventDefault();
  });
  box.addEventListener("drop", (ev) => {
    const files = [...(ev.dataTransfer?.files ?? [])];
    if (!files.length) return;
    ev.preventDefault();
    void add(files);
  });

  return {
    element,
    body: () => (held.length ? { images: held.map(({ mediaType, data, name }) => ({ mediaType, data, ...(name ? { name } : {}) })) } : {}),
    count: () => held.length,
    busy: () => reading > 0,
    clear: () => {
      held.length = 0;
      note.textContent = "";
      draw();
    },
  };
}

/** The log's copies, by agent and image: read once per page, kept as data: URLs. */
const shown = new Map<string, Promise<string>>();

/** An image AnviDeck removed on purpose (#325): the log says so, not that it could not be read. */
class ImageRemoved extends Error {}

/**
 * After an agent's images are cleared (#325): drop the page's copies and ask again for each
 * thumbnail on the page, so the log says "removed" at once rather than after a reload.
 */
export function forgetImages(agent: string): void {
  for (const k of [...shown.keys()]) if (k.startsWith(`${agent}/`)) shown.delete(k);
  for (const t of document.querySelectorAll<HTMLElement>(".aw-img[data-thumb-of]")) {
    const f = thumbs.get(t);
    if (f && t.dataset.thumbOf === agent) f();
  }
}

/** Each thumbnail on the page and how to load it again. */
const thumbs = new WeakMap<HTMLElement, () => void>();

function imageUrl(agent: string, id: string): Promise<string> {
  const key = `${agent}/${id}`;
  let p = shown.get(key);
  if (!p) {
    p = fetch(`/api/agents/${encodeURIComponent(agent)}/images/${encodeURIComponent(id)}`).then(async (r) => {
      if (r.status === 410) {
        const b = (await r.json().catch(() => ({}))) as { removed?: { at?: string; reason?: string } };
        throw new ImageRemoved(b.removed?.reason ? `${b.removed.reason}${b.removed.at ? `, ${b.removed.at.slice(0, 16).replace("T", " ")} UTC` : ""}` : "cleared");
      }
      if (!r.ok) throw new Error(`status ${r.status}`);
      const type = r.headers.get("content-type") ?? "image/png";
      return `data:${type};base64,${toBase64(new Uint8Array(await r.arrayBuffer()))}`;
    });
    p.catch(() => shown.delete(key));
    shown.set(key, p);
  }
  return p;
}

/** The images sent with a message, as thumbnails in the agent's log; one that can't be read says so. */
export function imageThumbs(agent: string, refs: ImageRef[]): HTMLElement {
  const box = h("div", "aw-imgs");
  for (const r of refs) {
    const img = h("img");
    img.alt = r.name ?? "image";
    const cap = h("div", "aw-note", imageLabel(r));
    const t = h("div", "aw-img", img, cap);
    t.dataset.imageId = r.id;
    t.dataset.thumbOf = agent;
    const load = () => imageUrl(agent, r.id).then(
      (u) => (img.src = u),
      (e: Error) => {
        img.remove();
        if (e instanceof ImageRemoved) {
          cap.className = "aw-note";
          t.dataset.removed = "1";
          cap.textContent = `${imageLabel(r)}: removed (${e.message})`;
          return;
        }
        cap.className = "aw-err";
        cap.textContent = `${imageLabel(r)}: AnviDeck's copy could not be read (${e.message})`;
      },
    );
    thumbs.set(t, load);
    void load();
    box.append(t);
  }
  return box;
}
