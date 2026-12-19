@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set "PORT=%~1"
if not defined PORT set "PORT=%XRELAY_PORT%"
if defined PORT goto :have_port

where node >nul 2>nul
if errorlevel 1 goto :no_node
for /f "usebackq delims=" %%P in (`node "%~dp0scripts\print-default-port.js"`) do set "PORT=%%P"
if not defined PORT goto :no_port

:have_port
set "XRELAY_STOP_SCRIPT=%~dp0index.js"
set "XRELAY_STOP_LAUNCHER=%~dp0start.bat"

powershell -NoProfile -ExecutionPolicy Bypass -Command "$port=%PORT%; $c=@(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)[0]; if(-not $c){ Write-Host ('[X-Relay] No server is listening on port ' + $port + '.'); exit 0 }; $procId=$c.OwningProcess; $p=Get-CimInstance Win32_Process -Filter ('ProcessId=' + $procId) -ErrorAction SilentlyContinue; if(-not $p){ Write-Host ('[X-Relay] Process ' + $procId + ' not found.'); exit 1 }; $script=$env:XRELAY_STOP_SCRIPT; $launcher=$env:XRELAY_STOP_LAUNCHER; if($p.Name -ne 'node.exe' -or -not $p.CommandLine -or $p.CommandLine.IndexOf($script, [System.StringComparison]::OrdinalIgnoreCase) -lt 0){ Write-Host ('[X-Relay] Port ' + $port + ' is used by another process (PID ' + $procId + '); not stopped.'); exit 1 }; $parentId=$p.ParentProcessId; Stop-Process -Id $procId -Force -ErrorAction Stop; $pp=Get-CimInstance Win32_Process -Filter ('ProcessId=' + $parentId) -ErrorAction SilentlyContinue; if($pp -and $pp.Name -eq 'cmd.exe' -and $pp.CommandLine -and $pp.CommandLine.IndexOf($launcher, [System.StringComparison]::OrdinalIgnoreCase) -ge 0){ Stop-Process -Id $parentId -Force -ErrorAction SilentlyContinue }; Write-Host ('[X-Relay] Stopped server on port ' + $port + ' (PID ' + $procId + ').')"
set "EXIT_CODE=%ERRORLEVEL%"
if not "%XRELAY_NO_PAUSE%"=="1" pause
exit /b %EXIT_CODE%

:no_node
echo [X-Relay] Node.js was not found and no port was supplied.
set "EXIT_CODE=1"
goto :fail

:no_port
echo [X-Relay] Could not determine the default port from scripts\print-default-port.js.
set "EXIT_CODE=1"
goto :fail

:fail
echo.
if not "%XRELAY_NO_PAUSE%"=="1" pause
exit /b %EXIT_CODE%
