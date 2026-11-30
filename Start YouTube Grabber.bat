@echo off
REM Double-click this file on Windows to start YouTube Grabber.
REM It can live on the Desktop or anywhere else: it finds the project itself.

setlocal
set "PORT=7878"
set "URL=http://127.0.0.1:%PORT%/"
set "PROJECT=%USERPROFILE%\Downloads\fracture_shell_stl\IdleCache"

REM Beside this file (when it sits in the project), otherwise the project's own path.
set "HERE=%~dp0"
if exist "%HERE%youtube\server.js" (
  cd /d "%HERE%"
) else if exist "%PROJECT%\youtube\server.js" (
  cd /d "%PROJECT%"
) else (
  echo Could not find the IdleCache folder ^(looked in "%PROJECT%"^).
  pause
  exit /b 1
)

REM Already running? Then just open the page.
curl -s -o NUL --max-time 1 "%URL%" >NUL 2>&1
if not errorlevel 1 (
  echo YouTube Grabber is already running -- opening %URL%
  start "" "%URL%"
  exit /b 0
)

where node >NUL 2>&1
if errorlevel 1 (
  echo Node.js was not found. Install it from https://nodejs.org and try again.
  pause
  exit /b 1
)

echo Starting YouTube Grabber... the page opens on its own.
echo Leave this window open while you use it. Ctrl-C stops it.
echo.
node youtube\server.js
pause
