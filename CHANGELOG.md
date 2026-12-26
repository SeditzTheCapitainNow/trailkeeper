# Changelog

All notable changes to TrailKeeper are listed here.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [Semantic Versioning](https://semver.org/). While the version is **0.x**, the project is in testing and things may change between versions.

## [Unreleased]

### Added
- Trail sources: paste or share links from **FriendHike**, **Gaia GPS** and **Wikiloc** (as well as AllTrails) and attach the GPX from the trail's page. Trails can hold several links; the trail page shows the main one, "Also on" for the rest, and where the path came from. New trail menu items: *Add or change a trail link*, *Remove a trail link*.
- Trail import from the **US Forest Service** (National Forest System Trails) and the **National Park Service** (NPS Public Trails), alongside OpenStreetMap; pick sources in *Load trails* and *Find more trails here*. New `sources` option for `POST /api/import/osm`.
- Source ranking for the same hike from several sources: recorded hike, your own GPX/tracing, FriendHike, OpenStreetMap, Forest Service, Park Service, Gaia GPS, AllTrails, Wikiloc. Recorded and hand-added paths are never replaced. Same hike = similar names, trailheads within ~300 m, lengths within 15%. Server setting `TK_SOURCE_ORDER`.
- Adding a trail you already have offers to add its link and path to the existing trail instead of saving a copy.
- Trails with no direct access: the import finds trails with no trailhead, parking lot or road within 200 m and saves a combined trail with the shortest way in along other paths ("Equine Incline Loop via Del Dios Highland Trail"), whatever its length. The stranded trail gets a note and is hidden from the list and map by default (new filter *Show trails with no direct access*).
- *Combine with a trail that leads to it* on a trail's page (phone and web page), and *Mark as having direct access*.

### Changed
- Sharing a trail or hike links to the page of the source its path came from (or the page you added it from), instead of always the AllTrails link.
- Trail import no longer skips trails you already have: it adds the new source's link, and its path when that source ranks higher. Trails you deleted stay deleted.
- Share a hike's photos from the phone (pick which, full quality or smaller, with a caption) through Android's share sheet: Messages, Gmail, Google Drive, Google Photos and more.
- Download a hike's photos as a ZIP from the server web page; new endpoint `GET /api/hikes/<id>/photos.zip`.
- Photo spots added after a hike: automatically from photos with GPS (unless the watch marked a spot within 5 minutes), or by tapping the track (phone and web). Added spots are blue; watch spots stay gold. Add photos to a spot, or remove an added spot, from its pop-up.

### Fixed
- Map number bubbles: trails that share a trailhead stayed bunched in one bubble at every zoom level and couldn't be picked. Tapping a bubble now shows its trails in a strip you scroll left to right, with each trail's length and elevation gain; tap one to select it (phone) or open it (web page).

## [0.1.0] - 2026-12-20

First public testing version.

### Phone app (Android)
- Save trails from AllTrails share links, GPX files, traced paths or recorded hikes; load trails from OpenStreetMap plus a curated list.
- Trail list and map with clustering, filters (distance, gain, difficulty, rating, favorites, hiked) and sorting, including *Nearest to me*.
- Favorites, star ratings and difficulty; ratings travel with shared trails and are combined.
- Offline USGS topo and satellite maps; hike recording with an off-trail warning.
- Hikes tab with history and totals; trimming with automatic drive detection; hikes that cover several trails, named "Last via First", with *Save as new trail*.
- Photos matched to hikes, trail parts and watch photo spots by time; tap photo markers on maps. Photos added before their hike reached the phone (e.g. during a watch hike) are sorted automatically at app start and after each sync.
- Sharing as GPX or text; light, dark and auto themes; custom color themes.
- Sync with the home server.

### Watch app (Garmin)
- epix Pro (Gen 2) 42/47/51 mm and Instinct 2 / 2S / 2X.
- Start hikes on the watch; saves to Garmin Connect and TrailKeeper.
- Trail list sorted by distance; map (epix) or drawn track (Instinct); clock and stats screens; photo spots; off-trail buzz.
- Reliable transfer to the phone, with retries and progress; the watch keeps hikes until the phone confirms.
- Instinct 2: the round window shows your heart rate; distance left is on the track and clock screens.

### Home server
- Flask + SQLite sync server in Docker (Synology Container Manager supported).
- Web page: trails, hike history, photo galleries, photo pop-ups, trimming, multi-trail hikes, and "Find more trails here" (OpenStreetMap import by area).

### Known limitations
- Instinct 2 builds haven't been tried on a real watch yet.
- The server has no authentication; keep it on your home network.

[Unreleased]: https://github.com/SeditzTheCapitainNow/trailkeeper/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/SeditzTheCapitainNow/trailkeeper/releases/tag/v0.1.0
