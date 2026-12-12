import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import type { LocalMeta } from "@batvision/bridge";
import { readJson, writeJson } from "./json-file";
import type { LocalRecord } from "./planner";

export const VIDEO = "video.mp4";
export const PARTIAL = "video.mp4.part";
const MANIFEST = "batvision.json";
const ITEM_DIR = /^(movie|episode)-\d+$/;
/** An item being copied into the new folder: renamed to its key once whole (D119). */
const MOVING_SUFFIX = ".moving";

/** Images are stored as file names next to the video; URLs are built when served. */
export type StoredMeta = Omit<LocalMeta, "poster" | "backdrop" | "still"> & {
  poster: string | null;
  backdrop: string | null;
  still: string | null;
};

export interface StoredItem {
  key: string;
  kind: "movie" | "episode";
  id: number;
  complete: boolean;
  variantId: number | null;
  /** The plan's `content_id` of the file this was downloaded from. */
  contentId?: string | null;
  profile: string;
  audioLanguage: string | null;
  /** Final size (complete) or expected size (partial). */
  sizeBytes: number;
  subtitles: { file: string; language: string | null; kind: string }[];
  meta: StoredMeta;
  positionMs: number;
  played: boolean;
  /** Unix seconds of the last local or server position update. */
  positionAt: number;
  downloadedAt: number | null;
}

/** What's downloaded, in `<folder>/batvision.json`, one sub-folder per item. */
export class Library {
  private items = new Map<string, StoredItem>();
  /** `<server origin>#<user id>` the files were downloaded for; `null` before the first
   * sign-in of a library made by an earlier version. */
  owner: string | null = null;
  /** The items came from a manifest (here, or where a move left it). */
  private known = false;

  /**
   * @param elsewhere Other folders that may hold some of the items: an interrupted move
   * (D119) left them there, and they're found there until the move is over.
   */
  constructor(
    public folder: string,
    public elsewhere: string[] = [],
  ) {
    this.load();
  }

  /** The manifest is there: the folder (and the disk holding it) is. */
  present() {
    return existsSync(join(this.folder, MANIFEST));
  }

  /** Reads the manifest again: the disk holding the folder is back. */
  load() {
    // The manifest goes last in a move, but an interrupted one may have left it in the new
    // folder only (D119).
    const manifest = [this.folder, ...this.elsewhere]
      .map((f) => join(f, MANIFEST))
      .find((path) => existsSync(path));
    this.known = manifest !== undefined;
    const data = readJson<{ owner?: string | null; items: StoredItem[] }>(
      manifest ?? join(this.folder, MANIFEST),
      { items: [] },
    );
    this.owner = data.owner ?? null;
    this.items = new Map(data.items.map((i) => [i.key, i]));
    // Forget items whose files were deleted by hand.
    for (const item of this.items.values()) {
      const file = join(this.dir(item.key), item.complete ? VIDEO : PARTIAL);
      if (!existsSync(file)) this.items.delete(item.key);
    }
  }

  save() {
    writeJson(join(this.folder, MANIFEST), { owner: this.owner, items: [...this.items.values()] });
  }

  setOwner(owner: string) {
    this.owner = owner;
    this.save();
  }

  /** Deletes every item: they belong to another account or server. */
  clear() {
    for (const key of this.items.keys()) rmSync(this.dir(key), { recursive: true, force: true });
    this.items.clear();
    this.save();
  }

  all() {
    return [...this.items.values()];
  }

  get(key: string) {
    return this.items.get(key);
  }

  put(item: StoredItem) {
    this.items.set(item.key, item);
    this.save();
  }

  /** Folder of an item; keys come from the server, so they're checked. While a move is
   * under way the item is wherever it is now: the old folder, or the new one (D119). */
  dir(key: string) {
    if (!ITEM_DIR.test(key)) throw new Error(`bad item key: ${key}`);
    const home = join(this.folder, key);
    if (!this.elsewhere.length || existsSync(home)) return home;
    for (const folder of this.elsewhere) {
      const there = join(folder, key);
      if (existsSync(there)) return there;
    }
    return home;
  }

  /** A file inside an item's folder, or `null` if the path escapes it. */
  file(key: string, name: string): string | null {
    const dir = this.dir(key);
    const path = resolve(dir, name);
    return path.startsWith(dir + sep) ? path : null;
  }

