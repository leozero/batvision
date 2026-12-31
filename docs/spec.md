# BatVision — Specification

> Self-hosted media server, rewritten from scratch with Jellyfin as inspiration, with web, desktop, Android and Android TV clients.
> What sets it apart: **automatic downloads** and **lighter versions encoded on demand**.
>
> Status: specification approved on 2026-11-11. Choices and their reasons are in [decisions.md](decisions.md).

## 1. Vision and scope

- **Audience:** personal and family use first, with several users. Then open-source release and Play Store publication.
- **Full replacement for Jellyfin**, limited to **movies and TV series**, plus **books and comics** read on every client (D130, D131, D137).
- **Code mostly written by AI.** Tests are therefore mandatory: unit tests, and end-to-end (e2e) tests for critical flows.
- **When to retire Jellyfin** is up to the server owner. It is not a project deliverable.

### Out of scope for v1

- Intro skipping.
- Parental controls.
- Synchronized group playback.
- Music, live TV.
- Chromecast.
- Reading NFO files.
- Plugins.
- Import or export from Jellyfin (planned later).
- Push notifications.
- Passkeys.

## 2. Architecture

```
┌──────────── Dokploy (Traefik: domain + HTTPS) ────────────────┐
│  batvision-server (Rust)                                      │
│   ├─ REST API + OpenAPI description                           │
│   ├─ library scanner + TMDB                                   │
│   ├─ playback: direct / remuxed / transcoded (HLS)            │
│   ├─ download engine: expected set per device                 │
│   ├─ ffmpeg encoding queue (NVENC, NVIDIA GPU)                │
│   └─ SQLite                                                   │
│  volumes: media (read-only) · data · cache                    │
└───────────────────────────────────────────────────────────────┘
        ▲                ▲                  ▲              ▲
     web (TS)     desktop Electron   Android, iOS (Expo)  Android TV (Expo)
  no downloads    downloads + offline  downloads + offline
```

### Stack

| Part                       | Choice                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Server                     | Rust, axum, SQLite, ffmpeg ≥ 7.1 run as an external process, OpenAPI description generated from the code    |
| API client                 | TypeScript, generated from the OpenAPI description (`packages/api-client`)                                  |
| Web                        | TypeScript/React, hls.js for playback                                                                       |
| Desktop                    | Electron, reusing the web code, HTML5 player                                                                |
| Android / Android TV       | Expo (React Native, react-native-tvos for TV), native ExoPlayer, WorkManager for background work            |
| iOS / iPadOS               | Same Expo app, AVPlayer, Swift download engine on iOS background transfer sessions (D86, D87)               |
| TypeScript package manager | pnpm                                                                                                        |
| CI                         | GitHub Actions                                                                                              |
| Tests                      | Rust: unit and integration tests. TS: unit tests. e2e: Playwright (web and Electron), then Maestro (mobile) |
| Licenses                   | AGPL-3.0 for the server, GPL-3.0 for the clients                                                            |

### Repository layout

```
server/                 Rust project
apps/web/               the book reader is in src/reader/
apps/desktop/           Electron
apps/mobile/            Expo (Android, iOS, Android TV), Kotlin and Swift sync engine in modules/
packages/api-client/    generated from the OpenAPI description, never edited by hand
packages/bridge/        types shared by the desktop app and the web client
packages/core/          pure logic shared by the clients
packages/i18n/          interface translations
docs/
```

### Deployment

- CI builds the server Docker image, with an ffmpeg built for NVENC, NVDEC and `scale_cuda`, and publishes it to the GitHub registry (GHCR).
- Dokploy deploys a `docker-compose` file that reserves the GPU (`nvidia-container-toolkit` installed on the host).
- Traefik, managed by Dokploy, handles the domain and HTTPS. The Rust server never handles TLS itself.
- Volumes:
  - `media`: movie and series folders, read-only;
  - `data`: SQLite database and images, **to be backed up**;
  - `cache`: transcoded and encoded files, on a fast disk, not backed up.

