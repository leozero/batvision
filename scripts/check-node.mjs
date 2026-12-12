// Fails early, with a clear message, when the Node.js on the PATH is older than the
// root package.json's `engines.node`. pnpm can't do it: a standalone pnpm checks engines
// against the Node.js bundled inside it, not the one that runs the scripts, so an old
// Node.js only showed up as cryptic crashes in the tests (vitest, jsdom).
// Kept to syntax and APIs every Node.js still in use understands.
import { readFileSync } from "node:fs";

const root = new URL("../package.json", import.meta.url);
const range = JSON.parse(readFileSync(root, "utf8")).engines?.node ?? "";
// Only the `>=X[.Y[.Z]]` form is used here; anything else is left to pnpm.
const match = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(range.trim());
if (match) {
  const wanted = match.slice(1).map((n) => Number(n ?? 0));
  const current = process.versions.node.split(".").map(Number);
  let older = false;
  for (let i = 0; i < 3; i++) {
    if (current[i] !== wanted[i]) {
      older = current[i] < wanted[i];
      break;
    }
  }
  if (older) {
    console.error(
      `\nBatVision needs Node.js ${range}; this is ${process.version} (${process.execPath}).\n` +
        "Put a newer one first on the PATH: `nvm use` (reads .nvmrc), or\n" +
        "`mise exec node@24 -- pnpm <command>`.\n",
    );
    process.exit(1);
  }
}
