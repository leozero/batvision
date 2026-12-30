import { comicTitle } from "@batvision/core/books";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  BookOpen,
  Check,
  Copy,
  Cpu,
  Film,
  FolderPlus,
  KeyRound,
  Link2,
  RefreshCw,
  ShieldOff,
  Trash2,
  Tv,
  UserPlus,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { type FormEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { Card } from "../../components/Card";
import {
  Badge,
  Button,
  Dialog,
  ErrorText,
  Field,
  Input,
  Page,
  ProgressBar,
  Select,
  Spinner,
  TabPanel,
  Tabs,
} from "../../components/ui";
import { api, call, type Schemas } from "../../lib/api";
import { formatBytes } from "../../lib/bytes";
import { copyText } from "../../lib/clipboard";
import { errorText } from "../../lib/errors";
import {
  encodesQuery,
  invalidateLibrary,
  invitationsQuery,
  librariesQuery,
  meQuery,
  narrationAdminQuery,
  scansQuery,
  systemQuery,
  trickplayAdminQuery,
  usersQuery,
} from "../../lib/queries";

export function AdminPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { data: me } = useQuery(meQuery);
  const { tab = "libraries" } = useSearch({ strict: false }) as { tab?: string };
  const tabs = [
    { value: "libraries", label: t("admin.libraries") },
    { value: "users", label: t("admin.users") },
    { value: "encodes", label: t("admin.encodes") },
    { value: "system", label: t("admin.system") },
  ];
  if (me && !me.totp_enabled) {
    return (
      <Page className="mx-auto max-w-3xl px-4 pt-8">
        <Card title={t("admin.title")} description={t("admin.needs2fa")}>
          <Button
            variant="primary"
            onClick={() => navigate({ to: "/account", search: { tab: "security" } })}
          >
            {t("account.enable2fa")}
          </Button>
        </Card>
      </Page>
    );
  }
  return (
    <Page className="mx-auto max-w-4xl px-4 pt-8 sm:px-6">
      <h1 className="mb-6 text-3xl font-bold tracking-tight">{t("admin.title")}</h1>
      <Tabs
        value={tab}
        onValueChange={(v) => navigate({ to: "/admin", search: { tab: v }, replace: true })}
        tabs={tabs}
      >
        <TabPanel value="libraries" className="space-y-6">
          <LibrariesCard />
        </TabPanel>
        <TabPanel value="users" className="space-y-6">
          <InvitationsCard />
          <UsersCard />
        </TabPanel>
        <TabPanel value="encodes" className="space-y-6">
          <EncodesCard />
          <TrickplayCard />
          <NarrationCard />
        </TabPanel>
        <TabPanel value="system" className="space-y-6">
          <SystemCard />
        </TabPanel>
      </Tabs>
    </Page>
  );
}

function ScanBadge({
  status,
  kind,
}: {
  status?: Schemas["ScanStatus"];
  kind: Schemas["LibraryKind"];
}) {
  const { t } = useTranslation();
  if (!status) return null;
  if (status.running) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-accent">
        <Spinner className="size-3" />
        {t("admin.scanning")}
      </span>
    );
  }
  if (status.error) return <span className="text-xs text-danger">{status.error}</span>;
  const r = status.report;
  if (!r) return null;
  return (
    <span className="text-xs text-faint">
      {kind === "movies"
        ? t("admin.scanReportMovies", { count: r.movies })
        : kind === "books"
          ? t("admin.scanReportBooks", { count: r.books })
          : `${t("admin.scanReportSeries", { count: r.series })} · ${t("detail.episodeCount", { count: r.episodes })}`}
      {r.metadata_skipped ? ` · ${t("admin.noTmdb")}` : ""}
      {r.probe_errors ? ` · ${t("admin.probeErrors", { count: r.probe_errors })}` : ""}
    </span>
  );
}

