import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config, PendingProgress } from "./config";
import { Engine } from "./engine";
import { PARTIAL, VIDEO } from "./library";
import type { PlanEntry } from "./planner";
import { HttpError, type ServerClient, Unreachable } from "./server";

vi.mock("electron", () => ({ net: {} }));

const movie: PlanEntry = {
  kind: "movie",
  id: 1,
  profile: "max",
  watched: false,
  status: "ready",
  variant_id: 10,
  progress: 1,
  size_bytes: 8,
  url: "/api/downloads/file/t1",
  subtitles: [],
  title: "Movie",
};

let folder: string;
let engine: Engine;
let config: {
  pendingProgress: PendingProgress[];
  libraryFolder: string | null;
};

const record = (id: number): PendingProgress => ({
  kind: "movie",
  id,
  position_ms: 1,
  played: false,
  at: 1,
});

/** An engine over a temporary folder and a server that answers `file` for the video. */
function setup(
  file: (init?: RequestInit) => Response,
  {
    user = 1,
    before,
    plan = [movie],
    pending = [record(7)],
    progress,
    knownFolder = false,
    move,
  }: {
    user?: number;
    before?: (folder: string) => void;
    plan?: PlanEntry[];
    pending?: PendingProgress[];
    /** Answers `/api/progress/batch`; throws to refuse. */
    progress?: (batch: PendingProgress[]) => void;
    /** A manifest was seen in the folder before (D113). */
    knownFolder?: boolean;
    /** A move interrupted before the start (D119). */
    move?: (folder: string) => { to: string; others: string[] };
  } = {},
) {
  folder = mkdtempSync(join(tmpdir(), "bv-engine-"));
  before?.(folder);
  const calls = { plan: 0, file: 0, progress: 0 };
  const cfg = {
    folder,
    server: "https://media.example",
    paused: false,
    av1: null,
    libraryFolder: knownFolder ? folder : null,
    move: move?.(folder) ?? null,
    pendingProgress: pending,
    addProgress(p: PendingProgress) {
      cfg.pendingProgress = [...cfg.pendingProgress, p];
    },
    clearProgress() {
      cfg.pendingProgress = [];
    },
    removeProgress(sent: readonly PendingProgress[]) {
      cfg.pendingProgress = cfg.pendingProgress.filter((p) => !sent.includes(p));
    },
  };
  config = cfg;
  const server = {
    ready: true,
    json: async (path: string, body?: unknown) => {
      if (path === "/api/me") return { id: user };
      if (path === "/api/progress/batch") {
        calls.progress++;
        progress?.(body as PendingProgress[]);
      }
      if (path === "/api/downloads/plan") {
        calls.plan++;
        return { settings: {}, items: plan };
      }
      return undefined;
    },
    fetch: async (_url: string, init?: RequestInit) => {
      calls.file++;
      return file(init);
    },
  } as unknown as ServerClient;
  engine = new Engine(cfg as unknown as Config, server);
  return calls;
}

const settle = () => new Promise((r) => setTimeout(r, 100));

afterEach(() => {
  vi.restoreAllMocks();
  engine.stop();
  rmSync(folder, { recursive: true, force: true });
});

describe("a file that answers 404", () => {
  it("gets one fresh plan, then fails until the next sync", async () => {
    const calls = setup(() => new Response("gone", { status: 404 }));
    await engine.sync();
    await settle();
    expect(calls).toMatchObject({ plan: 2, file: 2 });
    expect(engine.state().items[0]).toMatchObject({ status: "failed", error: "file gone" });

    // The next sync tries again, with one fresh plan again.
    await engine.sync();
    await settle();
    expect(calls).toMatchObject({ plan: 4, file: 4 });
    expect(engine.state().items[0]?.status).toBe("failed");
  });
});

describe("a connection lost in the middle of a file", () => {
  it("is the server going away, not a failed item", async () => {
    const calls = setup(() => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) return controller.error(new TypeError("network error"));
          sent = true;
          controller.enqueue(new Uint8Array(4));
        },
      });
      return new Response(body, { status: 200 });
    });
    await engine.sync();
    await settle();
    expect(calls.file).toBe(1);
    const state = engine.state();
    expect(state.online).toBe(false);
    expect(state.items[0]).toMatchObject({ status: "waiting", error: null });
    // What arrived stays, for the resume.
    expect(existsSync(join(folder, "movie-1", PARTIAL))).toBe(true);
  });
});

