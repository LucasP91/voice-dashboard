@echo off
rem Saves your Canvas token for the Voice Dashboard's bridge (hidden while you paste it).
title Voice Dashboard - Canvas token
cd /d "%~dp0"
node set-canvas-token.mjs
pause
