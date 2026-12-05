@echo off
cd /d "%~dp0"
echo Starting Pakflow User Management Server...
node src\server.js
pause
