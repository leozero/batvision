import { router } from "expo-router";
import { ArrowLeft } from "lucide-react-native";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { ui } from "../lib/scale";
import { Pressable } from "./Pressable";
import { COLORS, Muted, Poster } from "./ui";

/** The top of a series' or a book's page: its cover, its facts, what can be done with it. */
export function BookHeader({
  cover,
  title,
  facts,
  summary,
  children,
}: {
  cover: string;
  title: string;
  facts: (string | null | undefined)[];
  summary?: string | null;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <View className="gap-4">
      <Pressable
        testID="back"
        accessibilityRole="button"
        accessibilityLabel={t("common.back")}
        hitSlop={8}
        onPress={() => (router.canGoBack() ? router.back() : router.replace("/books"))}
        className="size-10 items-center justify-center rounded-full bg-surface-2 active:opacity-70"
      >
        <ArrowLeft color={COLORS.fg} size={ui(20)} />
      </Pressable>
      <View className="flex-row gap-4">
        <Poster uri={cover} className="w-32" badges={{ kind: "book", id: 0 }} />
        <View className="flex-1 gap-2">
          <Text testID="title" className="text-2xl font-bold text-fg">
            {title}
          </Text>
          <Muted>{facts.filter(Boolean).join(" · ")}</Muted>
        </View>
      </View>
      {children}
      {summary ? <Text className="text-base leading-6 text-muted">{summary}</Text> : null}
    </View>
  );
}
