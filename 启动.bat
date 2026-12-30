@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 危险品台账回填
node "%~dp0bridge_server.js" %*
echo.
pause
