import { secondLine, shortTitle } from "@batvision/core/books";
import { useQuery } from "@tanstack/react-query";
import { router, useLocalSearchParams } from "expo-router";
import { BookOpen, Check, ChevronDown, Download } from "lucide-react-native";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, ScrollView, Text, View } from "react-native";
import { BookHeader } from "../../components/BookHeader";
import { Pressable } from "../../components/Pressable";
import { ChoiceList, Sheet } from "../../components/Sheet";
import {
  Button,
  COLORS,
  ErrorText,
  LoadError,
  Loading,
  Muted,
  Poster,
  Screen,
} from "../../components/ui";
import { type Schemas, serverUrl } from "../../lib/api";
import { useErrorText } from "../../lib/errors";
import { useMeasuredGrid } from "../../lib/layout";
import { bookSeriesQuery, useKeepBook, useKeepVolumes, useSetRead } from "../../lib/queries";
import { ui } from "../../lib/scale";
import { session } from "../../lib/session";
import { useSyncState } from "../../lib/sync";
import { IS_TV } from "../../lib/tv";

/** Volumes kept ahead on this device (D133). */
const VOLUMES = ["1", "2", "3", "5", "10", "all"] as const;
type Volumes = (typeof VOLUMES)[number];

/** A series of books (D130): the volume to read next, then all of them. */
export default function BookSeriesScreen() {
  const { t } = useTranslation();
  const id = Number(useLocalSearchParams<{ id: string }>().id);
  const series = useQuery(bookSeriesQuery(id));
  const setRead = useSetRead();
  const errorText = useErrorText();
  const download = useKeepBook();
  const keepVolumes = useKeepVolumes();
  const [volumes, setVolumes] = useState<Volumes | null>(null);
  const [picking, setPicking] = useState(false);
  const { items } = useSyncState();
  const grid = useMeasuredGrid(32);
  if (series.isPending) return <Loading />;
  const s = series.data;
  const first = s?.books[0];
  if (!s || !first) return <LoadError onRetry={() => void series.refetch()} />;
  const next = s.books.find((b) => b.id === s.next_id) ?? first;
  const allRead = s.books.every((b) => b.read);

  const canKeep = (book: Schemas["BookSummary"]) =>
    !IS_TV && !book.problem && !items.some((i) => i.kind === "book" && i.id === book.id);
  const volumesLabel = (v: Volumes) =>
    v === "all" ? t("downloads.allNextVolumes") : t("downloads.nextVolumes", { count: Number(v) });
  const keepNext = (v: Volumes) => {
    const deviceId = session().deviceId;
    if (deviceId == null) return;
    keepVolumes.mutate(
      {
        device_id: deviceId,
        series_id: id,
        count: v === "all" ? null : Number(v),
        all: v === "all",
      },
      { onSuccess: () => setVolumes(v) },
    );
  };
  /** The engine has taken them up: each cover tells the rest. */
  const arrived = items.some(
    (i) => i.kind === "book" && i.source === "rolling" && i.meta.seriesId === id,
  );
  const failed = download.error ?? keepVolumes.error;
  /** Held: the volume's own menu, as there's no room for a button on each cover. */
  const menu = (book: Schemas["BookSummary"]) =>
    Alert.alert(shortTitle(t, book), undefined, [
      {
        text: t(book.read ? "books.markUnread" : "books.markRead"),
        onPress: () => setRead.mutate({ kind: "book", id: book.id, read: !book.read }),
      },
      ...(canKeep(book)
        ? [{ text: t("mobile.downloadHere"), onPress: () => download.keep(book.id) }]
        : []),
      { text: t("common.cancel"), style: "cancel" },
    ]);

  return (
    <Screen>
      <ScrollView contentContainerClassName="pb-10">
        <View className="w-full max-w-3xl gap-6 self-center p-4">
          <BookHeader
            cover={serverUrl(first.cover_url)}
            title={s.title}
            facts={[s.author, t("books.count", { count: s.books.length })]}
            summary={s.summary}
          >
            <Button
              testID="read"
              variant="primary"
              icon={<BookOpen color={COLORS.accentInk} size={ui(18)} />}
              onPress={() => router.push(`/read/${next.id}`)}
            >
              {next.progress > 0
                ? t("books.resume")
                : next.number !== null && next.number !== undefined
                  ? t("books.readVolume", { number: next.number })
                  : t("books.read")}
            </Button>
            <Button
              testID="mark-all"
              loading={setRead.isPending}
              icon={<Check color={COLORS.fg} size={ui(18)} />}
              onPress={() => setRead.mutate({ kind: "series", id: s.id, read: !allRead })}
            >
              {t(allRead ? "books.markUnread" : "books.markAllRead")}
            </Button>
            {/* A TV reads nothing (D131). */}
            {IS_TV ? null : (
              <Button
                testID="keep-volumes"
                loading={keepVolumes.isPending}
                icon={<Download color={COLORS.fg} size={ui(18)} />}
                onPress={() => setPicking(true)}
              >
                <View className="flex-row items-center gap-1">
                  <Text numberOfLines={1} className="shrink font-semibold text-fg">
                    {volumes ? volumesLabel(volumes) : t("mobile.downloadHere")}
                  </Text>
                  <ChevronDown color={COLORS.muted} size={ui(16)} />
                </View>
              </Button>
            )}
            {volumes && !arrived ? <Muted>{t("mobile.bookRequested")}</Muted> : null}
            <ErrorText>
              {setRead.error ? t("common.loadError") : failed ? errorText(failed) : null}
            </ErrorText>
          </BookHeader>
          <View onLayout={grid.onLayout} className="flex-row flex-wrap gap-3">
            {s.books.map((book) => (
              <Pressable
                key={book.id}
                testID={`volume-${book.id}`}
                accessibilityRole="button"
                accessibilityHint={book.problem ? t(`books.${book.problem}`) : undefined}
                accessibilityActions={[
                  { name: "read", label: t(book.read ? "books.markUnread" : "books.markRead") },
                  ...(canKeep(book) ? [{ name: "keep", label: t("mobile.downloadHere") }] : []),
                ]}
                onAccessibilityAction={(e) =>
                  e.nativeEvent.actionName === "keep"
                    ? download.keep(book.id)
                    : setRead.mutate({ kind: "book", id: book.id, read: !book.read })
                }
                onPress={() =>
                  book.problem
                    ? Alert.alert(shortTitle(t, book), t(`books.${book.problem}`))
                    : router.push(`/read/${book.id}`)
                }
                onLongPress={() => menu(book)}
                style={{ width: grid.itemWidth, opacity: book.problem ? 0.4 : 1 }}
                className="active:opacity-70"
                ringOnChild
              >
                <Poster
                  uri={serverUrl(book.cover_url)}
                  progress={book.progress || undefined}
                  badges={{ kind: "book", id: book.id, watched: book.read }}
                />
                <Text numberOfLines={1} className="mt-1.5 text-xs font-medium text-fg">
                  {shortTitle(t, book)}
                </Text>
                <Text numberOfLines={1} className="text-xs text-faint">
                  {secondLine(t, book) ??
                    (book.page_count ? t("books.pages", { count: book.page_count }) : "")}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>
      </ScrollView>
      <Sheet
        testID="volumes-sheet"
        open={picking}
        onClose={() => setPicking(false)}
        title={t("mobile.downloadHere")}
        description={t("downloads.volumesHint")}
      >
        <ChoiceList
          value={volumes ?? ""}
          options={VOLUMES.map((v) => ({ value: v, label: volumesLabel(v) }))}
          onChange={(v) => {
            // "": nothing picked yet, never an option.
            if (v === "") return;
            setPicking(false);
            keepNext(v);
          }}
        />
      </Sheet>
    </Screen>
  );
}
