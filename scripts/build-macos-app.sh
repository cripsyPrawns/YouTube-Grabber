#!/bin/sh
# Builds "YouTube Grabber.app" — a self-contained macOS bundle that starts the
# app and opens the page, with nothing to install on the Mac that runs it.
#
#   ./scripts/build-macos-app.sh
#
# Output: dist/YouTube Grabber.app  (and dist/YouTube-Grabber-macOS.zip)
#
# Run this ON a Mac — a .app is a macOS bundle and cannot be cross-built. The
# GitHub workflow .github/workflows/release.yml runs exactly this script on a
# macOS runner, so local and CI builds are the same thing.
#
# The bundle is signed ad-hoc and NOT notarized: it runs fine on the machine
# that built it, and on any other Mac it needs one right-click -> Open, or
#   xattr -dr com.apple.quarantine "/Applications/YouTube Grabber.app"
set -eu

if [ "$(uname -s)" != "Darwin" ]; then
  echo "error: a .app can only be built on macOS." >&2
  exit 1
fi

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DIST="$ROOT/dist"
APP="$DIST/YouTube Grabber.app"
NAME="YouTube Grabber"
VERSION=$(node -p "require('$ROOT/package.json').version" 2>/dev/null || echo "1.0.0")
EXECUTABLE="$APP/Contents/MacOS/$NAME"
RESOURCES="$APP/Contents/Resources"

echo "==> Cleaning"
rm -rf "$APP" "$DIST/YouTube-Grabber-macOS.zip"
mkdir -p "$APP/Contents/MacOS" "$RESOURCES/app" "$RESOURCES/node" "$RESOURCES/tools"

echo "==> Copying the app"
for item in package.json lib youtube bin src enhance scripts README.md; do
  [ -e "$ROOT/$item" ] && cp -R "$ROOT/$item" "$RESOURCES/app/"
done
rm -rf "$RESOURCES/app/youtube/tools"   # replaced by the tools copy below
chmod +x "$RESOURCES/app/bin/idlecache.js" 2>/dev/null || true

echo "==> Bundling the two media tools"
if [ ! -x "$ROOT/youtube/tools/yt-dlp" ] || [ ! -x "$ROOT/youtube/tools/ffmpeg" ]; then
  echo "error: youtube/tools is missing. Run: node youtube/setup.js" >&2
  exit 1
fi
cp "$ROOT/youtube/tools/yt-dlp" "$ROOT/youtube/tools/ffmpeg" "$RESOURCES/tools/"

echo "==> Bundling Node"
NODE_BIN=$(command -v node)
if otool -L "$NODE_BIN" 2>/dev/null | grep -q 'libnode'; then
  echo "   $NODE_BIN links against libnode; looking for a standalone build"
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [ -x "$candidate" ] && ! otool -L "$candidate" 2>/dev/null | grep -q 'libnode'; then
      NODE_BIN="$candidate"; break
    fi
  done
fi
cp "$NODE_BIN" "$RESOURCES/node/node"
chmod +x "$RESOURCES/node/node"
echo "   $(lipo -archs "$RESOURCES/node/node" 2>/dev/null || echo '?') from $NODE_BIN"

echo "==> Writing Info.plist"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>$NAME</string>
  <key>CFBundleDisplayName</key><string>$NAME</string>
  <key>CFBundleIdentifier</key><string>app.youtubegrabber.local</string>
  <key>CFBundleExecutable</key><string>$NAME</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>LSUIElement</key><false/>
</dict>
</plist>
PLIST

echo "==> Writing the launcher"
cat > "$EXECUTABLE" <<'LAUNCH'
#!/bin/sh
# Started by Finder. Everything the app needs is inside Contents/Resources.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
RES="$HERE/../Resources"
SUPPORT="$HOME/Library/Application Support/YouTube Grabber"
TOOLS="$SUPPORT/tools"

mkdir -p "$SUPPORT" "$TOOLS" "$HOME/Downloads/YouTube"

# The bundle is read-only, so yt-dlp and ffmpeg are copied out once and updated
# whenever a new build ships a newer copy.
for tool in yt-dlp ffmpeg; do
  bundled="$RES/tools/$tool"
  installed="$TOOLS/$tool"
  if [ ! -x "$installed" ] || [ "$bundled" -nt "$installed" ]; then
    cp "$bundled" "$installed"
    chmod +x "$installed"
  fi
done

# The app also likes to remember settings next to itself; inside a bundle it
# cannot, so they live in Application Support.
export YTGRAB_TOOLS_DIR="$TOOLS"
export YTGRAB_CONFIG="$SUPPORT/config.json"
export YTDL_DIR="$HOME/Downloads/YouTube"

cd "$RES/app"
exec "$RES/node/node" youtube/server.js "$@"
LAUNCH
chmod +x "$EXECUTABLE"

echo "==> Icon"
if [ -f "$ROOT/assets/AppIcon.icns" ]; then
  cp "$ROOT/assets/AppIcon.icns" "$RESOURCES/AppIcon.icns"
  echo "   from assets/AppIcon.icns"
else
  echo "   none (assets/AppIcon.icns not found) — the bundle gets the default icon"
fi

echo "==> Signing (ad-hoc)"
codesign --force --deep --sign - "$APP" 2>&1 | sed 's/^/   /' || echo "   ad-hoc signing skipped"

echo "==> Zipping"
(cd "$DIST" && ditto -c -k --sequesterRsrc --keepParent "$APP" "YouTube-Grabber-macOS.zip")

echo
echo "Built $APP"
echo "Built $DIST/YouTube-Grabber-macOS.zip  ($(du -h "$DIST/YouTube-Grabber-macOS.zip" | cut -f1))"
echo
echo "Open it with:  open \"$APP\""