## 3. Glossary

| Term                    | Definition                                                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **User**                | An account, with the `admin` or `user` role.                                                                                                      |
| **Device**              | A client installation signed in as a user. It has its own revocable token.                                                                        |
| **Capabilities**        | What a device says it can play: containers, video and audio codecs (with or without hardware decoding), maximum resolution, subtitles it renders. |
| **Watchlist**           | Movies and series to watch, per user, stored on the server (D73). Its own page on the web, its own tab on Android.                                |
| **Series subscription** | A download request made from a series page, for a given user and device. Two modes: `rolling(X)` or `season(n)`.                                  |
| **Expected set**        | The items a device should have on its disk, computed by the server.                                                                               |
| **Encoding profile**    | `max`, `mobile` or `saver`.                                                                                                                       |
| **Variant**             | An encoded file, identified by its profile × codec pair.                                                                                          |

## 4. Library

- Files are recognized using the **Jellyfin/Plex naming convention**:
  - movies: `Movies/Title (Year)/…`;
  - series: `Shows/Name (Year)/Season 01/…S01E01…`.
  - a folder whose files name two dated movies or more (a saga, a box set) gives one movie per file; parts (`CD1`, `CD2`) and copies of one movie stay one movie (D83);
  - videos in a folder inside a movie's folder are its bonuses, not movies (D83);
  - books: `Books/Series/Series T01.cbz`, `Books/Author/Title/Title.epub` (section 5.1);
  - a file whose name isn't UTF-8 (Latin-1) is skipped with a warning in the logs: rename it.
- An **"Identify manually"** action in the UI fixes a wrong match.
- Initial scan, then detection of additions, changes and removals.
- **Metadata and images come from TMDB**, in each user's language (French by default), with English as a fallback. Images are cached in `data`.
- Matched items are **fetched from TMDB again every 30 days**, a few per scan, oldest first.
- **Ratings** (D59): TMDB's average out of 10 for movies, series, seasons and episodes, hidden when fewer than 5 people voted (a season counts its episodes' votes). The API returns a list per source, so other sources can be added later. They show on posters, detail pages, the season picker and episode rows, and the movie and series pages can sort by rating.
- **Sorting** (D75): the movie and series pages sort by date added, title, year or rating. Each sort has a natural direction (A to Z for titles, newest or best first for the others) that a button reverses; items without a year or rating stay last either way. The choice is remembered per page.
- **Watched filter**: the movie and series pages show everything, only what's left to watch, or only what was watched (a series once all its episodes are). Remembered per page on the web.
- **Poster marks**: watched (a check), in the watchlist (a bookmark), and downloaded on this computer or phone.
- **Mobile**: on a movie page, a horizontal swipe goes to the previous or next movie of the list it was opened from.
- **Top-rated movies** (D76): a home page rail with the 20 best-rated movies having at least 50 TMDB votes (fewer lets obscure titles in), watched ones included, and a link to the movies page sorted by rating.
- **Sagas** (D101): movies TMDB groups into a collection (The Lord of the Rings, Back to the Future…) are grouped. A movie page links to its saga; the saga page shows its name, overview and backdrop, its movies in release order, those the library doesn't have greyed out (with their title and year, not openable), and how many movies it has in all (released ones only: TMDB also lists announced movies). A Sagas page lists those with at least two movies in the library. The saga is read from the movie's TMDB details, so matched movies got theirs on the stale-metadata refresh after the update; sagas known before missing movies were shown get them a few at a time on the following scans.

## 5. Playback

- Each device sends its **capabilities**. The server then picks, in order:
  1. direct play of the file;
  2. remuxing into another container, without re-encoding;
  3. transcoding the audio only;
  4. full transcoding, as HLS with NVENC acceleration, burning in subtitles when needed. With an NVIDIA GPU, decoding, scaling and HDR tone mapping also run on it (D57).
