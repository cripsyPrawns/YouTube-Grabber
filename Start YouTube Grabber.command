#!/bin/zsh -l
# Double-click this file in Finder to start YouTube Grabber.
# It can live on the Desktop or anywhere else: it finds the project itself.

PORT=7878
URL="http://127.0.0.1:$PORT/"
PROJECT="$HOME/Downloads/fracture_shell_stl/IdleCache"

# Beside this file (when it sits in the project), otherwise the project's own path.
here="${0:A:h}"
if [[ -f "$here/youtube/server.js" ]]; then
  cd "$here" || exit 1
elif [[ -f "$PROJECT/youtube/server.js" ]]; then
  cd "$PROJECT" || exit 1
else
  echo "Could not find the IdleCache folder (looked in $PROJECT)."
  read "?Press Return to close."
  exit 1
fi

# Already running? Then just open the page.
if /usr/bin/curl -s -o /dev/null --max-time 1 "$URL"; then
  echo "YouTube Grabber is already running — opening $URL"
  /usr/bin/open "$URL"
  exit 0
fi

node=$(command -v node)
if [[ -z "$node" ]]; then
  for candidate in /usr/local/bin/node /opt/homebrew/bin/node; do
    [[ -x "$candidate" ]] && node="$candidate" && break
  done
fi
if [[ -z "$node" ]]; then
  echo "Node.js was not found. Install it from https://nodejs.org and try again."
  read "?Press Return to close."
  exit 1
fi

echo "Starting YouTube Grabber… the page opens on its own."
echo "Leave this window open while you use it. Ctrl-C stops it."
echo
exec "$node" youtube/server.js
