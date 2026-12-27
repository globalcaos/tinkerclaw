# TinkerClaw for Windows x64

[Clone TinkerClaw first](../../../README.md#quick-start) so your agent can change it and, with your approval, send us a pull request. The private installer below is for people who already have it and only want to use it.

The native installer includes the gateway, Tinker and Node.js. You need Windows x64, .NET Framework 4.8 and a current browser. No WSL or separate Node.js installation is required.

## Get the installer

Version 0.1.3 is an unsigned private pilot. If you have the pilot package, check the file before you open it. If you cloned the repository, [build the installer from source](#build-from-a-clean-checkout). The source checkout does not contain a ready-made installer.

In the folder containing the pilot package, open PowerShell and run this command.

```powershell
Get-FileHash .\TinkerClaw-0.1.3-x64.exe -Algorithm SHA256
```

For the original 0.1.3 pilot, the SHA-256 must match `fbc134535da4a8d1f1869a20837b06f0c68b5f72cb13c938f07952fc3f92e6a9`. Ignore differences in letter case. Stop if any other character differs. A build you make yourself prints its own digest. Keep Windows security protections enabled.

## Install and open Tinker

1. Open `TinkerClaw-0.1.3-x64.exe` under your Windows account. Choose “Next”. Select “Start this version when I sign in to Windows” if you want automatic startup, then choose “Install”.
2. Leave “Open TinkerClaw” selected and choose “Finish”. To reopen the launcher later, find “TinkerClaw 0.1.3” in Start. If you have already signed in, Tinker opens automatically.
3. Choose “Open Tinker”. Wait for the browser to open the local page. When the message box and Models panel appear, the gateway is ready. You can check this before signing in. If the browser asks for a fresh launch, choose “Open Tinker” again. Bookmarking the address will not sign you in.
4. To chat, connect to the internet and choose “Sign in to ChatGPT” in the launcher. Follow the prompts in the console and browser. After your first sign-in, the launcher restarts the gateway and opens a new Tinker tab. Send your first message in that new tab. Close the sign-in window to cancel.
5. Closing the launcher leaves it in the tray. Double-click its icon to return. Choose “Stop and quit” before you update or uninstall.

To remove the app, open “Settings” → “Apps”, find “TinkerClaw 0.1.3” and select “Uninstall”. Your profile stays on the PC. Keep it private, especially on a shared computer.

The Models panel reads the local model list. After sign-in it checks account usage with the provider after Tinker connects and every ten minutes while Tinker runs. The pilot uses browser speech where available. WhatsApp, scheduled jobs and unattended updates are off. Keep the profile under `%LOCALAPPDATA%\TinkerClaw\profile` private.

## Update or roll back

Version 0.1.3 keeps access in the tab you open from the launcher. Reloading that tab works. To open another one, choose **Open Tinker** again. The disposable test profiles from 0.1.0 and 0.1.1 lack the Models panel configuration. Use a fresh Windows account for this pilot. Do not roll back to those test builds with a 0.1.2 or 0.1.3 profile.

Choose **Stop and quit**. Install a different version alongside the first. Each version has its own Start shortcut and Installed apps entry. Selecting startup replaces the previous startup target. Leaving it unchecked keeps any existing target.

To roll back, quit, remove the new version through Installed apps and open the old shortcut. Removing the startup target disables autostart. Uninstall keeps your profile. Confirm profile compatibility before each upgrade because rollback restores only the program files.

## Build from a clean checkout

On the build host, install the repository's pinned pnpm and Node versions. Build from the repository root. Use a fresh release folder outside the checkout.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter tinker-ui build
node --test apps/windows/pack/*.test.mjs apps/windows/runtime/*.test.mjs
mkdir -p ../release
node apps/windows/pack/stage.mjs ../release/payload
```

Staging projects the locked dependencies for Windows x64. It downloads Node and the SQLite binding and verifies the pinned hashes. You can point `TC_NODE_EXE` and `TC_SQLITE_TGZ` at cached copies. The same hashes apply.

Copy the fresh `payload` tree and the source under `apps/windows` to the Windows build PC. Leave the payload untouched until packaging finishes. Use NSIS 3 with the Unicode compiler. Set `MAKENSIS` if it is outside Program Files (x86). In the desktop source directory run these commands.

```bat
build.cmd test
build.cmd "C:\release\payload" 0.1.3
```

The installer and its build files appear next to `payload`. Use a new release folder for each attempt, including a retry after a compiler error. Omit the version to compile the launcher alone. A cross-build can use a C# 5 compiler targeting x64 Windows Forms and run `node apps/windows/desktop/installer.mjs ../release/payload 0.1.3` with NSIS on the build host. Verify a Windows run before sharing any build.

## Acceptance checks

For the full install, use a disposable Windows account. To test extraction alone, put the installer in a new private folder. In Command Prompt, go to that folder and run both commands.

```bat
start "" /wait TinkerClaw-0.1.3-x64.exe /EXTRACT
echo %ERRORLEVEL%
```

Continue only if the exit code is 0. Code 12 means the destination already exists. Use a new folder. Extraction writes the payload to `TinkerClaw-0.1.3` beside the installer. It skips shortcuts, Windows registration and automatic startup. Running the extracted app directly still uses your Windows profile.

For the gateway check, use the extracted folder as a test copy. Add `qa/prove.mjs` and the locked `playwright-core` under `qa/node_modules` to that copy only. With Edge installed, run `node.exe qa\prove.mjs` from the copy. The test uses a new profile and records a page picture and a JSON report. The check also opens a separate tab at the page address, verifies it asks for a fresh launch, then reloads the connected tab and checks chat history again. Collect only the picture and report. Never distribute the test directory.

For a first-run picture, compile `qa/FirstRun.cs` as an x64 .NET Framework console application with System.Drawing and System.Windows.Forms. Put `FirstRun.exe` next to `TinkerClaw.exe` in the test copy only. With no other launcher running, run `FirstRun.exe`. It loads the packaged entry point, checks the sign-in form under a fresh profile, renders only that form and clicks **Stop and quit**.

- Launch twice. Check for one launcher and one gateway. Open Tinker again and verify a fresh browser session without recording the address.
- Open Tinker before sign-in. Cancel sign-in, retry with a test account, send an authorized test prompt and check the reply. Repeat after closing the launcher process unexpectedly. Try a missing browser and unexpected gateway exit. Check tray restore, explicit quit and an unrelated running Node process.
- Install A without startup. Cancel B halfway and reopen A. Install B with startup enabled and check after Windows sign-in. Roll back and uninstall both. Check that a synthetic profile marker survives, the port closes and the old startup entry is gone.
