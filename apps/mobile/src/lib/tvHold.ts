import { useCallback } from "react";
import { type TVRemoteEvent, useTVEventHandler } from "react-native";

/**
 * Holding OK (D128). Android TV clicks on release whether the key was held or not, and
 * `onLongPress` never comes from the remote: a hold shows only as a `longSelect` event, sent
 * when the key starts repeating, before that click. The click then looks at it.
 */
let heldAt = 0;

/** For a screen whose cards do something else when OK is held. */
export function useHold() {
  useTVEventHandler(
    useCallback((evt: TVRemoteEvent) => {
      // As the hold starts (0), not again once it ends: the click has been handled by then.
      if (evt.eventType === "longSelect" && Number(evt.eventKeyAction) === 0) heldAt = Date.now();
    }, []),
  );
}

/** Whether the click being handled ends a hold. */
export function takeHold(): boolean {
  const held = Date.now() - heldAt < 3000;
  heldAt = 0;
  return held;
}
