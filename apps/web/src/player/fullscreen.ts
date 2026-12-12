/**
 * Fullscreen across browsers. iPhone Safari can't put an element in fullscreen, only a
 * <video> in its own player (`webkitEnterFullscreen`); older Safari prefixes the API.
 */

type WebkitDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => void;
};

type WebkitElement = HTMLElement & { webkitRequestFullscreen?: () => void };

type WebkitVideo = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitDisplayingFullscreen?: boolean;
  webkitSupportsFullscreen?: boolean;
};

/** Whether the page, or the video in the system player, is in fullscreen. */
export function isFullscreen(doc: Document, video?: HTMLVideoElement | null): boolean {
  const d = doc as WebkitDocument;
  return !!(
    d.fullscreenElement ??
    d.webkitFullscreenElement ??
    (video as WebkitVideo | null | undefined)?.webkitDisplayingFullscreen
  );
}

/** Whether this browser can go fullscreen at all (the button shows only then). */
export function canFullscreen(container: HTMLElement, video?: HTMLVideoElement | null): boolean {
  const c = container as WebkitElement;
  const v = video as WebkitVideo | null | undefined;
  return (
    typeof c.requestFullscreen === "function" ||
    typeof c.webkitRequestFullscreen === "function" ||
    typeof v?.webkitEnterFullscreen === "function"
  );
}

/** The whole player in fullscreen, or on iPhone the video in the system's own player. */
export function enterFullscreen(container: HTMLElement, video?: HTMLVideoElement | null) {
  const c = container as WebkitElement;
  const v = video as WebkitVideo | null | undefined;
  try {
    if (typeof c.requestFullscreen === "function") {
      // Refused (no user gesture, an iframe without permission): the page just stays.
      void Promise.resolve(c.requestFullscreen()).catch(() => undefined);
    } else if (typeof c.webkitRequestFullscreen === "function") {
      c.webkitRequestFullscreen();
    } else if (typeof v?.webkitEnterFullscreen === "function") {
      v.webkitEnterFullscreen();
    }
  } catch {
    // Not allowed right now (iPhone: before the video has loaded).
  }
}

export function exitFullscreen(doc: Document, video?: HTMLVideoElement | null) {
  const d = doc as WebkitDocument;
  const v = video as WebkitVideo | null | undefined;
  try {
    if (d.fullscreenElement && typeof d.exitFullscreen === "function")
      void Promise.resolve(d.exitFullscreen()).catch(() => undefined);
    else if (d.webkitFullscreenElement && typeof d.webkitExitFullscreen === "function")
      d.webkitExitFullscreen();
    else if (v?.webkitDisplayingFullscreen && typeof v.webkitExitFullscreen === "function")
      v.webkitExitFullscreen();
  } catch {
    // Already out.
  }
}

/** Calls `onChange` whenever fullscreen starts or ends, whichever way it was entered. */
export function onFullscreenChange(
  doc: Document,
  video: HTMLVideoElement | null | undefined,
  onChange: () => void,
): () => void {
  const docEvents = ["fullscreenchange", "webkitfullscreenchange"];
  const videoEvents = ["webkitbeginfullscreen", "webkitendfullscreen"];
  for (const e of docEvents) doc.addEventListener(e, onChange);
  for (const e of videoEvents) video?.addEventListener(e, onChange);
  return () => {
    for (const e of docEvents) doc.removeEventListener(e, onChange);
    for (const e of videoEvents) video?.removeEventListener(e, onChange);
  };
}
