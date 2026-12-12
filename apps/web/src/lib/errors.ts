import type { TFunction } from "i18next";
import { ApiError } from "./api";

/**
 * A failed call, in the user's language. The server's stable code picks the text; a code
 * this app has no text for (a newer server, a proxy's own error page) gets a generic one,
 * never the server's English message.
 */
export function errorText(t: TFunction, e: unknown): string {
  if (e instanceof ApiError) {
    const fallback = e.status >= 500 ? "errors.internal" : "errors.rejected";
    return t([`errors.${e.code}`, fallback], { seconds: e.retryAfter ?? 30 });
  }
  return t("errors.network");
}
