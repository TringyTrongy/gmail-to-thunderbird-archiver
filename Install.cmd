@echo off
rem Double-click to set up Gmail to Thunderbird for this Windows user.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
echo.
pause