describe("checking what arrived", () => {
  it("keeps a file shorter than announced as a partial file, for the resume", async () => {
    setup(() => new Response(new Uint8Array(5), { status: 200 }));
    await engine.sync();
    await settle();
    expect(engine.state().items[0]).toMatchObject({ status: "failed" });
    expect(existsSync(join(folder, "movie-1", VIDEO))).toBe(false);
    expect(readFileSync(join(folder, "movie-1", PARTIAL)).length).toBe(5);
  });

  it("starts over when the server answers another byte range", async () => {
    setup(
      () =>
        new Response(new Uint8Array(4), {
          status: 206,
          headers: { "content-range": "bytes 0-3/8" },
        }),
      {
        before: (dir) => {
          // A partial file from an earlier run: 4 bytes, so a range from byte 4 is due.
          mkdirSync(join(dir, "movie-1"));
          writeFileSync(join(dir, "movie-1", PARTIAL), new Uint8Array(4));
          writeFileSync(
            join(dir, "batvision.json"),
            JSON.stringify({
              owner: "https://media.example#1",
              items: [
                {
                  key: "movie-1",
                  kind: "movie",
                  id: 1,
                  complete: false,
                  variantId: 10,
                  contentId: null,
                  profile: "max",
                  audioLanguage: null,
                  sizeBytes: 8,
                  subtitles: [],
                  meta: {},
                  positionMs: 0,
                  played: false,
                  positionAt: 0,
                  downloadedAt: null,
                },
              ],
            }),
          );
        },
      },
    );
    await engine.sync();
    await settle();
    expect(engine.state().items[0]).toMatchObject({ status: "failed" });
    expect(existsSync(join(folder, "movie-1", PARTIAL))).toBe(false);
  });

  it("makes the video of a file of the announced size", async () => {
    setup(() => new Response(new Uint8Array(8), { status: 200 }));
    await engine.sync();
    await settle();
    expect(existsSync(join(folder, "movie-1", VIDEO))).toBe(true);
  });
});

/** A complete `movie-1` downloaded for `owner`. */
const owned =
  (owner = "https://media.example#1") =>
  (dir: string) => {
    mkdirSync(join(dir, "movie-1"));
    writeFileSync(join(dir, "movie-1", VIDEO), new Uint8Array(8));
    writeFileSync(
      join(dir, "batvision.json"),
      JSON.stringify({
        owner,
        items: [
          {
            key: "movie-1",
            kind: "movie",
            id: 1,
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
          },
        ],
      }),
    );
  };

describe("another account", () => {
  it("removes the files and progress of the previous one", async () => {
    const calls = setup(() => new Response(new Uint8Array(8), { status: 200 }), {
      user: 2,
      before: owned("https://media.example#1"),
    });
    await engine.sync();
    await settle();
    expect(calls.progress).toBe(0);
    expect(engine.library.owner).toBe("https://media.example#2");
    // Downloaded again, for this account.
    expect(calls.file).toBe(1);
  });

  it("keeps them for the same one", async () => {
    const calls = setup(() => new Response(new Uint8Array(8), { status: 200 }), {
      before: owned("https://media.example#1"),
    });
    await engine.sync();
    await settle();
    expect(calls.progress).toBe(1);
    expect(calls.file).toBe(0);
  });
});

describe("a downloads folder on a disk that isn't there (D113)", () => {
  const ok = () => new Response(new Uint8Array(8), { status: 200 });

  it("remembers the folder once its manifest is written", async () => {
    setup(ok);
    await engine.sync();
    expect(config.libraryFolder).toBe(folder);
  });

  it("waits instead of downloading everything again, then goes on when it's back", async () => {
    // The mount point is there, empty: the disk isn't mounted.
    const calls = setup(ok, { knownFolder: true });
    await engine.sync();
    await settle();
    expect(calls).toMatchObject({ plan: 0, file: 0, progress: 0 });
    expect(engine.state().folderMissing).toBe(true);
    // Nothing written where the disk should be.
    expect(existsSync(join(folder, "batvision.json"))).toBe(false);
    expect(existsSync(join(folder, "movie-1"))).toBe(false);

    owned()(folder);
    await engine.sync();
    await settle();
    expect(engine.state().folderMissing).toBe(false);
    expect(calls).toMatchObject({ plan: 1, file: 0 });
    expect(engine.state().items[0]).toMatchObject({ key: "movie-1", status: "done" });
  });

  it("starts over in the same folder when it's chosen again", async () => {
    const calls = setup(ok, { knownFolder: true });
    await engine.sync();
    expect(engine.state().folderMissing).toBe(true);
    await engine.setFolder(folder);
    // The sync it starts goes on by itself, longer than a moment on a busy machine.
    await vi.waitFor(() => expect(engine.state().items[0]?.status).toBe("done"), 5000);
    expect(engine.state().folderMissing).toBe(false);
    expect(calls.file).toBe(1);
    expect(existsSync(join(folder, "movie-1", VIDEO))).toBe(true);
  });
});

