import { useQuery } from "@tanstack/react-query";
import { Redirect, Tabs } from "expo-router";
import { Bookmark, BookOpen, Download, Film, Home, Tv } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Text } from "react-native";
import { TvSidebar } from "../../components/TvSidebar";
import { COLORS, Loading } from "../../components/ui";
import { Unreachable } from "../../lib/api";
import { librariesQuery, meQuery } from "../../lib/queries";
import { ui, uiScale } from "../../lib/scale";
import { BatvisionSync } from "../../lib/sync";
import { IS_TV } from "../../lib/tv";

/** The rail's own icon size on a TV (D128), the phone's otherwise. */
function iconSize(size: number): number {
  return IS_TV ? size : ui(22);
}

export default function TabsLayout() {
  const { t } = useTranslation();
  const me = useQuery(meQuery);
  // A TV doesn't show books (D131).
  const libraries = useQuery({ ...librariesQuery, enabled: !IS_TV && !!me.data });
  const books = !!libraries.data?.some((l) => l.kind === "books");

  if (me.error instanceof Unreachable) return <Redirect href="/offline" />;
  if (me.isPending) return <Loading />;
  if (me.data === null) {
    // The token was revoked or expired.
    BatvisionSync.signOut();
    return <Redirect href="/login" />;
  }

  return (
    <Tabs
      // A TV gets a rail on the left instead (D112).
      tabBar={IS_TV ? (props) => <TvSidebar {...props} /> : undefined}
      screenOptions={{
        tabBarPosition: IS_TV ? "left" : "bottom",
        headerShown: false,
        tabBarActiveTintColor: COLORS.accent,
        tabBarInactiveTintColor: COLORS.faint,
        tabBarStyle: { backgroundColor: COLORS.surface, borderTopColor: COLORS.line },
        // Not a Tailwind size: scaled by hand on a large window (D105), where labels sit
        // beside the icons (13 there by default).
        tabBarLabelStyle: uiScale() > 1 ? { fontSize: ui(13) } : undefined,
        sceneStyle: { backgroundColor: COLORS.bg },
      }}
    >
      <Tabs.Screen
        name="home"
        options={{
          tabBarButtonTestID: "tab-home",
          title: t("nav.home"),
          tabBarIcon: ({ color, size }) => <Home color={color} size={iconSize(size)} />,
        }}
      />
      <Tabs.Screen
        name="movies"
        options={{
          tabBarButtonTestID: "tab-movies",
          title: t("nav.movies"),
          tabBarIcon: ({ color, size }) => <Film color={color} size={iconSize(size)} />,
        }}
      />
      <Tabs.Screen
        name="series"
        options={{
          tabBarButtonTestID: "tab-series",
          title: t("nav.series"),
          tabBarIcon: ({ color, size }) => <Tv color={color} size={iconSize(size)} />,
        }}
      />
      <Tabs.Screen
        name="books"
        options={{
          // Hidden, but still there for its links.
          href: books ? undefined : null,
          tabBarButtonTestID: "tab-books",
          title: t("nav.books"),
          tabBarIcon: ({ color, size }) => <BookOpen color={color} size={iconSize(size)} />,
        }}
      />
      <Tabs.Screen
        name="watchlist"
        options={{
          tabBarButtonTestID: "tab-watchlist",
          title: t("nav.watchlist"),
          tabBarIcon: ({ color, size }) => <Bookmark color={color} size={iconSize(size)} />,
        }}
      />
      <Tabs.Screen
        name="downloads"
        options={{
          tabBarButtonTestID: "tab-downloads",
          title: t("nav.downloads"),
          // The longest name, in a sixth of a phone's width: smaller rather than cut.
          tabBarLabel: ({ color, position, children }) => (
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.7}
              style={
                position === "below-icon"
                  ? {
                      color,
                      fontSize: ui(10),
                      alignSelf: "stretch",
                      textAlign: "center",
                      marginHorizontal: -5,
                    }
                  : { color, fontSize: ui(13), marginStart: 5, flexShrink: 1 }
              }
            >
              {children}
            </Text>
          ),
          tabBarIcon: ({ color, size }) => <Download color={color} size={iconSize(size)} />,
        }}
      />
    </Tabs>
  );
}
