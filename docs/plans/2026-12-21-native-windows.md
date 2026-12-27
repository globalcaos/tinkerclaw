# Native Windows desktop, first release

The first user has a Windows x64 PC, a browser and a model account. They download a versioned installer, open TinkerClaw, sign in with their provider and get a reply in Tinker. No WSL, Bash, Node setup, admin rights or repository checkout. A developer can reproduce the same payload from a clean clone.

## Decisions

| Choice                                                             | Reason                                                                             | Alternative considered                                                        |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Per-user Windows app and installed browser                         | Native startup, familiar browser sign-in, a single Tinker UI                       | Electron adds a second browser distribution                                   |
| Build release assets once and bundle Windows Node and dependencies | Avoid setup downloads on the user's PC                                             | Asking every user to build the checkout                                       |
| Dedicated per-user profile outside the installed files             | Preserve history on upgrade, leave other installations alone                       | Sharing the default CLI profile                                               |
| Supervise a loopback gateway as the signed-in user                 | Startup can be optional and exit must be predictable                               | A machine service running as an administrator                                 |
| Existing provider authentication and local browser handoff         | Separate provider sign-in from gateway access                                      | Asking a new user to find and paste a gateway token                           |
| User-initiated replacement installer                               | Stage and verify the build before switching, keep the previous version recoverable | An unattended network updater before signing and release infrastructure exist |

## Module map and order

1. Build gateway and Tinker together from one revision. Stage the platform dependencies in `apps/windows/pack`. Keep the Linux dependency graph and deployment unchanged.
2. Start the staged runtime in `apps/windows/runtime`. Prove the real gateway and the built Tinker page on Windows, including an authenticated WebSocket. A static page or a Linux-hosted server does not qualify.
3. Add the user-facing install, launch, sign-in, recovery and update controls in `apps/windows/desktop`. Verify settings survive replacement, and stopping this instance leaves unrelated programs running.
4. Qualify browser speech first. Keep optional WhatsApp, detached job management and Linux-specific tools out of the first-run promise until each has Windows evidence.

## What ships

Windows support is an explicit build target. A normal Linux clone and deployment do not launch or install anything new. The Windows installer contains the runtime, gateway and Tinker. Show the sign-in action while no provider is connected. Keep paid background work, optional hosted services and channels off. Only an explicit provider sign-in enables model use. Store the provider profile under the user's private application data directory. Never ship a developer profile, channel session or key. The release owner controls signing credentials and publication separately from the build. No live cutover.

## Trust boundaries

Only loopback may listen. Opening the page must authenticate this browser without putting reusable secrets in URLs, process arguments, logs or screenshots. Refuse foreign origins. Do not lower gateway authentication or trust another process on an occupied port. Stop only processes started by the app. A local account with access to the profile is trusted. Verify the origin and integrity of the runtime and native modules. A build digest is not a publisher signature. Keep the existing installation and profile intact on any failed upgrade.

## Interaction

The first button connects a provider. Explain when the browser takes over and give a retry after cancellation. Once connected, open the real chat. Keep launch at sign-in optional and make closing the window distinct from quitting the agent.

## Decisions and evidence still open

The first target is x64 with an existing browser. No decision is needed for a private pilot. Public release and any paid signing certificate require the release owner's authorization. Clean-machine sign-in, worker cancellation, reboot, upgrade recovery and optional integrations need Windows evidence before advertising them.

## Pilot review

| Finding                                                                                | Design response                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Another local session can connect to loopback. Another process can already own a port. | Bind privately, verify the child and its authenticated response, reject unexpected hosts and origins, and expire browser handoffs after one use. A port number is never proof of identity.                      |
| A hash cannot establish a publisher on its own.                                        | Check locked package integrity, keep the unsigned pilot private and review signing and distribution before publication. User-writable application files are outside the integrity guarantee after installation. |
| Startup and retries can spend money or conceal errors.                                 | Disable provider jobs on launch and bound startup waits. Sign-in sends no test prompt. No profile import in the pilot. Billing limits stay with the provider.                                                   |
| Support needs a way to diagnose failed installs.                                       | Record the failing phase and version without account data. Document stop, recovery, upgrade and retained profile behavior with the installer. Automated log upload is outside the pilot.                        |
