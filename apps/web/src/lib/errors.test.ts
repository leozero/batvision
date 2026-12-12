import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { en, fr } from "@batvision/i18n";
import i18next from "i18next";
import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import { errorText } from "./errors";

const t = i18next.createInstance();
await t.init({
  resources: { fr: { translation: fr }, en: { translation: en } },
  lng: "fr",
  fallbackLng: "en",
  interpolation: { escapeValue: false },
});

describe("errorText", () => {
  it("translates the server's code", () => {
    expect(errorText(t.t, new ApiError(409, "scan_running", "a scan is already running"))).toBe(
      fr.errors.scan_running,
    );
  });

  it("fills in the wait of a refused attempt", () => {
    const text = errorText(t.t, new ApiError(429, "too_many_attempts", "retry", 42));
    expect(text).toContain("42");
  });

  it("never shows the server's English message for a code it doesn't know", () => {
    const refused = errorText(t.t, new ApiError(400, "brand_new_code", "some english text"));
    expect(refused).toBe(fr.errors.rejected);
    const broken = errorText(t.t, new ApiError(502, "unknown", "Bad Gateway"));
    expect(broken).toBe(fr.errors.internal);
  });

  it("calls anything else a network failure", () => {
    expect(errorText(t.t, new TypeError("Failed to fetch"))).toBe(fr.errors.network);
  });
});

/** Every `.rs` file under `dir`. */
function rustFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return rustFiles(path);
    return path.endsWith(".rs") ? [path] : [];
  });
}

describe("server error codes", () => {
  const source = rustFiles(join(import.meta.dirname, "../../../../server/src"))
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
  const codes = new Set(
    [
      ...source.matchAll(/(?:bad_request|forbidden|conflict|unavailable)\(\s*"([a-z_]+)"/g),
      ...source.matchAll(/=> \(StatusCode::[A-Z_]+, "([a-z_]+)"\)/g),
    ].map((m) => m[1] as string),
  );

  it("are found in the server's source", () => {
    expect(codes.size).toBeGreaterThan(20);
    expect(codes).toContain("internal");
  });

  it("all have a text in every language", () => {
    for (const [language, strings] of Object.entries({ fr, en })) {
      const missing = [...codes].filter((code) => !(code in strings.errors));
      expect(missing, language).toEqual([]);
    }
  });
});
