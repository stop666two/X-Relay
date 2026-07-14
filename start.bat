@echo off
title X-Relay
cd /d "%~dp0"
echo [X-Relay] Starting...
echo [X-Relay] http://localhost:8081
echo.
node index.js %*
pause