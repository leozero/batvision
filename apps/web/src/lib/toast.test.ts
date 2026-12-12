import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dismissToast, showToast, useToasts } from "./toast";

afterEach(() => {
  vi.useRealTimers();
});

describe("toasts", () => {
  it("show, merge the same message, and go away on their own", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useToasts());
    let first = 0;
    act(() => {
      first = showToast("Échec");
    });
    expect(result.current.map((t) => t.message)).toEqual(["Échec"]);
    act(() => {
      expect(showToast("Échec")).toBe(first);
      showToast("Autre");
    });
    expect(result.current.map((t) => t.message)).toEqual(["Échec", "Autre"]);
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(result.current).toEqual([]);
  });

  it("keep three at most and can be closed", () => {
    const { result } = renderHook(() => useToasts());
    act(() => {
      for (const m of ["a", "b", "c", "d"]) showToast(m);
    });
    expect(result.current.map((t) => t.message)).toEqual(["b", "c", "d"]);
    act(() => {
      for (const toast of result.current) dismissToast(toast.id);
    });
    expect(result.current).toEqual([]);
  });
});
