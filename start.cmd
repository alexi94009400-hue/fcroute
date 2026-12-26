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

rem 0 = clean exit; -1073741510 / 3221225786 = Ctrl+C or the window was closed.
if "%fcroute_exit%"=="0" exit /b 0
if "%fcroute_exit%"=="-1073741510" exit /b 0
if "%fcroute_exit%"=="3221225786" exit /b 0

echo.
echo [fcroute] Gateway exited with code %fcroute_exit%.
pause
exit /b %fcroute_exit%
