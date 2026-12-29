import { useQuery } from "@tanstack/react-query";
import { Link, router } from "expo-router";
import { ArrowLeft } from "lucide-react-native";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { FlatList, Text, View } from "react-native";
import { Pressable } from "../components/Pressable";
import { COLORS, EmptyState, Input, Poster, Screen } from "../components/ui";
import { imageUrl } from "../lib/api";
import { shelfCard } from "../lib/books";
import { librariesQuery, searchQuery } from "../lib/queries";
import { ui } from "../lib/scale";
import { IS_TV, TV_EDGE, tvTail } from "../lib/tv";

/** Over the tabs (a tab of its own reset the tabs to Home on Android). */
export default function SearchScreen() {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), 300);
    return () => clearTimeout(timer);
  }, [text]);
  const results = useQuery(searchQuery(q));
  const libraries = useQuery({ ...librariesQuery, enabled: !IS_TV });
  const hasBooks = !!libraries.data?.some((l) => l.kind === "books");
  const items = [
    ...(results.data?.movies ?? []).map((m) => ({
      key: `m${m.id}`,
      href: `/movie/${m.id}`,
      title: m.title,
      line: m.year,
      poster: imageUrl(m.poster_path, "w185"),
    })),
    ...(results.data?.series ?? []).map((s) => ({
      key: `s${s.id}`,
      href: `/series/${s.id}`,
      title: s.title,
      line: s.year,
      poster: imageUrl(s.poster_path, "w185"),
    })),
    // A TV doesn't show books (D131).
    ...(IS_TV ? [] : (results.data?.books ?? [])).map((b) => {
      const { subtitle, ...card } = shelfCard(t, b);
      return { ...card, line: subtitle };
    }),
  ];
  return (
    <Screen>
      <View className="gap-3 p-4">
        <View className="flex-row items-center gap-3">
          <Pressable
            testID="back"
            accessibilityRole="button"
            accessibilityLabel={t("common.back")}
            hitSlop={8}
            onPress={() => (router.canGoBack() ? router.back() : router.replace("/home"))}
            className="size-10 items-center justify-center rounded-full bg-surface-2 active:opacity-70"
          >
            <ArrowLeft color={COLORS.fg} size={ui(20)} />
          </Pressable>
          <Text className="text-2xl font-bold text-fg">{t("nav.search")}</Text>
        </View>
        <Input
          testID="search"
          value={text}
          onChangeText={setText}
          placeholder={t(hasBooks ? "search.placeholderBooks" : "search.placeholder")}
          autoFocus
          returnKeyType="search"
        />
      </View>
      <FlatList
        fadingEdgeLength={TV_EDGE}
        data={items}
        keyExtractor={(i) => i.key}
        contentContainerClassName={`gap-2 px-4 ${tvTail("pb-8")}`}
        ListEmptyComponent={
          q && results.isFetched ? (
            <EmptyState title={t("search.noResults", { query: q })} />
          ) : undefined
        }
        renderItem={({ item }) => (
          <Link href={item.href as never} asChild>
            <Pressable className="flex-row items-center gap-3 rounded-xl bg-surface p-2 active:opacity-70">
              <Poster uri={item.poster} className="w-12" />
              <View className="flex-1">
                <Text numberOfLines={1} className="font-medium text-fg">
                  {item.title}
                </Text>
                {item.line ? <Text className="text-xs text-faint">{item.line}</Text> : null}
              </View>
            </Pressable>
          </Link>
        )}
      />
    </Screen>
  );
}
