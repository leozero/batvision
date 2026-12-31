import { secondLine, shortTitle, volumeLabel } from "@batvision/core/books";
import { router } from "expo-router";
import { BookOpen, Check } from "lucide-react-native";
import { memo, type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { FlatList, ScrollView, Text, View } from "react-native";
import { type Schemas, serverUrl } from "../../lib/api";
import { readLabel } from "../../lib/books";
import { COLORS } from "../../lib/colors";
import { useSetRead } from "../../lib/queries";
import { TV_EDGE, TV_SIZE } from "../../lib/tv";
import { takeHold, useHold } from "../../lib/tvHold";
import { Pressable } from "../Pressable";
import { Sheet } from "../Sheet";
import { Button, ErrorText, Poster } from "../ui";
import { TvDetailHero, TvMeta } from "./TvDetail";

type Book = Schemas["BookSummary"];

/** The whole screen: a list alone at the root of a route gets no height. */
function Page({ children }: { children: ReactNode }) {
  return <View style={{ flex: 1, backgroundColor: COLORS.bg }}>{children}</View>;
}

/** How far in the book. */
function Progress({ value }: { value: number }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 9 }}>
      <View style={{ width: 150, height: 4, borderRadius: 2, backgroundColor: "#f4f4f638" }}>
        <View
          style={{
            width: `${Math.round(value * 100)}%`,
            height: 4,
            borderRadius: 2,
            backgroundColor: COLORS.accent,
          }}
        />
      </View>
      <Text style={{ color: "#c9c9d3", fontSize: TV_SIZE.small }}>{Math.round(value * 100)} %</Text>
    </View>
  );
}

/** A lone book's page on a TV (D137). */
export function TvBook({ b }: { b: Schemas["BookDetail"] }) {
  const { t } = useTranslation();
  const setRead = useSetRead();
  return (
    <Page>
      <ScrollView contentContainerStyle={{ paddingBottom: 60 }}>
        <TvDetailHero
          cover={serverUrl(b.cover_url)}
          title={b.title}
          meta={
            <TvMeta
              parts={[
                b.subtitle,
                volumeLabel(t, b.number),
                b.author,
                b.year ? String(b.year) : null,
                b.page_count ? t("books.pages", { count: b.page_count }) : null,
              ]}
            />
          }
          overview={b.summary}
          actions={
            b.problem ? (
              <ErrorText>{t(`books.${b.problem}`)}</ErrorText>
            ) : (
              <>
                <Button
                  testID="read"
                  variant="primary"
                  tvFocus
                  icon={<BookOpen color={COLORS.accentInk} size={16} />}
                  onPress={() => router.push(`/read/${b.id}`)}
                >
                  {t(b.progress > 0 ? "books.resume" : "books.read")}
                </Button>
                <Button
                  testID="mark-read"
                  loading={setRead.isPending}
                  icon={<Check color={COLORS.fg} size={16} />}
                  onPress={() => setRead.mutate({ kind: "book", id: b.id, read: !b.read })}
                >
                  {t(b.read ? "books.markUnread" : "books.markRead")}
                </Button>
              </>
            )
          }
          footer={
            <>
              {b.progress > 0 ? <Progress value={b.progress} /> : null}
              <ErrorText>{setRead.error ? t("common.loadError") : null}</ErrorText>
            </>
          }
        />
      </ScrollView>
    </Page>
  );
}

const COLUMNS = 7;
const GAP = 18;
const SIDE = 48;
/** A TV is always 960 points wide (D128). */
const COVER = Math.floor((960 - 2 * SIDE - (COLUMNS - 1) * GAP) / COLUMNS);

