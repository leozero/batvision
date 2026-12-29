/**
 * Turns a document of an EPUB into a page the reader can show (D130). For a browser: the web
 * client, and the page the mobile app shows in a WebView (D131).
 */

/** The reader's own style goes in this element, after the book's. */
export const STYLE_ID = "bv-reader-style";

const VOID =
  /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr|image|path|rect)$/i;

function parse(source: string): Document {
  // An entity XHTML only knows with the right DOCTYPE.
  const text = source.replaceAll("&nbsp;", "&#160;");
  const xhtml = new DOMParser().parseFromString(text, "application/xhtml+xml");
  if (xhtml.getElementsByTagName("parsererror").length === 0 && xhtml.querySelector("body"))
    return xhtml;
  // Not valid XML: read as HTML, where `<title/>` doesn't close itself and would swallow
  // the rest of the page.
  const closed = text.replace(
    /<([a-z][\w:-]*)\b([^<>]*)\/>/gi,
    (tag, name: string, rest: string) => (VOID.test(name) ? tag : `<${name}${rest}></${name}>`),
  );
  return new DOMParser().parseFromString(closed, "text/html");
}

/** Nothing of a book runs, loads another page or moves this one. */
function clean(root: Element) {
  for (const el of [
    ...root.querySelectorAll("script, iframe, frame, object, embed, base, meta, form, noscript"),
  ])
    el.remove();
  for (const el of [root, ...root.querySelectorAll("*")])
    for (const { name, value } of [...el.attributes])
      if (/^on/i.test(name) || /^\s*(?:javascript|vbscript):/i.test(value))
        el.removeAttribute(name);
}

/**
 * The document as a whole HTML page for an iframe's `srcdoc`, whose links and images are
 * relative to `url`. The iframe is sandboxed without scripts; what could run is taken out
 * all the same.
 */
export function buildDocument(source: string, url: string): string {
  const book = parse(source);
  const out = document.implementation.createHTMLDocument("");
  const base = out.createElement("base");
  base.href = url;
  out.head.append(base);
  for (const el of book.querySelectorAll("link, style")) {
    const sheet = el.localName === "style" || /\bstylesheet\b/i.test(el.getAttribute("rel") ?? "");
    if (sheet) out.head.append(out.importNode(el, true));
  }
  const style = out.createElement("style");
  style.id = STYLE_ID;
  out.head.append(style);
  const root = book.documentElement;
  for (const name of ["lang", "dir", "class"]) {
    const value =
      root.getAttribute(name) ?? (name === "lang" ? root.getAttribute("xml:lang") : null);
    if (value) out.documentElement.setAttribute(name, value);
  }
  if (book.body) {
    const body = out.importNode(book.body, true);
    clean(body);
    out.body.replaceWith(body);
  }
  return `<!DOCTYPE html>${out.documentElement.outerHTML}`;
}

/** The files of a book, for a page that can't load them itself: `null` when missing (D132). */
export type BookFiles = {
  text: (path: string) => Promise<string | null>;
  /** An address the page can show: `blob:`, `data:`. */
  address: (path: string) => Promise<string | null>;
};

/** A file of the book `url` is in, from the root of its archive; `null` for anything else. */
export function pathIn(url: string, base: string): string | null {
  try {
    const own = new URL(base);
    const to = new URL(url, own);
    return to.protocol === own.protocol && to.host === own.host ? pathOf(to).slice(1) : null;
  } catch {
    return null;
  }
}

async function replaceAll(
  text: string,
  pattern: RegExp,
  replace: (match: RegExpMatchArray) => Promise<string>,
): Promise<string> {
  const matches = [...text.matchAll(pattern)];
  const parts = await Promise.all(matches.map(replace));
  let out = "";
  let at = 0;
  matches.forEach((match, i) => {
    out += text.slice(at, match.index) + parts[i];
    at = match.index + match[0].length;
  });
  return out + text.slice(at);
}

const IMPORT = /@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^\s"');]+))\s*\)?\s*([^;]*);/gi;
const ADDRESS = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s"')]*))\s*\)/gi;

/** A style sheet with everything it loads in it. */
async function fillStyle(css: string, base: string, files: BookFiles, depth = 0): Promise<string> {
  // Sheets first, each with its own base; what's left is this one's.
  const own = await replaceAll(css, IMPORT, async ([, a, b, c, media = ""]) => {
    const url = a ?? b ?? c ?? "";
    const path = pathIn(url, base);
    const sheet = path && depth < 5 ? await files.text(path) : null;
    if (!sheet) return "";
    const text = await fillStyle(sheet, new URL(url, base).href, files, depth + 1);
    return media.trim() ? `@media ${media}{${text}}` : text;
  });
  return replaceAll(own, ADDRESS, async ([whole, a, b, c]) => {
    const url = a ?? b ?? c ?? "";
    // `blob:` and `data:` have no host: what an imported sheet loads is done already.
    const path = url && !url.startsWith("#") ? pathIn(url, base) : null;
    const address = path ? await files.address(path) : null;
    return address ? `url("${address}")` : whole;
  });
}

/**
 * A page made by `buildDocument`, with its styles, images and fonts in it: nothing is left to
 * load. For a book kept on the device, in a page that reads neither files nor the network.
 */
