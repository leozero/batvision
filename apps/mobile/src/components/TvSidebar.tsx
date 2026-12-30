import { useQuery } from "@tanstack/react-query";
import { router } from "expo-router";
import type { BottomTabBarProps } from "expo-router/tabs";
import { Search } from "lucide-react-native";
import { type ComponentRef, type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, TVFocusGuideView, useWindowDimensions, View } from "react-native";
import { COLORS } from "../lib/colors";
import { meQuery } from "../lib/queries";
import { TV_SIZE } from "../lib/tv";
import { Pressable } from "./Pressable";

/** The tabs a TV shows: no Downloads, nothing is stored there (D110). */
export const TV_TABS = ["home", "movies", "series", "books", "watchlist"];

const ICON = 18;

function Item({
  label,
  detail,
  active,
  open,
  icon,
  onPress,
  testID,
}: {
  label: string;
  detail?: string;
  active: boolean;
  /** The rail is open: labels show. */
  open: boolean;
  icon: (color: string) => ReactNode;
  onPress: () => void;
  testID?: string;
}) {
  const [focused, setFocused] = useState(false);
  // The remote's item is filled amber; the current tab keeps an amber icon and a mark.
  const color = focused ? COLORS.accentInk : active ? COLORS.accent : COLORS.muted;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active }}
      onPress={onPress}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      // The fill shows where the remote is: no ring around it.
      noRing
      style={{
        height: 40,
        borderRadius: 12,
        paddingHorizontal: 9,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        backgroundColor: focused ? COLORS.accent : "transparent",
        transform: focused ? [{ scale: 1.04 }] : undefined,
      }}
    >
      {active && !open ? (
        <View
          style={{
            position: "absolute",
            left: -10,
            top: 12,
            width: 3,
            height: 16,
            borderRadius: 2,
            backgroundColor: COLORS.accent,
          }}
        />
      ) : null}
      {icon(color)}
      {open ? (
        <View style={{ flex: 1 }}>
          <Text
            numberOfLines={1}
            style={{
              color: focused ? COLORS.accentInk : active ? COLORS.accent : COLORS.fg,
              fontSize: TV_SIZE.body,
              fontWeight: focused || active ? "700" : "500",
            }}
          >
            {label}
          </Text>
          {detail ? (
            <Text
              numberOfLines={1}
              style={{ color: focused ? COLORS.accentInk : COLORS.muted, fontSize: TV_SIZE.small }}
            >
              {detail}
            </Text>
          ) : null}
        </View>
      ) : null}
    </Pressable>
  );
}

/**
 * The TV's navigation (D112, D128): a rail on the left, folded to its icons so the screen
 * keeps its width, opening over the content with its labels while the remote is in it.
 * Entering it lands on the current tab; OK opens a tab, the right arrow goes back into it.
 */
export function TvSidebar({ state, descriptors, navigateToTab, emitter }: BottomTabBarProps) {
  const { t } = useTranslation();
  const { data: me } = useQuery(meQuery);
  const { width } = useWindowDimensions();
  const [open, setOpen] = useState(false);
  // The current tab's item: the remote lands there when it comes into the rail.
  const [current, setCurrent] = useState<ComponentRef<typeof View> | null>(null);
  return (
    // Drawn over the screen next to it while open: the rail keeps its folded width in the layout.
    <View style={{ width: TV_SIZE.rail, zIndex: 10, elevation: 10, backgroundColor: COLORS.bg }}>
      {open ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: TV_SIZE.railOpen,
            width: width - TV_SIZE.railOpen,
            backgroundColor: "rgba(9,9,12,0.6)",
          }}
        />
      ) : null}
      <TVFocusGuideView
        destinations={current ? [current] : undefined}
        onFocusEnter={() => setOpen(true)}
        onFocusLeave={() => setOpen(false)}
        style={{
          position: "absolute",
          top: 0,
          bottom: 0,
          left: 0,
          width: open ? TV_SIZE.railOpen : TV_SIZE.rail,
          paddingTop: TV_SIZE.edgeY,
          paddingBottom: TV_SIZE.edgeY,
          paddingHorizontal: 10,
          gap: 6,
          backgroundColor: open ? COLORS.surface : "rgba(9,9,12,0.55)",
          boxShadow: open ? "12px 0 40px rgba(0,0,0,0.6)" : undefined,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            marginBottom: 18,
            marginLeft: 6,
          }}
        >
          <View
            style={{
              width: 24,
              height: 24,
              borderRadius: 7,
              backgroundColor: COLORS.accent,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: COLORS.accentInk, fontSize: 13, fontWeight: "900" }}>B</Text>
          </View>
          {open ? (
            <Text style={{ color: COLORS.fg, fontSize: 16, fontWeight: "800" }}>BatVision</Text>
          ) : null}
        </View>
        {state.routes.map((route, index) => {
          if (!TV_TABS.includes(route.name)) return null;
          const options = descriptors[route.key]?.options;
          if (!options) return null;
          const active = index === state.index;
          return (
            // The current tab's item: where the remote lands when it comes into the rail.
            <View key={route.key} ref={active ? setCurrent : undefined} collapsable={false}>
              <Item
                testID={options.tabBarButtonTestID}
                label={typeof options.title === "string" ? options.title : route.name}
                active={active}
                open={open}
                icon={(color) => options.tabBarIcon?.({ focused: active, color, size: ICON })}
                onPress={() => {
                  const event = emitter.emit({
                    type: "tabPress",
                    target: route.key,
                    canPreventDefault: true,
                  });
                  if (!active && !event.defaultPrevented) navigateToTab(route.key);
                }}
              />
            </View>
          );
        })}
        <View style={{ flex: 1 }} />
        <Item
          testID="open-search"
          label={t("nav.search")}
          active={false}
          open={open}
          icon={(color) => <Search color={color} size={ICON} />}
          onPress={() => router.push("/search")}
        />
        <Item
          testID="open-profile"
          label={t("nav.account")}
          detail={me?.username}
          active={false}
          open={open}
          icon={() => (
            <View
              style={{
                width: 22,
                height: 22,
                marginHorizontal: -2,
                borderRadius: 11,
                backgroundColor: COLORS.line,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: COLORS.fg, fontSize: 11, fontWeight: "700" }}>
                {me?.username.charAt(0).toUpperCase() ?? ""}
              </Text>
            </View>
          )}
          onPress={() => router.push("/settings")}
        />
      </TVFocusGuideView>
    </View>
  );
}
