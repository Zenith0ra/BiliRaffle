@echo off
cd /d "%~dp0"
echo Starting BiliRaffle Web Dashboard...
start "" http://localhost:3789
node src/server.js
pause
