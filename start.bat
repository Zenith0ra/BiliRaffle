@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
title BiliRaffle

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js was not found. Please install Node.js 18 or newer and add it to PATH.
  pause
  exit /b 1
)

if not exist "node_modules\qrcode" (
  echo Installing dependencies...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install failed. Check your network and run "npm install" manually.
    pause
    exit /b 1
  )
)

echo Starting BiliRaffle Web Dashboard...
echo The browser will open automatically after the local service is ready.
node src/server.js %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
  echo.
  echo BiliRaffle exited with code %EXIT_CODE%.
  pause
)
exit /b %EXIT_CODE%
