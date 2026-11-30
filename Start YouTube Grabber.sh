#!/bin/sh
# Double-click (or run) this file on Linux to start YouTube Grabber.
# It can live anywhere: it finds the project itself.
#
# If your file manager will not run it on double-click, make it executable once:
#   chmod +x "Start YouTube Grabber.sh"

PORT=7878
URL="http://127.0.0.1:$PORT/"
PROJECT="$HOME/Downloads/fracture_shell_stl/IdleCache"

# Beside this file (when it sits in the project), otherwise the project's own path.
HERE=$(cd "$(dirname "$0")" && pwd)
if [ -f "$HERE/youtube/server.js" ]; then
  cd "$HERE" || exit 1
elif [ -f "$PROJECT/youtube/server.js" ]; then
  cd "$PROJECT" || exit 1
else
  echo "Could not find the IdleCache folder (looked in $PROJECT)."
  printf 'Press Return to close. '
  read -r _
  exit 1
fi

# Already running? Then just open the page.
if curl -s -o /dev/null --max-time 1 "$URL"; then
  echo "YouTube Grabber is already running — opening $URL"
  xdg-open "$URL" >/dev/null 2>&1 &
  exit 0
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js was not found. Install it with your package manager, then try again."
  echo "  Debian/Ubuntu: sudo apt install nodejs"
  echo "  Fedora:        sudo dnf install nodejs"
  echo "  Arch:          sudo pacman -S nodejs"
  printf 'Press Return to close. '
  read -r _
  exit 1
fi

echo "Starting YouTube Grabber… the page opens on its own."
echo "Leave this window open while you use it. Ctrl-C stops it."
echo
exec node youtube/server.js
