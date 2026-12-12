import { useSyncExternalStore } from "react";
import { Platform } from "react-native";
import type { AudioOutputs } from "../../modules/batvision-sync";
import { BatvisionSync } from "./sync";

export type { AudioOutput } from "../../modules/batvision-sync";

/** Only Android lets an app pick where its sound goes (D126); iOS has its own route picker. */
export const CAN_PICK_OUTPUT = Platform.OS === "android";

const NONE: AudioOutputs = { outputs: [], choice: null };
let current: AudioOutputs = NONE;
const listeners = new Set<() => void>();
let subscription: { remove(): void } | null = null;

function subscribe(listener: () => void) {
  if (!CAN_PICK_OUTPUT) return () => {};
  listeners.add(listener);
  if (!subscription) {
    subscription = BatvisionSync.addListener("onAudioOutputs", (next) => {
      current = next;
      for (const l of listeners) l();
    });
    current = BatvisionSync.audioOutputs();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && subscription) {
      subscription.remove();
      subscription = null;
    }
  };
}

/** The outputs connected now and the one chosen, kept up to date as they come and go. */
export function useAudioOutputs(): AudioOutputs {
  return useSyncExternalStore(subscribe, () => current);
}

/** Remembered: every video plays there whenever it is connected. Null: the system's choice. */
export function chooseAudioOutput(id: string | null) {
  if (CAN_PICK_OUTPUT) BatvisionSync.setAudioOutput(id);
}
