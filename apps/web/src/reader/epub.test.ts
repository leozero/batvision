import {
  buildDocument,
  countPages,
  fillDocument,
  linkTarget,
  pathIn,
  readerStyle,
  STYLE_ID,
} from "@batvision/core/epub";
import { describe, expect, it } from "vitest";

const URL = "http://bat.test/api/books/files/tok/OEBPS/text/ch1.xhtml";
const page = (body: string, head = "") =>
  `<?xml version="1.0"?><!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xml:lang="fr"><head><title/>${head}</head><body class="b">${body}</body></html>`;

const open = (source: string) =>
  new DOMParser().parseFromString(buildDocument(source, URL), "text/html");

describe("buildDocument", () => {
  it("keeps the text, its styles and language, relative to the document", () => {
    const doc = open(
      page('<p>Un&nbsp;<a id="x"/>mot</p>', '<link rel="stylesheet" href="../s.css"/>'),
    );
    expect(doc.querySelector("p")?.textContent).toBe("Un\u00a0mot");
    expect(doc.querySelector("base")?.getAttribute("href")).toBe(URL);
    expect(doc.querySelector("link")?.getAttribute("href")).toBe("../s.css");
    expect(doc.documentElement.lang).toBe("fr");
    expect(doc.body.className).toBe("b");
    // The reader's style wins over the book's: it comes last.
    expect(doc.head.lastElementChild?.id).toBe(STYLE_ID);
  });

  it("takes out what could run or load another page", () => {
    const html = buildDocument(
      page(
        '<p onclick="x()">a</p><script>x()</script><iframe src="//evil"/><a href=" javascript:x()">b</a><svg onload="x()"><script>x()</script></svg>',
        '<script src="app.js"/><meta http-equiv="refresh" content="0;url=//evil"/><base href="//evil"/>',
      ),
      URL,
    );
    expect(html).not.toMatch(/<script|<iframe|onclick|onload|javascript:|evil|http-equiv/);
  });

  it("reads documents that aren't valid XML", () => {
    const doc = open("<html><head><title/></head><body><p>Un <br>deux &eacute;<p>trois</body>");
    expect(doc.body.textContent).toContain("deux é");
    expect(doc.querySelectorAll("p").length).toBe(2);
  });
});

describe("fillDocument", () => {
  const HERE = "https://book.invalid/OEBPS/text/ch%201.xhtml";
  const texts: Record<string, string> = {
    "OEBPS/css/a.css":
      "@charset \"utf-8\";@import 'b.css';@import url(\"b.css\") print;h1{background:url(../img/h.png)}p{content:'</style><script>'}",
    "OEBPS/css/b.css":
      "@import 'b.css';@font-face{src:url('../f/x.ttf') format(\"truetype\"),url(https://evil.example/x.ttf)}",
  };
  const asked: string[] = [];
  const files = {
    text: async (path: string) => texts[path] ?? null,
    address: async (path: string) => {
      asked.push(path);
      return path.includes("gone") ? null : `blob:${path}`;
    },
  };
  const fill = async (body: string, head = "") =>
    new DOMParser().parseFromString(
      await fillDocument(buildDocument(page(body, head), HERE), HERE, files),
      "text/html",
    );

  it("puts the style sheets in the page, and what they load", async () => {
    const doc = await fill(
      "<p>a</p>",
      '<link rel="stylesheet" media="screen" href="../css/a.css"/><style>b{background:url(x.png)}</style><link rel="stylesheet" href="../css/gone.css"/>',
    );
    expect(doc.querySelector("link, script")).toBeNull();
    const [sheet, own, gone, last] = [...doc.querySelectorAll("style")];
    expect(sheet?.getAttribute("media")).toBe("screen");
    expect(sheet?.textContent).toContain('h1{background:url("blob:OEBPS/img/h.png")}');
    expect(sheet?.textContent).toContain('@font-face{src:url("blob:OEBPS/f/x.ttf") format');
    expect(sheet?.textContent).toContain("@media print{");
    expect(own?.textContent).toBe('b{background:url("blob:OEBPS/text/x.png")}');
    expect(gone?.textContent).toBe("");
    // The reader's style is still the last one.
    expect(last?.id).toBe(STYLE_ID);
  });

  it("gives images their address, and leaves the rest alone", async () => {
    asked.length = 0;
    const doc = await fill(
      '<img src="../img/un%20deux.png" srcset="big.png 2x"/><img src="gone.png"/><img src="https://evil.example/a.png"/><a href="ch2.xhtml#x">b</a><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="c.jpg"/></svg><p style="background:url(d.png)">c</p>',
    );
    const [first, gone, evil] = [...doc.querySelectorAll("img")];
    expect(first?.getAttribute("src")).toBe("blob:OEBPS/img/un deux.png");
    expect(first?.hasAttribute("srcset")).toBe(false);
    expect(gone?.getAttribute("src")).toBe("gone.png");
    expect(evil?.getAttribute("src")).toBe("https://evil.example/a.png");
    expect(doc.querySelector("a")?.getAttribute("href")).toBe("ch2.xhtml#x");
    expect(doc.querySelector("image")?.getAttribute("xlink:href")).toBe("blob:OEBPS/text/c.jpg");
    expect(doc.querySelector("p")?.getAttribute("style")).toContain("blob:OEBPS/text/d.png");
    expect(asked.join()).not.toContain("evil");
  });

  it("knows a file of the book from anything else", () => {
    expect(pathIn("../a%20b.css", HERE)).toBe("OEBPS/a b.css");
    expect(pathIn("//evil.example/a", HERE)).toBeNull();
    expect(pathIn("data:text/css,", HERE)).toBeNull();
    expect(pathIn("http://[", HERE)).toBeNull();
  });
});

describe("pages", () => {
  it("steps by exactly one screen", () => {
    const look = { layout: "pages", theme: "dark", size: 100, height: 800 } as const;
    for (const width of [375, 820, 1180, 1919]) {
      const css = readerStyle({ ...look, width });
      const column = Number(/column-width: ([\d.]+)px/.exec(css)?.[1]);
      const gap = Number(/column-gap: ([\d.]+)px/.exec(css)?.[1]);
      expect(width / (column + gap)).toBeCloseTo(width >= 1000 ? 2 : 1);
    }
  });

  it("counts a page barely started, not a rounding error", () => {
    expect(countPages(3000, 1000)).toBe(3);
    expect(countPages(3001, 1000)).toBe(3);
    expect(countPages(3400, 1000)).toBe(4);
    expect(countPages(0, 1000)).toBe(1);
  });
});

describe("links", () => {
  const documents = ["ch1.xhtml", "ch%202%28b%29.xhtml"].map(
    (d) => `/api/books/files/tok/OEBPS/text/${d}`,
  );
  const target = (href: string | null) =>
    linkTarget(href, documents[0] ?? "", documents, "http://bat.test/read/1");

  it("follows links inside the book", () => {
    expect(target("ch%202(b).xhtml#n1")).toEqual({ kind: "place", section: 1, fragment: "n1" });
    expect(target("#top")).toEqual({ kind: "place", section: 0, fragment: "top" });
  });

  it("opens web links apart, and ignores the rest", () => {
    expect(target("https://example.com/")).toEqual({ kind: "web", url: "https://example.com/" });
    expect(target("missing.xhtml")).toBeNull();
    expect(target("mailto:a@b.c")).toBeNull();
    expect(target(null)).toBeNull();
  });
});