function LibrariesCard() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: libraries } = useQuery(librariesQuery);
  const { data: scans } = useQuery(scansQuery);
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [kind, setKind] = useState<Schemas["LibraryKind"]>("movies");
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["admin"] });
    invalidateLibrary(qc);
  };
  const create = useMutation({
    meta: { inlineError: true },
    mutationFn: () => call(api.POST("/api/admin/libraries", { body: { name, kind, path } })),
    onSuccess: () => {
      setName("");
      setPath("");
      refresh();
    },
  });
  const scan = useMutation({
    mutationFn: (id: number) =>
      call(api.POST("/api/admin/libraries/{id}/scan", { params: { path: { id } } })),
    onSettled: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: number) =>
      call(api.DELETE("/api/admin/libraries/{id}", { params: { path: { id } } })),
    onSuccess: refresh,
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate();
  };
  return (
    <>
      <Card title={t("admin.libraries")} description={t("admin.librariesHint")}>
        <ul className="divide-y divide-line">
          <AnimatePresence initial={false}>
            {libraries?.map((lib) => {
              const Icon = { movies: Film, series: Tv, books: BookOpen }[lib.kind];
              const status = scans?.find((s) => s.library_id === lib.id);
              return (
                <motion.li
                  key={lib.id}
                  layout
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: "auto" }}
                  exit={{ opacity: 0, height: 0 }}
                  // Phones: the text gets the full width, the actions sit below it.
                  className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:gap-4"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-4">
                    <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-surface-2 text-accent">
                      <Icon className="size-5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="font-medium">{lib.name}</p>
                      <p className="truncate font-mono text-xs text-faint">/media/{lib.path}</p>
                      <ScanBadge status={status} kind={lib.kind} />
                    </div>
                  </div>
                  <div className="flex items-center gap-2 pl-14 sm:pl-0">
                    <Button
                      size="sm"
                      onClick={() => scan.mutate(lib.id)}
                      disabled={status?.running}
                    >
                      <RefreshCw className={status?.running ? "size-4 animate-spin" : "size-4"} />
                      {t("admin.scan")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`${t("common.delete")} ${lib.name}`}
                      onClick={() =>
                        confirm(t("admin.confirmRemoveLibrary")) && remove.mutate(lib.id)
                      }
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                </motion.li>
              );
            })}
          </AnimatePresence>
        </ul>
        {libraries?.length === 0 ? (
          <p className="text-sm text-muted">{t("admin.noLibraries")}</p>
        ) : null}
      </Card>
      <Card title={t("admin.addLibrary")} description={t("admin.addLibraryHint")}>
        <form onSubmit={submit} className="grid gap-4 sm:grid-cols-[1fr_1fr_auto]">
          <Field label={t("admin.libraryName")}>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("nav.movies")}
              required
            />
          </Field>
          <Field label={t("admin.libraryPath")}>
            <Input
              value={path}
              onChange={(e) => setPath(e.target.value)}
              placeholder="Movies"
              className="font-mono"
              required
            />
          </Field>
          <Field label={t("admin.libraryKind")}>
            <Select
              value={kind}
              onChange={(e) => setKind(e.target.value as Schemas["LibraryKind"])}
            >
              <option value="movies">{t("nav.movies")}</option>
              <option value="series">{t("nav.series")}</option>
              <option value="books">{t("nav.books")}</option>
            </Select>
          </Field>
          <div className="sm:col-span-3">
            <ErrorText>{create.error ? errorText(t, create.error) : null}</ErrorText>
            <Button type="submit" variant="primary" loading={create.isPending}>
              <FolderPlus className="size-4" />
              {t("admin.addLibrary")}
            </Button>
          </div>
        </form>
      </Card>
    </>
  );
}

