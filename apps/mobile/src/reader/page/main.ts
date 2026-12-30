/**
 * The page the EPUB reader shows in a WebView (D131): the only script that runs there. The
 * book's text sits in an iframe sandboxed without scripts, under a transparent layer that
 * takes the taps and the swipes; this lays it out, turns its pages and tells the app.
 *
 * Bundled as a string into `page.generated.ts`: `pnpm --filter @batvision/mobile reader`.
 */
import { pageAt } from "@batvision/core/books";
import {
  buildDocument,
  countPages,
  fillDocument,
  linkTarget,
  pathIn,
  readerStyle,
  STYLE_ID,
  THEMES,
} from "@batvision/core/epub";
import { filesFromApp } from "./files";
import type { FromPage, Look, Place, ToPage } from "./messages";

declare global {
  interface Window {
    ReactNativeWebView?: { postMessage: (message: string) => void };
    /** Called by the app. */
    bv: (message: ToPage) => void;
  }
}

const say = (message: FromPage) => window.ReactNativeWebView?.postMessage(JSON.stringify(message));

const make = (tag: string, css: string, parent: Element) => {
  const el = document.createElement(tag);
  el.style.cssText = css;
  parent.append(el);
  return el;
};
document.documentElement.style.cssText = "height:100%";
document.body.style.cssText =
  "margin:0;height:100%;overflow:hidden;-webkit-user-select:none;user-select:none;-webkit-tap-highlight-color:transparent;-webkit-text-size-adjust:none";
/** Scrolls in the "scroll" layout. */
const stage = make(
  "div",
  "position:absolute;inset:0;overflow:hidden;-webkit-overflow-scrolling:touch",
  document.body,
);
const paper = make("div", "position:relative;overflow:hidden", stage);
const layer = make("div", "position:absolute;inset:0;z-index:1", paper);
const nav = make("div", "display:none;gap:12px;padding:0 22px;justify-content:center", stage);

let origin = "";
/** The book's files, handed over by the app: for one kept on this device (D132). */
const files = filesFromApp((path, as) => say({ type: "file", path, as }));
let local = false;
let documents: string[] = [];
let look: Look | null = null;
let place: Place = { section: 0, fraction: 0 };
let frame: HTMLIFrameElement | null = null;
/** The laid-out chapter. */
let laid: { count: number; height: number; rightToLeft: boolean } | null = null;
/** Each load replaces the one before it. */
let load = 0;
let moved = false;

