import { useQuery } from "@tanstack/react-query";
import { useLocalSearchParams } from "expo-router";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { Button, EmptyState, Loading, Screen } from "../../components/ui";
import { useErrorText } from "../../lib/errors";
import { openBookQuery } from "../../lib/queries";
import { ComicReader } from "../../reader/ComicReader";
import { EpubReader } from "../../reader/EpubReader";
import { leave } from "../../reader/frame";

/** Opens a book in the reader it needs (D131), from this device when it's kept here (D132). */
export default function ReadScreen() {
  const id = Number(useLocalSearchParams<{ id: string }>().id);
  // The next volume replaces this one: everything starts anew.
  return <Reader key={id} id={id} />;
}

function Reader({ id }: { id: number }) {
  const { t } = useTranslation();
  const errorText = useErrorText();
  const { data: source, error, refetch } = useQuery(openBookQuery(id));
  if (source) {
    const { open, local } = source;
    const reload = () => void refetch();
    return open.epub ? (
      <EpubReader open={open} local={local} content={open.epub} onReload={reload} />
    ) : (
      <ComicReader open={open} local={local} onReload={reload} />
    );
  }
  if (!error) return <Loading />;
  return (
    <Screen>
      <View className="flex-1 justify-center gap-3 p-6">
        <EmptyState title={errorText(error) ?? t("common.loadError")} />
        <Button variant="primary" onPress={() => void refetch()}>
          {t("common.retry")}
        </Button>
        <Button onPress={() => leave({ id, series_id: null })}>{t("common.back")}</Button>
      </View>
    </Screen>
  );
}
