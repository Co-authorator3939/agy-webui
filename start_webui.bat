@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
set "ROOT_DIR=%~dp0"
if "!ROOT_DIR:~-1!"=="\" set "ROOT_DIR=!ROOT_DIR:~0,-1!"
set "WEBUI_SCRIPT=!ROOT_DIR!\agy_webui\server.py"
if not defined AGY_WEBUI_PORT set "AGY_WEBUI_PORT=8765"

set "DO_RESTART=0"
set "EXTRA_ARGS="
:parse_args
if "%~1"=="" goto args_done
set "ARG=%~1"
if /I "!ARG!"=="--restart" (
    set "DO_RESTART=1"
    shift
    goto parse_args
)
if /I "!ARG!"=="--port" (
    if not "%~2"=="" (
        set "AGY_WEBUI_PORT=%~2"
        shift
        shift
        goto parse_args
    )
)
if /I "!ARG:~0,7!"=="--port=" (
    set "AGY_WEBUI_PORT=!ARG:~7!"
    shift
    goto parse_args
)
set "EXTRA_ARGS=!EXTRA_ARGS! "%~1""
shift
goto parse_args
:args_done

rem Strictly validate AGY_WEBUI_PORT as integer 1-65535 (no cmd.exe metacharacters)
set "PORT_INVALID="
for /f "delims=0123456789" %%A in ("!AGY_WEBUI_PORT!") do set "PORT_INVALID=1"
if not defined AGY_WEBUI_PORT set "PORT_INVALID=1"
if defined PORT_INVALID (
    echo [ERROR] Invalid port: !AGY_WEBUI_PORT! ^(must be integer 1-65535^)
    pause
    exit /b 1
)
set /a "PORT_NUM=100000+!AGY_WEBUI_PORT!-100000" 2>nul
if !PORT_NUM! LSS 1 (
    echo [ERROR] Port out of range: !AGY_WEBUI_PORT!
    pause
    exit /b 1
)
if !PORT_NUM! GTR 65535 (
    echo [ERROR] Port out of range: !AGY_WEBUI_PORT!
    pause
    exit /b 1
)
set "AGY_WEBUI_PORT=!PORT_NUM!"

title AGY WebUI (127.0.0.1:!AGY_WEBUI_PORT!)
cd /d "!ROOT_DIR!"

set "PY_CMD="
where python >nul 2>&1 && set "PY_CMD=python"
if not defined PY_CMD (
    where py >nul 2>&1 && set "PY_CMD=py -3"
)
if not defined PY_CMD (
    echo [ERROR] Python 3.10+ not found in PATH. Please install Python 3.10+ and retry.
    pause
    exit /b 1
)

!PY_CMD! -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Python 3.10 or higher is required.
    !PY_CMD! --version
    pause
    exit /b 1
)

if "!DO_RESTART!"=="1" (
    echo [INFO] --restart: checking for existing AGY WebUI on port !AGY_WEBUI_PORT!...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = 0; if (-not [int]::TryParse($env:AGY_WEBUI_PORT, [ref]$p)) { exit 0 }; $pids = @(Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique); foreach ($id in $pids) { $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $id) -ErrorAction SilentlyContinue; $cmd = if ($proc) { [string]$proc.CommandLine } else { '' }; if ($cmd -match 'agy_webui' -and $cmd -match 'server\.py') { Write-Host ('[INFO] Stopping existing AGY WebUI (PID ' + $id + ')...'); & taskkill /F /T /PID $id | Out-Null } else { Write-Host ('[WARN] Port ' + $p + ' is used by non-AGY process (PID ' + $id + '); skipping.') } }; for ($i = 0; $i -lt 15; $i++) { if (-not (Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Milliseconds 200 }"
)

echo ========================================================================
echo  AGY WebUI - Antigravity CLI Local Workbench
echo  URL     : http://127.0.0.1:!AGY_WEBUI_PORT!/
echo  CWD     : !ROOT_DIR!
echo  Stop    : Press Ctrl+C in this window
echo ========================================================================
if defined PYTHONPATH (
    set "PYTHONPATH=!ROOT_DIR!;!PYTHONPATH!"
) else (
    set "PYTHONPATH=!ROOT_DIR!"
)
!PY_CMD! "!WEBUI_SCRIPT!" --cwd "!ROOT_DIR!" --port !AGY_WEBUI_PORT!!EXTRA_ARGS!
pause