export async function fillDocument(html: string, url: string, files: BookFiles): Promise<string> {
  const doc = new DOMParser().parseFromString(html, "text/html");
  // Inside a <style> element, nothing may look like its end.
  const style = async (css: string, base: string) =>
    (await fillStyle(css, base, files)).replaceAll("</", "<\\/");
  const jobs: Promise<unknown>[] = [];
  for (const link of doc.querySelectorAll("link")) {
    const href = link.getAttribute("href") ?? "";
    const path = pathIn(href, url);
    const media = link.getAttribute("media");
    const sheet = doc.createElement("style");
    if (media) sheet.setAttribute("media", media);
    jobs.push(
      (async () => {
        const css = path && (await files.text(path));
        if (css) sheet.textContent = await style(css, new URL(href, url).href);
      })(),
    );
    link.replaceWith(sheet);
  }
  for (const el of doc.querySelectorAll(`style:not(#${STYLE_ID})`)) {
    const css = el.textContent;
    // The ones just made are still empty.
    if (css)
      jobs.push(
        style(css, url).then((text) => {
          el.textContent = text;
        }),
      );
  }
  for (const el of doc.querySelectorAll("[style*='url(' i]"))
    jobs.push(
      fillStyle(el.getAttribute("style") ?? "", url, files).then((text) =>
        el.setAttribute("style", text),
      ),
    );
  const replace = async (el: Element, name: string) => {
    const value = el.getAttribute(name);
    const path = value && !value.startsWith("#") ? pathIn(value, url) : null;
    const address = path ? await files.address(path) : null;
    if (address) el.setAttribute(name, address);
  };
  for (const el of doc.querySelectorAll("img, source, video, audio, image, feImage")) {
    el.removeAttribute("srcset");
    for (const name of ["src", "poster", "href", "xlink:href"]) jobs.push(replace(el, name));
  }
  await Promise.all(jobs);
  return `<!DOCTYPE html>${doc.documentElement.outerHTML}`;
}

export const THEMES = {
  dark: { background: "#121216", color: "#d6d6de", link: "#f4b740" },
  sepia: { background: "#f3ead7", color: "#46382a", link: "#8a5a14" },
  light: { background: "#ffffff", color: "#1b1b1f", link: "#0b57d0" },
} as const;
export type Theme = keyof typeof THEMES;

export type EpubLayout = "pages" | "scroll";
export const TEXT_SIZES = { min: 70, max: 220, step: 10 } as const;

export type Look = {
  layout: EpubLayout;
  theme: Theme;
  /** Percent of the browser's own size. */
  size: number;
  width: number;
  height: number;
  /** Space above and below the text, when the usual one isn't enough (a phone's notch). */
  top?: number;
  bottom?: number;
};

const PADDING_Y = 56;

/**
 * The reader's style. In pages, the text runs in columns as tall as the screen, one or two
 * to a screen: each screen page is exactly `width` further than the one before.
 */
export function readerStyle({
  layout,
  theme,
  size,
  width,
  height,
  top = PADDING_Y,
  bottom = PADDING_Y,
}: Look): string {
  const { background, color, link } = THEMES[theme];
  const columns = layout === "pages" && width >= 1000 ? 2 : 1;
  const share = width / columns;
  const margin = Math.max(width < 600 ? 22 : 40, Math.floor((share - 680) / 2));
  const tallest = Math.max(100, height - top - bottom);
  const flow =
    layout === "pages"
      ? `html { height: ${height}px !important; overflow: hidden !important; }
body { height: ${height}px !important; padding: ${top}px ${margin}px ${bottom}px !important;
  column-width: ${share - 2 * margin}px !important; column-gap: ${2 * margin}px !important;
  column-fill: auto !important; }`
      : `html { height: auto !important; overflow: hidden !important; }
body { height: auto !important; display: flow-root !important;
  padding: ${top}px ${margin}px ${bottom}px !important; }`;
  return `
html, body { writing-mode: horizontal-tb !important; background: ${background} !important; }
html { margin: 0 !important; padding: 0 !important; font-size: ${size}% !important; }
body { box-sizing: border-box !important; width: auto !important; max-width: none !important;
  min-height: 0 !important; margin: 0 !important; color: ${color} !important;
  line-height: 1.6; overflow-wrap: break-word; }
${flow}
body :is(p, div, span, li, td, th, dd, dt, blockquote, section, article, aside, header, footer,
  h1, h2, h3, h4, h5, h6, em, strong, i, b, small, sup, sub, cite, q, pre, code, figcaption) {
  ${theme === "light" ? "" : "color: inherit !important; background-color: transparent !important;"} }
a, a * { color: ${link} !important; }
img, svg, video { max-width: 100% !important; max-height: ${tallest}px !important;
  object-fit: contain; break-inside: avoid; }
pre { white-space: pre-wrap; }
h1, h2, h3, h4 { break-after: avoid; line-height: 1.25; }
`;
}

/** Screen pages a laid-out document takes. */
export function countPages(scrollWidth: number, width: number): number {
  return width > 0 ? Math.max(1, Math.ceil(scrollWidth / width - 0.01)) : 1;
}

const pathOf = (url: URL) => {
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return url.pathname;
  }
};

export type LinkTarget =
  | { kind: "place"; section: number; fragment?: string }
  | { kind: "web"; url: string }
  | null;

/** Where a link of document `current` goes: elsewhere in the book, on the web, or nowhere. */
export function linkTarget(
  href: string | null,
  current: string,
  documents: readonly string[],
  origin: string,
): LinkTarget {
  if (!href) return null;
  let url: URL;
  try {
    url = new URL(href, new URL(current, origin));
  } catch {
    return null;
  }
  const own = new URL(origin);
  if (url.host === own.host && url.protocol === own.protocol) {
    const path = pathOf(url);
    const section = documents.findIndex((d) => pathOf(new URL(d, origin)) === path);
    if (section < 0) return null;
    const fragment = url.hash ? decodeURIComponent(url.hash.slice(1)) : undefined;
    return { kind: "place", section, fragment };
  }
  return url.protocol === "http:" || url.protocol === "https:"
    ? { kind: "web", url: url.href }
    : null;
}
