@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0" || exit /b 1
title AGY WebUI 0.15.0
set "runner="
set "version="
if defined AGY_PYTHON (
    set "runner=%AGY_PYTHON%"
    goto :check
)
for %%V in (-3.12 -3) do (
    py %%V -B -c "import sys; sys.exit(sys.version_info < (3, 10))" >nul 2>nul
    if not errorlevel 1 (
        set "runner=py"
        set "version=%%V"
        goto :launch
    )
)
for /f "delims=" %%P in ('where.exe python.exe 2^>nul ^| findstr.exe /i /v /l /c:"\Microsoft\WindowsApps\python.exe"') do (
    "%%P" -B -c "import sys; sys.exit(sys.version_info < (3, 10))" >nul 2>nul
    if not errorlevel 1 (
        set "runner=%%P"
        goto :launch
    )
)
goto :missing
:check
"%runner%" -B -c "import sys; sys.exit(sys.version_info < (3, 10))" >nul 2>nul
if not errorlevel 1 goto :launch
:missing
echo 找不到可用的 Python 3.10 以上版本。建議安裝 Python 3.12，勾選加入 PATH 後重新開啟視窗。
echo https://www.python.org/downloads/  或設定 AGY_PYTHON 指向 python.exe。
pause
exit /b 1
:launch
"%runner%" %version% -B -X utf8 -m app.upgrade --wizard %*
set "result=%errorlevel%"
pause
exit /b %result%
