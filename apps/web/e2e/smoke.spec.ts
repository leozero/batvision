import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { SETUP_TOKEN } from "../playwright.config";
import { totp } from "./totp";

const ADMIN = { username: "admin", password: "e2e-password-123" };

// The scenario builds on itself (setup → 2FA → libraries → browsing): run in order.
test.describe.configure({ mode: "serial" });

let totpSecret = "";
// One browser session for the whole scenario: a TOTP code is accepted only once,
// so signing in again and again within 30 s would (rightly) be refused.
let page: Page;

test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext({
    locale: "fr-FR",
    viewport: { width: 1440, height: 900 },
  });
  page = await context.newPage();
});

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Identifiant").fill(ADMIN.username);
  await page.getByLabel("Mot de passe").fill(ADMIN.password);
  await page.getByRole("button", { name: "Se connecter" }).click();
  if (totpSecret) {
    await page.getByLabel("Code").fill(totp(totpSecret, 1));
    await page.getByRole("button", { name: "Vérifier" }).click();
  }
  await expect(page.getByRole("link", { name: "Accueil" })).toBeVisible();
}

test("server basics: health, private system info, API 404", async ({ request }) => {
  expect((await request.get("/api/health")).ok()).toBeTruthy();
  expect((await request.get("/api/system/info")).status()).toBe(401);
  expect((await request.get("/api/does-not-exist")).status()).toBe(404);
});

test("first launch creates the admin and asks for 2FA", async () => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/setup$/);
  await page.getByLabel("Jeton d'installation").fill(SETUP_TOKEN);
  await page.getByLabel("Identifiant").fill(ADMIN.username);
  await page.getByLabel("Mot de passe", { exact: true }).fill(ADMIN.password);
  await page.getByLabel("Confirmer le mot de passe").fill(ADMIN.password);
  await page.getByRole("button", { name: "Créer le compte" }).click();
  await expect(page).toHaveURL(/\/account\?tab=security/);
  await expect(page.getByText("Inactive")).toBeVisible();
});

test("admin enables 2FA with the QR code secret", async () => {
  await page.goto("/account?tab=security");
  await page.getByRole("button", { name: "Activer la double authentification" }).click();
  await page.getByLabel("Confirmez votre mot de passe").fill(ADMIN.password);
  await page.getByRole("button", { name: "Continuer" }).click();
  totpSecret = (await page.locator("code").first().textContent())?.trim() ?? "";
  expect(totpSecret).toMatch(/^[A-Z2-7]{16,}$/);
  await page.getByLabel("Code").fill(totp(totpSecret));
  await page.getByRole("button", { name: "Activer", exact: true }).click();
  await expect(page.getByText("Active", { exact: true })).toBeVisible();
  await expect(page.getByText(/^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/).first()).toBeVisible();
});

test("sign-in now asks for the second factor", async () => {
  await page.getByRole("button", { name: "Mon compte" }).click();
  await page.getByRole("menuitem", { name: "Se déconnecter" }).click();
  await expect(page).toHaveURL(/\/login/);
  await signIn(page);
  await expect(page.getByText("Votre bibliothèque est vide")).toBeVisible();
});

