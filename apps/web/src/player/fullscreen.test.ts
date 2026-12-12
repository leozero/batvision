import { describe, expect, it, vi } from "vitest";
import {
  canFullscreen,
  enterFullscreen,
  exitFullscreen,
  isFullscreen,
  onFullscreenChange,
} from "./fullscreen";

/** An iPhone: no fullscreen on elements, only the video in the system player. */
function iphone() {
  const doc = new EventTarget() as unknown as Document;
  const container = {} as HTMLElement;
  const video = Object.assign(new EventTarget(), {
    webkitDisplayingFullscreen: false,
    webkitEnterFullscreen: vi.fn(function (this: { webkitDisplayingFullscreen: boolean }) {
      this.webkitDisplayingFullscreen = true;
    }),
    webkitExitFullscreen: vi.fn(function (this: { webkitDisplayingFullscreen: boolean }) {
      this.webkitDisplayingFullscreen = false;
    }),
  }) as unknown as HTMLVideoElement & {
    webkitEnterFullscreen: ReturnType<typeof vi.fn>;
    webkitExitFullscreen: ReturnType<typeof vi.fn>;
  };
  return { doc, container, video };
}

describe("fullscreen on iPhone", () => {
  it("puts the video in the system player instead of failing", () => {
    const { doc, container, video } = iphone();
    expect(canFullscreen(container, video)).toBe(true);
    expect(isFullscreen(doc, video)).toBe(false);
    enterFullscreen(container, video);
    expect(video.webkitEnterFullscreen).toHaveBeenCalledOnce();
    expect(isFullscreen(doc, video)).toBe(true);
    exitFullscreen(doc, video);
    expect(video.webkitExitFullscreen).toHaveBeenCalledOnce();
    expect(isFullscreen(doc, video)).toBe(false);
  });

  it("follows the system player's own events", () => {
    const { doc, video } = iphone();
    const onChange = vi.fn();
    const stop = onFullscreenChange(doc, video, onChange);
    video.dispatchEvent(new Event("webkitbeginfullscreen"));
    video.dispatchEvent(new Event("webkitendfullscreen"));
    expect(onChange).toHaveBeenCalledTimes(2);
    stop();
    video.dispatchEvent(new Event("webkitbeginfullscreen"));
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("does nothing when the video isn't ready to go fullscreen", () => {
    const { doc, container, video } = iphone();
    video.webkitEnterFullscreen.mockImplementation(() => {
      throw new DOMException("not allowed", "InvalidStateError");
    });
    expect(() => enterFullscreen(container, video)).not.toThrow();
    expect(isFullscreen(doc, video)).toBe(false);
  });
});

describe("fullscreen elsewhere", () => {
  it("uses the standard API on the whole player, and swallows a refusal", async () => {
    const doc = { fullscreenElement: null } as unknown as Document;
    const refused = Promise.reject(new TypeError("permissions"));
    const container = { requestFullscreen: vi.fn(() => refused) } as unknown as HTMLElement;
    enterFullscreen(container, null);
    expect(container.requestFullscreen).toHaveBeenCalledOnce();
    // No unhandled rejection: the promise was caught.
    await refused.catch(() => undefined);
    expect(isFullscreen(doc, null)).toBe(false);
  });

  it("falls back to Safari's prefixed API", () => {
    const container = { webkitRequestFullscreen: vi.fn() } as unknown as HTMLElement & {
      webkitRequestFullscreen: ReturnType<typeof vi.fn>;
    };
    enterFullscreen(container, null);
    expect(container.webkitRequestFullscreen).toHaveBeenCalledOnce();
    const doc = { webkitFullscreenElement: container, webkitExitFullscreen: vi.fn() };
    expect(isFullscreen(doc as unknown as Document, null)).toBe(true);
    exitFullscreen(doc as unknown as Document, null);
    expect(doc.webkitExitFullscreen).toHaveBeenCalledOnce();
  });

  it("knows when nothing can go fullscreen", () => {
    expect(canFullscreen({} as HTMLElement, {} as HTMLVideoElement)).toBe(false);
  });
});
