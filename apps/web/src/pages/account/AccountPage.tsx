import { SPOKEN_LANGUAGE_CHOICES, spokenLanguages, trackLanguage } from "@batvision/core/languages";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  Copy,
  Laptop,
  MonitorSmartphone,
  Plus,
  ShieldCheck,
  Smartphone,
  Tablet,
  Trash2,
  Tv,
  X,
} from "lucide-react";
import { motion } from "motion/react";
import QRCode from "qrcode";
import { type FormEvent, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Card } from "../../components/Card";
import {
  Badge,
  Button,
  ErrorText,
  Field,
  Input,
  Page,
  Select,
  TabPanel,
  Tabs,
} from "../../components/ui";
import { METADATA_LANGUAGE, type UiLanguage, uiLanguageFor } from "../../i18n";
import { api, call, type Schemas } from "../../lib/api";
import { copyText } from "../../lib/clipboard";
import { errorText } from "../../lib/errors";
import { languageName } from "../../lib/format";
import { devicesQuery, meQuery, preferencesQuery } from "../../lib/queries";

export function AccountPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { tab = "profile" } = useSearch({ strict: false }) as { tab?: string };
  const tabs = [
    { value: "profile", label: t("account.profile") },
    { value: "playback", label: t("account.playback") },
    { value: "security", label: t("account.security") },
    { value: "devices", label: t("account.devices") },
  ];
  return (
    <Page className="mx-auto max-w-3xl px-4 pt-8 sm:px-6">
      <h1 className="mb-6 text-3xl font-bold tracking-tight">{t("nav.account")}</h1>
      <Tabs
        value={tab}
        onValueChange={(v) => navigate({ to: "/account", search: { tab: v }, replace: true })}
        tabs={tabs}
      >
        <TabPanel value="profile" className="space-y-6">
          <ProfileCard />
        </TabPanel>
        <TabPanel value="playback" className="space-y-6">
          <PlaybackCard />
          <WatchlistCard />
        </TabPanel>
        <TabPanel value="security" className="space-y-6">
          <TwoFactorCard />
          <PasswordCard />
        </TabPanel>
        <TabPanel value="devices" className="space-y-6">
          <QuickConnectCard />
          <DevicesCard />
        </TabPanel>
      </Tabs>
    </Page>
  );
}

function ProfileCard() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const { data: me } = useQuery(meQuery);
  const update = useMutation({
    mutationFn: (language: string) => call(api.PATCH("/api/me", { body: { language } })),
    onSuccess: async (user) => {
      qc.setQueryData(meQuery.queryKey, user);
      await i18n.changeLanguage(uiLanguageFor(user.language));
      void qc.invalidateQueries();
    },
  });
  return (
    <Card title={t("account.language")} description={t("account.languageHint")}>
      <Select
        value={uiLanguageFor(me?.language)}
        onChange={(e) => update.mutate(METADATA_LANGUAGE[e.target.value as UiLanguage])}
        disabled={update.isPending}
      >
        <option value="fr">Français</option>
        <option value="en">English</option>
      </Select>
    </Card>
  );
}

