import type { Schemas } from "@batvision/api-client";
import type { ItemKind, LocalItem, LocalMeta, LocalPlayback } from "@batvision/bridge";
import { type EventSubscription, NativeModule, requireNativeModule } from "expo";

/** Why an item waits on this phone (D68, D69). */
export type Wait = "offline" | "wifi" | "charging" | "mobile_cap";

/** What this device can keep: books too, unlike the desktop app (D132). */
export type KeptKind = ItemKind | "book";

export type SyncItem = Omit<LocalItem, "kind" | "meta"> & {
  kind: KeptKind;
  wait: Wait | null;
  /** For a book: `episodeTitle` is a comic's own title or an ebook's author, `number` its volume. */
  meta: LocalMeta & { number: number | null };
};

/** A book kept on this device: what the server said of it, its files, and the position. */
export interface LocalBook {
  /** The server's `OfflineBook`, as JSON. */
  book: string;
  /** `file://` address of the folder its files are in. */
  folder: string;
  section: number;
  sectionProgress: number;
  read: boolean;
  rightToLeft: boolean;
}

/** The Kotlin engine's state (D63). Image and video URLs are `file://` once downloaded. */
export interface SyncState {
  signedIn: boolean;
  online: boolean;
  syncing: boolean;
  paused: boolean;
  lastSyncAt: number | null;
  lastError: string | null;
  storage: "internal" | "sd";
  sdAvailable: boolean;
  /** The downloads are moving between the phone and the SD card (Android, D119). */
  moving: { doneBytes: number; totalBytes: number } | null;
  usedBytes: number;
  quotaBytes: number | null;
  mobileBytesThisMonth: number;
  mobileCapBytes: number | null;
  items: SyncItem[];
}

/** An output the video's sound can go to (Android, D126), known by its kind and name. */
export interface AudioOutput {
  id: string;
  kind: "speaker" | "wired" | "bluetooth" | "usb" | "hdmi" | "dock";
  name: string;
}

export interface AudioOutputs {
  outputs: AudioOutput[];
  /** The chosen output's id, connected or not; null: the system's choice. */
  choice: string | null;
}

type Events = { onState(state: SyncState): void; onAudioOutputs(outputs: AudioOutputs): void };

declare class BatvisionSyncModule extends NativeModule<Events> {
  getSession(): { server: string | null; token: string | null; deviceId: number | null };
  setServer(server: string | null): void;
  signIn(token: string, deviceId: number): void;
  signOut(): void;
  getState(): SyncState;
  syncNow(): void;
  setPaused(paused: boolean): void;
  /** Drops an item, downloaded or not (D74). Rejects when the server can't be reached. */
  cancel(kind: KeptKind, id: number): Promise<void>;
  localPlayback(kind: ItemKind, id: number): LocalPlayback | null;
  reportProgress(kind: ItemKind, id: number, positionMs: number, played: boolean): void;
  localBook(id: number): LocalBook | null;
  /** Sends and brings a kept book's position. Rejects when the server can't be reached. */
  refreshBook(id: number): Promise<void>;
  reportBook(id: number, section: number, sectionProgress: number, finished: boolean): void;
  deviceInfo(): { model: string; manufacturer: string; av1: boolean };
  /** What this phone decodes, for the server's playback decision. */
  capabilities(): Schemas["Capabilities"];
  /** Android only. */
  audioOutputs(): AudioOutputs;
  /** Android only: the output every player uses while it is connected; null: the system's. */
  setAudioOutput(id: string | null): void;
}

/** The download engine and the session it uses (Kotlin, `android/`). */
export const BatvisionSync = requireNativeModule<BatvisionSyncModule>("BatvisionSync");

export type { EventSubscription };
