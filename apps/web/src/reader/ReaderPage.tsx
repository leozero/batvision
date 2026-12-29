import { useQuery } from "@tanstack/react-query";
import { useParams, useRouter } from "@tanstack/react-router";
import { BookX } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, EmptyState, Spinner } from "../components/ui";
import { errorText } from "../lib/errors";
import { openBookQuery } from "../lib/queries";
import { ComicReader } from "./ComicReader";
import { EpubReader } from "./EpubReader";

/** Opens a book in the reader it needs (D130). */
export function ReaderPage() {
  const { t } = useTranslation();
  const router = useRouter();
  const { id } = useParams({ strict: false }) as { id: string };
  const { data: open, error, refetch } = useQuery(openBookQuery(Number(id)));
  if (open) {
    const reload = () => void refetch();
    return open.epub ? (
      <EpubReader open={open} content={open.epub} onReload={reload} />
    ) : (
      <ComicReader open={open} onReload={reload} />
    );
  }
  return (
    <div className="flex min-h-dvh items-center justify-center">
      {error ? (
        <EmptyState icon={<BookX className="size-8" />} title={errorText(t, error)}>
          <div className="mt-2 flex gap-3">
            <Button onClick={() => router.history.back()}>{t("common.back")}</Button>
            <Button variant="primary" onClick={() => void refetch()}>
              {t("common.retry")}
            </Button>
          </div>
        </EmptyState>
      ) : (
        <Spinner className="size-8 text-accent" />
      )}
    </div>
  );
}