function InvitationsCard() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const { data: invitations } = useQuery(invitationsQuery);
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const create = useMutation({
    mutationFn: () => call(api.POST("/api/admin/invitations", { body: { role: "user" } })),
    onSuccess: (inv) => {
      setLink(`${window.location.origin}/invite/${inv.token}`);
      setCopied(false);
      void qc.invalidateQueries({ queryKey: invitationsQuery.queryKey });
    },
  });
  const remove = useMutation({
    mutationFn: (id: number) =>
      call(api.DELETE("/api/admin/invitations/{id}", { params: { path: { id } } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: invitationsQuery.queryKey }),
  });
  const pending = invitations?.filter((i) => !i.used_at && i.expires_at * 1000 > Date.now()) ?? [];
  return (
    <Card title={t("admin.invitations")} description={t("admin.invitationsHint")}>
      <Button variant="primary" onClick={() => create.mutate()} loading={create.isPending}>
        <Link2 className="size-4" />
        {t("admin.createInvitation")}
      </Button>
      <AnimatePresence>
        {link ? (
          <motion.div
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            className="mt-4 flex gap-2"
          >
            <Input
              readOnly
              value={link}
              className="font-mono text-xs"
              onFocus={(e) => e.target.select()}
            />
            <Button
              aria-label={t("common.copy")}
              onClick={() => void copyText(link).then(setCopied)}
            >
              {copied ? <Check className="size-4 text-success" /> : <Copy className="size-4" />}
            </Button>
          </motion.div>
        ) : null}
      </AnimatePresence>
      {pending.length > 0 ? (
        <ul className="mt-5 divide-y divide-line text-sm">
          {pending.map((inv) => (
            <li key={inv.id} className="flex items-center justify-between py-2">
              <span className="text-muted">
                {t("admin.expires", {
                  date: new Date(inv.expires_at * 1000).toLocaleString(i18n.language, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }),
                })}
              </span>
              <Button
                size="sm"
                variant="ghost"
                aria-label={t("common.delete")}
                onClick={() => remove.mutate(inv.id)}
              >
                <Trash2 className="size-4" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </Card>
  );
}

function UsersCard() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: me } = useQuery(meQuery);
  const { data: users } = useQuery(usersQuery);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<"user" | "admin">("user");
  const create = useMutation({
    meta: { inlineError: true },
    mutationFn: () => call(api.POST("/api/admin/users", { body: { username, password, role } })),
    onSuccess: () => {
      setUsername("");
      setPassword("");
      void qc.invalidateQueries({ queryKey: usersQuery.queryKey });
    },
  });
  const remove = useMutation({
    meta: { inlineError: true },
    mutationFn: (id: number) =>
      call(api.DELETE("/api/admin/users/{id}", { params: { path: { id } } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: usersQuery.queryKey }),
  });
  // Someone locked out: a temporary password, shown once, and no second factor.
  const [temporary, setTemporary] = useState<{ name: string; password: string } | null>(null);
  const resetPassword = useMutation({
    meta: { inlineError: true },
    mutationFn: (u: { id: number; username: string }) =>
      call(api.POST("/api/admin/users/{id}/password", { params: { path: { id: u.id } } })),
    onSuccess: (data, u) => setTemporary({ name: u.username, password: data.password }),
  });
  const resetTotp = useMutation({
    meta: { inlineError: true },
    mutationFn: (id: number) =>
      call(api.DELETE("/api/admin/users/{id}/totp", { params: { path: { id } } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: usersQuery.queryKey }),
  });
  const resetError = resetPassword.error ?? resetTotp.error ?? remove.error;
  return (
    <Card title={t("admin.users")}>
      <Dialog
        open={temporary !== null}
        onOpenChange={(open) => !open && setTemporary(null)}
        title={t("admin.temporaryPassword")}
        description={t("admin.temporaryPasswordHint", { name: temporary?.name ?? "" })}
      >
        <div className="flex gap-2">
          <Input
            readOnly
            value={temporary?.password ?? ""}
            aria-label={t("admin.temporaryPassword")}
            className="font-mono"
            onFocus={(e) => e.target.select()}
          />
          <Button onClick={() => void copyText(temporary?.password ?? "")}>
            <Copy className="size-4" />
            {t("common.copy")}
          </Button>
        </div>
      </Dialog>
      <ul className="mb-6 divide-y divide-line">
        {users?.map((u) => (
          <li key={u.id} className="flex items-center gap-3 py-2.5">
            <span className="flex size-8 items-center justify-center rounded-full bg-surface-3 text-sm font-bold uppercase">
              {u.username.slice(0, 1)}
            </span>
            <span className="flex-1 font-medium">{u.username}</span>
            {u.role === "admin" ? <Badge tone="accent">{t("account.roleAdmin")}</Badge> : null}
            {u.totp_enabled ? <Badge tone="success">2FA</Badge> : null}
            {u.id !== me?.id && u.totp_enabled ? (
              <Button
                size="sm"
                variant="ghost"
                title={t("admin.resetTotp")}
                aria-label={`${t("admin.resetTotp")} · ${u.username}`}
                onClick={() =>
                  confirm(t("admin.confirmResetTotp", { name: u.username })) &&
                  resetTotp.mutate(u.id)
                }
              >
                <ShieldOff className="size-4" />
              </Button>
            ) : null}
            {u.id !== me?.id ? (
              <Button
                size="sm"
                variant="ghost"
                title={t("admin.resetPassword")}
                aria-label={`${t("admin.resetPassword")} · ${u.username}`}
                disabled={resetPassword.isPending}
                onClick={() =>
                  confirm(t("admin.confirmResetPassword", { name: u.username })) &&
                  resetPassword.mutate(u)
                }
              >
                <KeyRound className="size-4" />
              </Button>
            ) : null}
            {u.id !== me?.id ? (
              <Button
                size="sm"
                variant="ghost"
                aria-label={`${t("common.delete")} ${u.username}`}
                onClick={() =>
                  confirm(t("admin.confirmRemoveUser", { name: u.username })) && remove.mutate(u.id)
                }
              >
                <Trash2 className="size-4" />
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {resetError ? (
        <div className="mb-4">
          <ErrorText>{errorText(t, resetError)}</ErrorText>
        </div>
      ) : null}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
        className="grid gap-4 sm:grid-cols-[1fr_1fr_auto]"
      >
        <Field label={t("auth.username")}>
          <Input value={username} onChange={(e) => setUsername(e.target.value)} required />
        </Field>
        <Field label={t("auth.password")}>
          <Input
            type="password"
            autoComplete="new-password"
            minLength={10}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </Field>
        <Field label={t("admin.role")}>
          <Select value={role} onChange={(e) => setRole(e.target.value as "user" | "admin")}>
            <option value="user">{t("account.roleUser")}</option>
            <option value="admin">{t("account.roleAdmin")}</option>
          </Select>
        </Field>
        <div className="sm:col-span-3">
          <ErrorText>{create.error ? errorText(t, create.error) : null}</ErrorText>
          <Button type="submit" loading={create.isPending}>
            <UserPlus className="size-4" />
            {t("admin.createUser")}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function SystemCard() {
  const { t } = useTranslation();
  const { data } = useQuery(systemQuery);
  const encoders = data?.ffmpeg?.working_encoders ?? [];
  const hardware = encoders.filter((e) => e.includes("nvenc"));
  return (
    <Card title={t("admin.system")}>
      <dl className="grid gap-4 text-sm sm:grid-cols-[10rem_1fr]">
        <dt className="text-muted">{t("admin.version")}</dt>
        <dd className="font-mono">{data?.version}</dd>
        <dt className="text-muted">ffmpeg</dt>
        <dd className="font-mono text-xs">
          {data?.ffmpeg ? (data.ffmpeg.version ?? t("admin.ffmpegMissing")) : t("admin.detecting")}
        </dd>
        <dt className="text-muted">{t("admin.encoders")}</dt>
        <dd className="flex flex-wrap gap-1.5">
          {encoders.map((e) => (
            <Badge key={e} tone={e.includes("nvenc") ? "accent" : "neutral"}>
              {e}
            </Badge>
          ))}
        </dd>
        <dt className="text-muted">{t("admin.gpu")}</dt>
        <dd className="flex items-center gap-2">
          <Cpu className={hardware.length ? "size-4 text-success" : "size-4 text-faint"} />
          {data?.ffmpeg?.gpu_filters
            ? t("admin.gpuFull")
            : hardware.length
              ? t("admin.gpuOk")
              : t("admin.gpuMissing")}
        </dd>
      </dl>
    </Card>
  );
}

/** Timeline thumbnails (D99): how many videos have them, and batches for the rest. */
function TrickplayCard() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data } = useQuery(trickplayAdminQuery);
  const [size, setSize] = useState("50");
  const refresh = () => qc.invalidateQueries({ queryKey: trickplayAdminQuery.queryKey });
  const generate = useMutation({
    meta: { inlineError: true },
    mutationFn: (count: number | null) =>
      call(api.POST("/api/admin/trickplay/generate", { body: { count } })),
    onSuccess: refresh,
  });
  const stop = useMutation({
    meta: { inlineError: true },
    mutationFn: () => call(api.DELETE("/api/admin/trickplay/queue")),
    onSuccess: refresh,
  });
  const batch = Math.max(1, Math.floor(Number(size) || 0));
  const busy = !!data && (data.waiting > 0 || !!data.current);
  return (
    <Card title={t("admin.trickplay")} description={t("admin.trickplayHint")}>
      {data ? (
        <div className="space-y-4">
          <div>
            <div className="mb-1.5 flex flex-wrap justify-between gap-x-4 text-xs text-muted">
              <span>{t("admin.trickplayReady", { count: data.ready, videos: data.videos })}</span>
              {data.unavailable ? (
                <span>{t("admin.trickplayUnavailable", { count: data.unavailable })}</span>
              ) : null}
            </div>
            <ProgressBar value={data.videos ? data.ready / data.videos : 0} />
          </div>
          {busy ? (
            <div className="flex items-center gap-3 text-sm">
              <Spinner className="size-4" />
              <div className="min-w-0 flex-1">
                {data.current ? (
                  <p className="truncate font-mono text-xs">
                    {t("admin.trickplayCurrent", { file: data.current })}
                  </p>
                ) : null}
                <p className="text-xs text-faint">
                  {t("admin.trickplayWaiting", { count: data.waiting })}
                </p>
              </div>
              {data.waiting ? (
                <Button size="sm" variant="ghost" onClick={() => stop.mutate()}>
                  {t("admin.trickplayStop")}
                </Button>
              ) : null}
            </div>
          ) : null}
          {data.missing ? (
            <div className="flex flex-wrap items-end gap-3">
              <Field label={t("admin.trickplayBatch")}>
                <Input
                  type="number"
                  min={1}
                  value={size}
                  onChange={(e) => setSize(e.target.value)}
                  className="w-28"
                />
              </Field>
              <Button
                variant="primary"
                loading={generate.isPending && generate.variables !== null}
                onClick={() => generate.mutate(Math.min(batch, data.missing))}
              >
                {t("admin.trickplayGenerate", { count: Math.min(batch, data.missing) })}
              </Button>
              <Button
                loading={generate.isPending && generate.variables === null}
                onClick={() => generate.mutate(null)}
              >
                {t("admin.trickplayAll", { count: data.missing })}
              </Button>
            </div>
          ) : !busy ? (
            <p className="text-sm text-muted">{t("admin.trickplayDone")}</p>
          ) : null}
          {generate.error || stop.error ? (
            <ErrorText>{errorText(t, generate.error ?? stop.error)}</ErrorText>
          ) : null}
        </div>
      ) : (
        <Spinner />
      )}
    </Card>
  );
}

/** Comics read aloud (D134): batches of volumes, of one series or of all. */
function NarrationCard() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data } = useQuery(narrationAdminQuery);
  const [size, setSize] = useState("5");
  const [series, setSeries] = useState("");
  const refresh = () => qc.invalidateQueries({ queryKey: narrationAdminQuery.queryKey });
  const generate = useMutation({
    meta: { inlineError: true },
    mutationFn: (count: number | null) =>
      call(
        api.POST("/api/admin/narration/generate", {
          body: { count, series_id: series ? Number(series) : null },
        }),
      ),
    onSuccess: refresh,
  });
  const stop = useMutation({
    meta: { inlineError: true },
    mutationFn: () => call(api.DELETE("/api/admin/narration/queue")),
    onSuccess: refresh,
  });
  // Nothing to read aloud on this server.
  if (data && !data.books) return null;
  const chosen = data?.series.find((s) => String(s.id) === series);
  const missing = chosen ? chosen.books - chosen.ready : data ? left(data) : 0;
  const batch = Math.min(Math.max(1, Math.floor(Number(size) || 0)), missing);
  const { current } = data ?? {};
  return (
    <Card title={t("admin.narration")} description={t("admin.narrationHint")}>
      {!data ? (
        <Spinner />
      ) : !data.available ? (
        <p className="text-sm text-muted">{t("admin.narrationOff")}</p>
      ) : (
        <div className="space-y-4">
          <div>
            <div className="mb-1.5 flex flex-wrap justify-between gap-x-4 text-xs text-muted">
              <span>{t("admin.narrationReady", { count: data.ready, books: data.books })}</span>
              {data.failed ? (
                <span>{t("admin.narrationFailed", { count: data.failed })}</span>
              ) : null}
            </div>
            <ProgressBar value={data.ready / data.books} />
          </div>
          {data.problem ? (
            <p role="status" className="text-sm text-accent">
              {t(`admin.narrationProblem.${data.problem}`)}
            </p>
          ) : null}
          {data.waiting ? (
            <div className="flex items-center gap-3 text-sm">
              <Spinner className="size-4" />
              <div className="min-w-0 flex-1">
                {current ? (
                  <p className="truncate text-xs">
                    {t("admin.narrationCurrent", {
                      title: comicTitle(t, current),
                      page: Math.min(current.pages_done + 1, current.pages),
                      pages: current.pages,
                    })}
                  </p>
                ) : null}
                <p className="text-xs text-faint">
                  {t("admin.narrationWaiting", { count: data.waiting })}
                </p>
              </div>
              <Button size="sm" variant="ghost" onClick={() => stop.mutate()}>
                {t("admin.narrationStop")}
              </Button>
            </div>
          ) : null}
          {left(data) ? (
            <div className="flex flex-wrap items-end gap-3">
              {data.series.length ? (
                <Field label={t("admin.narrationSeries")}>
                  <Select value={series} onChange={(e) => setSeries(e.target.value)}>
                    <option value="">{t("admin.narrationAllSeries")}</option>
                    {data.series.map((s) => (
                      <option key={s.id} value={s.id}>
                        {t("admin.narrationSeriesOption", s)}
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : null}
              {missing ? (
                <>
                  <Field label={t("admin.trickplayBatch")}>
                    <Input
                      type="number"
                      min={1}
                      value={size}
                      onChange={(e) => setSize(e.target.value)}
                      className="w-28"
                    />
                  </Field>
                  <Button
                    variant="primary"
                    loading={generate.isPending && generate.variables !== null}
                    onClick={() => generate.mutate(batch)}
                  >
                    {t("admin.narrationGenerate", { count: batch })}
                  </Button>
                  <Button
                    loading={generate.isPending && generate.variables === null}
                    onClick={() => generate.mutate(null)}
                  >
                    {t("admin.narrationAll", { count: missing })}
                  </Button>
                </>
              ) : (
                <p className="py-2 text-sm text-muted">{t("admin.narrationDone")}</p>
              )}
            </div>
          ) : (
            <p className="text-sm text-muted">
              {t(data.waiting ? "admin.narrationQueued" : "admin.narrationDone")}
            </p>
          )}
          {generate.error || stop.error ? (
            <ErrorText>{errorText(t, generate.error ?? stop.error)}</ErrorText>
          ) : null}
        </div>
      )}
    </Card>
  );
}

/** Volumes neither ready nor asked for. */
const left = (n: Schemas["NarrationOverview"]) => n.books - n.ready - n.waiting;

function EncodesCard() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const { data } = useQuery(encodesQuery);
  const remove = useMutation({
    mutationFn: (id: number) =>
      call(api.DELETE("/api/admin/encodes/{id}", { params: { path: { id } } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: encodesQuery.queryKey }),
  });
  const used = data ? Math.min(1, data.cache_bytes / Math.max(1, data.budget_bytes)) : 0;
  return (
    <Card title={t("admin.encodes")} description={t("admin.encodesHint")}>
      <div className="mb-5">
        <div className="mb-1.5 flex justify-between text-xs text-muted">
          <span>{t("admin.cache")}</span>
          <span>
            {formatBytes(data?.cache_bytes, i18n.language)} /{" "}
            {formatBytes(data?.budget_bytes, i18n.language)}
          </span>
        </div>
        <ProgressBar value={used} />
      </div>
      {data?.variants.length ? (
        <ul className="divide-y divide-line">
          {data.variants.map((v) => (
            <li key={v.id} className="flex items-center gap-3 py-2.5 text-sm">
              <div className="min-w-0 flex-1">
                <p className="truncate font-mono text-xs">{v.file}</p>
                <p className="text-xs text-faint">
                  {t(`downloads.profile.${v.profile}`)} · {v.codec.toUpperCase()}
                  {v.size_bytes ? ` · ${formatBytes(v.size_bytes, i18n.language)}` : ""}
                  {v.waiting_devices
                    ? ` · ${t("admin.waiting", { count: v.waiting_devices })}`
                    : ""}
                </p>
                {v.status === "encoding" ? (
                  <ProgressBar value={v.progress} className="mt-1.5" />
                ) : null}
                {v.error ? <p className="mt-1 text-xs text-danger">{v.error}</p> : null}
              </div>
              <Badge
                tone={
                  v.status === "ready" ? "success" : v.status === "encoding" ? "accent" : "neutral"
                }
              >
                {t(`admin.encodeStatus.${v.status}`)}
              </Badge>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => remove.mutate(v.id)}
                aria-label={t("downloads.remove")}
              >
                <Trash2 className="size-4" />
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted">{t("admin.noEncodes")}</p>
      )}
    </Card>
  );
}
