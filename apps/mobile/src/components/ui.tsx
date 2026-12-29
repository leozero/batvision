import { Image } from "expo-image";
import { router } from "expo-router";
import { BookmarkCheck, BookOpen, Check, Film, HardDriveDownload } from "lucide-react-native";
import {
  type ComponentProps,
  cloneElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Text, TextInput, type TextInputProps, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { Schemas } from "../lib/api";
import { COLORS } from "../lib/colors";
import { ui } from "../lib/scale";
import { useSyncState } from "../lib/sync";
import { IS_TV, TV_SIZE } from "../lib/tv";
import { Pressable, useFocusRing } from "./Pressable";

export { COLORS };

export function Screen({
  children,
  edges,
}: {
  children: ReactNode;
  edges?: ComponentProps<typeof SafeAreaView>["edges"];
}) {
  return (
    // A TV may cut the screen's edges (overscan): its screens keep clear of the top.
    <SafeAreaView className={`flex-1 bg-bg ${IS_TV ? "pt-4" : ""}`} edges={edges ?? ["top"]}>
      {children}
    </SafeAreaView>
  );
}

export function Title({ children }: { children: ReactNode }) {
  return <Text className="text-2xl font-bold text-fg">{children}</Text>;
}

export function Muted({ children, className }: { children: ReactNode; className?: string }) {
  return <Text className={`text-sm text-muted ${className ?? ""}`}>{children}</Text>;
}

type ButtonProps = {
  children: ReactNode;
  onPress?: () => void;
  variant?: "primary" | "ghost" | "danger";
  loading?: boolean;
  disabled?: boolean;
  icon?: ReactNode;
  testID?: string;
  /** On a TV, the remote starts on this button (D112). */
  tvFocus?: boolean;
};

export function Button({
  children,
  onPress,
  variant = "ghost",
  loading,
  disabled,
  icon,
  testID,
  tvFocus,
}: ButtonProps) {
  if (IS_TV)
    return (
      <TvButton
        variant={variant}
        loading={loading}
        disabled={disabled}
        icon={icon}
        testID={testID}
        tvFocus={tvFocus}
        onPress={onPress}
      >
        {children}
      </TvButton>
    );
  const tone =
    variant === "primary" ? "bg-accent" : variant === "danger" ? "bg-danger/15" : "bg-surface-2";
  const text =
    variant === "primary" ? "text-accent-ink" : variant === "danger" ? "text-danger" : "text-fg";
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      onPress={onPress}
      hasTVPreferredFocus={tvFocus}
      disabled={disabled || loading}
      className={`flex-row items-center justify-center gap-2 rounded-xl px-4 py-3 active:opacity-70 ${tone} ${disabled ? "opacity-50" : ""}`}
    >
      {loading ? (
        <ActivityIndicator color={variant === "primary" ? COLORS.accentInk : COLORS.fg} />
      ) : (
        icon
      )}
      {typeof children === "string" ? (
        <Text className={`font-semibold ${text}`}>{children}</Text>
      ) : (
        children
      )}
    </Pressable>
  );
}

/**
 * A button on a TV (D128): seen from the couch, only the one under the remote is amber,
 * a little bigger; the others are pale, the main one with amber text. A pill, 40 points
 * high, its text at 15.
 */