/** The languages someone understands and how they like the rest (D104). */
function PlaybackCard() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const { data: prefs } = useQuery(preferencesQuery);
  const { data: me } = useQuery(meQuery);
  const save = useMutation({
    mutationFn: (body: Schemas["PreferencesUpdate"]) =>
      call(api.PUT("/api/me/preferences", { body })),
    onError: () => qc.invalidateQueries({ queryKey: preferencesQuery.queryKey }),
  });
  if (!prefs) return null;
  const name = (code: string) => {
    const label = languageName(code, i18n.language) ?? code;
    return label.charAt(0).toLocaleUpperCase(i18n.language) + label.slice(1);
  };
  const spoken = spokenLanguages(prefs, trackLanguage(me?.language ?? i18n.language));
  const others = SPOKEN_LANGUAGE_CHOICES.filter((c) => !spoken.includes(c));
  const update = (
    patch: Partial<
      Pick<Schemas["Preferences"], "spoken_languages" | "prefer_dub" | "subtitle_mode">
    >,
  ) => {
    const body = {
      spoken_languages: spoken,
      prefer_dub: prefs.prefer_dub,
      subtitle_mode: prefs.subtitle_mode,
      ...patch,
    };
    // Shown at once; the server's answer replaces it.
    qc.setQueryData(preferencesQuery.queryKey, { ...prefs, ...body });
    // Only the last change's answer: an earlier one would undo what was shown since.
    save.mutate(body, { onSuccess: (p) => qc.setQueryData(preferencesQuery.queryKey, p) });
  };
  return (
    <Card title={t("account.tracks")} description={t("account.tracksHint")}>
      <p className="text-sm font-medium">{t("account.spokenLanguages")}</p>
      <p className="mb-3 mt-1 text-xs text-muted">{t("account.spokenLanguagesHint")}</p>
      <div className="flex flex-wrap gap-2">
        {spoken.map((code, i) => (
          <button
            key={code}
            type="button"
            data-testid={`spoken-${code}`}
            aria-label={t("account.removeLanguage", { language: name(code) })}
            disabled={spoken.length === 1}
            onClick={() => update({ spoken_languages: spoken.filter((c) => c !== code) })}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-accent bg-accent/15 py-1.5 pl-3 pr-2 text-sm font-medium transition hover:bg-accent/25 disabled:cursor-default disabled:hover:bg-accent/15"
          >
            <span className="text-xs text-muted">{i + 1}</span>
            {name(code)}
            {spoken.length > 1 ? <X className="size-3.5 text-muted" aria-hidden /> : null}
          </button>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {others.map((code) => (
          <button
            key={code}
            type="button"
            data-testid={`add-language-${code}`}
            aria-label={t("account.addLanguage", { language: name(code) })}
            onClick={() => update({ spoken_languages: [...spoken, code] })}
            className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-line bg-surface-2 py-1 pl-2 pr-3 text-xs text-muted transition hover:border-white/20 hover:text-fg"
          >
            <Plus className="size-3.5" aria-hidden />
            {name(code)}
          </button>
        ))}
      </div>
      <label className="mt-6 flex cursor-pointer items-start gap-3">
        <input
          type="checkbox"
          data-testid="prefer-dub"
          checked={prefs.prefer_dub}
          onChange={(e) => update({ prefer_dub: e.target.checked })}
          className="mt-0.5 size-5 shrink-0 cursor-pointer accent-[var(--color-accent)]"
        />
        <span>
          <span className="block text-sm font-medium">{t("account.preferDub")}</span>
          <span className="mt-1 block text-xs text-muted">{t("account.preferDubHint")}</span>
        </span>
      </label>
      <div className="mt-6 max-w-sm">
        <Field label={t("account.subtitleMode")}>
          <Select
            value={prefs.subtitle_mode}
            onChange={(e) => update({ subtitle_mode: e.target.value as Schemas["SubtitleMode"] })}
          >
            <option value="foreign">{t("account.modeForeign")}</option>
            <option value="always">{t("account.modeAlways")}</option>
            <option value="never">{t("account.modeNever")}</option>
          </Select>
        </Field>
      </div>
      <p className="mt-4 text-xs text-faint">{t("account.seriesMemoryHint")}</p>
    </Card>
  );
}

/** How many episodes of each watchlist series stay downloaded (D73). */
function WatchlistCard() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: prefs } = useQuery(preferencesQuery);
  const save = useMutation({
    mutationFn: (body: Schemas["PreferencesUpdate"]) =>
      call(api.PUT("/api/me/preferences", { body })),
    onSuccess: (p) => qc.setQueryData(preferencesQuery.queryKey, p),
  });
  if (!prefs) return null;
  return (
    <Card title={t("account.watchlistEpisodes")} description={t("account.watchlistEpisodesHint")}>
      <Field label={t("watchlist.episodesSetting")}>
        <Select
          data-testid="watchlist-episodes"
          value={prefs.watchlist_episodes}
          onChange={(e) => save.mutate({ ...prefs, watchlist_episodes: Number(e.target.value) })}
        >
          {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
            <option key={n} value={n}>
              {t("downloads.nextEpisodes", { count: n })}
            </option>
          ))}
        </Select>
      </Field>
    </Card>
  );
}

