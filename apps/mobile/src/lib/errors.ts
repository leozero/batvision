import { useTranslation } from "react-i18next";
import { ApiError } from "./api";

/** What went wrong, in the user's language. */
export function useErrorText() {
  const { t } = useTranslation();
  return (e: unknown) =>
    e instanceof ApiError
      ? t(`errors.${e.code}`, { defaultValue: e.message })
      : e
        ? t("errors.network")
        : null;
}
