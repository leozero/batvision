import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Library, moveDir, VIDEO } from "./library";

let root: string;
let a: string;
let b: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bv-library-"));
  a = join(root, "a");
  b = join(root, "b");
  mkdirSync(a);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const item = (id: number) => ({
  key: `movie-${id}`,
  kind: "movie",
  id,
  complete: true,
  variantId: 10,
  profile: "max",
  audioLanguage: null,
  sizeBytes: 8,
  subtitles: [],
  meta: {},
  positionMs: 0,
  played: false,
  positionAt: 0,
  downloadedAt: 1,
});

function video(dir: string, id: number, bytes = 8) {
  mkdirSync(join(dir, `movie-${id}`), { recursive: true });
  writeFileSync(join(dir, `movie-${id}`, VIDEO), new Uint8Array(bytes));
  writeFileSync(join(dir, `movie-${id}`, "poster.jpg"), "p");
}

function manifest(dir: string, ids: number[]) {
  writeFileSync(join(dir, "batvision.json"), JSON.stringify({ owner: "o", items: ids.map(item) }));
}

const keys = (library: Library) =>
  library
    .all()
    .map((i) => i.key)
    .sort();

describe("moving the downloads (D119)", () => {
  it("moves every item, then the manifest, and reports the bytes", async () => {
    video(a, 1);
    video(a, 2);
    manifest(a, [1, 2]);
    const library = new Library(a);
    const progress: [number, number][] = [];
    await library.moveTo(b, (done, total) => progress.push([done, total]));

    expect(library.folder).toBe(b);
    expect(keys(library)).toEqual(["movie-1", "movie-2"]);
    expect(existsSync(join(b, "movie-2", VIDEO))).toBe(true);
    expect(existsSync(join(b, "batvision.json"))).toBe(true);
    expect(existsSync(join(a, "movie-1"))).toBe(false);
    expect(existsSync(join(a, "batvision.json"))).toBe(false);
    expect(progress.at(-1)).toEqual([18, 18]);
  });

  it("copies to another disk under a temporary name, renamed once whole", async () => {
    video(a, 1, 100_000);
    const seen: number[] = [];
    await moveDir(join(a, "movie-1"), join(b, "movie-1"), (n) => seen.push(n), true);
    expect(readFileSync(join(b, "movie-1", VIDEO)).length).toBe(100_000);
    expect(existsSync(join(b, "movie-1.moving"))).toBe(false);
    expect(existsSync(join(a, "movie-1"))).toBe(false);
    expect(seen.at(-1)).toBe(100_001);
  });

  it("finds every item after an interrupted move, and finishes it", async () => {
    // Stopped halfway: movie-1 moved, movie-2 half copied, movie-3 copied but not
    // deleted yet. The manifest is still in the old folder.
    video(b, 1);
    video(a, 2);
    mkdirSync(join(b, "movie-2.moving"), { recursive: true });
    writeFileSync(join(b, "movie-2.moving", VIDEO), new Uint8Array(3));
    video(a, 3);
    video(b, 3);
    manifest(a, [1, 2, 3]);

    const library = new Library(a, [b]);
    // Nothing forgotten: movie-1 is found where it went.
    expect(keys(library)).toEqual(["movie-1", "movie-2", "movie-3"]);
    expect(library.dir("movie-1")).toBe(join(b, "movie-1"));
    expect(library.dir("movie-2")).toBe(join(a, "movie-2"));

    await library.moveTo(b, () => {});
    expect(keys(library)).toEqual(["movie-1", "movie-2", "movie-3"]);
    for (const id of [1, 2, 3]) expect(existsSync(join(b, `movie-${id}`, VIDEO))).toBe(true);
    expect(existsSync(join(b, "movie-2.moving"))).toBe(false);
    expect(existsSync(join(a, "movie-3"))).toBe(false);
    expect(existsSync(join(a, "batvision.json"))).toBe(false);
    expect(JSON.parse(readFileSync(join(b, "batvision.json"), "utf8")).items).toHaveLength(3);
  });

  it("finds the manifest in the new folder when the move stopped just after it", async () => {
    video(b, 1);
    manifest(b, [1]);
    const library = new Library(a, [b]);
    expect(keys(library)).toEqual(["movie-1"]);
    await library.moveTo(b, () => {});
    expect(keys(library)).toEqual(["movie-1"]);
    expect(library.present()).toBe(true);
  });

  it("keeps the library already in the new folder when the old one is gone (D113)", async () => {
    rmSync(a, { recursive: true });
    mkdirSync(b);
    video(b, 4);
    manifest(b, [4]);
    const library = new Library(a);
    await library.moveTo(b, () => {});
    expect(keys(library)).toEqual(["movie-4"]);
  });
});
