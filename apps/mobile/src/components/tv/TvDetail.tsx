import { Image } from "expo-image";
import { Star } from "lucide-react-native";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import type { Schemas } from "../../lib/api";
import { COLORS } from "../../lib/colors";
import { TV_SIZE } from "../../lib/tv";
import { timeLeft } from "../../lib/tvHome";

/** "★ 7,4" in amber, TMDB's rating first (D59). */
export function TvRating({ ratings }: { ratings: Schemas["Rating"][] | null | undefined }) {
  const { i18n } = useTranslation();
  const r = ratings?.find((x) => x.source === "tmdb") ?? ratings?.[0];
  if (!r) return null;
  const value = ((r.value / r.scale) * 10).toLocaleString(i18n.language, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Star color={COLORS.accent} fill={COLORS.accent} size={13} />
      <Text style={{ color: COLORS.accent, fontSize: 14, fontWeight: "600" }}>{value}</Text>
    </View>
  );
}

/** Year, runtime…, dotted, at the size the TV reads. */
export function TvMeta({
  parts,
  children,
}: {
  parts: (string | null | undefined)[];
  children?: ReactNode;
}) {
  const text = parts.filter(Boolean).join(" · ");
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
      {text ? (
        <Text style={{ color: "#c9c9d3", fontSize: 14, fontWeight: "500" }}>{text}</Text>
      ) : null}
      {children}
    </View>
  );
}

/** How far into it: a bar, the time left and when it would end ("ends at 22:41"). */
export function TvProgress({
  positionMs,
  durationMs,
}: {
  positionMs: number;
  durationMs: number | null | undefined;
}) {
  const { t, i18n } = useTranslation();
  const left = timeLeft(positionMs, durationMs, i18n.language);
  if (!left || !durationMs) return null;
  const end = new Date(Date.now() + durationMs - positionMs).toLocaleTimeString(i18n.language, {
    hour: "2-digit",
    minute: "2-digit",
  });
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 9 }}>
      <View
        style={{
          width: 150,
          height: 4,
          borderRadius: 2,
          backgroundColor: "rgba(244,244,246,0.22)",
        }}
      >
        <View
          style={{
            width: `${Math.round((positionMs / durationMs) * 100)}%`,
            height: 4,
            borderRadius: 2,
            backgroundColor: COLORS.accent,
          }}
        />
      </View>
      <Text style={{ color: "#c9c9d3", fontSize: TV_SIZE.small }}>
        {t("common.remaining", { time: left })} · {t("tv.endsAt", { time: end })}
      </Text>
    </View>
  );
}

/** A book's cover, over itself blurred: it has no wide picture. */
export function TvCover({
  uri,
  height,
  top,
  right,
}: {
  uri: string;
  height: number;
  top: number;
  right: number;
}) {
  return (
    <>
      <Image
        source={{ uri }}
        style={{ position: "absolute", inset: 0, opacity: 0.45 }}
        contentFit="cover"
        blurRadius={24}
        transition={300}
      />
      <Image
        source={{ uri }}
        style={{
          position: "absolute",
          top,
          right,
          height,
          width: (height * 2) / 3,
          borderRadius: 8,
          zIndex: 1,
        }}
        contentFit="cover"
        transition={300}
      />
    </>
  );
}

/**
 * The top of a movie or show page on a TV (D128): its picture over the whole screen, the
 * title, facts, summary and actions on the left, as on the web. The Back key leaves.
 */
export function TvDetailHero({
  backdrop,
  cover,
  kicker,
  title,
  meta,
  overview,
  actions,
  footer,
}: {
  backdrop?: string;
  /** A book's cover, instead of a wide picture. */
  cover?: string;
  kicker?: string | null;
  title: string;
  meta: ReactNode;
  overview?: string | null;
  /** The buttons, side by side, the first one under the remote. */
  actions: ReactNode;
  /** Under the buttons: the progress. */
  footer?: ReactNode;
}) {
  return (
    // With a picture, the rows start low, under most of it; without one, right away.
    <View style={{ minHeight: backdrop ? 420 : cover ? 350 : undefined }}>
      <View
        style={{ position: "absolute", top: 0, left: 0, right: 0, height: 540 }}
        pointerEvents="none"
      >
        {backdrop ? (
          <Image
            source={{ uri: backdrop }}
            style={{ width: "100%", height: "100%" }}
            contentFit="cover"
            transition={300}
          />
        ) : null}
        {cover ? <TvCover uri={cover} height={270} top={50} right={64} /> : null}
        <View
          style={{
            position: "absolute",
            inset: 0,
            experimental_backgroundImage:
              "linear-gradient(90deg, #09090c 0%, rgba(9,9,12,0.9) 32%, rgba(9,9,12,0.2) 64%, rgba(9,9,12,0) 100%)",
          }}
        />
        <View
          style={{
            position: "absolute",
            inset: 0,
            experimental_backgroundImage:
              "linear-gradient(0deg, #09090c 0%, #09090c 22%, rgba(9,9,12,0) 50%)",
          }}
        />
      </View>
      {/* The text keeps a column on the left; the buttons may run wider, on one line. */}
      <View style={{ paddingLeft: 48, paddingTop: 50, paddingBottom: 24, width: 800, gap: 11 }}>
        {kicker ? (
          <Text
            style={{
              color: COLORS.muted,
              fontSize: TV_SIZE.small,
              fontWeight: "700",
              letterSpacing: 1.6,
              textTransform: "uppercase",
            }}
          >
            {kicker}
          </Text>
        ) : null}
        <Text
          testID="title"
          numberOfLines={2}
          adjustsFontSizeToFit
          minimumFontScale={0.6}
          style={{
            maxWidth: 560,
            color: COLORS.fg,
            fontSize: 52,
            lineHeight: 56,
            fontWeight: "900",
            letterSpacing: -1,
          }}
        >
          {title}
        </Text>
        {meta}
        {overview ? (
          <Text
            numberOfLines={4}
            style={{ maxWidth: 480, color: "#dcdce3", fontSize: TV_SIZE.body, lineHeight: 22 }}
          >
            {overview}
          </Text>
        ) : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12, marginTop: 10 }}>
          {actions}
        </View>
        {footer}
      </View>
    </View>
  );
}

/** A row under the hero: its title and what scrolls sideways. */
export function TvSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={{ gap: 12, paddingTop: 8 }}>
      <Text style={{ color: "#c9c9d3", fontSize: 16, fontWeight: "700", paddingLeft: 48 }}>
        {title}
      </Text>
      {children}
    </View>
  );
}