function PasswordCard() {
  const { t } = useTranslation();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [done, setDone] = useState(false);
  const change = useMutation({
    meta: { inlineError: true },
    mutationFn: () =>
      call(
        api.PUT("/api/me/password", { body: { current_password: current, new_password: next } }),
      ),
    onSuccess: () => {
      setDone(true);
      setCurrent("");
      setNext("");
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setDone(false);
    change.mutate();
  };
  return (
    <Card title={t("account.password")} description={t("account.passwordHint")}>
      <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
        <Field label={t("account.currentPassword")}>
          <Input
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
            required
          />
        </Field>
        <Field label={t("account.newPassword")}>
          <Input
            type="password"
            autoComplete="new-password"
            minLength={10}
            value={next}
            onChange={(e) => setNext(e.target.value)}
            required
          />
        </Field>
        <div className="sm:col-span-2">
          <ErrorText>{change.error ? errorText(t, change.error) : null}</ErrorText>
          {done ? (
            <p className="mb-3 text-sm text-success">{t("account.passwordChanged")}</p>
          ) : null}
          <Button type="submit" loading={change.isPending}>
            {t("account.changePassword")}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function TwoFactorCard() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: me } = useQuery(meQuery);
  const [stage, setStage] = useState<"idle" | "password" | "scan" | "codes" | "disable">("idle");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [setup, setSetup] = useState<Schemas["TotpSetup"] | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (setup) void QRCode.toDataURL(setup.otpauth_url, { margin: 1, width: 220 }).then(setQr);
  }, [setup]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(t, e));
    } finally {
      setBusy(false);
    }
  };

  if (!me) return null;
  const enabled = me.totp_enabled;

  return (
    <Card
      title={t("account.twoFactor")}
      description={me.role === "admin" ? t("account.twoFactorAdmin") : t("account.twoFactorHint")}
    >
      <div className="mb-4 flex items-center gap-2">
        <ShieldCheck className={enabled ? "size-5 text-success" : "size-5 text-faint"} />
        <Badge tone={enabled ? "success" : "neutral"}>
          {enabled ? t("account.enabled") : t("account.disabled")}
        </Badge>
      </div>

      {stage === "idle" && !enabled ? (
        <Button variant="primary" onClick={() => setStage("password")}>
          {t("account.enable2fa")}
        </Button>
      ) : null}
      {stage === "idle" && enabled && me.role !== "admin" ? (
        <Button variant="danger" onClick={() => setStage("disable")}>
          {t("account.disable2fa")}
        </Button>
      ) : null}

      {stage === "password" ? (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              setSetup(await call(api.POST("/api/me/totp/setup", { body: { password } })));
              setStage("scan");
            });
          }}
        >
          <Field label={t("account.confirmPasswordToContinue")}>
            <Input
              type="password"
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </Field>
          <ErrorText>{error}</ErrorText>
          <Button type="submit" variant="primary" loading={busy}>
            {t("common.continue")}
          </Button>
        </form>
      ) : null}

      {stage === "scan" && setup ? (
        <form
          className="flex flex-col gap-5 sm:flex-row"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const res = await call(api.POST("/api/me/totp/enable", { body: { code } }));
              setCodes(res.codes);
              setStage("codes");
              await qc.invalidateQueries({ queryKey: meQuery.queryKey });
            });
          }}
        >
          <motion.div
            initial={{ scale: 0.9, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            className="shrink-0 rounded-xl bg-white p-2"
          >
            {qr ? (
              <img src={qr} alt={t("account.qrAlt")} className="size-44" />
            ) : (
              <div className="size-44" />
            )}
          </motion.div>
          <div className="flex flex-1 flex-col gap-3">
            <p className="text-sm text-muted">{t("account.scanHint")}</p>
            <code className="break-all rounded-lg bg-surface-2 px-3 py-2 font-mono text-xs">
              {setup.secret}
            </code>
            <Field label={t("auth.code")}>
              <Input
                autoFocus
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                className="font-mono tracking-[0.3em]"
                required
              />
            </Field>
            <ErrorText>{error}</ErrorText>
            <Button type="submit" variant="primary" loading={busy}>
              {t("account.activate")}
            </Button>
          </div>
        </form>
      ) : null}

      {stage === "codes" ? (
        <div className="flex flex-col gap-4">
          <p className="text-sm text-muted">{t("account.recoveryHint")}</p>
          <div className="grid grid-cols-2 gap-2 rounded-xl bg-surface-2 p-4 font-mono text-sm">
            {codes.map((c) => (
              <span key={c}>{c}</span>
            ))}
          </div>
          <div className="flex gap-2">
            <Button onClick={() => void copyText(codes.join("\n"))}>
              <Copy className="size-4" />
              {t("common.copy")}
            </Button>
            <Button variant="primary" onClick={() => setStage("idle")}>
              {t("account.savedCodes")}
            </Button>
          </div>
        </div>
      ) : null}

      {stage === "disable" ? (
        <form
          className="grid gap-4 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await call(api.POST("/api/me/totp/disable", { body: { password, code } }));
              setStage("idle");
              await qc.invalidateQueries({ queryKey: meQuery.queryKey });
            });
          }}
        >
          <Field label={t("auth.password")}>
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </Field>
          <Field label={t("auth.code")}>
            <Input value={code} onChange={(e) => setCode(e.target.value)} required />
          </Field>
          <div className="sm:col-span-2">
            <ErrorText>{error}</ErrorText>
            <Button type="submit" variant="danger" loading={busy}>
              {t("account.disable2fa")}
            </Button>
          </div>
        </form>
      ) : null}
    </Card>
  );
}

