@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-DirtMap.ps1"
if errorlevel 1 (
  echo.
  echo Dirt Map was not installed. Read the message above.
  pause
)
endlocal
