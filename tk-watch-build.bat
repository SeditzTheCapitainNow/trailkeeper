@echo off
REM TrailKeeper Garmin watch app: builds a .prg for each supported watch (epix Pro Gen 2, Instinct 2 family) and writes
REM watch-build-log.txt next to this file. Needs the Connect IQ SDK (install with Garmin's SDK Manager).
setlocal enabledelayedexpansion
cd /d "%~dp0watch"
if exist "%USERPROFILE%\.jdks\jbr-17.0.14\bin\java.exe" set "PATH=%USERPROFILE%\.jdks\jbr-17.0.14\bin;%PATH%"
set "SDK="
for /f "delims=" %%d in ('dir /b /ad /o-n "%APPDATA%\Garmin\ConnectIQ\Sdks" 2^>nul') do if not defined SDK set "SDK=%APPDATA%\Garmin\ConnectIQ\Sdks\%%d"
if not defined SDK (
  > "%~dp0watch-build-log.txt" echo Connect IQ SDK not found in %APPDATA%\Garmin\ConnectIQ\Sdks. Install it with the Garmin SDK Manager first.
  type "%~dp0watch-build-log.txt"
  pause
  exit /b 1
)
if not exist out mkdir out
> "%~dp0watch-build-log.txt" echo SDK: %SDK%
for %%p in (epix2pro42mm epix2pro47mm epix2pro51mm instinct2 instinct2s instinct2x) do (
  echo Building for %%p ...
  call "%SDK%\bin\monkeyc.bat" -f monkey.jungle -d %%p -o out\TrailKeeper-%%p.prg -y developer_key.der -l 0 -w -r >> "%~dp0watch-build-log.txt" 2>&1
  >> "%~dp0watch-build-log.txt" echo EXIT %%p=!ERRORLEVEL!
)
echo.
type "%~dp0watch-build-log.txt"
echo.
echo Copy the .prg for your watch model from watch\out to the watch's GARMIN\APPS folder.
pause
