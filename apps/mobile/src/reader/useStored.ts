import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useRef, useState } from "react";

/** A setting kept on this device. Null until it's read: the book waits for its layout. */
export function useStored<T extends object>(
  key: string,
  initial: T,
): [T | null, (patch: Partial<T>) => void] {
  const [value, setValue] = useState<T | null>(null);
  const defaults = useRef(initial);
  useEffect(() => {
    let gone = false;
    AsyncStorage.getItem(key)
      .then((saved) => (saved ? (JSON.parse(saved) as Partial<T>) : {}))
      .catch(() => ({}))
      .then((saved) => {
        if (!gone) setValue({ ...defaults.current, ...saved });
      });
    return () => {
      gone = true;
    };
  }, [key]);
  const patch = useCallback(
    (change: Partial<T>) =>
      setValue((old) => {
        const next = { ...(old ?? defaults.current), ...change };
        AsyncStorage.setItem(key, JSON.stringify(next)).catch(() => {});
        return next;
      }),
    [key],
  );
  return [value, patch];
}