function TvButton({
  children,
  onPress,
  variant = "ghost",
  loading,
  disabled,
  icon,
  testID,
  tvFocus,
}: ButtonProps) {
  const [focused, setFocused] = useState(false);
  const color = focused
    ? variant === "danger"
      ? COLORS.bg
      : COLORS.accentInk
    : variant === "primary"
      ? COLORS.accent
      : variant === "danger"
        ? COLORS.danger
        : COLORS.fg;
  const background = focused
    ? variant === "danger"
      ? COLORS.danger
      : COLORS.accent
    : variant === "danger"
      ? "rgba(240,97,109,0.15)"
      : "rgba(244,244,246,0.12)";
  // Its icon takes the button's text color.
  const tinted = isValidElement(icon)
    ? cloneElement(icon as ReactElement<{ color?: string }>, { color })
    : icon;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      onPress={onPress}
      hasTVPreferredFocus={tvFocus}
      disabled={disabled || loading}
      noRing
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={{
        height: 40,
        paddingHorizontal: 20,
        borderRadius: 20,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
        backgroundColor: background,
        opacity: disabled ? 0.5 : 1,
        transform: focused ? [{ scale: 1.05 }] : undefined,
      }}
    >
      {loading ? <ActivityIndicator color={color} /> : tinted}
      {typeof children === "string" ? (
        <Text style={{ color, fontSize: TV_SIZE.body, fontWeight: focused ? "800" : "700" }}>
          {children}
        </Text>
      ) : (
        children
      )}
    </Pressable>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View className="gap-1.5">
      <Text className="text-sm font-medium text-muted">{label}</Text>
      {children}
    </View>
  );
}

export function Input({ onFocus, onBlur, ...props }: TextInputProps) {
  // A TV shows which field the remote is on before its keyboard opens (D112).
  const [focused, setFocused] = useState(false);
  return (
    <TextInput
      placeholderTextColor={COLORS.faint}
      className={`rounded-xl border bg-surface px-4 py-3 text-base text-fg ${
        IS_TV && focused ? "border-accent" : "border-line"
      }`}
      onFocus={(e) => {
        setFocused(true);
        onFocus?.(e);
      }}
      onBlur={(e) => {
        setFocused(false);
        onBlur?.(e);
      }}
      {...props}
    />
  );
}

export function ErrorText({ children }: { children: ReactNode }) {
  if (!children) return null;
  return <Text className="text-sm text-danger">{children}</Text>;
}

export function ProgressBar({ value, className }: { value: number; className?: string }) {
  return (
    <View className={`h-1.5 overflow-hidden rounded-full bg-surface-2 ${className ?? ""}`}>
      <View
        className="h-full rounded-full bg-accent"
        style={{ width: `${Math.round(Math.min(1, Math.max(0, value)) * 100)}%` }}
      />
    </View>
  );
}

export function Badge({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: "neutral" | "accent" | "success";
}) {
  const bg =
    tone === "accent" ? "bg-accent/15" : tone === "success" ? "bg-success/15" : "bg-surface-2";
  const fg = tone === "accent" ? "text-accent" : tone === "success" ? "text-success" : "text-muted";
  return (
    <View className={`flex-row items-center gap-1 self-start rounded-full px-2.5 py-1 ${bg}`}>
      {typeof children === "string" ? (
        <Text className={`text-xs font-semibold ${fg}`}>{children}</Text>
      ) : (
        children
      )}
    </View>
  );
}

/** What a poster shows in its corners: watched, in the watchlist, on this phone. */
export type PosterBadges = {
  kind: "movie" | "series" | "book" | "book-series";
  id: number;
  watched?: boolean;
  inWatchlist?: boolean;
  /** Books left to read in a series. */
  unread?: number;
};

/** The movie or the book, or an episode or a volume of the series, is on this phone. */
function useDownloaded(badges: PosterBadges | undefined) {
  const { items } = useSyncState();
  if (!badges) return false;
  const { kind, id } = badges;
  const inSeries = kind === "series" ? "episode" : kind === "book-series" ? "book" : null;
  return items.some(
    (i) =>
      i.status === "done" &&
      (inSeries ? i.kind === inSeries && i.meta.seriesId === id : i.kind === kind && i.id === id),
  );
}

function CornerBadge({ children }: { children: ReactNode }) {
  return (
    <View className="size-6 items-center justify-center rounded-full bg-black/70">{children}</View>
  );
}