- **Subtitles:**
  - text subtitles (SRT/ASS, external or embedded) are converted and rendered by the client;
  - image subtitles (PGS/VobSub) are burned into the video when the user picks them.
- **Audio and subtitle tracks:**
  - each user has general preferences: audio language, subtitle language, and display mode (`always`, `when the audio is not in my language`, `never`);
  - **when the user changes a track on an episode, the choice applies to the whole series**;
  - from one episode to the next, the track is matched by **language and kind** (normal, commentary, forced subtitles, subtitles for the deaf and hard of hearing), never by its index;
  - if the episode has no matching track, the general preferences apply.
- **Picture quality** (D60), chosen in the player and kept per device:
  - **Max**: the best the device can play, as above;
  - **Medium** (1080p, 6 Mbit/s), **Low** (720p, 2 Mbit/s, stereo audio) and **SOS** (480p, 1 Mbit/s, stereo audio): a full transcode, only when the file is heavier than the level, otherwise it plays as at Max;
  - **Auto** (the default) starts where it settled last time on the device. It goes down after two stalls within a minute, a stall of 4 s, a stream that shows nothing for 10 s, or a measured throughput under 1.5 times the stream's bitrate. It goes back up, straight to the best level the throughput carries twice over, after 2 minutes without a stall and at most once every 5 minutes;
  - changing level restarts the session at the current position, like a seek: a device still uses a single encode.
