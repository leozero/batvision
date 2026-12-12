import { useSyncExternalStore } from "react";
import type { TVRemoteEvent } from "react-native";
import { IS_TV } from "./tv";

/**
 * Whether the app is driven by keys (D125): always on a TV, and on a phone or a handheld
 * console from the first press of a gamepad's or a keyboard's arrow until the next touch.
 * The player then behaves as with a TV remote.
 */
let keys = IS_TV;
const listeners = new Set<() => void>();

function set(next: boolean) {
  if (IS_TV || next === keys) return;
  keys = next;
  for (const l of listeners) l();
}

/** A remote event from React Native: a key (not a focus change) turns the keys on. */
export function onRemoteEvent(evt: TVRemoteEvent) {
  if (evt.eventType === "focus" || evt.eventType === "blur") return;
  set(true);
}

/** A finger on the screen turns them off. */
export function onTouch() {
  set(false);
}

export function useKeys(): boolean {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => keys,
  );
}
