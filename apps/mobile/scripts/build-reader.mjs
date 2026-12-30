// Bundles the EPUB reader's page (src/reader/page/main.ts) into a string the app gives its
// WebView. Run after changing it, or packages/core/src/epub.ts:
// `pnpm --filter @batvision/mobile reader`. `--check` only says whether it's up to date.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";

const page = join(dirname(fileURLToPath(import.meta.url)), "../src/reader/page");
const target = join(page, "page.generated.ts");

const bundle = await rolldown({ input: join(page, "main.ts") });
const { output } = await bundle.generate({ format: "iife", minify: true });
// Inside a <script> element, nothing may look like its end.
const script = output[0].code.trim().replaceAll("</", "<\\/");
const hash = createHash("sha256").update(script).digest("base64");
const text = `// Made by scripts/build-reader.mjs: don't edit.
export const READER_SCRIPT = ${JSON.stringify(script)};
export const READER_HASH = "sha256-${hash}";
`;

if (process.argv.includes("--check")) {
  if (readFileSync(target, "utf8") !== text) {
    console.error("page.generated.ts is out of date: pnpm --filter @batvision/mobile reader");
    process.exit(1);
  }
} else writeFileSync(target, text);
