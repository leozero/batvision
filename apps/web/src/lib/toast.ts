import { useSyncExternalStore } from "react";

/** A short message at the bottom of the screen: what failed when nothing on the page says so. */
export type Toast = { id: number; message: string };

const LIFETIME_MS = 6000;

let toasts: Toast[] = [];
let nextId = 1;
const timers = new Map<number, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function arm(id: number) {
  const timer = timers.get(id);
  if (timer) clearTimeout(timer);
  timers.set(
    id,
    setTimeout(() => dismissToast(id), LIFETIME_MS),
  );
}

/** Shows `message`. The same message already showing stays one toast, shown for longer. */
export function showToast(message: string): number {
  const same = toasts.find((toast) => toast.message === message);
  if (same) {
    arm(same.id);
    return same.id;
  }
  const toast = { id: nextId++, message };
  // A few at most: the oldest give way.
  toasts = [...toasts, toast].slice(-3);
  for (const id of timers.keys())
    if (!toasts.some((t) => t.id === id)) {
      clearTimeout(timers.get(id));
      timers.delete(id);
    }
  arm(toast.id);
  emit();
  return toast.id;
}

export function dismissToast(id: number) {
  const timer = timers.get(id);
  if (timer) clearTimeout(timer);
  timers.delete(id);
  if (!toasts.some((toast) => toast.id === id)) return;
  toasts = toasts.filter((toast) => toast.id !== id);
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const snapshot = () => toasts;

export function useToasts(): Toast[] {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
