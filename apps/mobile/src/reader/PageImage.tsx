import { Image } from "expo-image";
import { ImageOff } from "lucide-react-native";
import { memo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Platform, StyleSheet, Text, View } from "react-native";
import { Button, COLORS } from "../components/ui";
import type { Schemas } from "../lib/api";
import { ui } from "../lib/scale";
import type { Size } from "./zoom";

// Android's cache bounds itself; iOS's would grow for a week.
if (Platform.OS === "ios") Image.configureCache({ maxDiskSize: 1024 ** 3 });

/** Android can't draw a picture of more than 100 MB. */
const LARGEST = 90_000_000;

/** A page at its size on screen, before it loads: nothing moves when it does. */
export const PageImage = memo(function PageImage({
  uri,
  cacheKey,
  size,
  page,
  sharp,
  attempt,
  onReload,
}: {
  uri: string;
  /** A page kept on this device: already on its disk, no second copy there (D132). */
  cacheKey?: string;
  size: Size;
  page?: Schemas["PageSize"];
  /** Enlarged: the whole picture, not one the size of the screen. */
  sharp?: boolean;
  /** Another number: what failed is asked again. */
  attempt: number;
  /** Tries again, with fresh addresses: they expire after a day or two. */
  onReload: () => void;
}) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState<string | null>(null);
  const request = `${attempt} ${uri}`;
  if (failed === request)
    return (
      <View
        accessibilityRole="alert"
        style={size}
        className="items-center justify-center gap-3 bg-surface p-4"
      >
        <ImageOff color={COLORS.faint} size={ui(28)} />
        <Text className="text-center text-sm text-muted">{t("reader.pageError")}</Text>
        <Button onPress={onReload}>{t("common.retry")}</Button>
      </View>
    );
  const whole = sharp && !!page && page.width * page.height * 4 < LARGEST;
  const picture = {
    source: { uri, cacheKey },
    cachePolicy: cacheKey ? ("memory" as const) : ("disk" as const),
    contentFit: "contain" as const,
    style: StyleSheet.absoluteFill,
  };
  return (
    <View style={size} className="bg-surface">
      <Image key={attempt} {...picture} onError={() => setFailed(request)} />
      {whole ? <Image {...picture} allowDownscaling={false} /> : null}
    </View>
  );
});
