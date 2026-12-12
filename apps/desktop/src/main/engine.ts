import { EventEmitter } from "node:events";
import {
  createWriteStream,
  existsSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { DownloadsState, LocalItem, ProgressReport } from "@batvision/bridge";
import type { Config, PendingProgress } from "./config";
import { Library, PARTIAL, type StoredItem, type StoredMeta, VIDEO } from "./library";
import { type Decision, decide, itemKey, type PlanEntry } from "./planner";
import { HttpError, readBody, type ServerClient, Unreachable } from "./server";

const SYNC_EVERY_MS = 30 * 60_000;
/** While the server is encoding something for us. */
const SYNC_WAITING_MS = Number(process.env.BATVISION_SYNC_WAITING_MS) || 60_000;
const META_IMAGE_SIZE = { poster: "w342", backdrop: "w1280", still: "w500" } as const;
/** Free space a download leaves on the disk: the default folder is on the system disk. */
const DISK_RESERVE_BYTES = 2_000_000_000;
/**
 * A downloaded item the player opened or reported on within this window is not deleted
 * (D114). The player doesn't say when it closes, and a paused one sends nothing: the
 * window is long, and the deletion only waits for a later sync.
 */
const PLAYING_HOLD_MS = 3 * 3600_000;
/** How often a missing downloads folder is looked for again (D113). */
const FOLDER_CHECK_MS = 10_000;

/**
 * The server refused these records (4xx): sending them again can't succeed. Not 401
 * (signed out), 403, 408 or 429, which say nothing about the records (D115).
 */
function refused(e: unknown) {
  return (
    e instanceof HttpError &&
    e.status >= 400 &&
    e.status < 500 &&
    ![401, 403, 408, 429].includes(e.status)
  );
}

/** The disk can't hold the rest of the file and the reserve. */
export class NoSpace extends Error {
  constructor(needed: number) {
    super(`Not enough free disk space (${Math.ceil(needed / 1e9)} GB needed)`);
  }
}

/** Bytes free on the disk holding `dir`, or `null` when it can't be told. */
function freeBytes(dir: string): number | null {
  try {
    const stats = statfsSync(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

/** The first byte of a 206 answer (`Content-Range: bytes 100-199/200`). */
function rangeStart(response: Response): number | null {
  const match = /^bytes (\d+)-/.exec(response.headers.get("content-range") ?? "");
  return match ? Number(match[1]) : null;
}

interface DownloadPlan {
  settings: { quota_bytes?: number | null };
  items: PlanEntry[];
}

type Detail = {
  title?: string | null;
  year?: number | null;
  overview?: string | null;
  poster_path?: string | null;
  backdrop_path?: string | null;
  still_path?: string | null;
  series_id?: number;
  series_title?: string;
  series_poster_path?: string | null;
  series_backdrop_path?: string | null;
  season_number?: number;
  episode_number?: number;
  duration_ms?: number | null;
  runtime_minutes?: number | null;
  position_ms: number;
  played: boolean;
};

const now = () => Math.floor(Date.now() / 1000);

/**
 * Keeps the download folder in line with the server's expected set: uploads
 * offline progress, asks for the plan, deletes, requests, downloads one item at a
 * time (resuming partial files) and confirms.
 */
export class Engine extends EventEmitter {
  library: Library;
  private plan: PlanEntry[] = [];
  private decision: Decision | null = null;
  private quota: number | null = null;
  private online = true;
  private syncing = false;
  private syncAgain = false;
  private lastSyncAt: number | null = null;
  private lastError: string | null = null;
  private downloading: { key: string; received: number; total: number | null } | null = null;
  private failed = new Map<string, string>();
  /** Items whose file answered 404 and already had their fresh plan. */
  private gone = new Set<string>();
  private abort: AbortController | null = null;
  private loop: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private lastEmit = 0;
  /** The library was checked to belong to the signed-in account on this server. */
  private ownerChecked = false;
  /** Unix ms of the last sign the player uses a downloaded item, by key (D114). */
  private playing = new Map<string, number>();
  /** The downloads folder held a library and is gone (D113). */
  private missing = false;
  private folderTimer: NodeJS.Timeout | null = null;
  /** The downloads moving to another folder (D119). */
  private moving: Promise<void> | null = null;
  private moveProgress: { folder: string; doneBytes: number; totalBytes: number } | null = null;

  constructor(
    private config: Config,
    private server: ServerClient,
  ) {
    super();
    const move = config.move;
    this.library = new Library(config.folder, move ? [move.to, ...move.others] : []);
  }

  // ---- State for the interface ---------------------------------------------------------

  state(): DownloadsState {
    const records = this.library.records();
    const items: LocalItem[] = [];
    const seen = new Set<string>();
    for (const entry of this.plan) {
      const key = itemKey(entry.kind, entry.id);
      seen.add(key);
      items.push(this.view(key, entry, records.get(key)?.sizeBytes ?? 0));
    }
    // Downloaded items the last plan didn't mention (offline start, plan not fetched yet).
    for (const stored of this.library.all()) {
      if (!seen.has(stored.key)) items.push(this.view(stored.key, null, stored.sizeBytes));
    }
    return {
      online: this.online,
      syncing: this.syncing,
      paused: this.config.paused,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      folder: this.library.folder,
      folderMissing: this.missing,
      moving: this.moveProgress,
      usedBytes: [...records.values()].reduce((n, r) => n + r.sizeBytes, 0),
      quotaBytes: this.quota,
      items,
    };
  }

  private view(key: string, entry: PlanEntry | null, onDisk: number): LocalItem {
    const stored = this.library.get(key);
    const current = this.downloading?.key === key ? this.downloading : null;
    const status = stored?.complete
      ? "done"
      : current
        ? "downloading"
        : this.failed.has(key) || entry?.status === "failed"
          ? "failed"
          : "waiting";
    return {
      key,
      kind: entry?.kind ?? stored?.kind ?? "movie",
      id: entry?.id ?? stored?.id ?? 0,
      status,
      serverStatus: entry?.status ?? "downloaded",
      encodeProgress: entry?.progress ?? 0,
      receivedBytes: current ? current.received : onDisk,
      totalBytes: stored?.complete
        ? stored.sizeBytes
        : (current?.total ?? entry?.size_bytes ?? null),
      profile: entry?.profile ?? stored?.profile ?? "max",
      audioLanguage: entry?.audio_language ?? stored?.audioLanguage ?? null,
      watched: entry?.watched ?? stored?.played ?? false,
      overQuota: this.decision?.overQuota.has(key) ?? false,
      source: entry?.source ?? null,
      error: this.failed.get(key) ?? entry?.error ?? null,
      meta: stored ? this.publicMeta(stored) : this.metaFromPlan(entry),
    };
  }

  private metaFromPlan(entry: PlanEntry | null) {
    return {
      title: entry?.title ?? "",
      episodeTitle: entry?.episode_title ?? null,
      seriesId: entry?.series_id ?? null,
      seasonNumber: entry?.season_number ?? null,
      episodeNumber: entry?.episode_number ?? null,
      year: null,
      overview: null,
      poster: entry?.poster_path ? `/api/images/w342${entry.poster_path}` : null,
      backdrop: null,
      still: null,
      durationMs: entry?.duration_ms ?? null,
    };
  }

  /** Stored image names become same-origin URLs served from the item folder. */
  publicMeta(item: StoredItem) {
    const url = (name: string | null) => (name ? `/local/${item.key}/${name}` : null);
    return {
      ...item.meta,
      poster: url(item.meta.poster),
      backdrop: url(item.meta.backdrop),
      still: url(item.meta.still),
    };
  }

  private emitState(force = true) {
    const t = Date.now();
    if (!force && t - this.lastEmit < 500) return;
    this.lastEmit = t;
    this.emit("state", this.state());
  }

  // ---- Lifecycle -----------------------------------------------------------------------

  start() {
    // Interrupted by a crash or a quit: goes on from where it was, then syncs (D119).
    if (this.config.move) void this.runMove();
    else void this.sync();
  }

  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    const waiting = this.plan.some((e) => e.status === "queued" || e.status === "encoding");
    this.timer = setTimeout(() => void this.sync(), waiting ? SYNC_WAITING_MS : SYNC_EVERY_MS);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    if (this.folderTimer) clearInterval(this.folderTimer);
    this.folderTimer = null;
    // Pending progress is saved in the config: sent at the next start.
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.abort?.abort();
  }

  /** Signed out: nothing to sync until the next sign-in. */
  reset() {
    this.abort?.abort();
    this.ownerChecked = false;
    this.plan = [];
    this.decision = null;
    this.failed.clear();
    this.gone.clear();
    this.emitState();
  }

  setPaused(paused: boolean) {
    this.config.paused = paused;
    if (paused) this.abort?.abort();
    else this.kick();
    this.emitState();
  }

  /**
   * Drops an item (D74): the server forgets what asks for it first, so the next plan
   * doesn't bring it back; then the transfer stops and the files go.
   */
  async cancel(kind: "movie" | "episode", id: number) {
    await this.server.json("/api/downloads/cancel", { kind, id });
    // Its files may be on their way to the new folder: deleted once they're there.
    await this.moving;
    const key = itemKey(kind, id);
    if (this.downloading?.key === key) {
      this.abort?.abort();
      // The download loop stops and lets go of the partial file.
      await this.loop;
    }
    // Writing the manifest would make the folder again where the disk should be (D113).
    if (!this.folderAbsent()) this.library.remove(key);
    this.failed.delete(key);
    this.gone.delete(key);
    this.plan = this.plan.filter((e) => itemKey(e.kind, e.id) !== key);
    if (this.decision) this.decision = decide(this.plan, this.library.records(), this.quota);
    this.emitState();
    void this.sync();
  }

  /**
   * Moves the downloads to `folder` (D119); resolves once they're there. Syncs and
   * downloads wait for the move; the state shows how far it is.
   */
  async setFolder(folder: string) {
    if (this.moving) return this.moving;
    if (folder === this.library.folder && !this.config.move && !this.missing) return;
    this.abort?.abort();
    // The download in progress lets go of its file before the folder moves, and the
    // loop has ended by the time the sync starts a new one.
    await this.loop;
    if (this.moving) return this.moving;
    const pending = this.config.move;
    if (folder === this.library.folder && !pending) {
      // The same folder, chosen again while it's missing: start over there (D113).
      this.library.load();
      this.config.libraryFolder = this.library.present() ? folder : null;
      this.missing = false;
      this.emitState();
      void this.sync();
      return;
    }
    // Items an interrupted move left in its folder come along too.
    const others = pending
      ? [pending.to, ...pending.others].filter((f) => f !== folder && f !== this.library.folder)
      : [];
    this.config.move = { to: folder, others };
    this.library.elsewhere = [folder, ...others];
    return this.runMove();
  }

  /** The move in the config, from where it is. */
  private runMove(): Promise<void> {
    const move = this.config.move;
    if (!move) return Promise.resolve();
    this.moving = (async () => {
      this.moveProgress = { folder: move.to, doneBytes: 0, totalBytes: 0 };
      this.emitState();
      try {
        await this.library.moveTo(move.to, (doneBytes, totalBytes) => {
          this.moveProgress = { folder: move.to, doneBytes, totalBytes };
          this.emitState(false);
        });
        // The manifest is in the new folder: from now on the library is there.
        this.config.folder = move.to;
        this.config.move = null;
        // Chosen by hand: what's there now is the library, even nothing.
        this.config.libraryFolder = this.library.present() ? move.to : null;
        this.missing = false;
        this.lastError = null;
      } catch (e) {
        // Stays in the config: tried again at the next start, or by choosing a folder.
        console.error(`moving the downloads to ${move.to} failed:`, e);
        this.lastError = e instanceof Error ? e.message : String(e);
      } finally {
        this.moveProgress = null;
        this.moving = null;
        this.emitState();
      }
      if (!this.config.move) void this.sync();
    })();
    return this.moving;
  }

  /** The downloads folder can't be used right now (D113). */
  get folderMissing() {
    return this.missing;
  }

  /**
   * A folder that held a manifest and lost it is on a disk that isn't there (unplugged,
   * not mounted yet), not an empty library: syncing would download everything again,
   * onto the system disk when the folder was a mount point.
   */
  private folderAbsent() {
    return this.config.libraryFolder === this.library.folder && !this.library.present();
  }

  /** Whether the folder is missing; reads the library again when it changes. */
  private checkFolder(): boolean {
    const absent = this.folderAbsent();
    if (absent !== this.missing) {
      this.missing = absent;
      if (absent) {
        console.warn(`downloads folder missing: ${this.library.folder}`);
        this.abort?.abort();
        this.decision = null;
      }
      // Gone: forget what it held. Back: read what it holds.
      this.library.load();
      this.emitState();
    }
    if (absent && !this.folderTimer) {
      this.folderTimer = setInterval(() => {
        if (this.folderAbsent()) return;
        if (this.folderTimer) clearInterval(this.folderTimer);
        this.folderTimer = null;
        void this.sync();
      }, FOLDER_CHECK_MS);
    }
    return absent;
  }

  // ---- Sync ----------------------------------------------------------------------------

  async sync(): Promise<void> {
    // A sync asked from outside the download loop gives missing files another fresh plan.
    this.gone.clear();
    await this.refresh();
  }

  /** The sync itself; the download loop calls it directly so `gone` survives. */
  private async refresh(): Promise<void> {
    // Syncs when it's over (D119).
    if (!this.server.ready || this.moving || this.config.move) return;
    // Waits for the folder: comes back through its check (D113).
    if (this.checkFolder()) return;
    if (this.syncing) {
      this.syncAgain = true;
      return;
    }
    this.syncing = true;
    this.emitState();
    try {
      await this.checkOwner();
      // The manifest is here now: from then on, its absence means a missing disk (D113).
      if (this.config.libraryFolder !== this.library.folder)
        this.config.libraryFolder = this.library.folder;
      // Records the server fails on stay for the next sync; the downloads go on (D115).
      await this.flushProgress().catch((e) => {
        if (e instanceof Unreachable) throw e;
        console.warn("offline progress not sent:", e);
      });
      const av1 = this.config.av1;
      const plan = await this.server.json<DownloadPlan>(
        "/api/downloads/plan",
        av1 === null ? {} : { av1 },
      );
      this.online = true;
      // Each sync gives failed downloads another try: a dropped connection or a full
      // disk doesn't last, and nothing else would retry them before a restart.
      this.failed.clear();
      this.plan = plan.items;
      this.quota = plan.settings.quota_bytes ?? null;
      await this.apply();
      await this.refreshPositions();
      this.lastSyncAt = Date.now();
      this.lastError = null;
    } catch (e) {
      this.noteError(e);
    } finally {
      this.syncing = false;
      this.emitState();
      this.schedule();
      this.kick();
    }
    if (this.syncAgain) {
      this.syncAgain = false;
      await this.refresh();
    }
  }

  /**
   * The files and the offline progress belong to one account on one server. Signed in
   * as someone else (or elsewhere), keeping them would play another server's movie under
   * this one's id, and send the previous account's progress to this one.
   */
  private async checkOwner() {
    if (this.ownerChecked) return;
    const me = await this.server.json<{ id: number }>("/api/me");
    const owner = `${this.config.server}#${me.id}`;
    if (this.library.owner !== null && this.library.owner !== owner) {
      console.warn("downloads belong to another account or server: removed");
      this.abort?.abort();
      await this.loop;
      this.library.clear();
      this.config.clearProgress();
    }
    if (this.library.owner !== owner) this.library.setOwner(owner);
    this.ownerChecked = true;
  }

  private noteError(e: unknown) {
    if (e instanceof Unreachable) {
      this.online = false;
      this.lastError = null;
    } else {
      this.lastError = e instanceof Error ? e.message : String(e);
      console.error("sync failed:", e);
    }
  }

  private async apply() {
    const decision = decide(this.plan, this.library.records(), this.quota);
    this.decision = decision;
    for (const key of decision.remove) {
      // Being watched (D114): an episode marked watched in its end credits stays until
      // the player lets go of it, and goes at a later sync.
      if (this.inUse(key)) continue;
      if (this.downloading?.key === key) this.abort?.abort();
      this.library.remove(key);
    }
    for (const action of decision.actions) {
      try {
        if (action.type === "request") {
          await this.server.json("/api/downloads/request", { kind: action.kind, id: action.id });
        } else if (action.type === "confirm") {
          await this.server.json("/api/downloads/confirm", { variant_id: action.variantId });
        }
      } catch (e) {
        if (e instanceof Unreachable) throw e;
        // 409: no longer expected, or the file can't be read. The next plan says so.
        console.warn(`${action.type} ${action.key} failed:`, e);
      }
    }
    // Requests change statuses: show them now rather than at the next sync.
    if (decision.actions.some((a) => a.type === "request")) {
      const fresh = await this.server.json<DownloadPlan>("/api/downloads/plan", {});
      this.plan = fresh.items;
      this.decision = decide(this.plan, this.library.records(), this.quota);
    }
  }

  /** Watched elsewhere since: bring the server's positions to the local copies. */
  private async refreshPositions() {
    for (const item of this.library.all().filter((i) => i.complete)) {
      if (this.config.pendingProgress.some((p) => p.kind === item.kind && p.id === item.id))
        continue;
      try {
        const detail = await this.server.json<Detail>(`/api/${item.kind}s/${item.id}`);
        this.library.put({
          ...item,
          positionMs: detail.position_ms,
          played: detail.played,
          positionAt: now(),
        });
      } catch (e) {
        if (e instanceof Unreachable) throw e;
      }
    }
  }

  // ---- Downloads -----------------------------------------------------------------------

  /** Starts the download loop if it isn't running. */
  kick() {
    if (
      this.loop ||
      this.config.paused ||
      !this.server.ready ||
      this.missing ||
      this.moving ||
      this.config.move
    )
      return;
    this.loop = this.runLoop().finally(() => {
      this.loop = null;
    });
  }

  private async runLoop() {
    while (!this.config.paused && this.decision) {
      // Unplugged between two files: nothing is written where the disk was (D113).
      if (this.checkFolder()) return;
      const next = this.decision.actions.find(
        (a) =>
          a.type === "download" && !this.library.get(a.key)?.complete && !this.failed.has(a.key),
      );
      if (next?.type !== "download") return;
      try {
        await this.download(next.entry);
      } catch (e) {
        if (this.abort?.signal.aborted) return;
        if (e instanceof Unreachable) {
          this.online = false;
          this.emitState();
          return;
        }
        if (e instanceof HttpError && e.status === 404 && !this.gone.has(next.key)) {
          // Signed URL expired or variant gone: a fresh plan has new URLs. Once only:
          // a file that stays missing would otherwise loop plan and download without a pause.
          this.gone.add(next.key);
          void this.refresh();
          return;
        }
        this.failed.set(next.key, e instanceof Error ? e.message : String(e));
        console.error(`download ${next.key} failed:`, e);
      } finally {
        this.downloading = null;
        this.abort = null;
        this.emitState();
      }
    }
  }

  private async download(entry: PlanEntry) {
    const key = itemKey(entry.kind, entry.id);
    const dir = this.library.ensureDir(key);
    const partial = join(dir, PARTIAL);
    const total = entry.size_bytes ?? null;
    const stored: StoredItem = this.library.get(key) ?? {
      key,
      kind: entry.kind,
      id: entry.id,
      complete: false,
      variantId: entry.variant_id ?? null,
      contentId: entry.content_id ?? null,
      profile: entry.profile,
      audioLanguage: entry.audio_language ?? null,
      sizeBytes: total ?? 0,
      subtitles: [],
      meta: { ...this.metaFromPlan(entry), poster: null, backdrop: null, still: null },
      positionMs: 0,
      played: false,
      positionAt: 0,
      downloadedAt: null,
    };
    this.library.put(stored);

    this.abort = new AbortController();
    const signal = this.abort.signal;
    let offset = existsSync(partial) ? statSync(partial).size : 0;
    // Longer than the file it should become: not a beginning of it.
    if (total !== null && offset > total) {
      rmSync(partial, { force: true });
      offset = 0;
    }
    this.downloading = { key, received: offset, total };
    this.emitState();

    if (total !== null) {
      const needed = total - offset + DISK_RESERVE_BYTES;
      const free = freeBytes(dir);
      if (free !== null && free < needed) throw new NoSpace(needed);
    }

    if (total === null || offset < total) {
      const response = await this.server.fetch(
        entry.url as string,
        { headers: offset > 0 ? { range: `bytes=${offset}-` } : {}, signal },
        30_000,
      );
      if (response.status === 404) throw new HttpError(404, "file gone");
      if (!response.ok || !response.body) throw new HttpError(response.status, "download failed");
      // The server ignored the range: start over.
      if (offset > 0 && response.status !== 206) offset = 0;
      // A range that doesn't start where the partial file ends would leave a hole or a
      // repeat in the middle of the video: that partial file can't be trusted.
      if (response.status === 206 && rangeStart(response) !== offset) {
        await response.body.cancel().catch(() => {});
        rmSync(partial, { force: true });
        throw new Error("the server answered another byte range: starting over");
      }
      const out = createWriteStream(partial, { flags: offset > 0 ? "a" : "w" });
      const body = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream);
      let received = offset;
      body.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (this.downloading) this.downloading.received = received;
        this.emitState(false);
      });
      // Wi-Fi dropping mid-file is the server going away, not a failed item; what the
      // disk refuses (full, read-only) fails on `out` and stays a failure.
      const lost: { error?: Error } = {};
      body.once("error", (e) => {
        lost.error = e;
      });
      try {
        await pipeline(body, out, { signal });
      } catch (e) {
        if (!signal.aborted && lost.error && e === lost.error)
          throw new Unreachable(lost.error.message);
        throw e;
      }
    }

    // Subtitles are small: always downloaded whole.
    const subtitles: StoredItem["subtitles"] = [];
    for (const [i, sub] of entry.subtitles.entries()) {
      const response = await this.server.fetch(sub.url, { signal });
      if (!response.ok) throw new HttpError(response.status, "subtitle download failed");
      const file = `sub-${i}.vtt`;
      const bytes = await readBody(() => response.arrayBuffer(), signal);
      writeFileSync(join(dir, file), Buffer.from(bytes));
      subtitles.push({ file, language: sub.language ?? null, kind: sub.kind });
    }

    const meta = await this.fetchMeta(entry, dir, signal).catch((e) => {
      if (e instanceof Unreachable || signal.aborted) throw e;
      console.warn(`metadata for ${key}:`, e);
      return null;
    });

    // Only a file of the announced size becomes the video: a shorter one (a connection
    // that ended cleanly too early) resumes, a longer one starts over.
    const received = statSync(partial).size;
    if (total !== null && received !== total) {
      if (received > total) rmSync(partial, { force: true });
      throw new Error(`downloaded ${received} bytes of ${total}`);
    }
    renameSync(partial, join(dir, VIDEO));
    const size = statSync(join(dir, VIDEO)).size;
    this.library.put({
      ...stored,
      complete: true,
      sizeBytes: size,
      subtitles,
      meta: meta?.meta ?? stored.meta,
      positionMs: meta?.position ?? 0,
      played: meta?.played ?? false,
      positionAt: now(),
      downloadedAt: now(),
    });
    this.failed.delete(key);
    this.gone.delete(key);
    if (entry.variant_id) {
      await this.server
        .json("/api/downloads/confirm", { variant_id: entry.variant_id })
        .catch((e) => console.warn(`confirm ${key} failed (retried at next sync):`, e));
    }
  }

  private async fetchMeta(entry: PlanEntry, dir: string, signal: AbortSignal) {
    const d = await this.server.json<Detail>(`/api/${entry.kind}s/${entry.id}`);
    const image = async (path: string | null | undefined, size: string, name: string) => {
      if (!path) return null;
      try {
        const response = await this.server.fetch(`/api/images/${size}${path}`, { signal });
        if (!response.ok) return null;
        const file = `${name}${path.slice(path.lastIndexOf("."))}`;
        const bytes = await readBody(() => response.arrayBuffer(), signal);
        writeFileSync(join(dir, file), Buffer.from(bytes));
        return file;
      } catch (e) {
        if (e instanceof Unreachable || signal.aborted) throw e;
        return null;
      }
    };
    const episode = entry.kind === "episode";
    const meta: StoredMeta = {
      title: (episode ? d.series_title : d.title) ?? entry.title,
      episodeTitle: episode ? (d.title ?? null) : null,
      seriesId: d.series_id ?? null,
      seasonNumber: d.season_number ?? null,
      episodeNumber: d.episode_number ?? null,
      year: d.year ?? null,
      overview: d.overview ?? null,
      poster: await image(
        episode ? d.series_poster_path : d.poster_path,
        META_IMAGE_SIZE.poster,
        "poster",
      ),
      backdrop: await image(
        episode ? d.series_backdrop_path : d.backdrop_path,
        META_IMAGE_SIZE.backdrop,
        "backdrop",
      ),
      still: episode ? await image(d.still_path, META_IMAGE_SIZE.still, "still") : null,
      durationMs:
        entry.duration_ms ??
        d.duration_ms ??
        (d.runtime_minutes ? d.runtime_minutes * 60_000 : null),
    };
    return { meta, position: d.position_ms, played: d.played };
  }

  // ---- Offline playback ----------------------------------------------------------------

  localPlayback(kind: "movie" | "episode", id: number) {
    const item = this.library.get(itemKey(kind, id));
    if (!item?.complete) return null;
    this.playing.set(item.key, Date.now());
    return {
      url: `/local/${item.key}/${VIDEO}`,
      subtitles: item.subtitles.map((s) => ({
        url: `/local/${item.key}/${s.file}`,
        language: s.language,
        kind: s.kind,
      })),
      durationMs: item.meta.durationMs,
      positionMs: item.played ? 0 : item.positionMs,
      audioLanguage: item.audioLanguage,
      nextEpisodeId: this.nextLocalEpisode(item),
      meta: this.publicMeta(item),
    };
  }

  private nextLocalEpisode(item: StoredItem): number | null {
    const { seriesId, seasonNumber, episodeNumber } = item.meta;
    if (item.kind !== "episode" || seriesId === null) return null;
    // Specials (season 0) come after the regular seasons.
    const order = (s: number | null) => (s === 0 ? 1e6 : (s ?? 0));
    const rank = (i: StoredItem) => order(i.meta.seasonNumber) * 1e4 + (i.meta.episodeNumber ?? 0);
    const current = order(seasonNumber) * 1e4 + (episodeNumber ?? 0);
    const next = this.library
      .all()
      .filter((i) => i.complete && i.kind === "episode" && i.meta.seriesId === seriesId)
      .filter((i) => rank(i) > current)
      .sort((a, b) => rank(a) - rank(b))[0];
    return next?.id ?? null;
  }

  reportProgress(report: ProgressReport) {
    const key = itemKey(report.kind, report.id);
    const item = this.library.get(key);
    if (item) {
      if (item.complete) this.playing.set(key, Date.now());
      item.positionMs = report.positionMs;
      item.played = item.played || report.played;
      item.positionAt = now();
      this.library.put(item);
    }
    this.config.addProgress({
      kind: report.kind,
      id: report.id,
      position_ms: Math.round(report.positionMs),
      played: report.played,
      at: now(),
    });
    this.scheduleFlush();
  }

  /** The player used this item lately (D114). */
  private inUse(key: string) {
    const at = this.playing.get(key);
    if (at === undefined) return false;
    if (Date.now() - at < PLAYING_HOLD_MS) return true;
    this.playing.delete(key);
    return false;
  }

  private flushTimer: NodeJS.Timeout | null = null;

  private scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushProgress().catch((e) => this.noteError(e));
    }, 5_000);
  }

  /** Sends offline progress; kept for later when the server can't be reached. */
  async flushProgress() {
    const pending: readonly PendingProgress[] = this.config.pendingProgress;
    if (pending.length === 0 || !this.server.ready) return;
    const batch = pending.slice(0, 1000);
    try {
      await this.server.json("/api/progress/batch", batch);
      this.config.removeProgress(batch);
    } catch (e) {
      if (!refused(e)) throw e;
      // One record the server can't read (D115) refuses the whole batch, and would at
      // every sync: send them one by one and drop those refused on their own.
      for (const record of batch) {
        try {
          await this.server.json("/api/progress/batch", [record]);
        } catch (e) {
          if (!refused(e)) throw e;
          console.warn(`progress for ${record.kind} ${record.id} refused, dropped:`, e);
        }
        this.config.removeProgress([record]);
      }
    }
    this.online = true;
  }
}