- Resume playback, "Continue watching", "Next up".
- **Languages you understand** (D104): the preferences, on any device, list the languages someone understands, in order (the account's language by default), and a "prefer dubbing" switch. A movie in one of them plays in its original version without subtitles. Otherwise: the dub in one of their languages when they prefer dubbing and the file has it, else the original version with subtitles in the first of their languages that has some. The subtitle setting can also say always, or never (forced lines only). The original version is the language TMDB gives for the movie or series; unknown, the file's default track. A track changed while watching is kept for that movie, or for the rest of the series.
- On touch screens, a double tap on the left or right third goes back or forward 10 s (again for each extra tap); a single tap shows the controls.
- **Versions** (D102): a movie or episode can have several files (a 1080p and a 4K copy, a director's cut). Every video of a movie's folder is one, except parts (`CD2`); so is every copy of an episode. The detail and the playback session list them (resolution, codec, HDR, size, audio languages), largest first:
  - the largest plays by default; the player's quality menu offers the others when there are several, and switching restarts the session at the current position, with tracks picked again from the preferences;
  - the choice is remembered per user and item, on every device; picking the default again forgets it, so a larger file added later wins;
  - progress (the 90 % mark) and timeline thumbnails follow the version played; downloads and the administrator's thumbnail batches use the default one.
- **Timeline thumbnails** (trickplay, D99): one picture every 10 s, shown when hovering the seek bar (web, desktop) or dragging it (mobile). The server makes them the first time a player asks, then those of the next episode. It decodes the key frames only, on the graphics card when there is one (about 30 s for a 2-hour 4K HDR film), and each picture is the key frame nearest its time. An administrator can also make the missing ones in batches (the next X, or all of them) from the administration page; what players wait for goes first. They are sheets of 10 × 10 pictures of 320 × 180, kept in the cache. They need the server, so a downloaded copy played offline has none.

### 5.1 Books and comics

Libraries of kind `books` hold CBZ and EPUB files (D130).

- **Shelves:** a folder holding several books is a series; a book alone in its folder, or at the root of the library, stands on its own. Volume numbers come from the file name (`T28`, `Tome #083`, `Vol. 3`…).
- **Facts** (title, author, summary, volume, reading direction) come from the file itself, `ComicInfo.xml` or the EPUB's own metadata, then from its name. Nothing is fetched online. The cover is the first page, or the one the EPUB names.
- **Progress** is kept per user on the server, for each book: page of a comic, chapter and place in it for an ebook. The last page marks the book as read. The home page has a "Continue reading" row (the book in progress, or the next volume of its series) and one for the books added lately; search finds books too.
- **Comics:** one page, two pages (alone when the picture is a double page, or the cover) or scrolling; whole page or full width. Manga read from right to left when `ComicInfo.xml` says so or the path contains `manga`; the reader's settings change it, for the whole series and per user.
- **Panel by panel** (D136): an administrator has the panels of comics found by batches of X volumes (Administration, next to the thumbnails), of one series or of all. A prepared volume has one more layout, on every client: each key or tap goes to the next panel, enlarged with some of what's around it. It needs the optional `panels` service, which works on the graphics card when there is an NVIDIA one.
- **Ebooks:** pages or scrolling, text size, dark, sepia or light, table of contents, links inside the book. A book's scripts never run.
- **Turning pages:** the sides of the screen, a swipe, or the keyboard. The middle of the screen shows the controls.
- **Phones and tablets** (D131) have the same shelves and readers as native screens, on Android and iOS: a Books tab when a library of books exists, the rows of the home page, search. Comics zoom with two fingers or a double tap, and a screen held sideways shows two pages.
- **Offline** (D132): on Android and iOS, a book can be kept on the device, from its page or by holding a volume; from a series' page, the next X unread volumes, or all of them, are kept and refilled as they are read (D133). It's the original file, read without the server; the place reached is sent when the network is back, and the latest reading wins. Section 7 applies (Wi-Fi, quota, deletion a day after the last page).
- **Not supported:** CBR, CB7 and PDF files; books with DRM (shown as protected); ebooks with a fixed layout, shown as ordinary text; selecting text in an ebook; zooming into a comic in the scrolling layout of the mobile app; keeping books in the desktop app or on a TV; the panels of a comic without the server.

## 6. Authentication and security

The server is exposed to the internet.

- **No public sign-up.** The admin creates accounts or sends a single-use invitation link.
- **Sign-in:** username and password, hashed with argon2id.
- **2FA:** a code from an authenticator app (TOTP), with recovery codes. Optional for users, **mandatory for admins**. Only asked when signing in a device.
- **One token per device**, long-lived and revocable. Users see their device list and can revoke any of them.
- **Quick connect (TV):**
  1. the device shows a 6-character code, valid for 5 minutes;
  2. the user approves it from an already signed-in device: the mobile app's account ("Connect a TV"), or the web's account page, which a QR code on the TV opens with the code filled in (D111);
  3. the device receives its own token.
  - The TV shows it first; the phone and tablet apps offer it too, under the password form.
- **Attack protection:** attempt limits per IP and per account, with a delay that grows after each failure.
- **Playback and downloads:** media URLs are signed and short-lived, because browser `<video>` tags cannot send an authentication header. Downloads accept HTTP Range requests, so an interrupted download can resume.

## 7. Downloads

### 7.1 Principle

**The server computes the expected set** for each user × device pair. The client just applies that set:

- it downloads what is missing;
- it deletes what is no longer in the set;
- it respects its local constraints: network, quota, storage.

All the logic deciding what to download and what to delete lives in **one place**, on the server, as pure functions covered by exhaustive unit tests.

### 7.2 Sources of the expected set

| Source              | Rule                                                                                                                                      |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Watchlist movies    | Every watchlist movie is expected on devices with automatic downloads enabled (off by default). **A watched movie leaves after 24 h.**    |
| Watchlist series    | The next X unwatched episodes, as `rolling(X)`, on devices with automatic downloads. X is an account setting, 1 to 10, 2 by default.      |
| Series `rolling(X)` | The next X unwatched episodes. The set refills as episodes are watched and new ones air, until the series ends or the subscription stops. |
| Books `rolling(X)`  | The next X unread volumes of a series of books, or all of them, on phones and tablets (D133). Damaged or protected volumes are skipped.   |
| Series `season(n)`  | Every episode of season n, once. It never moves on to the next season.                                                                    |
| Manual download     | A movie, an episode or a book (phones and tablets, D132) added by hand for one device.                                                    |

Series subscriptions and manual downloads are explicit requests for one device: they apply even with automatic downloads off. The audio language is chosen when requesting (default: the user's preferred audio language): every track is downloaded, this one plays first (D40).

A series in the watchlist (D73) is not a subscription: it belongs to the account, applies to every device with automatic downloads, and uses the account's X. Its audio language is the one remembered for the series (D20), else the preferred one; its quality is the device's. It stays in the watchlist once everything is watched, so new episodes download when they arrive. When a subscription and the watchlist want the same episode, it downloads once, under the subscription. Watchlist entries are taken oldest first, movies and series together.

### 7.3 Deletion and quota

- **A watched item is deleted after 24 h** (configurable), whatever its source.
- **Per-device quota.** When exceeded, watched items go first, then the oldest ones.
- If several users on the same device want the same file, it is stored **only once**.
- **Cancel and delete** (D74): on the desktop and Android apps, each item can be cancelled before it's done, or deleted after. The transfer stops, the files (partial or not) go, and the server removes every source asking for that item on this device: the manual download, the subscription (a whole series or season), or the watchlist entry (on every device). A confirmation says which before doing it.

### 7.4 Network

- By default, downloads happen on Wi-Fi only. An "Only while charging" option exists per device, off by default (D69).
- **Mobile data:** per-device setting (D68): off (default), light versions only (`mobile`, `saver`), or all qualities.
  - Once enabled, it enforces a **monthly cap** (for example 2 GB), counted on the device per calendar month; at the cap, downloads wait for Wi-Fi.

### 7.5 Encoding profiles

| Profile  | Video                                       | Audio         |
| -------- | ------------------------------------------- | ------------- |
| `max`    | Original stream copied (H.264, HEVC or AV1) | AAC, 5.1 kept |
| `mobile` | 720p, about 1.5 Mb/s                        | AAC stereo    |
| `saver`  | 480p, about 700 kb/s                        | AAC stereo    |

- Output is always MP4 with **every audio track** of the source, as AAC, so it plays in any player and the language can change offline (D40). The language chosen when requesting only picks the track that plays first.
- **Codec for lighter profiles:** AV1 if the device decodes it in hardware, otherwise HEVC. HDR is tone-mapped, on the GPU when there is one (D57).
- Default profile per device (desktop: `max`, Android: `mobile`), overridable per series or manual download.
- **All text subtitles** (embedded and external) are delivered as separate WebVTT files.

### 7.6 Server-side encoding

- **Encoding only when a device asks** (no anticipation: too heavy for a home server), in a persistent queue.
  - One encode at a time by default (`BATVISION_ENCODE_CONCURRENCY`), leaving room for live playback.
- **Variant cache:**
  - size budget, 50 GB by default (`BATVISION_ENCODE_CACHE_GB`);
  - **a variant is deleted as soon as every device that asked for it confirmed the download**;
  - over budget, only variants nobody is waiting for are evicted.
- Finished variants are complete files, with a known size, downloadable with resume (HTTP Range).
- Device protocol: `POST /api/downloads/plan` (expected set with each item's state) → `POST /api/downloads/request` → download `url` and `subtitles` when `ready` → `POST /api/downloads/confirm`.

### 7.7 Synchronization

- **No push notifications.** The client checks on its own:
  - when the app opens;
  - when the connection comes back;
  - periodically, every 15 minutes to 1 hour (WorkManager on Android, a timer on desktop).
- At each check, the client:
  1. **uploads progress made offline** (positions, watched state, watch dates) with `POST /api/progress/batch`;
  2. fetches its expected set;
  3. applies it.
- **On a progress conflict**, the most recent watch date wins.

### 7.8 Role of each client

| Client             | Downloads | Role                                                                                                 |
| ------------------ | --------- | ---------------------------------------------------------------------------------------------------- |
| Web                | No        | Playback, plus control: watchlist, series subscriptions, device rules, quotas, encoding queue, admin |
| Desktop (Electron) | Yes       | First offline client. It validates the download engine                                               |
| Android (Expo)     | Yes       | Storage in the app's private space **or** on the SD card, chosen per device                          |
| Android TV (Expo)  | No (D110) | Playback, books and comics, quick connect                                                            |

### 7.9 Desktop client

- Ships its own build of the web interface. On first launch: server address, then sign-in (password + 2FA). The device token is encrypted with the OS keychain.
- Download features appear only in the desktop app: a "On this computer" section in Downloads, a "Downloaded" mark on detail pages.
- Files go to `Videos/BatVision` by default (changeable), with a 100 GB quota by default.
- When the server is unreachable, an **offline library** shows only downloaded items, played by the same player (tracks, local WebVTT subtitles, resume). Offline progress is uploaded when the server is back.
- Only downloaded items' metadata and images are kept, in a JSON file.
- Closing the window keeps the app in the tray; "Quit" stops it. Sync on open, when the network returns and every 30 minutes. Launch at login is off by default.
- One download at a time, pause/resume, interrupted downloads resume (HTTP Range). No network restriction.
- One signed-in account per install.
- Builds: macOS (arm64, x64), Windows, Linux AppImage, unsigned until milestone 7, published as GitHub releases.
- Updates (D58): Windows and Linux download new releases in the background and install them on quit or from the banner; macOS shows a banner linking to the release.

### 7.10 Android client

- Native React Native screens (Expo, expo-router, NativeWind): home, movies, series, search, details, player, watchlist, downloads and device settings, sign-in. Administration and account security stay on the web (D61, D62).
  - Tabs: Home, Movies, Series, Books (when a library of books exists), Watchlist, Downloads; search is the magnifier at the top of Home, Movies and Series.
  - Device settings are rows showing the current value; each opens a sheet listing the options with a line explaining each one (quality, space, mobile data and its cap, storage).
- First launch: server address, then sign-in (password + 2FA). The device token is kept in the Android keystore (expo-secure-store). One account per install (D67).
- **Download engine in Kotlin** (D63), a local Expo module running on WorkManager so it works with the app closed: upload offline progress, fetch the plan, request, download with resume (HTTP Range), confirm, delete. It honours the device's network rules (Wi-Fi, mobile data mode and cap, charging) and shows a progress notification with Pause while downloading.
- Files go to the app's own folder on the phone or the SD card (setting `storage`), moved when it changes; 20 GB quota by default (D70). Downloaded items' metadata and images are kept next to them for the offline library.
- Sync on open, when the network returns and every 30 minutes (WorkManager may delay it). Syncs the app asks for don't wait for Android to validate internet access, so a server on the home network works without it. While the server encodes for the phone, the engine checks again every 15 s (up to 8 minutes) so the download starts as soon as the file is ready.
- Player: react-native-video (Media3) with HLS, audio and subtitle tracks (subtitles drawn by the app from WebVTT, D100), the quality menu (D60), resume, next episode, picture in picture, landscape, screen kept on (D71).
- A profile button (the user's initial) next to search, top right of Home, Movies and Series, opens the account: this device's settings, sign-out, and for administrators an administration screen with what is useful away from a computer (library scans, the encode queue, timeline thumbnail batches, the server's state, accounts and invitation links, D106). New libraries stay on the web.
- Offline library when the server is unreachable, as on desktop (D72).
- When the app and the server aren't the same version (major.minor), a banner says which one to update (D107).
- Large windows (Samsung DeX, a monitor, AR glasses; at least 1400 pt wide): everything is drawn 1.5×, and posters grow with the window rather than multiplying (D105).
- The app reports its model as device name and whether it decodes AV1 in hardware (MediaCodec).
- Distribution: signed APK attached to the GitHub releases; the app shows a banner when a newer one exists (D65, D66).

### 7.11 Android TV client

- **The Android app itself** (D109): the same APK and Play listing, built on react-native-tvos. It shows in the TV's launcher with its banner; a touchscreen isn't required.
- **Streaming only** (D110): no downloads, no Downloads tab, no download buttons, no background sync. The server refuses download requests from a TV and leaves it out of the downloads overview, like a browser.
- **Sign-in** (D111): server address typed with the TV's keyboard, then a quick connect code (spec 6) with a QR code; a password sign-in stays one button away.
- **Interface** (D112, D128): a rail on the left (Home, Movies, Series, Books when there are some, Watchlist, then search and the account) instead of the tab bar, folded to its icons and opening with its labels while the remote is in it; the element under the remote is amber (a ring and a slight zoom on pictures, a fill on buttons); the remote starts on Home's first card and on Play on a detail page. Home shows the item under the remote at the top, its picture behind; Continue watching and Next up are 16:9 cards that play on OK (holding OK opens the page). Detail pages put the picture over the whole screen, the facts and actions on the left, the time left and the end time, the saga under a movie; a show's episodes are a row of 16:9 cards under its seasons, with the one under the remote told about below.
- **Player with the remote** (D112, D128): the title in the top corner with the time, a thick bar, the time left and the end time, the buttons (play, ±10 s, audio and subtitles, quality, next episode) in a row under the bar. OK pauses or plays; left and right seek by 10 s, then 30 s and a minute when pressed in quick succession, the timeline picture following, the jump made once the keys stop; up and down show the controls, which hide 5 s after the last key; on the seek bar, left and right seek, elsewhere they move between buttons; media keys work everywhere; Back drops a seek in progress, then hides the controls, then leaves. No picture in picture.
- **Books with the remote** (D137): the same shelves and readers as on phones, streamed. Left and right turn towards that side, as the book is read (a manga goes on with left); up and down move along a page wider than the screen or a scrolling one. OK shows the bars (contents, settings, position), where the arrows move between buttons; Back hides them, then leaves. A comic whose panels were found opens panel by panel. Home has "Continue reading" (OK reads, holding OK opens the page) and the books added lately. The same keys work with a gamepad or a keyboard on a phone or a tablet.

## 8. Milestones

| #   | Milestone        | Content                                                                                                           |
| --- | ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| 0   | Foundations      | Repository, CI, Docker image with NVENC, first end-to-end Dokploy deployment                                      |
| 1   | Server core      | Accounts, 2FA, device tokens, quick connect (server side), folder scanning, TMDB, OpenAPI and generated TS client |
| 2   | Web              | Library browsing, playback (direct or transcoded), subtitles and tracks, progress, admin                          |
| 3   | Download engine  | Watchlist, series subscriptions, device rules, expected set, encoding queue, variant cache, control from the web  |
| 4   | Electron desktop | Downloads, offline playback, sync, automatic deletion                                                             |
| 5   | Android          | Background downloads, mobile data, quota, SD card                                                                 |
| 6   | iOS / iPadOS     | Universal app with iPad layout, Swift background downloads, TestFlight                                            |
| 7   | Android TV       | TV interface, quick connect screen                                                                                |
| 8   | Release          | Open-source release, Play Store, App Store                                                                        |

## 9. To verify during implementation

- The actual number of concurrent NVENC sessions allowed by the host's driver.
- Support for the Blackwell generation (RTX 50xx) in the chosen ffmpeg version.
- WorkManager behavior and background work limits on the targeted Android versions.
- iOS: how often background refresh actually runs, and whether a transfer started while the app is in the background is delayed (iOS treats it as discretionary) (D86).
- iOS: the monthly mobile data cap only counts bytes received while the app is awake; transfers iOS runs alone aren't counted (D89).