function QuickConnectCard() {
  const { t } = useTranslation();
  const { code: initial = "" } = useSearch({ strict: false }) as { code?: string };
  const [code, setCode] = useState(initial);
  const [done, setDone] = useState(false);
  // The device behind the code, shown before approving: a link carrying a code can come
  // from anyone, and approving signs that device in with this account.
  const inspect = useMutation({
    meta: { inlineError: true },
    mutationFn: (value: string) =>
      call(api.POST("/api/auth/quick-connect/inspect", { body: { code: value } })),
  });
  const approve = useMutation({
    meta: { inlineError: true },
    mutationFn: () => call(api.POST("/api/auth/quick-connect/approve", { body: { code } })),
    onSuccess: () => {
      setDone(true);
      setCode("");
      inspect.reset();
    },
  });
  const pending = inspect.data;
  const error = inspect.error ?? approve.error;
  return (
    <Card title={t("account.quickConnect")} description={t("account.quickConnectHint")}>
      {pending ? (
        <div className="rounded-lg border border-line p-4">
          <p className="font-medium">
            {t("account.quickConnectConfirm", { name: pending.device_name })}
          </p>
          <p className="mt-1 text-sm text-muted">
            {t("account.quickConnectFrom", {
              platform: t(`account.platforms.${pending.platform}`),
              ip: pending.ip,
              seconds: pending.requested_secs_ago,
            })}
          </p>
          <p className="mt-2 text-sm text-faint">{t("account.quickConnectWarning")}</p>
          <div className="mt-4 flex gap-2">
            <Button variant="primary" loading={approve.isPending} onClick={() => approve.mutate()}>
              {t("account.connect")}
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                inspect.reset();
                approve.reset();
              }}
            >
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      ) : (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setDone(false);
            approve.reset();
            inspect.mutate(code);
          }}
        >
          <Input
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            maxLength={6}
            aria-label={t("auth.code")}
            placeholder="ABC123"
            className="max-w-44 text-center font-mono text-lg uppercase tracking-[0.3em]"
            required
          />
          <Button type="submit" variant="primary" loading={inspect.isPending}>
            {t("common.continue")}
          </Button>
        </form>
      )}
      <ErrorText>{error ? errorText(t, error) : null}</ErrorText>
      {done ? <p className="mt-3 text-sm text-success">{t("account.deviceConnected")}</p> : null}
    </Card>
  );
}

const PLATFORM_ICON: Record<string, typeof Laptop> = {
  web: MonitorSmartphone,
  desktop: Laptop,
  android: Smartphone,
  android_tv: Tv,
  ios: Tablet,
  other: MonitorSmartphone,
};

function DevicesCard() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const { data: devices } = useQuery(devicesQuery);
  const revoke = useMutation({
    mutationFn: (id: number) =>
      call(api.DELETE("/api/me/devices/{id}", { params: { path: { id } } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: devicesQuery.queryKey }),
  });
  const relative = new Intl.RelativeTimeFormat(i18n.language, { numeric: "auto" });
  const ago = (ts: number) => {
    const minutes = Math.round((ts * 1000 - Date.now()) / 60000);
    if (Math.abs(minutes) < 60) return relative.format(minutes, "minute");
    const hours = Math.round(minutes / 60);
    if (Math.abs(hours) < 48) return relative.format(hours, "hour");
    return relative.format(Math.round(hours / 24), "day");
  };
  return (
    <Card title={t("account.devices")} description={t("account.devicesHint")}>
      <ul className="divide-y divide-line">
        {devices?.map((d, i) => {
          const Icon = PLATFORM_ICON[d.platform] ?? MonitorSmartphone;
          return (
            <motion.li
              key={d.id}
              layout
              initial={{ opacity: 0, x: -8 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ delay: i * 0.04 }}
              className="flex items-center gap-4 py-3"
            >
              <Icon className="size-5 text-muted" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">
                  {d.name}{" "}
                  {d.current ? <Badge tone="accent">{t("account.thisDevice")}</Badge> : null}
                </p>
                <p className="text-xs text-faint">
                  {t("account.lastSeen", { when: ago(d.last_seen_at) })}
                </p>
              </div>
              {!d.current ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => revoke.mutate(d.id)}
                  loading={revoke.isPending && revoke.variables === d.id}
                >
                  <Trash2 className="size-4" />
                  {t("account.revoke")}
                </Button>
              ) : null}
            </motion.li>
          );
        })}
      </ul>
    </Card>
  );
}
