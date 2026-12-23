# TrailKeeper

**A self-hosted alternative to AllTrails.** It has three parts: an Android app, a Garmin watch app, and a small home server. Together they save trails, record hikes and keep your photos organized by trail. Your data stays on your phone and your own server, with no third-party cloud.

> [!WARNING]
> **This project was built with AI.** Nearly all of the code, configuration and documentation was written by an AI assistant (Anthropic's Claude), working with the project owner. It has been tested in simulators and automated browser tests and is used day to day by its owner. It has **not** been professionally reviewed or audited.
>
> - Expect bugs. Back up your data (see [Backups](#backups)).
> - **Don't rely on it for safety or navigation in the backcountry.** Always carry a real map, a compass and a primary GPS device.
> - The home server has **no login or password**. Keep it on your home network only (see [Security](#security)).
> - Review the code before using it in ways that matter to you.

---

## Contents

- [What it does](#what-it-does)
- [How the pieces fit together](#how-the-pieces-fit-together)
- [Repository layout](#repository-layout)
- [Installation](#installation)
  - [1. Home server](#1-home-server)
  - [2. Android app](#2-android-app)
  - [3. Garmin watch app](#3-garmin-watch-app)
- [Using TrailKeeper](#using-trailkeeper)
  - [Phone app](#phone-app)
  - [Watch app](#watch-app)
  - [Server web page](#server-web-page)
- [Data, privacy and outside services](#data-privacy-and-outside-services)
- [Security](#security)
- [Backups](#backups)
- [Troubleshooting](#troubleshooting)
- [Building from source and development](#building-from-source-and-development)
- [Server API](#server-api)
- [Versions and releases](#versions-and-releases)
- [Credits](#credits)
- [License](#license)

---

## What it does

**Phone app (Android)**
- **Save trails from FriendHike, Gaia GPS, AllTrails or Wikiloc.** Share or paste the trail's link, and attach the GPX file from its page. You can also import a GPX file, trace a trail on the map, or use a recorded hike as the trail's path.
- **Load ready-made trails** from OpenStreetMap, the US Forest Service and the National Park Service, plus a curated list of popular hikes for an area.
- **Trails with no way in get one.** A trail you can only reach by hiking another first (say, a loop that starts partway up a longer trail) gets a combined trail with the way in, like "Equine Incline Loop via Del Dios Highland Trail". You can also combine two trails by hand.
- **One trail, many sources.** When two sources have the same hike, TrailKeeper keeps one trail with every source's link, takes the path from the best-ranked source, and shares that source's link (see [Trail sources and ranking](#trail-sources-and-ranking)).
- **Trail map** with clustered trailhead pins, filters (distance, elevation gain, difficulty, rating, favorites, hiked/not hiked) and sorting. *Nearest to me* is one of the sorts.
- **Favorites, star ratings and difficulty.** Ratings travel with shared trails and are combined, one vote per person.
- **Offline topo and satellite maps** (USGS) downloaded per trail.
- **Hike recording** with the screen off, plus live stats, the saved path to follow, and an off-trail warning.
- **Photos organized by hike and trail**, matched by the time each photo was taken. Tap a photo marker on any map to see it.
- **Hike history**, with **trimming** (cut off the drive home you forgot to stop recording; drives are detected automatically). Hikes can also **cover several trails**, named automatically, e.g. *"Lake Hodges Overlook via Del Dios Highland Preserve"*.
- **Share** trails and hikes as GPX attachments or plain text.
- **Light, dark and automatic themes**, preset color themes and your own custom themes.
- **Home sync.** Everything is kept on the phone until your home server is reachable, then it syncs.

**Garmin watch app** (epix Pro Gen 2 and the Instinct 2 family)
- Start hikes from the watch. It records a normal *Hike* activity in Garmin Connect **and** sends the track to TrailKeeper.
- Lists trails sent from the phone, sorted by distance from you. You can follow a trail on the map (epix) or as a drawn track (Instinct), with an off-trail buzz.
- Screens: map/track, clock (time, heart rate, distance, climb, hike time) and stats. Press **BACK** to mark photo spots.
- **Instinct 2:** the round window in the top-right corner shows your heart rate.

**Home server** (Docker, e.g. on a Synology NAS)
- Keeps your trails, hikes and photos. Photos are filed as `TrailKeeper/<Trail>/<Date>/…`, so they show up in Synology Photos.
- **Web page** for browsing on a computer: trail map, hike history, photo galleries, photo pop-ups on maps, trimming and splitting hikes into trails, and **"Find more trails here"**, which imports trails for an area you draw on the map.

## How the pieces fit together

```mermaid
flowchart LR
    W["Garmin watch<br/>(TrailKeeper watch app)"] -- "Bluetooth via Garmin Connect app<br/>live track, saved hikes, photo spots" --> P["Android phone<br/>(TrailKeeper app)"]
    P -- "nearest trails" --> W
    P -- "Wi-Fi at home: sync trails, hikes, photos" --> S["Home server<br/>(Docker / Synology)"]
    S -- "web page on your LAN" --> B["Browser on a computer"]
    S -. "trail import (optional)" .-> O["OpenStreetMap Overpass<br/>+ Open-Meteo elevation"]
    P -. "map tiles" .-> U["USGS National Map"]
```

- The **phone is the hub**. It works fully offline on the trail and syncs with the server whenever it can reach it.
- The **watch talks only to the phone**, through Garmin's Connect IQ messaging, which requires the **Garmin Connect** app.
- The **server never contacts the phone**; the phone always starts the sync.

## Repository layout

```
trailkeeper/
├── android/                 Android app: Kotlin shell + HTML/JS interface
│   └── app/src/main/
│       ├── java/com/trailkeeper/app/   WebView host, GPS service, tile cache, Garmin link
│       └── assets/web/                 the app interface (app.js, map.js, trim.js, parts.js, …)
├── watch/                   Garmin Connect IQ watch app (Monkey C)
│   ├── source/              Hike recording, phone link, screens
│   ├── resources*/          strings and icons (per-device icons for the Instinct 2 family)
│   ├── manifest.xml         app ID, supported watches, permissions
│   └── monkey.jungle        build config (map screen vs. drawn-track screen)
├── server/                  Home sync server (Python, Flask + SQLite)
│   ├── server.py            sync API, photo storage, web page
│   ├── osm_import.py        trail importer (OpenStreetMap, plus the sources below)
│   ├── gov_import.py        US Forest Service and National Park Service trails
│   ├── sources.py           trail sources: ranking, same-hike matching, links
│   ├── stitch.py            ways in for trails with no trailhead, parking or road nearby
│   ├── curated_hikes.json   curated list of popular hikes
│   ├── web/                 the server's web page
│   └── synology/            ready-to-upload copy for Synology Container Manager
├── tk-build.bat             Windows: build the APK and install it on a USB-connected phone
├── tk-watch-build.bat       Windows: build the watch app for every supported watch
├── tk-logcat.bat            Windows: save the phone's app log (for troubleshooting)
├── build-apk-docker.sh      Linux: build the APK in a Docker container
└── .github/workflows/       GitHub Actions: builds the APK on every push
```

---

## Installation

Set things up in this order: **server → phone → watch**. The server is optional; the phone app works on its own, but photos, backups and the web page need it.

### 1. Home server

Requires Docker (any Linux box, a NAS such as Synology, or Docker Desktop), or Python 3.10 or newer.

#### Option A: Synology NAS (Container Manager)

The `server/synology/` folder is ready to upload.

1. **File Station**
   - Upload the contents of `server/synology/` to `/docker/trailkeeper/`. You should end up with `/docker/trailkeeper/docker-compose.yml`, `Dockerfile`, `server.py`, a `web/` folder and a `data/` folder.
   - In your **Photos** shared folder, create a folder named **`TrailKeeper`**.
2. **Container Manager → Project → Create**
   - Project name `trailkeeper`, path `/docker/trailkeeper`, source **Use existing docker-compose.yml**.
   - Click through (skip Web Station) and finish. It builds the image, which takes a minute or two and needs internet, then starts it.
3. Open `http://<your-NAS-IP>:8787` in a browser. You should see the TrailKeeper web page.

If your shared folders aren't on `volume1`, edit the `/volume1/Photos/TrailKeeper` line in `docker-compose.yml`.

**Updating the server on Synology:** replace the files in `/docker/trailkeeper` with the new ones; keep `data/`. Then in Container Manager: **Stop** the project → **Action → Clean** → under **Image**, delete `trailkeeper-server` → **Build**. If you skip deleting the image, Container Manager may keep running the old one. Finally, press **Ctrl+F5** in the browser.

#### Option B: Docker on any machine

```bash
cd server
docker compose up -d --build
```

Data goes to `server/data/` (database plus photos). Edit `docker-compose.yml` to put it elsewhere.

#### Option C: Plain Python

```bash
cd server
python3 -m venv .venv && . .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install -r requirements.txt
TK_DATA_DIR=/path/to/trailkeeper-data python server.py   # Windows: set TK_DATA_DIR=D:\TrailKeeper
```

#### Server settings (environment variables)

| Variable | Default | What it does |
|---|---|---|
| `TK_DATA_DIR` | `./data` | Database (`trailkeeper.db`) and thumbnail cache |
| `TK_PHOTO_DIR` | `$TK_DATA_DIR/photos` | Where photo files are stored, as `<Trail>/<YYYY-MM-DD>/…` |
| `TK_PORT` | `8787` | Port for the API and web page |
| `TK_NAME` | `TrailKeeper Home` | Name shown in the app and web page |
| `TK_UMASK` | `002` | File permissions for new photo files (group-writable) |
| `TK_OVERPASS_URL` | overpass-api.de | OpenStreetMap Overpass endpoint used by trail import |
| `TK_ELEVATION_URL` | api.open-meteo.com | Elevation API used by trail import |
| `TK_USFS_URL` | apps.fs.usda.gov … `EDW_TrailNFSPublish_01` | US Forest Service trails service used by trail import |
| `TK_NPS_URL` | mapservices.nps.gov … `NPS_Public_Trails` | National Park Service trails service used by trail import |
| `TK_SOURCE_ORDER` | `friendhike,osm,usfs,nps,gaia,alltrails,wikiloc` | Ranking of trail sources for imports (your recorded and added paths always come first) |

If a firewall is on, allow **TCP 8787** from your home network.

### 2. Android app

Requires Android 8.0 (API 26) or newer.

#### Install a ready-made APK

1. Download `TrailKeeper-<version>.apk` from this repository's **Releases** page.
2. Open it on your phone and allow *Install unknown apps* for your browser or file manager when Android asks.
3. On first launch, allow **Location** ("While using the app") and **Notifications**. The recording notification is what keeps GPS running with the screen off.
4. Open **Settings** in the app, enter your server address (for example `http://192.168.1.50:8787`) and tap **Test**.

> An APK from the Releases page is signed with a different key than one you build yourself. Android won't install one over the other; uninstall first, which deletes the app's local data, so sync it to your server beforehand.

#### Build it yourself

| Where | How |
|---|---|
| **Windows** | Double-click **`tk-build.bat`**. It builds the APK and, if a phone is connected by USB with USB debugging on, installs it. Needs Android Studio, or at least a JDK 17 plus the Android SDK. |
| **Android Studio** (any OS) | *Open* the `android/` folder, let Gradle sync, then *Build → Build APK(s)*. |
| **GitHub Actions** | Every push to `main` builds a debug APK. Open **Actions → latest run → TrailKeeper-apk**. |
| **Linux with Docker** | `./build-apk-docker.sh` |

The APK is written to `android/app/build/outputs/apk/debug/app-debug.apk`.

**Signing (optional but recommended).** To install your own builds over each other without losing data, every build has to be signed with the same key. Create one once:

```bash
cd android/app
keytool -genkeypair -v -keystore trailkeeper.keystore -alias trailkeeper -keyalg RSA -keysize 2048 -validity 10000
```

Then create `android/keystore.properties`:

```properties
storePassword=<your password>
keyAlias=trailkeeper
keyPassword=<your password>
```

Both files are ignored by git, so **never commit them**. Without them, builds fall back to Android's standard debug key.

### 3. Garmin watch app

**Supported watches**

| Watch | Build file | First screen |
|---|---|---|
| epix Pro (Gen 2) 42 mm / 47 mm / 51 mm | `TrailKeeper-epix2pro42mm.prg` / `…47mm.prg` / `…51mm.prg` | Topo map of the trail |
| Instinct 2 / 2 Solar / 2 Dual Power / dēzl Edition | `TrailKeeper-instinct2.prg` | Drawn track; round window shows heart rate |
| Instinct 2S / 2S Solar | `TrailKeeper-instinct2s.prg` | same |
| Instinct 2X Solar | `TrailKeeper-instinct2x.prg` | same |

**Install (sideload)**
1. Download the `.prg` for your watch from **Releases**, or build it (below).
2. Connect the watch to a computer by USB. On Windows it appears in File Explorer; on a Mac use [OpenMTP](https://openmtp.ganeshrvel.com/) or Android File Transfer.
3. Copy the `.prg` into the watch's **`GARMIN\APPS`** folder, then unplug.
4. TrailKeeper appears in the watch's apps and activities list.
5. On the phone, the **Garmin Connect** app must be installed and the watch paired. TrailKeeper talks to the watch through it.

**Build the watch app yourself**
1. Install Garmin's **Connect IQ SDK Manager** from [developer.garmin.com/connect-iq/sdk](https://developer.garmin.com/connect-iq/sdk/) (free Garmin developer account). Download the latest SDK and the devices you want (epix Pro Gen 2, Instinct 2 / 2S / 2X).
2. Create your own developer key. This is a private key, so **never commit it**:
   ```bash
   cd watch
   openssl genrsa -out developer_key.pem 4096
   openssl pkcs8 -topk8 -inform PEM -outform DER -in developer_key.pem -out developer_key.der -nocrypt
   ```
   Or use *Monkey C: Generate a Developer Key* in VS Code with the Monkey C extension.
3. **Windows:** double-click **`tk-watch-build.bat`**. It builds a release `.prg` for every supported watch into `watch/out/` and writes `watch-build-log.txt`.
   **Any OS:**
   ```bash
   cd watch
   monkeyc -f monkey.jungle -d instinct2 -o out/TrailKeeper-instinct2.prg -y developer_key.der -r
   ```
   Replace `instinct2` with the device you need, e.g. `epix2pro47mm`.

> The watch app's ID lives in `watch/manifest.xml`. The phone app looks for that same ID (`WatchLink.kt`, `WATCH_APP_ID`). If you change one, change both.

---

## Using TrailKeeper

### Phone app

The phone app has five tabs: **Trails · Record · Hikes · Photos · Settings**.

#### Getting trails in

| Task | How |
|---|---|
| From FriendHike, Gaia GPS, AllTrails or Wikiloc | The site's app → **Share → TrailKeeper**, or **Trails → + Add trail** and paste the trail's link. The name (and the area, for FriendHike and AllTrails) comes from the link; the location is looked up on OpenStreetMap. Then **Attach GPX** with the file from the trail's page (*Download GPX* on FriendHike, Gaia GPS or Wikiloc; *Download route* with AllTrails+). If it's a trail you already have, TrailKeeper offers to add the link and path to it instead of saving a copy. |
| More links for a trail | Trail page → **⋯ → Add or change a trail link** / **Remove a trail link**. The trail page shows the main link, **Also on:** for the others, and where the path came from. |
| Exact path | Trail page → **Attach GPX**, **Trace path** (tap along the trail on the map), or let your first hike's track become the path. |
| A trail someone shared with you | Open the `.gpx` they sent with TrailKeeper, or paste their text into **Add trail → Read**. |
| Load many at once | **Settings → Load trails**, while connected to your home server. Imports hiking trails from OpenStreetMap, the US Forest Service and the National Park Service (tick which) plus a curated list, 3–15 mi round trip by default. Safe to run again: a trail you already have gets the new source's link (and its path, if that source ranks higher and the path isn't your own); trails you deleted stay deleted. |
| More trails anywhere | Use the server web page's **Find more trails here** (see below). New trails sync to the phone. |

#### Trail sources and ranking

When the same hike comes from more than one source, TrailKeeper keeps one trail. Two trails count as the same hike when their names are similar, their trailheads are within about 300 m (or one trailhead is on the other's path, for loops), and their lengths are within 15%.

The path comes from the highest-ranked source:

1. **Your recorded hike** and 2. **paths you added yourself** (a GPX you attached, a traced path). These are never replaced by any other source.
3. **FriendHike**, 4. **OpenStreetMap**, 5. **US Forest Service**, 6. **National Park Service**, 7. **Gaia GPS**, 8. **AllTrails**, 9. **Wikiloc**.

A trail with no path yet gets one from any source. Sharing a trail links to the page of the source its path came from; for a path you added yourself, it links to the page you added the trail from (e.g. the Gaia GPS link you pasted). Forest Service and Park Service trails have no web page, so a trail whose path came from them shares its best other link, if any. The server's ranking can be changed with `TK_SOURCE_ORDER`.

**Automatic import vs. pasting links.** OpenStreetMap, the Forest Service and the Park Service publish open data for apps like this, so the server imports from them. FriendHike puts its trail pages behind a Cloudflare bot check (tested from a home network too), and the terms of Gaia GPS (Outside Inc.) and AllTrails forbid automated downloading, so TrailKeeper never fetches pages from those sites: you paste the link and attach the GPX file you downloaded in your browser.

#### Trails with no direct access ("X via Y")

A trail counts as reachable when some point of it is within **200 m of a trailhead, a parking lot or a road**. When the import finds one that isn't, it looks for the shortest way in along other mapped paths (up to about 5 mi) and saves a combined trail named "*Trail* via *Way in*":

- **Loop trail:** the way in, around the loop, and back out. Its length counts all of that.
- **One-way trail:** the way in, then along the trail, hiked out and back.

Combined trails are added whatever their length (the import's length range doesn't apply to them). In the list, the length filter uses the combined length. The stranded trail itself is kept, with a note that links to the combined trail. It's hidden from the trail list and map by default: turn on **Filter → Show trails with no direct access** (phone) or tick **show … with no direct access** above the trail list (web page). **⋯ → Mark as having direct access** shows one again for good.

**By hand:** on a trail's page, **⋯ → Combine with a trail that leads to it** (phone) or **Combine with a trail that leads to it…** (web page). Pick from the saved trails whose path comes within 300 m, and edit the name. The new trail starts at the other trail's trailhead and counts as a path you added, so imports never replace it. You can also hide the original as having no direct access.

#### Finding a trail

- **List | Map** switch at the top of the Trails tab. The map shows every trailhead (green = hiked, orange = not yet). Numbered bubbles group nearby trails; tap one to zoom in. ◎ centers on you.
- **Filter** (funnel button): distance, elevation gain, difficulty, rating, favorites only, hiked/not yet. Filters apply to both the list and the map.
- **Sort by** (in the filter sheet): *Nearest to me* (each trail shows how far away its trailhead is), favorites & recent, rating, trail length, elevation gain or name.
- **♥ favorite** and **1–5 stars** on a trail page or map card.

#### Before you go

Trail page → **Offline map → Download**, at home on Wi-Fi. The USGS topo (and satellite, if chosen) tiles for that trail are saved on the phone.

#### Recording on the phone

Trail page → **Start hike**, or the **Record** tab → *Record a hike*. You can lock the phone; recording continues. You'll see time, distance, elevation gain, pace, distance left on the saved path, and a vibration plus an **OFF TRAIL** banner if you stray more than about 60 m. Finish with **Finish → Save hike**.

#### Recording with the watch

Start the hike on the watch (see [Watch app](#watch-app)). If the phone app is open, the **Record** tab follows the hike live. When you save on the watch, the phone shows *"Receiving … from your Garmin"* with progress. The hike then appears in **Hikes**.

#### Hikes tab (history)

Every hike, newest first and grouped by month, with totals and a year filter. Badges mark Garmin hikes, photo counts, trimmed hikes and hikes that look like they include a drive.

On a hike's page:

| Button | What it does |
|---|---|
| **✂ Trim** | Drag the two handles on the speed bar (red stretches = car speed) to select part of the hike, then **Remove selected** or **Keep only selected**. Works for the start, the end or a section in the middle. Stats update before you save. **Restore original** undoes it at any time. |
| **Review & remove** | Appears when a stretch at car speed is detected (*"Looks like this includes a drive"*). Opens Trim with the drive already marked for removal. **Not a drive** dismisses it. |
| **Change trail / Assign to trail** | Pick the trail this hike was on. Options are sorted by how close each trailhead is to where you started. |
| **Covers several trails…** | Split the hike into parts: drag the marker to where you switched trails, tap **Start a new part here**, and pick a saved trail or type a name (e.g. *Witches Trail*) for each part. The hike is named *"Last via First"*, for example *"Lake Hodges Overlook via Del Dios Highland Preserve"*. You can edit the name. The hike then shows up on **each** trail's page, and photos move to the part they were taken on. |
| **Save as new trail** | For a hike that covers several trails: turns its track into a new saved trail you can hike again or send to the watch. |
| **Share hike** | Send a GPX attachment, or copy a summary with a Google Maps link to the start. |
| **📷 Share photos** | Send the hike's photos to your group. All photos start ticked; untick any you don't want. Choose **Full quality** (for Google Drive, Google Photos or email) or **Smaller** (about 1600 px, quicker by text). Android's share sheet then opens: pick Messages, Gmail, Drive, a Google Photos shared album, Quick Share and so on. A caption with the trail, date and distance goes with the photos. |
| **Add photos from this hike** | Pick photos from your gallery. They're matched to the hike by the time they were taken. |
| **📍 Add spot** | Tap the hike's track to add a photo spot there (it takes the time you passed that point), then optionally pick photos to pin to it. |

#### Photos

- Photos are matched to a hike by **when they were taken** (within 30 minutes of the hike), and to the trail **part** you were on at that time.
- A photo taken within **5 minutes** of a watch **photo spot** is linked to that spot. If the photo has no GPS position, it's placed there.
- A photo **with its own GPS position** and no watch spot within 5 minutes gets a new photo spot where it was taken.
- Photo spots marked on the watch are **gold** pins; spots added afterwards (from a photo's GPS or with **📍 Add spot**) are **blue**. Tap a pin for **+ Add photos here**; blue spots also have **Remove spot** (a removed spot isn't re-created).
- Photos added before the hike reaches the phone (for example, during a watch hike) are sorted automatically: when the hike arrives, when the app starts, and after each sync. A photo you move to *Unsorted* yourself stays there.
- **Tap a photo marker on any map** (or a photo-spot pin) to see the photos there; tap one to open it. The pop-up links to the hike and photo spot.
- Photos stay on the phone until they're safely on your server. By default, the full-size copy inside the app is then removed to save space. Your phone's gallery is never touched.

#### Settings

- **Home server:** address, *Test*, *Sync now*.
- **Display:** *Auto / Light / Dark*, preset themes (Trail, Desert, Ocean, Alpine, High contrast), **+ New theme** to build your own colors (with a readability warning), *Dim the topo map in dark mode*, metric units, map style (topo or satellite).
- **Garmin watch:** connection status, *Send trails to watch*, *Get hikes from watch*.
- **Ratings name:** the name attached to your star ratings when you share trails.

**Sync status pill** (top right): green = synced, yellow = away from home (items waiting), blue = syncing, red = error. Sync runs automatically when the app opens and every few minutes while it's open, and pauses while you're recording.

### Watch app

| Button | During a hike |
|---|---|
| **START** | Start recording. While recording, START pauses and opens **Resume / Save / Discard**. |
| **BACK** | Mark a **photo spot**: the watch buzzes and saves the spot, and TrailKeeper uses it to place your photos. |
| **UP / DOWN** | Switch screens: **map** (Instinct: drawn track) → **clock** → **stats**. |

- **Trail list:** opening TrailKeeper shows the trails your phone sent, nearest first, each with its length and how far away it starts. Pick one, or **Just record**.
- **Off trail:** more than about 60 m from the saved path, the watch vibrates and shows **OFF TRAIL**.
- **Clock screen:** current time in the middle, with heart rate, distance, total climb and hike time around it.
- **After saving**, the watch shows *"Sending to phone… N left – keep app open"* until the phone confirms it has the whole hike, then *"Sent to TrailKeeper"*. If the phone isn't reachable, the hike waits on the watch and sends the next time both apps are open. The trail list then shows **Send hikes to phone** as a manual retry.
- **Instinct 2 family:** the round window in the top-right corner shows your **heart rate**. Distance left on the trail is shown under the drawn track and at the top of the clock screen. The first screen draws the trail as a dashed line, your track as a thick line, and an arrow for you, north up.
- The phone sends the watch the trails **nearest to you**: 12 for the epix, 8 with simpler paths for the Instinct. It sends them whenever the TrailKeeper app opens or you've moved a few miles.

### Server web page

Open `http://<server>:8787` in a browser on your home network.

- **Trails:** a searchable list and map. Click a trail for its details, its hikes and photos.
- **Hikes:** history with totals, a year filter and month groups. Click a hike for its map, photos and parts. **✂ Trim hike**, **Covers several trails… / Edit trails** and **Save as new trail** work the same as on the phone. **📍 Add photo spot** adds a blue spot on the track (add its photos from the phone). **⬇ Download photos (ZIP)** gets the hike's full-quality photos (all ticked, untick any you don't want) in one .zip with a caption, ready to attach to an email or drop into Google Drive.
- **Photos:** a gallery grouped by trail, with a full-size viewer.
- **Map tools:** **Find more trails here** (drag a box over an area, up to about 0.8° across, to import its trails from OpenStreetMap, the Forest Service and the Park Service; new ones are highlighted in blue), **Hikes** (show all hike tracks), **Satellite/Topo**, **All** (zoom to every trail).
- **Photo pop-ups:** click a photo marker or a photo-spot pin (gold from the watch, blue added) on the map.
- **◐ Display:** light, dark or auto mode and color themes for this browser.

---

## Data, privacy and outside services

| Data | Where it lives |
|---|---|
| Trails, hikes, ratings, settings | On the phone (IndexedDB) and on your server (SQLite `trailkeeper.db`) |
| Photos | On the phone until synced, then on your server under `TK_PHOTO_DIR/<Trail>/<Date>/` |
| Hikes recorded on the watch | Garmin Connect (as a normal Hike activity, via Garmin's own sync) **and** TrailKeeper |

TrailKeeper contacts these outside services:

- **USGS National Map** (`basemap.nationalmap.gov`): map tiles. Public domain; US coverage only.
- **OpenStreetMap Nominatim**: looks up a trail's location from its name when you add a trail from a link (phone).
- **Overpass API**, **USDA Forest Service** and **National Park Service** map services, and **Open-Meteo**: trail import and elevation profiles (server; only when you load or find trails).
- **FriendHike, Gaia GPS and Wikiloc:** TrailKeeper **never downloads their pages**. It only reads the link you paste; the path comes from the GPX file you download yourself.
- **AllTrails:** TrailKeeper **never downloads AllTrails pages**. AllTrails' terms forbid scraping. A share link gives the trail name and area. Short `alltrails.page.link` links are expanded by your server, which reads only the redirect. Exact paths come from GPX files (e.g. AllTrails+ *Download route*), tracing, or your own hikes.
- **Garmin Connect app:** carries messages between the watch and phone over Bluetooth.

No analytics, no ads, no accounts.

## Security

- The server has **no authentication**. Anyone who can reach port 8787 can read and change your data and photos. **Don't port-forward 8787** or expose it to the internet. For access away from home, use a VPN to your home network (for example WireGuard, Tailscale or Synology VPN Server).
- The phone talks to the server over plain HTTP on your LAN.
- Keep your **Android keystore** and **Garmin developer key** private. They prove an update came from you. Both are excluded from git by `.gitignore`.

## Backups

- **Server:** back up the data folder (`trailkeeper.db`) and the photo folder. On Synology, Hyper Backup works well.
- **Export:** `http://<server>:8787/api/export/trails.json`, `…/hikes.json` and `…/photos.json` download everything as JSON.
- **Phone:** the server *is* the phone's backup. Sync before uninstalling the app or switching phones.

## Troubleshooting

| Problem | Fix |
|---|---|
| `tk-build.bat` says **device unauthorized** | Unlock the phone, accept *Allow USB debugging?* and check *Always allow from this computer*. If no prompt appears, go to *Developer options → Revoke USB debugging authorizations*, then unplug and replug. |
| Gradle: *Unsupported class file major version* | Gradle needs JDK 17. `tk-build.bat` prefers `%USERPROFILE%\.jdks\jbr-17.*`; install JDK 17 if it's missing. |
| Synology: *Bind mount failed: … does not exist* | Create the `Photos/TrailKeeper` folder first, and check the `/volume1/...` path in `docker-compose.yml`. |
| Server web page looks old after an update | Container Manager kept the old image: Stop → Clean → delete the `trailkeeper-server` image → Build, then press Ctrl+F5. |
| Phone: "can't reach server" | Check the address in Settings (include `http://` and `:8787`), that the phone is on your home Wi-Fi, and the NAS firewall. |
| A watch hike never reaches the phone | Open TrailKeeper on **both** the phone and the watch and wait for *"Sent to TrailKeeper"*. The watch keeps the hike until the phone confirms it. Use **Send hikes to phone** in the watch's trail list to retry. Make sure Garmin Connect is installed and the watch is connected. |
| Watch app shows an IQ icon with **!** | It crashed. Copy `GARMIN\APPS\LOGS\CIQ_LOG.YML` from the watch and open an issue with it. Release builds ship a `.prg.debug.xml` that maps the crash to a source line. |
| Watch says "Finding GPS" for a long time | Go outside with a clear view of the sky; the first fix can take a minute. START works even before GPS locks. |
| Satellite map is blank | It needs an internet connection, or download the satellite tiles with **Offline map** while at home. |
| Photos land on the wrong hike | Open the photo → **Move**. Matching uses the time stored in the photo, so check your camera's clock. |

To save the phone app's log for a bug report, connect the phone and run `tk-logcat.bat` (Windows).

---

## Building from source and development

| Part | Language / stack | Notes |
|---|---|---|
| Phone app UI | Vanilla JavaScript, HTML, CSS (`android/app/src/main/assets/web/`) | No build step. Custom canvas tile map (`map.js`), IndexedDB storage (`db.js`), sync (`sync.js`), hike trimming (`trim.js`), multi-trail hikes (`parts.js`), themes (`theme.js`) |
| Phone app shell | Kotlin, Android Gradle Plugin 8.9, compileSdk 35, minSdk 26 | WebView with a JS bridge, foreground GPS service, tile cache, Garmin Connect IQ Mobile SDK |
| Watch app | Monkey C, Connect IQ API 3.4+ | `(:map)` / `(:mono)` code annotations pick the map screen (epix) or drawn-track screen (Instinct) in `monkey.jungle` |
| Server | Python 3, Flask + waitress, SQLite | `server/web/` holds the server's web page, sharing `map.js`, `geo.js`, `trim.js`, `parts.js` and `theme.js` with the phone app |

**Try the phone interface in a desktop browser:** serve `android/app/src/main/assets/web/` with any static server, e.g. `python -m http.server`, and open `index.html`. It falls back to browser GPS and storage. Garmin features need the real app.

**Shared files:** `map.js`, `geo.js`, `trim.js`, `parts.js` and `theme.js` exist in both `android/app/src/main/assets/web/` and `server/web/`, and `server/synology/` mirrors `server/`. Edit one copy, then copy it to the others.

## Server API

All JSON. No authentication, so keep it on your LAN.

| Method & path | Purpose |
|---|---|
| `GET /` | Web page |
| `GET /api/ping`, `GET /api/info` | Health check and server name/counts |
| `POST /api/sync/push` | Upload changed trails, hikes and photo records (`{trails, hikes, photos}`); last change wins by `updatedAt` |
| `GET /api/sync/pull?since=<srv_ts>` | Download records changed since a point in time |
| `POST /api/photos/<id>/file`, `GET /api/photos/<id>/file`, `GET /api/photos/<id>/thumb` | Upload and download photo files and thumbnails |
| `GET /api/hikes/<id>/photos.zip[?ids=a,b]` | A hike's photos (all, or the listed ids) as one ZIP, oldest first, with `caption.txt` |
| `POST /api/resolve-link` | Expand a short AllTrails share link (reads the redirect only) |
| `POST /api/import/osm`, `GET /api/import/status` | Start a trail import (preset regions or `areas: [{bbox:[s,w,n,e]}]`) and check its progress |
| `GET /api/export/<trails\|hikes\|photos>.json` | Export everything |

## Versions and releases

TrailKeeper uses [Semantic Versioning](https://semver.org/) and is still in **0.x**: it's in testing, and features and data formats may change between versions.

- **0.MINOR.0** for new features or noticeable changes (0.1.0 → 0.2.0)
- **0.x.PATCH** for bug fixes only (0.2.0 → 0.2.1)
- **1.0.0** once it has proven dependable on real hikes

What changed in each version is listed in [`CHANGELOG.md`](CHANGELOG.md). The version is set in `android/app/build.gradle.kts` (`versionName`, plus `versionCode` = major×10000 + minor×100 + patch) and in `watch/manifest.xml` (`version`).

Releases are published by GitHub Actions. To make one:

1. Build the watch apps (`tk-watch-build.bat`) and put the new `.prg` files on the **`prebuilt`** branch, in `watch/`.
2. Optionally add release notes at `.github/release-notes/vX.Y.Z.md`.
3. Push a tag: `git tag vX.Y.Z && git push origin vX.Y.Z`.

The workflow builds the APK and creates the release with the APK and the watch apps attached.

## Credits

- Map tiles: **U.S. Geological Survey, The National Map** (public domain).
- Trail data: © **OpenStreetMap contributors**, available under the [Open Database License (ODbL)](https://www.openstreetmap.org/copyright). Trails imported from OpenStreetMap remain under the ODbL.
- Trail data: **USDA Forest Service**, [National Forest System Trails](https://catalog.data.gov/dataset/national-forest-system-trails-feature-layer) (public domain, CC0), and **National Park Service**, NPS Public Trails.
- Elevation data: [**Open-Meteo**](https://open-meteo.com/) (CC BY 4.0).
- Geocoding: **Nominatim** / OpenStreetMap (follow its [usage policy](https://operations.osmfoundation.org/policies/nominatim/)).
- Garmin, Connect IQ, epix and Instinct are trademarks of Garmin Ltd. AllTrails is a trademark of AllTrails, LLC. FriendHike, Gaia GPS and Wikiloc belong to their owners. This project is **not affiliated with or endorsed by** Garmin, AllTrails, FriendHike, Gaia GPS or Wikiloc.
- Built with AI assistance from **Claude** (Anthropic).

## License

TrailKeeper is free software, released under the **GNU General Public License v3.0**. See [`LICENSE`](LICENSE).

```
TrailKeeper - self-hosted hiking app, Garmin watch app and home sync server
Copyright (C) 2026 TrailKeeper contributors

This program is free software: you can redistribute it and/or modify it under the terms
of the GNU General Public License as published by the Free Software Foundation, either
version 3 of the License, or (at your option) any later version.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY;
without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
See the GNU General Public License for more details.
```

In short: you may use, study, change and share TrailKeeper, including commercially. If you **distribute** it or a modified version, you must make the source code available under the same license, so it stays open.

**Additional permission (GPL v3 section 7): Garmin SDKs.** The Android app links Garmin's **Connect IQ Mobile SDK**, and the watch app is built with Garmin's **Connect IQ SDK**. Both are proprietary and under Garmin's own license terms. As an additional permission, the licensors of TrailKeeper allow you to convey covered works that are linked or combined with those Garmin SDKs, as long as everything else complies with the GPL. The Garmin SDKs themselves are not covered by this license and are not included in this repository.

**Not covered by this license:**
- Trail data imported from OpenStreetMap stays under the [ODbL](https://www.openstreetmap.org/copyright).
- Garmin, AllTrails and other trademarks belong to their owners.

**About AI-generated code:** most of this code was written by an AI assistant (see the notice at the top). Copyright rules for AI-generated material are still unsettled, and parts of it may not be eligible for copyright. The license expresses how the author intends the project to be shared and used.