const Volume = memo(function Volume({
  book,
  onOpen,
}: {
  book: Book;
  onOpen: (book: Book, held: boolean) => void;
}) {
  const { t } = useTranslation();
  const [focused, setFocused] = useState(false);
  return (
    <View style={{ width: COVER, opacity: book.problem ? 0.4 : 1 }}>
      <Pressable
        testID={`volume-${book.id}`}
        accessibilityRole="button"
        accessibilityLabel={shortTitle(t, book)}
        ringOnChild
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onPress={() => onOpen(book, takeHold())}
      >
        <Poster
          uri={serverUrl(book.cover_url)}
          progress={book.progress || undefined}
          badges={{ kind: "book", id: book.id, watched: book.read }}
        />
      </Pressable>
      <Text
        numberOfLines={1}
        style={{
          marginTop: 10,
          color: focused ? COLORS.fg : "#c9c9d3",
          fontSize: 13,
          fontWeight: focused ? "800" : "600",
        }}
      >
        {shortTitle(t, book)}
      </Text>
      <Text numberOfLines={1} style={{ color: COLORS.faint, fontSize: TV_SIZE.small }}>
        {secondLine(t, book) ??
          (book.page_count ? t("books.pages", { count: book.page_count }) : "")}
      </Text>
    </View>
  );
});

/**
 * A series of books on a TV (D137): the volume to read now, then all of them; OK opens one,
 * holding OK marks it as read.
 */
export function TvBookSeries({ s }: { s: Schemas["BookSeriesDetail"] }) {
  const { t } = useTranslation();
  const setRead = useSetRead();
  useHold();
  const [first] = s.books;
  const next = s.books.find((b) => b.id === s.next_id) ?? first;
  const allRead = s.books.every((b) => b.read);
  // The volume whose menu is open: held, or not to be read.
  const [menu, setMenu] = useState<Book | null>(null);
  const open = (book: Book, held: boolean) => {
    if (held || book.problem) setMenu(book);
    else router.push(`/read/${book.id}`);
  };
  if (!first || !next) return null;
  return (
    <Page>
      <FlatList
        fadingEdgeLength={TV_EDGE}
        contentContainerStyle={{ gap: 22, paddingBottom: 110 }}
        columnWrapperStyle={{ gap: GAP, paddingHorizontal: SIDE }}
        data={s.books}
        numColumns={COLUMNS}
        keyExtractor={(b) => String(b.id)}
        ListHeaderComponent={
          <TvDetailHero
            cover={serverUrl(next.cover_url)}
            title={s.title}
            meta={<TvMeta parts={[s.author, t("books.count", { count: s.books.length })]} />}
            overview={s.summary}
            actions={
              <>
                <Button
                  testID="read"
                  variant="primary"
                  tvFocus
                  icon={<BookOpen color={COLORS.accentInk} size={16} />}
                  onPress={() => router.push(`/read/${next.id}`)}
                >
                  {readLabel(t, next)}
                </Button>
                <Button
                  testID="mark-all"
                  loading={setRead.isPending}
                  icon={<Check color={COLORS.fg} size={16} />}
                  onPress={() => setRead.mutate({ kind: "series", id: s.id, read: !allRead })}
                >
                  {t(allRead ? "books.markUnread" : "books.markAllRead")}
                </Button>
              </>
            }
            footer={
              <>
                {next.progress > 0 ? <Progress value={next.progress} /> : null}
                <ErrorText>{setRead.error ? t("common.loadError") : null}</ErrorText>
              </>
            }
          />
        }
        renderItem={({ item }) => <Volume book={item} onOpen={open} />}
      />
      <Sheet open={!!menu} onClose={() => setMenu(null)} title={menu ? shortTitle(t, menu) : ""}>
        {menu?.problem ? <ErrorText>{t(`books.${menu.problem}`)}</ErrorText> : null}
        {menu ? (
          <Button
            testID="mark-volume"
            tvFocus
            icon={<Check color={COLORS.fg} size={16} />}
            onPress={() => {
              setRead.mutate({ kind: "book", id: menu.id, read: !menu.read });
              setMenu(null);
            }}
          >
            {t(menu.read ? "books.markUnread" : "books.markRead")}
          </Button>
        ) : null}
      </Sheet>
    </Page>
  );
}