/** Poster with a fallback icon; `progress` draws the resume bar. */
export function Poster({
  uri,
  progress,
  className,
  badges,
  icon = badges?.kind.startsWith("book") ? "book" : "film",
}: {
  uri?: string | null;
  progress?: number;
  className?: string;
  badges?: PosterBadges;
  /** Shown when there's no picture. */
  icon?: "book" | "film";
}) {
  const downloaded = useDownloaded(badges);
  const [failed, setFailed] = useState<string | null>(null);
  // On a TV, the ring around the poster the remote is on (D112).
  const ring = useFocusRing();
  return (
    <View
      style={ring}
      className={`aspect-[2/3] overflow-hidden rounded-card bg-surface-2 ${className ?? ""}`}
    >
      {uri && uri !== failed ? (
        <Image
          source={{ uri }}
          style={{ width: "100%", height: "100%" }}
          contentFit="cover"
          transition={200}
          // A book without a cover.
          onError={() => setFailed(uri)}
        />
      ) : (
        <View className="flex-1 items-center justify-center">
          {icon === "book" ? (
            <BookOpen color={COLORS.faint} size={ui(28)} />
          ) : (
            <Film color={COLORS.faint} size={ui(28)} />
          )}
        </View>
      )}
      {badges?.inWatchlist || downloaded ? (
        <View className="absolute left-1.5 top-1.5 flex-row gap-1">
          {badges?.inWatchlist ? (
            <CornerBadge>
              <BookmarkCheck color={COLORS.accent} size={ui(13)} />
            </CornerBadge>
          ) : null}
          {downloaded ? (
            <CornerBadge>
              <HardDriveDownload color={COLORS.fg} size={ui(13)} />
            </CornerBadge>
          ) : null}
        </View>
      ) : null}
      {badges?.watched ? (
        <View className="absolute right-1.5 top-1.5 size-6 items-center justify-center rounded-full bg-accent">
          <Check color={COLORS.accentInk} size={ui(14)} strokeWidth={3} />
        </View>
      ) : badges?.unread ? (
        <View className="absolute right-1.5 top-1.5 rounded-full bg-black/70 px-2 py-0.5">
          <Text className="text-xs font-semibold text-fg">{badges.unread}</Text>
        </View>
      ) : null}
      {progress ? (
        <View className="absolute inset-x-2 bottom-2">
          <ProgressBar value={progress} />
        </View>
      ) : null}
    </View>
  );
}

export function Loading() {
  return (
    <View className="flex-1 items-center justify-center bg-bg">
      <ActivityIndicator color={COLORS.accent} size="large" />
    </View>
  );
}

/** A screen whose data didn't load: says so, with a way back and another try. */
export function LoadError({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <Screen>
      <View className="flex-1 justify-center">
        <EmptyState title={t("common.loadError")}>
          <View className="flex-row gap-3">
            <Button onPress={() => (router.canGoBack() ? router.back() : router.replace("/home"))}>
              {t("common.back")}
            </Button>
            <Button variant="primary" onPress={onRetry}>
              {t("common.retry")}
            </Button>
          </View>
        </EmptyState>
      </View>
    </Screen>
  );
}

export function EmptyState({
  icon,
  title,
  children,
}: {
  icon?: ReactNode;
  title: string;
  children?: ReactNode;
}) {
  return (
    <View className="items-center gap-3 px-8 py-16">
      {icon}
      {/* The full width, not its own: a text sized to itself can be cut on Android. */}
      <Text className="w-full text-center text-base font-semibold text-fg">{title}</Text>
      {children}
    </View>
  );
}

/** "★ 7,8": green from 7/10, red under 5/10, like the web (D59). */
export function Rating({ ratings }: { ratings: Schemas["Rating"][] | null | undefined }) {
  const { i18n } = useTranslation();
  const rating = ratings?.find((r) => r.source === "tmdb") ?? ratings?.[0];
  if (!rating) return null;
  const outOf10 = (rating.value / rating.scale) * 10;
  const tone = outOf10 >= 7 ? "text-success" : outOf10 < 5 ? "text-danger" : "text-fg";
  const value = rating.value.toLocaleString(i18n.language, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  return <Text className={`text-sm font-semibold ${tone}`}>★ {value}</Text>;
}
