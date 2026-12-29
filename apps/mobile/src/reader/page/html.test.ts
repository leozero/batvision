import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it } from "@jest/globals";
import { readerHtml } from "./html";

describe("the EPUB reader's page", () => {
  it("is built from its source", () => {
    const script = join(__dirname, "../../../scripts/build-reader.mjs");
    const run = spawnSync(process.execPath, [script, "--check"], { encoding: "utf8" });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  it("runs its own script only, and loads from the server only", () => {
    const html = readerHtml("https://tv.example");
    const [, script = ""] = /<script>([\s\S]*)<\/script>/.exec(html) ?? [];
    const hash = createHash("sha256").update(script).digest("base64");
    expect(html).toContain(`script-src 'sha256-${hash}'`);
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/unsafe-eval|script-src[^;]*unsafe-inline/);
  });

  it("loads nothing for a book kept on the device", () => {
    const [, policy = ""] = /content="([^"]*)"/.exec(readerHtml(null)) ?? [];
    expect(policy).toContain("connect-src 'none'");
    expect(policy).toContain("img-src blob: data:");
    expect(policy).not.toMatch(/https?:|null/);
  });
});
