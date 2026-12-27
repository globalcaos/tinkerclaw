@echo off
setlocal
set "CSC=%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
set "FLAGS=/nologo /platform:x64 /optimize+ /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll"
if /i "%~1"=="test" goto tests
if "%~1"=="" exit /b 2
set "ROOT=%~f1"
if not exist "%ROOT%\node.exe" exit /b 2
if not exist "%ROOT%\runtime\start.mjs" exit /b 2
"%CSC%" %FLAGS% /target:winexe /out:"%ROOT%\TinkerClaw.exe" "%~dp0Launcher.cs" || exit /b 1
if "%~2"=="" exit /b 0
set "TC_VERSION=%~2"
powershell.exe -NoProfile -NonInteractive -Command "if ($env:TC_VERSION -notmatch '^[0-9]+(\.[0-9]+){2}$') { exit 1 }" || exit /b 2
for %%F in (openclaw.mjs package.json dist node_modules tinker-ui\dist\index.html) do if not exist "%ROOT%\%%F" exit /b 2
if not defined MAKENSIS set "MAKENSIS=%ProgramFiles(x86)%\NSIS\makensis.exe"
"%ROOT%\node.exe" "%~dp0installer.mjs" "%ROOT%" "%TC_VERSION%"
exit /b %errorlevel%
:tests
if not exist "%~dp0out" mkdir "%~dp0out"
"%CSC%" %FLAGS% /main:ReplyTests /out:"%~dp0out\ReplyTests.exe" "%~dp0Launcher.cs" "%~dp0ReplyTests.cs" || exit /b 1
"%~dp0out\ReplyTests.exe"
exit /b %errorlevel%
