@echo off
chcp 65001 >nul
cd /d "%~dp0"
node "%~dp0dg_ledger_sync.js" %*
echo.
pause