describe("moving the downloads (D119)", () => {
  const ok = () => new Response(new Uint8Array(8), { status: 200 });

  it("moves them, then syncs in the new folder", async () => {
    const calls = setup(ok, { before: owned() });
    const target = `${folder}-moved`;
    try {
      await engine.setFolder(target);
      expect(engine.library.folder).toBe(target);
      expect(engine.state().moving).toBeNull();
      expect(existsSync(join(target, "movie-1", VIDEO))).toBe(true);
      expect(existsSync(join(folder, "batvision.json"))).toBe(false);
      await settle();
      expect(calls).toMatchObject({ plan: 1, file: 0 });
      expect(engine.state().items[0]).toMatchObject({ key: "movie-1", status: "done" });
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("goes on with an interrupted move at start, and syncs only after", async () => {
    const calls = setup(ok, {
      before: (dir) => {
        owned()(dir);
        // movie-1 already went before the app quit.
        mkdirSync(join(`${dir}-moved`, "movie-1"), { recursive: true });
        writeFileSync(join(`${dir}-moved`, "movie-1", VIDEO), new Uint8Array(8));
        rmSync(join(dir, "movie-1"), { recursive: true });
      },
      move: (dir) => ({ to: `${dir}-moved`, others: [] }),
    });
    try {
      expect(engine.state().items.map((i) => i.key)).toEqual(["movie-1"]);
      engine.start();
      await settle();
      expect(engine.library.folder).toBe(`${folder}-moved`);
      expect((config as unknown as { move: unknown }).move).toBeNull();
      expect(calls).toMatchObject({ plan: 1, file: 0 });
      expect(engine.state().items[0]).toMatchObject({ key: "movie-1", status: "done" });
    } finally {
      rmSync(`${folder}-moved`, { recursive: true, force: true });
    }
  });
});

describe("an item being played (D114)", () => {
  const ok = () => new Response(new Uint8Array(8), { status: 200 });

  it("is deleted when the server no longer expects it", async () => {
    setup(ok, { plan: [], before: owned() });
    await engine.sync();
    expect(existsSync(join(folder, "movie-1"))).toBe(false);
  });

  it("stays while the player uses it, and goes at a sync after", async () => {
    setup(ok, { plan: [], before: owned() });
    expect(engine.localPlayback("movie", 1)).not.toBeNull();
    await engine.sync();
    expect(existsSync(join(folder, "movie-1", VIDEO))).toBe(true);

    // Progress keeps it too.
    const start = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(start + 2 * 3600_000);
    engine.reportProgress({ kind: "movie", id: 1, positionMs: 1000, played: true });
    vi.spyOn(Date, "now").mockReturnValue(start + 4 * 3600_000);
    await engine.sync();
    expect(existsSync(join(folder, "movie-1", VIDEO))).toBe(true);

    vi.spyOn(Date, "now").mockReturnValue(start + 6 * 3600_000);
    await engine.sync();
    expect(existsSync(join(folder, "movie-1"))).toBe(false);
  });
});

describe("offline progress the server refuses (D115)", () => {
  const ok = () => new Response(new Uint8Array(8), { status: 200 });

  it("drops the record refused, sends the others, and the sync goes on", async () => {
    const sent: number[] = [];
    const calls = setup(ok, {
      pending: [record(666), record(7)],
      progress: (batch) => {
        if (batch.some((r) => r.id === 666)) throw new HttpError(422, "bad record");
        sent.push(...batch.map((r) => r.id));
      },
    });
    await engine.sync();
    expect(config.pendingProgress).toEqual([]);
    expect(sent).toEqual([7]);
    expect(calls.plan).toBe(1);
  });

  it("keeps every record when the server can't be reached", async () => {
    const calls = setup(ok, {
      pending: [record(666), record(7)],
      progress: () => {
        throw new Unreachable("down");
      },
    });
    await engine.sync();
    expect(config.pendingProgress).toHaveLength(2);
    expect(calls.progress).toBe(1);
  });

  it("keeps them on a server error, without holding the downloads", async () => {
    const calls = setup(ok, {
      pending: [record(7)],
      progress: () => {
        throw new HttpError(500, "boom");
      },
    });
    await engine.sync();
    expect(config.pendingProgress).toHaveLength(1);
    expect(calls.plan).toBe(1);
  });
});
