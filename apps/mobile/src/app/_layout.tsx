import "../global.css";
import "../lib/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { AppState, useTVEventHandler, useWindowDimensions, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { Unreachable } from "../lib/api";
import { onRemoteEvent, onTouch } from "../lib/input";
import { askNotifications } from "../lib/permissions";
// 1.5× on a large window (D105), decided before anything renders.
import "../lib/scale";
import { BatvisionSync } from "../lib/sync";
import { IS_TV } from "../lib/tv";

const queryClient = new QueryClient({
  defaultOptions: {
    // Offline: don't hammer a server that isn't there.
    queries: {
      retry: (count, error) => !(error instanceof Unreachable) && count < 2,
      staleTime: 30_000,
    },
  },
});

export default function RootLayout() {
  // Android leaves the texts on screen at the old density or font size when they change
  // while the app runs (phone screen ↔ Samsung DeX, display size settings): sizes and
  // measures go stale, texts get cut or overlap. Drawing everything anew fixes them (D105).
  const { scale, fontScale } = useWindowDimensions();
  const screen = `${scale}-${fontScale}`;
  // A gamepad's or a keyboard's keys, then a touch, switch how the app is driven (D125).
  useTVEventHandler(onRemoteEvent);

  useEffect(() => {
    // A TV stores nothing: no sync, no download notification (D110).
    if (IS_TV) return;
    // Sync when the app opens or comes back to the foreground (D71).
    BatvisionSync.syncNow();
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") BatvisionSync.syncNow();
    });
    askNotifications();
    return () => sub.remove();
  }, []);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <View style={{ flex: 1 }} onTouchStart={onTouch}>
        <SafeAreaProvider>
          <QueryClientProvider client={queryClient}>
            <StatusBar style="light" />
            <Stack
              key={screen}
              screenOptions={{
                headerShown: false,
                contentStyle: { backgroundColor: "#09090c" },
                animation: "fade",
              }}
            />
          </QueryClientProvider>
        </SafeAreaProvider>
      </View>
    </GestureHandlerRootView>
  );
}
