@echo off
REM Saves recent TrailKeeper / crash / WebView log lines from the attached phone or emulator to logcat.txt
set "ADB=%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe"
"%ADB%" logcat -d -v time TrailKeeper:V AndroidRuntime:E chromium:W *:S > "%~dp0logcat.txt" 2>&1
echo Saved logcat.txt
