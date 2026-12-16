@echo off
chcp 65001 >nul
setlocal
set "ROOT_DIR=%~dp0"
if "%ROOT_DIR:~-1%"=="\" set "ROOT_DIR=%ROOT_DIR:~0,-1%"
set "WEBUI_SCRIPT=%ROOT_DIR%\agy_webui\server.py"
if not defined AGY_WEBUI_PORT set "AGY_WEBUI_PORT=8765"

title AGY WebUI (127.0.0.1:%AGY_WEBUI_PORT%)
cd /d "%ROOT_DIR%"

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

%PY_CMD% -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Python 3.10 or higher is required.
    %PY_CMD% --version
    pause
    exit /b 1
)

echo ========================================================================
echo  AGY WebUI - Antigravity CLI Local Workbench
echo  URL     : http://127.0.0.1:%AGY_WEBUI_PORT%/
echo  CWD     : %ROOT_DIR%
echo  Stop    : Press Ctrl+C in this window
echo ========================================================================
if defined PYTHONPATH (
    set "PYTHONPATH=%ROOT_DIR%;%PYTHONPATH%"
) else (
    set "PYTHONPATH=%ROOT_DIR%"
)
%PY_CMD% "%WEBUI_SCRIPT%" --cwd "%ROOT_DIR%" --port %AGY_WEBUI_PORT% %*
pause
