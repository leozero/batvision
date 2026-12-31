import { bookProgress, chapterOf, placeAt } from "@batvision/core/books";
import { type EpubLayout, TEXT_SIZES, THEMES, type Theme } from "@batvision/core/epub";
import { File } from "expo-file-system";
import { AArrowDown, AArrowUp } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Linking, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { Pressable } from "../components/Pressable";
import { Button, COLORS, Loading } from "../components/ui";
import { type Schemas, serverUrl } from "../lib/api";
import { useKeys } from "../lib/input";
import { ui } from "../lib/scale";
import { session } from "../lib/session";
import { IS_TV } from "../lib/tv";
import { BarButton, Chips, EndCard, PositionBar, ReaderFrame } from "./frame";
import { readerHtml } from "./page/html";
import type { FileForm, FromPage, Look, Place, ToPage } from "./page/messages";
import type { LocalFiles } from "./source";
import { useProgress } from "./useProgress";
import { useStored } from "./useStored";

type Prefs = { layout: EpubLayout; theme: Theme; size: number };
/** Steps of the position bar. */
const STEPS = 1000;
/** A picture is handed to the page in one message: not one that could stop the app. */
const LARGEST_FILE = 32 * 1024 * 1024;
/** Where the page believes it is, for a book kept on this device: nowhere. */
const NOWHERE = "https://book.invalid";

async function readFile({ folder, files }: LocalFiles, path: string, as: FileForm) {
  const file = files.find((f) => f.path === path);
  if (!file || file.size > LARGEST_FILE) return null;
  const kept = new File(`${folder}${file.name}`);
  return (as === "text" ? kept.text() : kept.base64()).catch(() => null);
}

