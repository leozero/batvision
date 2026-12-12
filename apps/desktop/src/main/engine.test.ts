import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "./config";
import { Engine } from "./engine";
import { PARTIAL, VIDEO } from "./library";
import type { PlanEntry } from "./planner";
import type { ServerClient } from "./server";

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

/** An engine over a temporary folder and a server that answers `file` for the video. */
function setup(
  file: (init?: RequestInit) => Response,
  { user = 1, before }: { user?: number; before?: (folder: string) => void } = {},
) {
  folder = mkdtempSync(join(tmpdir(), "bv-engine-"));
  before?.(folder);
  const calls = { plan: 0, file: 0, progress: 0 };
  const config = {
    folder,
    server: "https://media.example",
    paused: false,
    av1: null,
    pendingProgress: [{ kind: "movie", id: 7, position_ms: 1, played: false, at: 1 }] as unknown[],
    clearProgress() {
      config.pendingProgress = [];
    },
    removeProgress() {
      config.pendingProgress = [];
    },
  };
  const server = {
    ready: true,
    json: async (path: string) => {
      if (path === "/api/me") return { id: user };
      if (path === "/api/progress/batch") calls.progress++;
      if (path === "/api/downloads/plan") {
        calls.plan++;
        return { settings: {}, items: [movie] };
      }
      return undefined;
    },
    fetch: async (_url: string, init?: RequestInit) => {
      calls.file++;
      return file(init);
    },
  } as unknown as ServerClient;
  engine = new Engine(config as unknown as Config, server);
  return calls;
}

const settle = () => new Promise((r) => setTimeout(r, 100));

afterEach(() => {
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

describe("another account", () => {
  const owned = (owner: string) => (dir: string) => {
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
