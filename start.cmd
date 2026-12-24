@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo [fcroute] Node.js 22 or newer is required, but "node" was not found on PATH.
  echo          Install Node.js from https://nodejs.org and run this file again.
  pause
  exit /b 1
)

title fcroute gateway
echo Starting fcroute gateway... close this window or press Ctrl+C to stop.
echo.
node src/index.mjs
set "fcroute_exit=%ERRORLEVEL%"

if not "%fcroute_exit%"=="0" (
  echo.
  echo [fcroute] Gateway exited with code %fcroute_exit%.
  pause
)
exit /b %fcroute_exit%
