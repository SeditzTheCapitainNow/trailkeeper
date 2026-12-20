@echo off
REM TrailKeeper: launch the app on the USB phone, then save a screenshot (phone-screen.png)
REM and recent app/crash logs (logcat.txt) next to this file for Claude to check.
setlocal
set "ADB=%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe"
cd /d "%~dp0"
"%ADB%" logcat -c
"%ADB%" shell am start -n com.trailkeeper.app/.MainActivity > test-log.txt 2>&1
echo Waiting 10 seconds for the app to start...
timeout /t 10 /nobreak > nul
"%ADB%" exec-out screencap -p > phone-screen.png
"%ADB%" logcat -d -v time TrailKeeper:V AndroidRuntime:E chromium:W cr_WebView:W *:S > logcat.txt 2>&1
"%ADB%" shell pidof com.trailkeeper.app >> test-log.txt 2>&1
>> test-log.txt echo DONE
echo Saved phone-screen.png and logcat.txt
