@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

if "%~1"=="--console" goto :console_spawned
if "%XRELAY_NO_NEW_WINDOW%"=="1" goto :console_direct

start "X-Relay Server" cmd /k ""%~dp0start.bat" --console %*"
exit /b 0

:console_spawned
shift

:console_direct
title X-Relay Server
echo [X-Relay] Preparing launch...

where node >nul 2>nul
if errorlevel 1 goto :no_node

node -e "const v=process.versions.node.split('.').map(Number);if(v[0]<22||(v[0]===22&&v[1]<5)){console.error('[X-Relay] Node.js 22.5 or newer is required. Current: '+process.versions.node);process.exit(1)}"
if errorlevel 1 goto :bad_node_version

if not exist "node_modules\ws\package.json" goto :missing_deps

set "PORT=%~1"
if not defined PORT set "PORT=%XRELAY_PORT%"
if not defined PORT for /f "usebackq delims=" %%P in (`node "%~dp0scripts\print-default-port.js"`) do set "PORT=%%P"
if not defined PORT goto :no_port
title X-Relay Server :%PORT%

echo [X-Relay] Starting on port %PORT% ...
if not "%XRELAY_NO_BROWSER%"=="1" (
  start "" /b powershell -NoProfile -WindowStyle Hidden -Command "$u='http://localhost:%PORT%'; for($i=0;$i -lt 40;$i++){ try { $null=Invoke-WebRequest -UseBasicParsing -Uri ($u+'/healthz') -TimeoutSec 1; Start-Process $u; break } catch { Start-Sleep -Milliseconds 500 } }" >nul 2>&1
)

node "%~dp0index.js" %1
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if not "%EXIT_CODE%"=="0" goto :failed
exit /b 0

:no_node
echo [X-Relay] Node.js was not found. Install Node.js 22.5 or newer first.
set "EXIT_CODE=1"
goto :fail

:bad_node_version
set "EXIT_CODE=1"
goto :fail

:missing_deps
echo [X-Relay] Dependencies are missing. Run: npm install
set "EXIT_CODE=1"
goto :fail

:no_port
echo [X-Relay] Could not determine the default port from scripts\print-default-port.js.
set "EXIT_CODE=1"
goto :fail

:failed
echo [X-Relay] Server exited with code %EXIT_CODE%.

:fail
echo.
if not "%XRELAY_NO_PAUSE%"=="1" pause
exit /b %EXIT_CODE%
