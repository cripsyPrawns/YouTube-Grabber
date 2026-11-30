#!/bin/sh
# Builds "YouTube Grabber.app" — a self-contained macOS bundle that starts the
# app and opens the page, with nothing to install on the Mac that runs it.
#
#   ./scripts/build-macos-app.sh
#   ./scripts/build-macos-app.sh --arch arm64     # one architecture only (faster)
#
# Output: dist/YouTube Grabber.app  (and dist/YouTube-Grabber-macOS.zip)
#
# Run this ON a Mac — a .app is a macOS bundle and cannot be cross-built. The
# GitHub workflow .github/workflows/release.yml runs exactly this script.
#
# The result is UNIVERSAL by default (x86_64 + arm64), so it runs on any Mac
# from 2013 on, Intel or Apple Silicon. That needs yt-dlp and ffmpeg for both
# architectures, which are fetched here and lipo'd together.
#
# The bundle is signed ad-hoc and NOT notarized: it runs fine on the machine
# that built it, and on any other Mac it needs one right-click -> Open, or
#   xattr -dr com.apple.quarantine "/Applications/YouTube Grabber.app"
set -eu

if [ "$(uname -s)" != "Darwin" ]; then
  echo "error: a .app can only be built on macOS." >&2
  exit 1
fi

ARCHS="arm64 x86_64"
if [ "${1:-}" = "--arch" ] && [ -n "${2:-}" ]; then
  ARCHS="$2"
fi

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DIST="$ROOT/dist"
APP="$DIST/YouTube Grabber.app"
NAME="YouTube Grabber"
VERSION=$(node -p "require('$ROOT/package.json').version" 2>/dev/null || echo "1.0.0")
EXECUTABLE="$APP/Contents/MacOS/$NAME"
RESOURCES="$APP/Contents/Resources"
STAGE="$DIST/.tools"
ARCH_COUNT=$(echo $ARCHS | wc -w | tr -d ' ')

echo "==> Cleaning"
rm -rf "$APP" "$DIST/YouTube-Grabber-macOS.zip" "$STAGE"
mkdir -p "$APP/Contents/MacOS" "$RESOURCES/app" "$RESOURCES/node" "$RESOURCES/tools" "$STAGE"

echo "==> Copying the app"
for item in package.json lib youtube bin src enhance scripts README.md; do
  if [ -e "$ROOT/$item" ]; then cp -R "$ROOT/$item" "$RESOURCES/app/"; fi
done
rm -rf "$RESOURCES/app/youtube/tools"   # replaced by the tools copy below
chmod +x "$RESOURCES/app/bin/idlecache.js" 2>/dev/null || true

echo "==> Media tools for: $ARCHS"
# A tool is built in two steps because the upstream builds are inconsistent:
# yt-dlp_macos is already universal, while ffmpeg-static ships one slice per
# architecture. So each tool is reduced to one slice per architecture first, and
# only then lipo'd — otherwise lipo refuses two fat inputs.
for tool in yt-dlp ffmpeg; do
  local_copy="$ROOT/youtube/tools/$tool"
  covers_all=0
  if [ -x "$local_copy" ]; then
    covers_all=1
    local_archs=$(lipo -archs "$local_copy" 2>/dev/null || echo '')
    for arch in $ARCHS; do
      case " $local_archs " in *" $arch "*) : ;; *) covers_all=0 ;; esac
    done
  fi

  if [ "$covers_all" = "1" ]; then
    cp "$local_copy" "$RESOURCES/tools/$tool"
    echo "   $tool: already universal ($(lipo -archs "$RESOURCES/tools/$tool"))"
    chmod +x "$RESOURCES/tools/$tool"
    continue
  fi

  slices=""
  for arch in $ARCHS; do
    slice="$STAGE/$tool-$arch"
    if [ -x "$local_copy" ] && lipo -archs "$local_copy" 2>/dev/null | grep -qw "$arch"; then
      local_archs=$(lipo -archs "$local_copy" 2>/dev/null)
      if [ "$(echo $local_archs | wc -w | tr -d ' ')" -eq 1 ]; then
        # Already a single slice: lipo -thin refuses a file that is not fat.
        cp "$local_copy" "$slice"
      else
        lipo -thin "$arch" "$local_copy" -output "$slice"
      fi
      echo "   $tool ($arch): from the local copy"
    else
      node --input-type=module -e "
        import { fetchTool } from '$ROOT/youtube/setup.js';
        const size = await fetchTool('$tool', '$slice', { platform: 'darwin', arch: '$arch' });
        console.log('   $tool ($arch): ' + (size / 1048576).toFixed(1) + ' MB');
      " || { echo "   $tool ($arch): could not be fetched — skipping that architecture"; continue; }
      # Upstream may hand back a fat binary; reduce it to the slice we asked for.
      if [ "$(lipo -archs "$slice" 2>/dev/null | wc -w | tr -d ' ')" -gt 1 ]; then
        lipo -thin "$arch" "$slice" -output "$slice.thin" && mv "$slice.thin" "$slice"
      fi
    fi
    chmod +x "$slice"
    slices="$slices $slice"
  done

  slice_count=$(echo $slices | wc -w | tr -d ' ')
  if [ "$slice_count" -eq 0 ]; then
    echo "   $tool: no slices at all — the build cannot continue" >&2
    exit 1
  elif [ "$slice_count" -eq 1 ]; then
    # shellcheck disable=SC2086
    cp $slices "$RESOURCES/tools/$tool"
  else
    # shellcheck disable=SC2086
    lipo -create $slices -output "$RESOURCES/tools/$tool"
  fi
  chmod +x "$RESOURCES/tools/$tool"
  echo "   $tool: $(lipo -archs "$RESOURCES/tools/$tool" 2>/dev/null || echo '?')"
done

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
NODE_ARCHS=$(lipo -archs "$NODE_BIN" 2>/dev/null || echo '?')
cp "$NODE_BIN" "$RESOURCES/node/node"
chmod +x "$RESOURCES/node/node"
echo "   $NODE_ARCHS, from $NODE_BIN"
if [ "$ARCH_COUNT" -gt 1 ]; then
  case "$NODE_ARCHS" in
    *x86_64*arm64*|*arm64*x86_64*) : ;;
    *) echo "   note: this Node is $NODE_ARCHS only, so the app is not fully universal."
       echo "         Install the universal build from nodejs.org to get both." ;;
  esac
fi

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

rm -rf "$STAGE"

echo
echo "Built $APP"
echo "Built $DIST/YouTube-Grabber-macOS.zip  ($(du -h "$DIST/YouTube-Grabber-macOS.zip" | cut -f1))"
echo
echo "Open it with:  open \"$APP\""
