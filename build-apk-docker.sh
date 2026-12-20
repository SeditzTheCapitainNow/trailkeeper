#!/usr/bin/env bash
# Builds the Android APK inside a Docker container that already has the Android SDK.
# Works on any Linux box with Docker (e.g. the Emby server). First run downloads a large image (~several GB).
set -euo pipefail
cd "$(dirname "$0")/android"
docker run --rm -v "$PWD":/project -w /project mingc/android-build-box:latest \
  bash -c "chmod +x gradlew && ./gradlew assembleDebug --no-daemon"
echo
echo "APK: $(pwd)/app/build/outputs/apk/debug/app-debug.apk"
