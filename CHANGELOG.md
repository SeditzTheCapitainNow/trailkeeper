# Changelog

All notable changes to TrailKeeper are listed here.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [Semantic Versioning](https://semver.org/). While the version is **0.x**, the project is in testing and things may change between versions.

## [Unreleased]

## [0.1.0] - 2026-12-20

First public testing version.

### Phone app (Android)
- Save trails from AllTrails share links, GPX files, traced paths or recorded hikes; load trails from OpenStreetMap plus a curated list.
- Trail list and map with clustering, filters (distance, gain, difficulty, rating, favorites, hiked) and sorting, including *Nearest to me*.
- Favorites, star ratings and difficulty; ratings travel with shared trails and are combined.
- Offline USGS topo and satellite maps; hike recording with an off-trail warning.
- Hikes tab with history and totals; trimming with automatic drive detection; hikes that cover several trails, named "Last via First", with *Save as new trail*.
- Photos matched to hikes, trail parts and watch photo spots by time; tap photo markers on maps.
- Sharing as GPX or text; light, dark and auto themes; custom color themes.
- Sync with the home server.

### Watch app (Garmin)
- epix Pro (Gen 2) 42/47/51 mm and Instinct 2 / 2S / 2X.
- Start hikes on the watch; saves to Garmin Connect and TrailKeeper.
- Trail list sorted by distance; map (epix) or drawn track (Instinct); clock and stats screens; photo spots; off-trail buzz.
- Reliable transfer to the phone, with retries and progress; the watch keeps hikes until the phone confirms.
- Instinct 2: the round window shows the distance left on the trail.

### Home server
- Flask + SQLite sync server in Docker (Synology Container Manager supported).
- Web page: trails, hike history, photo galleries, photo pop-ups, trimming, multi-trail hikes, and "Find more trails here" (OpenStreetMap import by area).

### Known limitations
- Instinct 2 builds haven't been tried on a real watch yet.
- The server has no authentication; keep it on your home network.

[Unreleased]: https://github.com/SeditzTheCapitainNow/trailkeeper/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/SeditzTheCapitainNow/trailkeeper/releases/tag/v0.1.0
