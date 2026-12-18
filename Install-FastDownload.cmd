@echo off
setlocal
where pwsh >nul 2>nul
if errorlevel 1 (
  echo PowerShell 7.6 or later is required to run the FastDownload installer.
  echo Install PowerShell 7 from Microsoft: https://aka.ms/powershell-release?tag=stable
  pause
  exit /b 1
)
pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\Install-FastDownload.ps1" %*
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" (
  echo.
  echo FastDownload installation failed with exit code %RC%.
  pause
)
exit /b %RC%