test("admin adds libraries and the scan fills the catalog", async () => {
  await page.goto("/admin?tab=libraries");
  const add = async (name: string, folder: string, kind: string) => {
    await page.getByLabel("Nom").fill(name);
    await page.getByLabel("Dossier").fill(folder);
    await page.getByLabel("Type").selectOption(kind);
    await page.getByRole("button", { name: "Ajouter une bibliothèque" }).click();
    await expect(page.getByText(`/media/${folder}`)).toBeVisible();
  };
  await add("Films", "Movies", "movies");
  await add("Séries", "Shows", "series");
  await expect(page.getByText("2 films")).toBeVisible();
  await expect(page.getByText("1 série · 2 épisodes")).toBeVisible();

  await page.getByRole("link", { name: "Films" }).click();
  await expect(page.getByText("2 titres")).toBeVisible();
  await page.getByRole("link", { name: /^Heat/ }).first().click();
  await expect(page.getByRole("heading", { name: "Heat" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Lecture", exact: true })).toBeVisible();
});

test("identifying a movie shows its file", async () => {
  await page.goto("/movies");
  await page.getByRole("link", { name: /^Heat/ }).first().click();
  await page.getByRole("button", { name: "Identifier" }).click();
  await expect(page.getByText("Movies/Heat (1995)/Heat (1995).mkv")).toBeVisible();
  await page.keyboard.press("Escape");
});

test("the admin makes the missing timeline thumbnails in a batch", async () => {
  await page.goto("/admin?tab=encodes");
  await expect(page.getByText("Vignettes de la timeline")).toBeVisible();
  // Heat is the only analyzed video (the others are fake files).
  await expect(page.getByText("0 vidéo sur 1 a ses vignettes")).toBeVisible();
  await page.getByLabel("Taille du lot").fill("5");
  await page.getByRole("button", { name: "Générer la suivante" }).click();
  await expect(page.getByText("Toutes les vidéos ont leurs vignettes.")).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText("1 vidéo sur 1 a ses vignettes")).toBeVisible();
});

test("series page lists episodes and marks them watched", async () => {
  await page.goto("/series");
  await page.getByRole("link", { name: /^Dark/ }).first().click();
  await expect(page.getByRole("heading", { name: "Dark" })).toBeVisible();
  await expect(page.getByRole("link", { name: /Épisode 1\b/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /Épisode 2\b/ })).toBeVisible();
  await page.getByRole("button", { name: "Tout marquer comme vu" }).click();
  await expect(page.getByRole("button", { name: "Marquer comme non vu" })).toBeVisible();
});

test("TMDB ratings show on cards, detail pages, seasons and episodes", async () => {
  await page.goto("/movies");
  await page.getByLabel("Trier").selectOption("rating");
  const cards = page.getByRole("main").getByRole("link");
  await expect(cards.first()).toContainText("Heat");
  await expect(cards.first().getByTestId("rating")).toHaveText(/^7,9/);
  await expect(cards.nth(1).getByTestId("rating")).toHaveText(/^6,9/);

  await cards.first().click();
  const movieRating = page.getByTestId("rating");
  await expect(movieRating).toHaveText(/^7,9/);
  await expect(movieRating).toHaveAttribute("title", /^7,9\/10 sur TMDB · 7\s000 votes$/);
  await expect(movieRating).toHaveClass(/text-success/);

  await page.goto("/series");
  await page.getByRole("link", { name: /^Dark/ }).first().click();
  // Season rating next to the season picker, then one per episode with enough votes.
  const episodes = page.getByRole("listitem");
  await expect(page.getByTestId("rating")).toHaveText([/^8,4/, /^8,2/, /^7,9/]);
  await expect(episodes.nth(1).getByTestId("rating")).toHaveCount(0);
});

test("browse pages sort both ways", async () => {
  await page.goto("/movies");
  await page.getByLabel("Trier").selectOption("rating");
  const cards = page.getByRole("main").getByRole("link");
  const direction = page.getByTestId("sort-direction");
  await expect(direction).toHaveText("Mieux notés d'abord");
  await expect(cards.first()).toContainText("Heat");
  await direction.click();
  await expect(direction).toHaveText("Moins bien notés d'abord");
  await expect(cards.first()).toContainText("Ronin");

  // Another sort starts in its own natural direction, and both are remembered.
  await page.getByLabel("Trier").selectOption("title");
  await expect(direction).toHaveText("A → Z");
  await expect(cards.first()).toContainText("Heat");
  await direction.click();
  await expect(direction).toHaveText("Z → A");
  await page.reload();
  await expect(direction).toHaveText("Z → A");
  await expect(cards.first()).toContainText("Ronin");
});

test("home shows the top-rated movies, with a link to all of them", async () => {
  await page.goto("/");
  const rail = page.locator("section", { hasText: "Films les mieux notés" });
  await expect(rail.getByRole("link", { name: /^Heat/ })).toBeVisible();
  await rail.getByRole("link", { name: "Tout voir" }).click();
  await expect(page).toHaveURL(/\/movies$/);
  await expect(page.getByLabel("Trier")).toHaveValue("rating");
  await expect(page.getByTestId("sort-direction")).toHaveText("Mieux notés d'abord");
});

test("a movie links to its saga, which lists its movies in release order, missing ones greyed out", async () => {
  await page.goto("/movies");
  await page
    .getByRole("link", { name: /^Ronin/ })
    .first()
    .click();
  await page.getByTestId("saga-link").click();
  await expect(page.getByRole("heading", { name: "Saga polar" })).toBeVisible();
  await expect(page.getByText("2 films sur 4")).toBeVisible();
  await expect(page.getByText("Des braquages qui tournent mal.")).toBeVisible();
  const cards = page.getByRole("main").getByRole("link");
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toContainText("Heat");
  await expect(cards.nth(1)).toContainText("Ronin");
  // The ones the library lacks are greyed out, not links, in their place by release date.
  const missing = page.getByTestId("saga-missing");
  await expect(missing).toHaveCount(2);
  await expect(missing.first()).toContainText("1997 · Pas dans la bibliothèque");
  await expect(missing.nth(1)).toContainText("Le Dernier Casse");
  const text = (await page.getByRole("main").textContent()) ?? "";
  const order = ["Heat", "Le Casse du siècle", "Ronin", "Le Dernier Casse"].map((t) =>
    text.indexOf(t),
  );
  expect(order).toEqual([...order].sort((a, b) => a - b));

  await page.getByRole("link", { name: "Sagas", exact: true }).click();
  await expect(page.getByTestId("saga-card")).toHaveCount(1);
  await expect(page.getByTestId("saga-card")).toContainText("Saga polar");
});

test("the player switches picture quality and remembers it on the device", async () => {
  await page.goto("/movies");
  await page.getByRole("link", { name: /^Heat/ }).first().click();
  const started = page.waitForResponse((r) => r.url().endsWith("/api/playback"));
  await page.getByRole("link", { name: "Lecture", exact: true }).click();
  // Auto starts at Max: the 720p original, remuxed for the browser.
  expect((await started).request().postDataJSON().quality).toBe("max");

  await page.mouse.move(700, 450);
  await page.getByRole("button", { name: "Qualité de l'image" }).click();
  await expect(page.getByRole("menuitemradio", { name: /^Auto \(Max\)/ })).toBeVisible();
  await expect(page.getByRole("menuitemradio", { name: /^Basse\s*Original · 720p/ })).toBeVisible();
  await expect(
    page.getByRole("menuitemradio", { name: /^SOS\s*480p · 1,1 Mbit\/s/ }),
  ).toBeVisible();

  // A real menu, for the keyboard too: it opens on the choice playing (Heat has two
  // files: the version column comes first), arrows move, Escape closes it and gives the
  // focus back to its button.
  const menu = page.getByRole("menu", { name: "Qualité de l'image" });
  const version = menu.getByRole("menuitemradio", { name: /^720p · H\.264/ });
  await expect(version).toBeFocused();
  await expect(version).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowRight");
  await expect(menu.getByRole("menuitemradio", { name: /^Auto/ })).toBeFocused();
  await expect(menu.getByRole("menuitemradio", { name: /^Auto/ })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitemradio", { name: /^Max/ })).toBeFocused();
  await page.keyboard.press("End");
  await expect(menu.getByRole("menuitemradio", { name: /^SOS/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  const trigger = page.getByRole("button", { name: "Qualité de l'image" });
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  // Escape closed the menu only: the player is still there.
  await expect(page).toHaveURL(/\/watch\//);
  await trigger.click();

  // SOS is lighter than the file: a new session transcodes it to 480p.
  const switched = page.waitForResponse((r) => r.url().endsWith("/api/playback"));
  await page.getByRole("menuitemradio", { name: /^SOS/ }).click();
  const info = await (await switched).json();
  expect([info.quality, info.method]).toEqual(["sos", "transcode"]);

  // The choice sticks on this device.
  const again = page.waitForResponse((r) => r.url().endsWith("/api/playback"));
  await page.reload();
  expect((await again).request().postDataJSON().quality).toBe("sos");
  await page.mouse.move(600, 400);
  await page.getByRole("button", { name: "Qualité de l'image" }).click();
  await page.getByRole("menuitemradio", { name: /^Auto/ }).click();
  expect(await page.evaluate(() => localStorage.getItem("bv.quality"))).toBe("auto");
});

test("hovering the timeline shows a picture of that moment", async () => {
  test.setTimeout(60_000);
  await page.goto("/movies");
  await page.getByRole("link", { name: /^Heat/ }).first().click();
  await page.getByRole("link", { name: "Lecture", exact: true }).click();
  const bar = page.getByRole("slider", { name: "Position de lecture" });
  const thumbnail = page.getByTestId("seek-thumbnail");
  // Made on the first ask (D99): the player asks again until they're there.
  await expect
    .poll(
      async () => {
        await bar.hover({ position: { x: 200, y: 10 } });
        return thumbnail.isVisible();
      },
      { timeout: 40_000, intervals: [1_000] },
    )
    .toBe(true);
  const style = (await thumbnail.locator("div").first().getAttribute("style")) ?? "";
  expect(style).toMatch(/url\("\/api\/trickplay\/[^"]+\/0\.jpg"\)/);
  await expect(thumbnail).toContainText(/\d:\d\d/);
});

test("Auto lowers the quality when the network can't keep up", async () => {
  test.setTimeout(60_000);
  await page.evaluate(() => localStorage.setItem("bv.quality.auto", "max"));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  // About half the movie's bitrate: the first segment takes over 10 s.
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 20,
    downloadThroughput: (700 * 1000) / 8,
    uploadThroughput: -1,
  });
  try {
    const lowered = page.waitForRequest(
      (r) => r.url().endsWith("/api/playback") && r.postDataJSON()?.quality === "sos",
      { timeout: 40_000 },
    );
    await page.goto("/movies");
    await page.getByRole("link", { name: /^Heat/ }).first().click();
    await page.getByRole("link", { name: "Lecture", exact: true }).click();
    await lowered;
    expect(await page.evaluate(() => localStorage.getItem("bv.quality.auto"))).toBe("sos");
  } finally {
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    await cdp.detach();
  }
});

test("a movie with two files plays the version picked, and remembers it", async () => {
  await page.goto("/movies");
  await page.getByRole("link", { name: /^Heat/ }).first().click();
  await expect(page.getByText("2 versions")).toBeVisible();
  const started = page.waitForResponse((r) => r.url().endsWith("/api/playback"));
  await page.getByRole("link", { name: "Lecture", exact: true }).click();
  const first = await (await started).json();
  // The largest file plays by default.
  expect(first.versions.map((v: { label: string }) => v.label)).toEqual([
    "720p · H.264",
    "360p · H.264",
  ]);
  const [main, light] = first.versions.map((v: { id: number }) => v.id);
  expect(first.media_file_id).toBe(main);

  await page.mouse.move(700, 450);
  await page.getByRole("button", { name: "Qualité de l'image" }).click();
  await expect(page.getByText("Version", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("menuitemradio", { name: /^720p · H\.264.*par défaut/ }),
  ).toBeVisible();
  const switched = page.waitForResponse((r) => r.url().endsWith("/api/playback"));
  // The thumbnails follow the version played.
  const thumbnails = page.waitForRequest(
    (r) =>
      r.url().includes("/api/playback/trickplay") && r.url().includes(`media_file_id=${light}`),
  );
  await page.getByRole("menuitemradio", { name: /^360p · H\.264/ }).click();
  const info = await (await switched).json();
  expect(info.media_file_id).toBe(light);
  await thumbnails;

  // Remembered: the next start plays it without asking.
  const again = page.waitForResponse((r) => r.url().endsWith("/api/playback"));
  await page.reload();
  const resumed = await again;
  expect(resumed.request().postDataJSON().media_file_id).toBeUndefined();
  expect((await resumed.json()).media_file_id).toBe(light);

  // Back to the default, for the next tests.
  await page.mouse.move(700, 450);
  await page.getByRole("button", { name: "Qualité de l'image" }).click();
  const back = page.waitForResponse((r) => r.url().endsWith("/api/playback"));
  await page.getByRole("menuitemradio", { name: /^720p · H\.264/ }).click();
  expect((await (await back).json()).media_file_id).toBe(main);
});

test("search finds titles", async () => {
  await page.goto("/search");
  await page.getByPlaceholder("Films, séries…").fill("ron");
  await expect(page.getByRole("link", { name: /^Ronin/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /^Heat/ })).toHaveCount(0);
});

/** Books are read in an iframe: what's on screen, and where the text is. */
const bookText = (selector: string) =>
  page.frameLocator('[data-testid="reader"] iframe').locator(selector);
const position = () => page.getByTestId("reader-position");
/** The pages of a comic on screen, from left to right. */
const comicPages = () =>
  page
    .getByTestId("reader")
    .locator("img[data-page]")
    .evaluateAll((images) =>
      (images as HTMLImageElement[]).map((i) => (i.naturalWidth ? i.dataset.page : "?")),
    );

test("a books library shows its series and lone books", async () => {
  await expect(page.getByRole("link", { name: "Livres" })).toHaveCount(0);
  await page.goto("/admin?tab=libraries");
  await page.getByLabel("Nom").fill("Lecture");
  await page.getByLabel("Dossier").fill("Books");
  await page.getByLabel("Type").selectOption("books");
  await page.getByRole("button", { name: "Ajouter une bibliothèque" }).click();
  await expect(page.getByText("/media/Books")).toBeVisible();
  await expect(page.getByText(/3 livres/)).toBeVisible();

  await page.getByRole("link", { name: "Livres" }).click();
  await expect(page.getByText("2 titres")).toBeVisible();
  await expect(page.getByRole("link", { name: /Le Phare/ })).toBeVisible();
  await page.getByRole("link", { name: /Akira/ }).click();
  await expect(page.getByRole("heading", { name: "Akira" })).toBeVisible();
  await expect(page.getByRole("link", { name: /Tome 2/ })).toBeVisible();
});

test("a manga reads from right to left, two pages at a time, and resumes", async () => {
  await page.getByRole("link", { name: "Lire le tome 1" }).click();
  await expect(position()).toHaveText("1 / 6");
  // The cover alone, then pages 2 and 3, the second one on the left.
  await expect.poll(comicPages).toEqual(["0"]);
  await page.keyboard.press("ArrowLeft");
  await expect.poll(comicPages).toEqual(["2", "1"]);
  // The arrows still turn the pages once the settings are closed.
  await page.getByRole("button", { name: "Afficher ou masquer" }).click();
  await page.getByRole("button", { name: "Réglages de lecture" }).click();
  await page.getByRole("button", { name: "Une page" }).click();
  await expect.poll(comicPages).toEqual(["1"]);
  await page.getByRole("button", { name: "Auto", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("ArrowRight");
  await expect.poll(comicPages).toEqual(["0"]);
  await page.keyboard.press("ArrowLeft");
  await expect.poll(comicPages).toEqual(["2", "1"]);
  // The left side of the screen goes on; the double page takes it all.
  await page.mouse.click(80, 450);
  await expect.poll(comicPages).toEqual(["3"]);
  const saved = page.waitForResponse((r) => r.url().endsWith("/progress") && r.ok());
  await page.keyboard.press("ArrowLeft");
  await expect.poll(comicPages).toEqual(["5", "4"]);
  await page.keyboard.press("ArrowRight");
  await saved;

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Continuer à lire" })).toBeVisible();
  await page
    .getByRole("link", { name: /Akira · Tome 1/ })
    .first()
    .click();
  await expect.poll(comicPages).toEqual(["3"]);

  // Past the last page: read, and the next volume is offered.
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await page.getByTestId("reader-end").getByRole("link", { name: "Tome suivant" }).click();
  await expect(position()).toHaveText("1 / 1");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("link", { name: "Lire le tome 2" })).toBeVisible();
  await expect(page.getByRole("button", { name: /non lu : Tome 1/ })).toBeAttached();
});

test("a comic prepared by the admin is read panel by panel, aloud", async () => {
  await page.goto("/admin?tab=encodes");
  await expect(page.getByText("0 tome sur 2 est prêt")).toBeVisible();
  await page.getByLabel("Série").selectOption({ label: "Akira (0/2)" });
  await page.getByRole("button", { name: "Tout préparer (2)" }).click();
  await expect(page.getByText("2 tomes sur 2 sont prêts")).toBeVisible();
  await expect(page.getByText("Tout est prêt.")).toBeVisible();

  await page.goto("/books");
  await page.getByRole("link", { name: /Akira/ }).click();
  await page.getByRole("link", { name: /Tome 1/ }).click();
  await expect(position()).toHaveText("1 / 6");
  await page.getByRole("button", { name: "Réglages de lecture" }).click();
  const mp3 = page.waitForEvent("download");
  await page.getByRole("link", { name: "Télécharger la lecture (MP3)" }).click();
  expect((await mp3).suggestedFilename()).toBe("Akira 1.mp3");
  await page.getByRole("button", { name: "Case par case" }).click();
  await page.keyboard.press("Escape");

  // The right panel first: enlarged, whole on screen, with something around it.
  const panel = page.getByTestId("panel");
  const place = async () => {
    const box = await panel.boundingBox();
    if (!box) throw new Error("no panel");
    return box;
  };
  await expect.poll(async () => (await place()).height).toBeCloseTo(0.8 * 900, 0);
  const first = await place();
  expect(first.y).toBeGreaterThanOrEqual(0);
  await expect(page.getByTestId("bubble")).toBeVisible();

  // The next key goes to the left panel, and says it.
  const said = page.waitForResponse((r) => /\/narration\/.+\/\d+-\d+\.mp3$/.test(r.url()));
  await page.keyboard.press("ArrowLeft");
  expect([200, 206]).toContain((await said).status());
  await expect.poll(async () => (await place()).x).toBeLessThan(first.x);
  await expect(position()).toHaveText("1 / 6");
  // So does a click on most of the screen, here to the next page. And back.
  await page.mouse.click(600, 450);
  await expect(position()).toHaveText("2 / 6");
  await page.keyboard.press("ArrowRight");
  await expect(position()).toHaveText("1 / 6");
  await expect.poll(async () => (await place()).x).toBeLessThan(first.x);

  // By itself, to the end of the volume.
  await page.keyboard.press("End");
  await expect(position()).toHaveText("6 / 6");
  await page.getByRole("button", { name: "Afficher ou masquer" }).click();
  await page.getByRole("button", { name: "Enchaîner les cases" }).click();
  await expect(page.getByTestId("reader-end")).toBeVisible({ timeout: 10_000 });

  // The other books keep whole pages; this one goes back to them.
  await page.getByRole("button", { name: "Réglages de lecture" }).click();
  await page.getByRole("button", { name: "Auto", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
});

test("an ebook turns its pages, follows its links and runs nothing", async () => {
  const violations: string[] = [];
  page.on("pageerror", (e) => violations.push(e.message));
  await page.goto("/books");
  await page.getByRole("link", { name: /Le Phare/ }).click();
  await page.getByRole("link", { name: "Lire", exact: true }).click();
  await expect(bookText("h1")).toHaveText("Le départ");
  await expect(page).toHaveTitle(/^Le Phare/);
  // Its style sheet and pictures load; its script is gone.
  await expect(bookText("h1")).toHaveCSS("letter-spacing", "7px");
  await expect
    .poll(() => bookText("img").evaluate((i) => (i as HTMLImageElement).naturalWidth))
    .toBe(600);
  await expect(bookText("script")).toHaveCount(0);

  await page.keyboard.press("ArrowRight");
  await expect(bookText("h1")).not.toBeInViewport();
  await page.keyboard.press("ArrowLeft");
  await expect(bookText("h1")).toBeInViewport();

  // A link to a note in the next chapter, clicked through the page.
  const link = await bookText("a").boundingBox();
  if (!link) throw new Error("no link");
  await page.mouse.click(link.x + link.width / 2, link.y + link.height / 2);
  await expect(bookText("#note")).toBeInViewport();
  const place = await position().textContent();

  // Reopened, the book is where it was left.
  await page.waitForResponse(
    (r) => r.url().endsWith("/progress") && r.request().postDataJSON().section === 1,
  );
  await page.reload();
  await expect(bookText("h1")).toHaveText("Le retour");
  await expect(position()).toHaveText(place ?? "");

  // A page turned right before leaving counts too.
  const id = page.url().split("/").pop();
  const saved = async () => (await (await page.request.get(`/api/books/${id}`)).json()).progress;
  const before = await saved();
  await page.keyboard.press("ArrowRight");
  await page.goto("/books");
  await expect.poll(saved).toBeGreaterThan(before);
  await page.goBack();

  await page.getByRole("button", { name: "Sommaire" }).click();
  await page.getByRole("button", { name: "Le départ" }).click();
  await expect(bookText("h1")).toHaveText("Le départ");
  await expect(bookText("h1")).toBeInViewport();

  // Scrolling instead of pages.
  await page.getByRole("button", { name: "Réglages" }).click();
  await page.getByRole("button", { name: "Défilement" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Chapitre suivant" })).toBeAttached();
  await page.getByRole("button", { name: "Chapitre suivant" }).click();
  await expect(bookText("h1")).toHaveText("Le retour");
  expect(violations).toEqual([]);
  await page.keyboard.press("Escape");
});

test("search finds books", async () => {
  await page.goto("/search");
  await page.getByPlaceholder("Films, séries, livres…").fill("verne");
  await expect(page.getByRole("link", { name: /Le Phare/ })).toBeVisible();
});

test("invitation link creates an account", async ({ browser }) => {
  await page.goto("/admin?tab=users");
  await page.getByRole("button", { name: "Créer un lien d'invitation" }).click();
  const link = await page.locator("input[readonly]").inputValue();
  expect(link).toContain("/invite/");

  const guest = await (await browser.newContext({ locale: "fr-FR" })).newPage();
  await guest.goto(new URL(link).pathname);
  await guest.getByLabel("Identifiant").fill("alice");
  await guest.getByLabel("Mot de passe", { exact: true }).fill("alice-password-123");
  await guest.getByLabel("Confirmer le mot de passe").fill("alice-password-123");
  await guest.getByRole("button", { name: "Créer mon compte" }).click();
  await expect(guest.getByRole("link", { name: "Accueil" })).toBeVisible();
  await expect(guest.getByText("Heat").first()).toBeVisible();
});

test("an admin lets a locked-out user back in with a temporary password", async ({ browser }) => {
  await page.goto("/admin?tab=users");
  await page.getByLabel("Identifiant").fill("bob");
  await page.getByLabel("Mot de passe", { exact: true }).fill("bob-password-123");
  await page.getByRole("button", { name: "Créer le compte" }).click();
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "Donner un mot de passe temporaire · bob" }).click();
  const temporary = await page
    .getByRole("textbox", { name: "Mot de passe temporaire" })
    .inputValue();
  expect(temporary).toMatch(/^[a-z0-9]{16}$/);

  const guest = await (await browser.newContext({ locale: "fr-FR" })).newPage();
  await guest.goto("/login");
  await guest.getByLabel("Identifiant").fill("bob");
  await guest.getByLabel("Mot de passe").fill(temporary);
  await guest.getByRole("button", { name: "Se connecter" }).click();
  await expect(guest.getByRole("link", { name: "Accueil" })).toBeVisible();
  await guest.close();
});

test("client-side routes survive a reload and unknown pages say so", async () => {
  await page.goto("/movies");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Films" })).toBeVisible();
  await page.goto("/nope/nothing");
  await expect(page.getByText("Page introuvable")).toBeVisible();
});

test("sign out returns to the sign-in page", async () => {
  await page.goto("/");
  await page.getByRole("button", { name: "Mon compte" }).click();
  await page.getByRole("menuitem", { name: "Se déconnecter" }).click();
  await expect(page).toHaveURL(/\/login/);
  await page.goto("/");
  await expect(page).toHaveURL(/\/login/);
});

let alice: Page;
let phoneToken = "";
let phone: APIRequestContext;

test("watchlist and series downloads show up for a download device", async ({ browser }) => {
  // Sign in an "Android phone" through the API: browsers can't download.
  phone = (await browser.newContext()).request;
  const login = await phone.post("/api/auth/login", {
    data: {
      username: "alice",
      password: "alice-password-123",
      device: { name: "Pixel e2e", platform: "android" },
    },
  });
  expect(login.ok()).toBeTruthy();
  phoneToken = (await login.json()).token as string;
  const token = phoneToken;

  alice = await (await browser.newContext({ locale: "fr-FR" })).newPage();
  await alice.goto("/login");
  await alice.getByLabel("Identifiant").fill("alice");
  await alice.getByLabel("Mot de passe").fill("alice-password-123");
  await alice.getByRole("button", { name: "Se connecter" }).click();
  await expect(alice.getByRole("link", { name: "Accueil" })).toBeVisible();

  // Movie → watchlist.
  await alice.goto("/movies");
  await alice.getByRole("link", { name: /^Heat/ }).first().click();
  // One click: every audio track is downloaded, nothing to choose (D40).
  await alice.getByRole("button", { name: "Watchlist" }).click();
  await expect(alice.getByRole("button", { name: "Dans la watchlist" })).toBeVisible();

  // Series → next 2 episodes on the phone.
  await alice.goto("/series");
  await alice.getByRole("link", { name: /^Dark/ }).first().click();
  await alice.getByRole("button", { name: "Télécharger" }).click();
  await alice.getByLabel("Combien").selectOption("2");
  await alice.getByRole("dialog").getByRole("button", { name: "Télécharger" }).click();

  await alice.goto("/downloads");
  await expect(alice.getByRole("heading", { name: "Pixel e2e" })).toBeVisible();
  await expect(alice.getByText("Les 2 prochains épisodes")).toBeVisible();

  // The phone sees the same expected set.
  const plan = await phone.post("/api/downloads/plan", {
    data: {},
    headers: { authorization: `Bearer ${token}` },
  });
  const items = (await plan.json()).items as { kind: string; source: string }[];
  expect(items.filter((i) => i.kind === "episode")).toHaveLength(2);
  expect(items.every((i) => i.source === "rolling")).toBeTruthy();
});

test("the watchlist page holds movies and series, and cancelling removes them", async () => {
  // Dark joins Heat in the watchlist.
  await alice.goto("/series");
  await alice.getByRole("link", { name: /^Dark/ }).first().click();
  await alice.getByRole("button", { name: "Watchlist" }).click();
  await expect(alice.getByRole("button", { name: "Dans la watchlist" })).toBeVisible();

  await alice.getByRole("navigation").getByRole("link", { name: "Watchlist" }).click();
  await expect(alice.getByRole("heading", { name: "Watchlist" })).toBeVisible();
  const main = alice.getByRole("main");
  await expect(main.getByRole("link", { name: /^Heat/ })).toBeVisible();
  await expect(main.getByRole("link", { name: /^Dark/ })).toBeVisible();
  await expect(alice.getByText("Séries : les 2 prochains épisodes non vus")).toBeVisible();
  await expect(alice.getByTestId("auto-devices")).toHaveText(/Aucun de vos appareils/);
  await alice.getByRole("tab", { name: "Séries" }).click();
  await expect(main.getByRole("link", { name: /^Heat/ })).toHaveCount(0);
  await expect(main.getByRole("link", { name: /^Dark/ })).toBeVisible();

  // One episode per series, from the account preferences.
  await alice.getByTestId("episodes-setting").click();
  await alice.getByTestId("watchlist-episodes").selectOption("1");
  await expect(alice.getByTestId("watchlist-episodes")).toHaveValue("1");

  // The phone turns automatic downloads on and gets Heat and the next episode.
  const auth = { authorization: `Bearer ${phoneToken}` };
  const plan = async () =>
    (await (await phone.post("/api/downloads/plan", { data: {}, headers: auth })).json()) as {
      settings: Record<string, unknown>;
      items: { kind: string; id: number; source: string }[];
    };
  const before = await plan();
  const devices = (await (await phone.get("/api/me/devices", { headers: auth })).json()) as {
    id: number;
    current: boolean;
  }[];
  const phoneId = devices.find((d) => d.current)?.id;
  const settings = await phone.put(`/api/downloads/devices/${phoneId}/settings`, {
    data: { ...before.settings, auto_download: true },
    headers: auth,
  });
  expect(settings.ok()).toBeTruthy();
  const after = await plan();
  const heat = after.items.find((i) => i.kind === "movie" && i.source === "watchlist");
  expect(heat).toBeTruthy();

  await alice.goto("/watchlist");
  await expect(alice.getByText("Séries : le prochain épisode non vu")).toBeVisible();
  await expect(alice.getByTestId("auto-devices")).toHaveText(
    "Téléchargée automatiquement sur 1 appareil.",
  );

  // Cancelling Heat on the phone takes it out of the watchlist.
  const cancelled = await phone.post("/api/downloads/cancel", {
    data: { kind: "movie", id: heat?.id },
    headers: auth,
  });
  expect((await cancelled.json()).removed).toEqual(["watchlist"]);
  await alice.reload();
  await expect(alice.getByRole("main").getByRole("link", { name: /^Heat/ })).toHaveCount(0);

  // Removing Dark from the page empties it.
  await alice.getByRole("main").getByRole("link", { name: /^Dark/ }).hover();
  await alice.getByRole("button", { name: "Retirer Dark" }).click();
  await expect(alice.getByText("Votre watchlist est vide")).toBeVisible();
});

test("the account says which languages you understand; the movies page filters what was watched", async () => {
  await alice.goto("/account?tab=playback");
  // The account's language by default, which can't be removed while it's the only one.
  await expect(alice.getByTestId("spoken-fre")).toBeDisabled();
  await alice.getByTestId("add-language-eng").click();
  await expect(alice.getByTestId("spoken-eng")).toBeVisible();
  await alice.getByTestId("prefer-dub").click();
  await expect(alice.getByTestId("prefer-dub")).toBeChecked();
  await alice.reload();
  await expect(alice.getByTestId("spoken-eng")).toContainText("2");
  await expect(alice.getByTestId("prefer-dub")).toBeChecked();
  await alice.getByTestId("spoken-eng").click();
  await expect(alice.getByTestId("spoken-eng")).toHaveCount(0);
  await alice.getByTestId("prefer-dub").click();
  await expect(alice.getByTestId("prefer-dub")).not.toBeChecked();
  await expect(alice.getByTestId("spoken-fre")).toBeDisabled();

  await alice.goto("/movies");
  await alice.getByTestId("watched-watched").click();
  await expect(alice.getByTestId("watched-watched")).toHaveAttribute("aria-pressed", "true");
  // Remembered on this page.
  await alice.reload();
  await expect(alice.getByTestId("watched-watched")).toHaveAttribute("aria-pressed", "true");
  await alice.getByTestId("watched-all").click();
});