/** Ebooks: the text, laid out by a page of ours in a WebView (D131). */
export function EpubReader({
  open,
  local,
  content,
  onReload,
}: {
  open: Schemas["OpenBook"];
  /** The book is on this device (D132). */
  local: LocalFiles | null;
  content: Schemas["EpubContent"];
  /** Asks for fresh addresses: they expire after a day or two. */
  onReload: () => void;
}) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { documents, sizes, toc } = content;
  const { report, failed } = useProgress(open.book.id, local !== null);
  const [prefs, setPrefs] = useStored<Prefs>("bv.reader.epub", {
    layout: "pages",
    theme: "dark",
    // Read from the couch (D137).
    size: IS_TV ? 130 : 110,
  });
  const [place, setPlace] = useState<Place>(() => ({
    section: Math.min(open.section, documents.length - 1),
    fraction: open.section_progress,
  }));
  /** How far the page on screen is, once laid out. */
  const [paging, setPaging] = useState({ page: 0, count: 1, rightToLeft: false });
  const [state, setState] = useState<"loading" | "shown" | "failed">("loading");
  const [ended, setEnded] = useState(false);
  const byKeys = useKeys();
  // With a remote, the first key turns the page: the bars wait for OK.
  const [shown, setShown] = useState(!byKeys);
  /** Another number: a new WebView, when the system killed the page. */
  const [life, setLife] = useState(0);
  const web = useRef<WebView<object>>(null);
  const ready = useRef(false);

  // An origin already: `https://media.example.com`.
  const kept = local !== null;
  const server = useMemo(() => (kept ? NOWHERE : (session().server ?? "http://localhost")), [kept]);
  const html = useMemo(() => readerHtml(kept ? null : server), [kept, server]);
  const source = useMemo(() => ({ html, baseUrl: `${server}/` }), [html, server]);

  const say = useCallback((message: ToPage) => {
    // In a script: these two end a line in old engines, and `<` could end the script.
    const json = JSON.stringify(message)
      .replace(/</g, "\\u003c")
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029");
    web.current?.injectJavaScript(`window.bv(${json});true;`);
  }, []);

  const look: Look | null = prefs && {
    ...prefs,
    top: Math.max(40, insets.top + 16),
    bottom: Math.max(40, insets.bottom + 16),
  };
  const lookKey = JSON.stringify(look);
  const now = useRef({ place, look });
  now.current = { place, look };

  const start = useCallback(() => {
    const { place, look } = now.current;
    if (!look) return;
    setState("loading");
    say({
      type: "open",
      origin: server,
      local: kept,
      documents: kept ? documents : documents.map(serverUrl),
      place,
      look,
      labels: { previous: t("reader.previousChapter"), next: t("reader.nextChapter") },
    });
  }, [documents, kept, say, server, t]);
  // Fresh addresses, asked after a failure.
  const begin = useRef(start);
  useEffect(() => {
    if (begin.current === start) return;
    begin.current = start;
    if (ready.current) start();
  }, [start]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `lookKey` is the look
  useEffect(() => {
    if (ready.current && now.current.look) say({ type: "look", look: now.current.look });
  }, [lookKey, say]);

  const onMessage = (message: FromPage) => {
    switch (message.type) {
      case "ready":
        ready.current = true;
        return start();
      case "file": {
        const { path, as } = message;
        if (local)
          void readFile(local, path, as).then((data) => say({ type: "file", path, as, data }));
        return;
      }
      case "failed":
        return setState("failed");
      case "tap":
        return setShown((s) => !s);
      case "turning":
        return setShown(false);
      case "link":
        void Linking.openURL(message.url).catch(() => {});
        return;
      case "end":
        report({ section: documents.length - 1, section_progress: 1, finished: true });
        return setEnded(true);
      case "place": {
        const { section, fraction, page, count, rightToLeft, moved, last } = message;
        setState("shown");
        setPlace({ section, fraction });
        setPaging({ page, count, rightToLeft });
        if (!moved) return;
        setEnded(false);
        report({
          section,
          section_progress: prefs?.layout === "scroll" ? fraction : page / count,
          finished: last,
        });
      }
    }
  };

  if (!look || !prefs) return <Loading />;
  const { page, count, rightToLeft } = paging;
  const progress = bookProgress(
    sizes,
    place.section,
    prefs.layout === "pages" && count > 1 ? page / (count - 1) : place.fraction,
  );
  const chapter = chapterOf(toc, place.section);
  const { background, color } = THEMES[prefs.theme];
  const go = (to: Place) => {
    setEnded(false);
    say({ type: "go", place: to });
  };

  const turn = (step: 1 | -1) => say({ type: "turn", step });

  return (
    <ReaderFrame
      open={open}
      // A failure has its button: the remote must get to it.
      shown={shown || state === "failed"}
      ended={ended}
      onShow={setShown}
      keys={{
        left: () => turn(rightToLeft ? 1 : -1),
        right: () => turn(rightToLeft ? -1 : 1),
        next: () => turn(1),
        previous: () => turn(-1),
        scroll: (by) => {
          if (prefs.layout === "scroll") turn(by);
          return prefs.layout === "scroll";
        },
      }}
      background={background}
      notSaved={failed}
      contents={
        toc.length > 0
          ? (close) =>
              toc.map((entry, i) => (
                <Pressable
                  key={i}
                  testID={`contents-${i}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: i === chapter }}
                  onPress={() => {
                    close();
                    go({
                      section: entry.section,
                      fraction: 0,
                      fragment: entry.fragment ?? undefined,
                    });
                  }}
                  className="min-h-11 justify-center rounded-lg pr-3 active:bg-surface-2"
                  style={{ paddingLeft: 8 + entry.depth * 16 }}
                >
                  <Text
                    className={`text-sm ${i === chapter ? "font-semibold text-accent" : "text-fg"}`}
                  >
                    {entry.title}
                  </Text>
                </Pressable>
              ))
          : undefined
      }
      settings={
        <>
          <View className="gap-2">
            <Text className="text-sm font-semibold text-fg">{t("reader.textSize")}</Text>
            <View className="flex-row items-center gap-3">
              <BarButton
                testID="text-smaller"
                label={t("reader.smaller")}
                disabled={prefs.size <= TEXT_SIZES.min}
                onPress={() => setPrefs({ size: prefs.size - TEXT_SIZES.step })}
              >
                <AArrowDown color={COLORS.fg} size={ui(24)} />
              </BarButton>
              <Text className="w-16 text-center text-sm text-fg">{prefs.size} %</Text>
              <BarButton
                testID="text-larger"
                tvFocus
                label={t("reader.larger")}
                disabled={prefs.size >= TEXT_SIZES.max}
                onPress={() => setPrefs({ size: prefs.size + TEXT_SIZES.step })}
              >
                <AArrowUp color={COLORS.fg} size={ui(24)} />
              </BarButton>
            </View>
          </View>
          <Chips
            label={t("reader.theme")}
            value={prefs.theme}
            onChange={(theme) => setPrefs({ theme })}
            options={[
              { value: "dark", label: t("reader.themeDark") },
              { value: "sepia", label: t("reader.themeSepia") },
              { value: "light", label: t("reader.themeLight") },
            ]}
          />
          <Chips
            label={t("reader.layout")}
            value={prefs.layout}
            onChange={(layout) => setPrefs({ layout })}
            options={[
              { value: "pages", label: t("reader.layoutPages") },
              { value: "scroll", label: t("reader.layoutScroll") },
            ]}
          />
        </>
      }
      footer={
        <View>
          {toc[chapter] ? (
            <Text numberOfLines={1} className="px-3 pt-3 text-xs text-muted">
              {toc[chapter].title}
            </Text>
          ) : null}
          <PositionBar
            value={Math.round((ended ? 1 : progress) * STEPS)}
            max={STEPS}
            text={(n) => `${Math.round((n / STEPS) * 100)} %`}
            onMove={(n) => go(placeAt(sizes, n / STEPS))}
          />
        </View>
      }
    >
      <View
        className="flex-1"
        accessibilityActions={[
          { name: "next", label: t("reader.nextPage") },
          { name: "previous", label: t("reader.previousPage") },
        ]}
        onAccessibilityAction={(e) => turn(e.nativeEvent.actionName === "next" ? 1 : -1)}
      >
        <WebView<object>
          key={life}
          ref={web}
          testID="epub"
          source={source}
          style={{ flex: 1, backgroundColor: background }}
          // The keys are the reader's: a WebView would keep them.
          focusable={!byKeys}
          onMessage={(e) => onMessage(JSON.parse(e.nativeEvent.data) as FromPage)}
          // Our page, the book in its frame, nothing else: links open outside.
          originWhitelist={["*"]}
          onShouldStartLoadWithRequest={({ url }) =>
            url.startsWith("about:") || (!ready.current && url === source.baseUrl)
          }
          setSupportMultipleWindows={false}
          sharedCookiesEnabled={false}
          thirdPartyCookiesEnabled={false}
          allowsLinkPreview={false}
          // A list: a bare word stops the app on Android.
          dataDetectorTypes={["none"]}
          textInteractionEnabled={false}
          scrollEnabled={false}
          bounces={false}
          overScrollMode="never"
          automaticallyAdjustContentInsets={false}
          contentInsetAdjustmentBehavior="never"
          webviewDebuggingEnabled={__DEV__}
          onContentProcessDidTerminate={() => {
            ready.current = false;
            setLife((n) => n + 1);
          }}
          onRenderProcessGone={() => {
            ready.current = false;
            setLife((n) => n + 1);
          }}
        />
        {state === "shown" ? null : (
          <View
            className="absolute inset-0 items-center justify-center gap-4 p-8"
            style={{ backgroundColor: background }}
            pointerEvents={state === "failed" ? "auto" : "none"}
          >
            {state === "failed" ? (
              <>
                <Text className="text-center text-base" style={{ color }}>
                  {t("reader.pageError")}
                </Text>
                <Button
                  tvFocus
                  onPress={() => {
                    start();
                    onReload();
                  }}
                >
                  {t("common.retry")}
                </Button>
              </>
            ) : null}
          </View>
        )}
        {ended ? (
          <View className="absolute inset-0">
            <EndCard open={open} />
          </View>
        ) : null}
      </View>
    </ReaderFrame>
  );
}
