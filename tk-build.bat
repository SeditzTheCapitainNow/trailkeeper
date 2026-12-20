@echo off
REM TrailKeeper: build the APK, install it on a USB-connected phone/emulator if one is attached,
REM and write logs next to this file (build-log.txt, device-log.txt) so Claude can read them.
setlocal
cd /d "%~dp0android"
REM Use Java 17-21 (Android Gradle plugin needs 17+, Gradle 8.14 can't run on 25).
set "JAVA_HOME="
if exist "%USERPROFILE%\.jdks\jbr-17.0.14\bin\java.exe" set "JAVA_HOME=%USERPROFILE%\.jdks\jbr-17.0.14"
if not defined JAVA_HOME if exist "C:\Program Files\Android\Android Studio1\jbr\bin\java.exe" set "JAVA_HOME=C:\Program Files\Android\Android Studio1\jbr"
if not defined JAVA_HOME if exist "C:\Program Files\Android\Android Studio\jbr\bin\java.exe" set "JAVA_HOME=C:\Program Files\Android\Android Studio\jbr"
echo Using Java at %JAVA_HOME%
if not exist local.properties (
  set "SDKP=%LOCALAPPDATA:\=\\%\\Android\\Sdk"
  call echo sdk.dir=%%SDKP%%> local.properties
)
echo Building TrailKeeper... (first build downloads Gradle and libraries, can take several minutes)
"%JAVA_HOME%\bin\java.exe" -version > "%~dp0build-log.txt" 2>&1
call gradlew.bat assembleDebug --console=plain >> "%~dp0build-log.txt" 2>&1
set ERR=%ERRORLEVEL%
>> "%~dp0build-log.txt" echo EXIT=%ERR%
if not "%ERR%"=="0" (
  echo BUILD FAILED - see build-log.txt
  goto end
)
echo Build OK: android\app\build\outputs\apk\debug\app-debug.apk
set "ADB=%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe"
"%ADB%" devices > "%~dp0device-log.txt" 2>&1
"%ADB%" install -r app\build\outputs\apk\debug\app-debug.apk >> "%~dp0device-log.txt" 2>&1
type "%~dp0device-log.txt"
:end
echo Done.
pause
