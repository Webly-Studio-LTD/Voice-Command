#!/bin/bash
# Build "Voice Command.app" from the Swift package. Pass --install to copy it to /Applications.
set -euo pipefail
cd "$(dirname "$0")"
PROJECT_DIR="$(cd .. && pwd)"

swift build -c release

APP="build/Voice Command.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp .build/release/VoiceCommandBar "$APP/Contents/MacOS/VoiceCommand"
sed "s|__PROJECT_DIR__|$PROJECT_DIR|" Info.plist > "$APP/Contents/Info.plist"

# A stable signing identity keeps the microphone permission across rebuilds; ad-hoc works but re-prompts.
IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null | awk -F'"' '/Apple Development/ {print $2; exit}')"
codesign --force --sign "${IDENTITY:--}" "$APP"
echo "Built $APP (signed: ${IDENTITY:-ad-hoc})"

if [[ "${1:-}" == "--install" ]]; then
  # Quit properly so the app stops the server it started; pkill only as a last resort.
  osascript -e 'quit app "Voice Command"' 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do pgrep -x VoiceCommand >/dev/null || break; sleep 0.5; done
  pkill -x VoiceCommand 2>/dev/null || true
  rm -rf "/Applications/Voice Command.app"
  cp -R "$APP" /Applications/
  echo "Installed to /Applications/Voice Command.app"
fi
