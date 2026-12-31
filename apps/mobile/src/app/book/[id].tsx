import { volumeLabel } from "@batvision/core/books";
import { formatBytes } from "@batvision/core/bytes";
import { useQuery } from "@tanstack/react-query";
import { router, useLocalSearchParams } from "expo-router";
import { BookOpen, Check, Download } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { ScrollView, View } from "react-native";
import { BookHeader } from "../../components/BookHeader";
import { LocalMark } from "../../components/Detail";
import { TvBook } from "../../components/tv/TvBook";
import {
  Button,
  COLORS,
  ErrorText,
  LoadError,
  Loading,
  ProgressBar,
  Screen,
} from "../../components/ui";
import { serverUrl } from "../../lib/api";
import { useErrorText } from "../../lib/errors";
import { bookQuery, useKeepBook, useSetRead } from "../../lib/queries";
import { ui } from "../../lib/scale";
import { useLocalItem } from "../../lib/sync";
import { IS_TV } from "../../lib/tv";

/** A book that isn't in a series (D130). */
export default function BookScreen() {
  const { t, i18n } = useTranslation();
  const id = Number(useLocalSearchParams<{ id: string }>().id);
  const book = useQuery(bookQuery(id));
  const setRead = useSetRead();
  const errorText = useErrorText();
  const download = useKeepBook();
  const local = useLocalItem("book", id);
  const asked = download.asked.includes(id);
  if (book.isPending) return <Loading />;
  const b = book.data;
  if (!b) return <LoadError onRetry={() => void book.refetch()} />;
  if (IS_TV) return <TvBook b={b} />;
  return (
    <Screen>
      <ScrollView contentContainerClassName="pb-10">
        <View className="w-full max-w-3xl self-center p-4">
          <BookHeader
            cover={serverUrl(b.cover_url)}
            title={b.title}
            facts={[
              b.subtitle,
              volumeLabel(t, b.number),
              b.author,
              b.year ? String(b.year) : null,
              b.page_count ? t("books.pages", { count: b.page_count }) : null,
              `${b.format.toUpperCase()} (${formatBytes(b.size_bytes, i18n.language)})`,
            ]}
            summary={b.summary}
          >
            {b.problem ? (
              <ErrorText>{t(`books.${b.problem}`)}</ErrorText>
            ) : (
              <>
                {b.progress > 0 ? <ProgressBar value={b.progress} /> : null}
                <Button
                  testID="read"
                  variant="primary"
                  icon={<BookOpen color={COLORS.accentInk} size={ui(18)} />}
                  onPress={() => router.push(`/read/${id}`)}
                >
                  {t(b.progress > 0 ? "books.resume" : "books.read")}
                </Button>
                {local ? (
                  <LocalMark kind="book" id={id} />
                ) : (
                  <Button
                    testID="download"
                    icon={<Download color={COLORS.fg} size={ui(18)} />}
                    loading={download.isPending}
                    disabled={asked}
                    onPress={() => download.keep(id)}
                  >
                    {t(asked ? "mobile.bookRequested" : "mobile.downloadHere")}
                  </Button>
                )}
                <ErrorText>{download.error ? errorText(download.error) : null}</ErrorText>
                <Button
                  testID="mark-read"
                  loading={setRead.isPending}
                  icon={<Check color={COLORS.fg} size={ui(18)} />}
                  onPress={() => setRead.mutate({ kind: "book", id, read: !b.read })}
                >
                  {t(b.read ? "books.markUnread" : "books.markRead")}
                </Button>
                <ErrorText>{setRead.error ? t("common.loadError") : null}</ErrorText>
              </>
            )}
          </BookHeader>
        </View>
      </ScrollView>
    </Screen>
  );
}
