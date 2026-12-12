import type { TFunction } from "i18next";
import { ApiError } from "./api";

/** A failed call, in the user's language: the server's stable code, its English message
 * only when the code has no translation. */
export function errorText(t: TFunction, e: unknown) {
  if (e instanceof ApiError)
    return t(`errors.${e.code}`, { defaultValue: e.message, seconds: e.retryAfter ?? 30 });
  return t("errors.network");
}
