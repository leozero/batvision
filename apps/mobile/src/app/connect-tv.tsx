import type { components } from "@batvision/api-client";
import { useMutation } from "@tanstack/react-query";
import { router, useLocalSearchParams } from "expo-router";
import { ArrowLeft, CheckCircle2, TriangleAlert } from "lucide-react-native";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { KeyboardAvoidingView, ScrollView, Text, View } from "react-native";
import { Pressable } from "../components/Pressable";
import { Button, COLORS, ErrorText, Input, Muted, Screen } from "../components/ui";
import { ApiError, api, call, Unreachable } from "../lib/api";
import { typedCode } from "../lib/quickConnect";
import { ui } from "../lib/scale";

type Pending = components["schemas"]["QuickConnectRequestInfo"];

/**
 * Approves the code a TV shows (spec 6, D111): it signs in as this account. The device
 * waiting behind the code is shown first: a code read out by someone else would
 * otherwise sign their device in.
 */
export default function ConnectTv() {
  const { t } = useTranslation();
  const params = useLocalSearchParams<{ code?: string }>();
  const [code, setCode] = useState((params.code ?? "").toUpperCase());
  const [done, setDone] = useState(false);
  const [pending, setPending] = useState<{ code: string; info: Pending } | null>(null);
  const inspect = useMutation({
    mutationFn: (value: string) =>
      call(api().POST("/api/auth/quick-connect/inspect", { body: { code: value } })),
    onSuccess: (info, value) => setPending({ code: value, info }),
  });
  const approve = useMutation({
    mutationFn: (value: string) =>
      call(api().POST("/api/auth/quick-connect/approve", { body: { code: value } })),
    onSuccess: () => {
      setDone(true);
      setPending(null);
      setCode("");
    },
  });
  const error = approve.error ?? inspect.error;
  const message =
    error instanceof Unreachable
      ? t("errors.network")
      : error instanceof ApiError
        ? error.status === 404
          ? t("tv.codeUnknown")
          : t(`errors.${error.code}`, { defaultValue: error.message, seconds: 60 })
        : error
          ? String(error)
          : null;
  const submit = () => {
    const value = typedCode(code);
    if (!value) return;
    setDone(false);
    approve.reset();
    inspect.mutate(value);
  };
  return (
    <Screen>
      <KeyboardAvoidingView behavior="padding" className="flex-1">
        <ScrollView
          contentContainerClassName="w-full max-w-lg gap-5 self-center p-4"
          keyboardShouldPersistTaps="handled"
        >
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
            <Text className="flex-1 text-2xl font-bold text-fg">{t("account.quickConnect")}</Text>
          </View>
          <Muted>{t("tv.connectHint")}</Muted>
          <Input
            testID="tv-code"
            value={code}
            onChangeText={(v) => {
              setCode(v.toUpperCase());
              setPending(null);
            }}
            maxLength={7}
            autoCapitalize="characters"
            autoCorrect={false}
            autoFocus
            placeholder="ABC 123"
            onSubmitEditing={submit}
            className="rounded-xl border border-line bg-surface px-4 py-3 text-center text-2xl font-bold tracking-widest text-fg"
          />
          <ErrorText>{message}</ErrorText>
          {done ? (
            <View testID="tv-connected" className="flex-row items-center gap-2">
              <CheckCircle2 color={COLORS.success} size={ui(18)} />
              <Text className="text-sm font-semibold text-success">
                {t("account.deviceConnected")}
              </Text>
            </View>
          ) : null}
          {pending ? (
            <View
              testID="tv-pending"
              className="gap-3 rounded-xl border border-line bg-surface p-4"
            >
              <Text className="text-base font-semibold text-fg">
                {t("account.quickConnectConfirm", { name: pending.info.device_name })}
              </Text>
              <Muted>
                {t("account.quickConnectFrom", {
                  platform: t(`account.platforms.${pending.info.platform}`),
                  ip: pending.info.ip,
                  seconds: pending.info.requested_secs_ago,
                })}
              </Muted>
              <View className="flex-row items-start gap-2">
                <TriangleAlert color={COLORS.accent} size={ui(16)} />
                <Text className="flex-1 text-sm text-fg">{t("account.quickConnectWarning")}</Text>
              </View>
              <View className="gap-3">
                <Button
                  testID="approve-tv"
                  variant="primary"
                  loading={approve.isPending}
                  onPress={() => approve.mutate(pending.code)}
                >
                  {t("tv.approve")}
                </Button>
                <Button
                  testID="cancel-tv"
                  onPress={() => {
                    setPending(null);
                    approve.reset();
                  }}
                >
                  {t("common.cancel")}
                </Button>
              </View>
            </View>
          ) : (
            <Button
              testID="inspect-tv"
              variant="primary"
              loading={inspect.isPending}
              disabled={!typedCode(code)}
              onPress={submit}
            >
              {t("account.connect")}
            </Button>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </Screen>
  );
}