async function fetchText(url: string): Promise<string> {
  if (local) {
    const found = await files.text(pathIn(url, origin) ?? "");
    if (found === null) throw new Error("no such file");
    return found;
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error(String(r.status));
  return r.text();
}

const texts = new Map<string, Promise<string>>();
function text(section: number): Promise<string> {
  const url = documents[section] ?? "";
  let found = texts.get(url);
  if (!found) {
    found = fetchText(url);
    texts.set(url, found);
    found.catch(() => texts.delete(url));
  }
  return found;
}

const scrolling = () => look?.layout === "scroll";
const page = () => pageAt(place.fraction, laid?.count ?? 1);
const lastSection = () => documents.length - 1;

function tell() {
  if (!laid) return;
  const at = page();
  const last = place.section === lastSection();
  say({
    type: "place",
    section: place.section,
    fraction: place.fraction,
    page: at,
    count: laid.count,
    rightToLeft: laid.rightToLeft,
    moved,
    last: last && (scrolling() ? atBottom() : at === laid.count - 1),
  });
  moved = false;
}

const atBottom = () => stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 4;

/** Puts the page where it is, `drag` pixels away while a finger moves it. */
function slide(drag = 0, animated = false) {
  const body = frame?.contentDocument?.body;
  if (!body || !laid || scrolling()) return;
  body.style.transition = animated ? "transform .22s ease-out" : "";
  const x = (laid.rightToLeft ? 1 : -1) * page() * window.innerWidth + drag;
  body.style.transform = `translateX(${x}px)`;
}

/** Lays the chapter out, again when the screen or the settings change. */
function lay() {
  const doc = frame?.contentDocument;
  const style = doc?.getElementById(STYLE_ID);
  const { innerWidth: width, innerHeight: height } = window;
  if (!frame || !doc?.body || !style || !look || !width || !height) return;
  const scroll = scrolling();
  const { background, color } = THEMES[look.theme];
  document.body.style.background = background;
  frame.style.width = `${width}px`;
  if (!scroll) frame.style.height = `${height}px`;
  style.textContent = readerStyle({ ...look, width, height });
  doc.body.style.transition = "";
  doc.body.style.transform = "";
  const rightToLeft = doc.defaultView?.getComputedStyle(doc.body).direction === "rtl";
  const box = doc.body.getBoundingClientRect();
  laid = {
    count: scroll ? 1 : countPages(doc.documentElement.scrollWidth, width),
    height: Math.max(height, Math.ceil(box.height)),
    rightToLeft,
  };
  if (place.fragment) {
    const target = doc.getElementById(place.fragment) ?? doc.getElementsByName(place.fragment)[0];
    const at = target?.getBoundingClientRect();
    const found = !at
      ? 0
      : scroll
        ? at.top / laid.height
        : Math.floor((rightToLeft ? width - at.right : at.left) / width + 1e-3) / laid.count;
    place = { section: place.section, fraction: Math.min(1, Math.max(0, found)) };
  }
  stage.style.overflowY = scroll ? "auto" : "hidden";
  paper.style.height = `${scroll ? laid.height : height}px`;
  if (scroll) frame.style.height = `${laid.height}px`;
  nav.style.display = scroll ? "flex" : "none";
  nav.style.paddingBottom = `${look.bottom + 24}px`;
  for (const button of nav.querySelectorAll("button")) button.style.color = color;
  frame.style.visibility = "visible";
  if (scroll) {
    const top = Math.round(place.fraction * laid.height);
    placing = Math.abs(stage.scrollTop - top) > 1;
    stage.scrollTop = top;
  } else {
    stage.scrollTop = 0;
    slide();
  }
}

async function show() {
  const mine = ++load;
  laid = null;
  if (frame) frame.style.visibility = "hidden";
  let html: string;
  const chapter = files.chapter();
  try {
    const url = documents[place.section] ?? "";
    html = buildDocument(await text(place.section), url);
    if (local && mine === load) html = await fillDocument(html, url, chapter);
  } catch {
    if (mine === load) say({ type: "failed" });
    return;
  }
  if (mine !== load) return;
  const next = document.createElement("iframe");
  // No `allow-scripts`: nothing of a book runs.
  next.setAttribute("sandbox", "allow-same-origin");
  next.setAttribute("scrolling", "no");
  next.style.cssText = "display:block;border:0;visibility:hidden";
  next.srcdoc = html;
  next.onload = () => {
    if (mine !== load) return;
    lay();
    tell();
    // The book's fonts change every line.
    void next.contentDocument?.fonts?.ready.then(() => {
      if (mine !== load) return;
      lay();
      tell();
    });
  };
  frame?.remove();
  frame = next;
  chapter.keep();
  paper.prepend(next);
  if (place.section < lastSection()) text(place.section + 1).catch(() => {});
}

function go(to: Place) {
  const same = to.section === place.section && laid;
  place = to;
  moved = true;
  if (!same) return void show();
  if (to.fragment) lay();
  else if (scrolling()) stage.scrollTop = to.fraction * (laid?.height ?? 0);
  else slide(0, true);
  tell();
}

function chapter(step: 1 | -1, end = false) {
  const section = place.section + step;
  if (section > lastSection()) say({ type: "end" });
  else if (section >= 0) go({ section, fraction: end ? 1 : 0 });
}

function turn(step: 1 | -1) {
  if (!laid) return;
  if (scrolling())
    return stage.scrollBy({ top: step * stage.clientHeight * 0.85, behavior: "smooth" });
  say({ type: "turning" });
  const to = page() + step;
  if (to >= laid.count || to < 0) {
    slide(0, true);
    chapter(step, step < 0);
  } else go({ section: place.section, fraction: to / laid.count });
}

/** A link of the book under a tap. The iframe gets no touch: this looks through it. */
function followLink(x: number, y: number): boolean {
  const box = frame?.getBoundingClientRect();
  const hit = box && frame?.contentDocument?.elementFromPoint(x - box.left, y - box.top);
  const link = hit?.closest("a");
  if (!link) return false;
  const href = link.getAttribute("href") ?? link.getAttribute("xlink:href");
  const target = linkTarget(href, documents[place.section] ?? "", documents, origin);
  if (target?.kind === "web") say({ type: "link", url: target.url });
  if (target?.kind === "place")
    go({ section: target.section, fraction: 0, fragment: target.fragment });
  return target !== null;
}

// ---- Touches ------------------------------------------------------------------------------

/** The part of the screen, on each side, where a tap turns the page. */
const SIDE = 0.28;
let touch: { x: number; y: number; at: number; sideways: boolean } | null = null;

layer.addEventListener("click", (e) => {
  if (followLink(e.clientX, e.clientY)) return;
  const share = e.clientX / window.innerWidth;
  if (scrolling() || (share >= SIDE && share <= 1 - SIDE)) return say({ type: "tap" });
  turn(share < SIDE === !!laid?.rightToLeft ? 1 : -1);
});
layer.addEventListener(
  "touchstart",
  (e) => {
    const [t] = e.touches;
    touch =
      !scrolling() && laid && t && e.touches.length === 1
        ? { x: t.clientX, y: t.clientY, at: e.timeStamp, sideways: false }
        : null;
  },
  { passive: true },
);
layer.addEventListener(
  "touchmove",
  (e) => {
    const [t] = e.touches;
    if (!touch || !t || !laid) return;
    const dx = t.clientX - touch.x;
    if (!touch.sideways && Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(t.clientY - touch.y))
      touch.sideways = true;
    if (!touch.sideways) return;
    const step = dx < 0 === !laid.rightToLeft ? 1 : -1;
    const to = page() + step;
    // The next chapter isn't there to be seen: the page resists.
    slide(to < 0 || to >= laid.count ? dx / 4 : dx);
  },
  { passive: true },
);
const release = (e: TouchEvent) => {
  const from = touch;
  touch = null;
  if (!from?.sideways || !laid) return;
  const dx = (e.changedTouches[0]?.clientX ?? from.x) - from.x;
  const quick = Math.abs(dx) / Math.max(1, e.timeStamp - from.at) > 0.35;
  if (e.type === "touchend" && (quick || Math.abs(dx) > window.innerWidth * 0.3))
    turn(dx < 0 === !laid.rightToLeft ? 1 : -1);
  else slide(0, true);
};
layer.addEventListener("touchend", release);
layer.addEventListener("touchcancel", release);

let settled: ReturnType<typeof setTimeout> | undefined;
/** A finger is scrolling: the bars are already gone. */
let fingers = false;
/** The page put the text where it is: not a move of the reader's. */
let placing = false;
// The bars come back with a tap, and go again with the next move.
stage.addEventListener(
  "touchstart",
  () => {
    fingers = false;
  },
  { passive: true },
);
stage.addEventListener(
  "touchmove",
  () => {
    if (!scrolling() || fingers) return;
    fingers = true;
    say({ type: "turning" });
  },
  { passive: true },
);
stage.addEventListener(
  "scroll",
  () => {
    if (!scrolling() || !laid) return;
    const mine = placing;
    placing = false;
    const to = Math.min(1, Math.max(0, stage.scrollTop / laid.height));
    if (Math.abs(to - place.fraction) < 0.0005) return;
    place = { section: place.section, fraction: to };
    if (!mine) moved = true;
    clearTimeout(settled);
    settled = setTimeout(tell, 120);
  },
  { passive: true },
);

let width = window.innerWidth;
let height = window.innerHeight;
window.addEventListener("resize", () => {
  if (width === window.innerWidth && height === window.innerHeight) return;
  width = window.innerWidth;
  height = window.innerHeight;
  lay();
  tell();
});

window.bv = (message) => {
  switch (message.type) {
    case "open": {
      origin = message.origin;
      local = message.local;
      // Addresses given anew: what failed with the old ones is asked again.
      documents = message.documents.map((d) => new URL(d, origin).href);
      look = message.look;
      place = message.place;
      nav.replaceChildren();
      for (const step of [-1, 1] as const) {
        const button = make(
          "button",
          "flex:1;max-width:260px;min-height:48px;border:1px solid currentColor;border-radius:14px;background:none;opacity:.75;font:600 15px system-ui",
          nav,
        );
        button.textContent = step < 0 ? message.labels.previous : message.labels.next;
        button.onclick = () => chapter(step);
      }
      return void show();
    }
    case "look":
      look = message.look;
      lay();
      return tell();
    case "go":
      return go(message.place);
    case "turn":
      return turn(message.step);
    case "file":
      return files.answer(message);
  }
};
say({ type: "ready" });