  ensureDir(key: string) {
    const dir = this.dir(key);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  remove(key: string) {
    this.items.delete(key);
    rmSync(this.dir(key), { recursive: true, force: true });
    this.save();
  }

  /** Bytes on disk for each item, as the planner wants them. */
  records(): Map<string, LocalRecord> {
    const out = new Map<string, LocalRecord>();
    for (const item of this.items.values()) {
      let size = item.sizeBytes;
      if (!item.complete) {
        try {
          size = statSync(join(this.dir(item.key), PARTIAL)).size;
        } catch {
          size = 0;
        }
      }
      out.set(item.key, {
        key: item.key,
        complete: item.complete,
        variantId: item.variantId,
        contentId: item.contentId ?? null,
        profile: item.profile,
        audioLanguage: item.audioLanguage,
        sizeBytes: size,
      });
    }
    return out;
  }

  usedBytes() {
    let total = 0;
    for (const record of this.records().values()) total += record.sizeBytes;
    return total;
  }

  /**
   * Moves every item, then the manifest, to `target` (D119). Each item is renamed when
   * the disk is the same, otherwise copied to `<key>.moving` and renamed once whole, then
   * deleted where it was: stopped at any point (a crash, a full disk), every item is whole
   * in one of the folders, the manifest still in the old one, and the move starts again
   * from there. The manifest goes last: the library is in the new folder only then.
   */
  async moveTo(target: string, onProgress: (doneBytes: number, totalBytes: number) => void) {
    await mkdir(target, { recursive: true });
    const sources = [this.folder, ...this.elsewhere].filter((f) => resolve(f) !== resolve(target));
    const moves: { from: string; name: string; bytes: number }[] = [];
    for (const source of sources) {
      // The folder may be gone (a disk that isn't there, D113): nothing to move from it.
      const names = await readdir(source).catch(() => [] as string[]);
      for (const name of names.filter((n) => ITEM_DIR.test(n)))
        moves.push({ from: join(source, name), name, bytes: await treeBytes(join(source, name)) });
    }
    const total = moves.reduce((n, m) => n + m.bytes, 0);
    let done = 0;
    onProgress(done, total);
    const moved = new Set<string>();
    for (const { from, name, bytes } of moves) {
      const start = done;
      // The same item in two folders (stopped between its copy and its deletion): one is enough.
      if (moved.has(name)) await rm(from, { recursive: true, force: true });
      else {
        await moveDir(from, join(target, name), (n) => onProgress(start + n, total));
        moved.add(name);
      }
      done = start + bytes;
      onProgress(done, total);
    }
    this.folder = target;
    this.elsewhere = [];
    // No manifest anywhere (a missing disk, D113): whatever the new folder holds is the library.
    if (this.known) this.save();
    else this.load();
    for (const source of sources) await rm(join(source, MANIFEST), { force: true });
  }
}

/** Total size of the files under `path`. */
async function treeBytes(path: string): Promise<number> {
  const info = await stat(path);
  if (!info.isDirectory()) return info.size;
  let n = 0;
  for (const name of await readdir(path)) n += await treeBytes(join(path, name));
  return n;
}

/** Copies a folder's files, reporting the bytes written so far. */
async function copyTree(from: string, to: string, onBytes: (n: number) => void, done = { n: 0 }) {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    if (entry.isDirectory()) {
      await copyTree(src, dst, onBytes, done);
      continue;
    }
    await pipeline(
      createReadStream(src),
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          done.n += chunk.length;
          onBytes(done.n);
          yield chunk;
        }
      },
      // On the disk before the folder gets its final name.
      createWriteStream(dst, { flush: true }),
    );
  }
}

/**
 * Moves one item folder to `to`, which ends up whole or not at all. `copy`: skip the
 * rename (tests: two folders of one temporary disk stand for two disks).
 */
export async function moveDir(
  from: string,
  to: string,
  onBytes: (n: number) => void,
  copy = false,
) {
  // Left by an earlier try: the item is still whole where it comes from.
  const part = to + MOVING_SUFFIX;
  await rm(part, { recursive: true, force: true });
  await rm(to, { recursive: true, force: true });
  if (!copy) {
    try {
      await rename(from, to);
      return;
    } catch {
      // Another disk, or a file held open (being played, on Windows): copied below.
    }
  }
  await copyTree(from, part, onBytes);
  await rename(part, to);
  try {
    await rm(from, { recursive: true, force: true });
  } catch (e) {
    // Being played on Windows: the copy is whole, the old files stay behind.
    console.warn(`left behind after the move: ${from}`, e);
  }
}
