---
name: reverse-engineer
version: 1.0.1
description: "Work out how a shipped program works when there is no source to read: an Electron or JavaScript app, a minified web bundle, an Android APK, a .NET assembly, a Go or Rust binary, a ZIP or installer, a firmware image, a native executable. Calls the official REA command line (npm package rea-agents, pinned) and reports what the artifact shows, with the evidence and the unknowns. Use when the owner asks how an app or one of its features works under the hood, what a binary or package contains, which API an app or a site talks to, or what changed between two versions of a shipped artifact. Not for a normal source repository: read the source."
metadata:
  openclaw:
    emoji: "🔬"
    os: ["linux", "darwin"]
    requires:
      bins: [bash, node, npx]
      capabilities: ["network", "file_write"]
    permissions:
      network: "The first call downloads the pinned rea-agents package from the npm registry (about 190 MB unpacked). REA documents its analysis as local; this skill has not audited that. scripts/install-engines.sh, only when you run it, downloads a JDK (api.adoptium.net and GitHub), a JADX bridge and Ghidra (GitHub releases)."
      file_write: "The npm cache, the output files you name, and ~/.local/opt/rea if you run scripts/install-engines.sh."
      shell: "scripts/rea.sh runs the pinned package with npm install scripts off. It refuses commands that launch, attach to or serve something unless REA_ALLOW_LIVE=1 is set, and always refuses commands that edit agent configuration."
---

# Reverse Engineer

> One of dozens of skills and plugins in **[TinkerClaw](https://github.com/globalcaos/tinkerclaw)** — a self-improving OpenClaw fork that's been running 24/7 for months.

The app does exactly what you want. The source does not exist for you.

You can poke at it for a weekend, or believe a forum answer from 2019.

Or hand the file to your agent and ask. An installer, a phone app, a minified web page, a firmware image, a lone executable: it opens the thing without running it, finds the part you asked about, and comes back with what is really in there, the evidence for each point, and an honest list of what it could not see. It knows which of some 180 analysis commands to reach for first, how to keep a 300 MB result out of your chat, and how long to wait before worrying.

It reads and does not run. Anything that would start a program, attach to one or drive your phone is refused until you say yes to that exact action.

**Part of [TinkerClaw](https://github.com/globalcaos/tinkerclaw)** — real-time token tracking, self-improving crons, persistent cognitive memory. This is one piece of that stack; the repo has dozens more.

👉 **https://github.com/globalcaos/tinkerclaw**

_Clone it. Fork it. Break it. Make it yours._

## What is in the package

The analysis is done by **[REA: Reverse Engineer Anything](https://github.com/morluto/rea)** by morluto (MIT). This skill calls REA and copies none of it. REA holds the tools: parsers, decompiler bridges, about 180 commands. This skill holds what an agent needs around them: when to reach for REA, which command to run first, how to keep the output small, how long it takes, and how to report what was found.

The numbers and the "tested" marks come from a trial of `rea-agents` 6.10.1 on 2026-11-27, on a Raspberry Pi 5 (Debian 13, Node 22) with no analysis engine installed; the two rows that name JADX and Ghidra were tested a day later with them. Everything else comes from REA's own help text.

The version is pinned in `scripts/rea.sh`. When you move the pin, run the tested rows again and read `--help` for new commands.

## Rules

1. **Analyse software the owner owns, licenses or is authorised to examine.** Do not use this to get past DRM, licence checks, anti-cheat or a sign-in.
2. **Read the program; do not run it.** The default commands parse files as inert bytes. A command that launches a program, attaches to a process, drives a phone or a browser, or serves a port changes real state. The wrapper refuses those. Ask the owner for that exact action first, then run it once with `REA_ALLOW_LIVE=1`.
3. **Official package only.** `rea-agents` on npm, repository `morluto/rea`. Do not install a copy with a similar name; a reverse-engineering tool is a good disguise for a trojan.
4. **Never run `rea setup`, `rea update` or `rea mcp`.** They edit agent configuration, and the wrapper refuses them. `rea doctor` answers `healthy: false` when REA is not registered with an agent or an engine is missing. That is the expected state for this skill, so do not "repair" it.
5. **Absolute paths, and scratch outside the target.** The wrapper runs REA from a temporary directory, so a relative path will not resolve. Write evidence files to a scratch folder, never into the program you are examining.

## Run it

```bash
bash {baseDir}/scripts/rea.sh <command> [options]
```

Options go after the command name; the wrapper checks the command first and refuses a line where it cannot. The first call downloads the package (35 s in the trial). Later calls start in 3 to 7 s.

## Pick the first command

Choose by what the owner handed you.

### When the program is inside a VMware VM

Run the read-only preflight on the machine that stores the VM. Pass the top-level VMDK, not a split extent. On a remote host, stream the script with one SSH call.

```bash
ssh <host> 'bash -s -- "/absolute/path/Guest.vmx" "/absolute/path/Guest.vmdk"' \
  < "{baseDir}/scripts/vmware-preflight.sh"
```

The check reports host architecture, available tools, whether the VMX contains encryption fields and whether QEMU can read the disk metadata. A `KDMV` signature identifies a VMDK format. VMX encryption fields describe the configuration. Neither alone establishes the state of the guest disk. A successful metadata read still needs a filesystem read to establish access to the application. When inspection fails, report the exact probe and check for an existing authorized export on the same host. An installer bootstrap or user-mode x86 support does not establish that the guest can boot. Keep raw VM metadata and unrelated credential searches out of tool output.

| Target                                                        | First command                                                                                      | Engine                                                | Tested |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ------ |
| Electron app, `.asar`, extracted JS tree, minified web bundle | `analyze-javascript-application <path>`                                                            | none                                                  | yes    |
| ZIP, APK, IPA, installer: what is inside                      | `inspect-artifact <path>`                                                                          | none                                                  | yes    |
| Go binary: compiler, modules, build settings                  | `inspect-go-binary <path>`                                                                         | none                                                  | yes    |
| ELF, PE or Mach-O: protections                                | `inspect-binary-hardening <path>`                                                                  | none                                                  | yes    |
| ELF, PE or Mach-O: layout, imports, dependencies              | `inspect-binary-layout`, `inspect-pe-imports`, `inspect-elf-dependencies`                          | see `doctor`                                          | no     |
| Android APK: manifest and declarations                        | `inspect-android-package <path>`                                                                   | see `doctor`                                          | no     |
| Android APK: classes and decompiled methods                   | `search-android-classes`, `inspect-android-class`, `inspect-android-method`                        | JADX + full JDK                                       | yes    |
| .NET assembly                                                 | `inspect-managed-artifact`, `inspect-managed-members`                                              | none (listed as available in the trial)               | no     |
| Recorded web traffic (HAR, mitmproxy, SAZ)                    | `inspect-web-network-capture <file>`                                                               | see `doctor`                                          | no     |
| Rust binary, WASM, packet capture, firmware                   | `inspect-rust-binary`, `inspect-wasm-artifact`, `inspect-pcap-capture`, `inspect-firmware-regions` | see `doctor`                                          | no     |
| SQLite file                                                   | `inspect-sqlite-database <path>`                                                                   | Node 24.15 or newer (refused on Node 22 in the trial) | yes    |
| Native code as readable pseudocode                            | `decompile <path> <function> --provider ghidra`, `function`, `search`, `trace`                     | Ghidra 12.2 + JDK 25                                  | yes    |
| Two versions of the same artifact                             | `compare-artifacts`, `compare-application-versions`                                                | none (they read saved evidence)                       | no     |

"See `doctor`" means the trial did not settle which outside tool the command needs; `rea.sh doctor` and the command's own error name it.

For anything else, ask REA. It carries its own current instructions, so this file does not repeat them:

```bash
rea.sh --help                                   # every command, one line each
rea.sh <command> --help                         # options of one command
rea.sh guidance --query "electron asar"         # search REA's workflow guides
rea.sh guidance --action read --locator <id>    # read the guide a search returned
rea.sh capabilities                             # what each operation does to the machine
```

## Keep the output small

A complete result can be very large. REA's own example is 334 MB of evidence for one desktop app.

- Add `--token-limit 500` to any command to cap what comes back. `--token-offset` pages through the rest.
- Add `--filter-output normalized_result` to drop the envelope and keep the findings.
- For a JavaScript app, ask for the summary and save the full evidence to a file:

  ```bash
  rea.sh analyze-javascript-application /abs/app --detail summary \
    --evidence_output /abs/scratch/evidence.json --json > /abs/scratch/summary.json
  ```

  `--evidence_output` never overwrites, so remove an old file first. Read more of the saved evidence later with `inspect-analysis-view`, one page or one module at a time.

## How long it takes

Measured on a Raspberry Pi 5 under normal load:

| Job                                                        | Time                         |
| ---------------------------------------------------------- | ---------------------------- |
| `inspect-go-binary` on a 32 MB binary                      | 2.6 s                        |
| `inspect-artifact` on a small ZIP                          | 6.6 s                        |
| `doctor`, `providers`, `guidance`                          | 4 to 7 s                     |
| `analyze-javascript-application`, one 1.9 MB minified file | about 2 to 2.5 minutes       |
| The same command on a 13-file web app                      | not finished after 5 minutes |

- **Do not wrap a JavaScript analysis in an outer timeout shorter than REA's own.** REA gives each source file 300 s by default (`--analysis-timeout-ms`). When its own limit fires, it returns the partial evidence it has. When an outer `timeout` kills it, everything is lost.
- **Select files.** `--source-path assets/main.js` analyses that one file first (exact path, relative to the app root, no globs). Analyse the entry bundle first; add files only when the question needs them.
- **Treat a whole-app analysis as a long job.** Run it in the background or on a machine with more CPU, and read the saved evidence when it ends.

## Read a result

Every result is an evidence record. The fields that matter:

- `evidence_id`: quote it next to each claim you make from this record.
- `normalized_result`: the findings.
- `confidence` and `authority`: how the fact was obtained (`observed`, `derived`; `shipped-artifact`).
- `limitations`, `unknowns`, `coverage`: what the analysis did not or could not see.

Three rules when you read one:

1. A missing match in partial coverage is not proof of absence. Check `coverage` before you say "it is not there".
2. A static relationship (an import, an endpoint string, a handler) does not prove the code runs. Say "the bundle contains", not "the app does".
3. An error result carries `code`, `remediation` and often `partial_observation`. Read them before you retry, and do not repeat an unchanged call.

## Report to the owner

Give three parts, in this order:

1. **Observed.** What the artifact shows, each point with its evidence id or file path.
2. **Inferred.** What you conclude from it, marked as a conclusion.
3. **Unknown.** What stays open, and what would settle it (an engine, a second file, a live observation the owner would have to approve).

If the owner wants the feature rebuilt in their own project, build from the observed behaviour and do not copy the program's code or assets.

## Engines

Only two rows of the table need them: decompiled Android classes (JADX) and native code as pseudocode (Ghidra). On Linux one call sets up both, and is safe to re-run: `bash {baseDir}/scripts/install-engines.sh` (or name parts: `jdk`, `jadx`, `ghidra`). It needs `curl`, `python3` and `unzip`, and on an ARM machine `make` and a C++ compiler. On macOS install them yourself and set `JAVA_HOME`, `REA_JADX_MCP_JAR` and `GHIDRA_INSTALL_DIR`; that path is untested here.

Everything lands in user space under `~/.local/opt/rea/` (no sudo, about 1.3 GB; `REA_ENGINES` moves it), and `scripts/rea.sh` finds it by itself. Each download is checked against the SHA-256 its publisher gives. To remove it all, delete that folder.

- `jdk25/`: Eclipse Temurin JDK 25 (Adoptium). Ghidra 12.2 refuses anything older; JADX runs on it too. A plain JRE fails: REA needs `jdk.compiler`.
- `jadx-headless-mcp-0.7.1-all.jar`: the JADX bridge at the version REA pins. On a 7.5 MB open-source APK, a class search took 25 s and one method 21 to 29 s. JADX takes a heap of up to 4,056 MiB, so on a small machine run one APK job at a time.
- `ghidra_12.2_PUBLIC/`: Ghidra from the NSA GitHub release. Ghidra ships its native decompiler only for x86_64, so on an ARM machine the script compiles it once. By hand it is:

  ```bash
  cd ghidra_12.2_PUBLIC/Ghidra/Features/Decompiler/src/decompile/cpp
  mkdir -p ghi_opt sla_opt com_opt
  make -j3 ARCH_TYPE= ADDITIONAL_FLAGS="-I<zlib>/include" LNK="-L<zlib>/lib/aarch64-linux-gnu -lz" ghidra_opt sleigh_opt
  mkdir -p ../../../os/linux_arm_64 && cp ghidra_opt ../../../os/linux_arm_64/decompile && cp sleigh_opt ../../../os/linux_arm_64/sleigh
  ```

  `ARCH_TYPE=` removes the x86 `-m32` flag the Makefile picks for unknown CPUs. Without sudo, get `zlib.h` from `apt-get download zlib1g-dev` and `dpkg-deb -x` it into a scratch folder; that folder is `<zlib>`. Overriding `LNK` drops the Makefile's own `-lz`, so put it back. The build took about 5 minutes on a Raspberry Pi 5. Decompiling one function of a small ELF then took 61 s, most of it Ghidra's analysis.

`rea.sh doctor` names anything that is missing. REA can also use Hopper, IDA and other engines you already own; this skill does not install those.

## Failures overcome

- 2026-12-16: a VMware guest inspection repeated architecture and hypervisor checks, tried a split extent through NBD, and treated its format signature as proof of encryption. Start with the one-call preflight against the top-level disk, then report whether the requested files were actually extracted.

- 2026-11-27: a whole-app JavaScript analysis was wrapped in `timeout 300` and produced an empty file. REA was still inside its own per-file limit on the third bundle. The rerun with `--source-path`, `--detail summary` and `--evidence_output` returned partial evidence and a named remedy. This is why the timeout rule above exists.
- 2026-11-27: `rea doctor` reported `healthy: false` and suggested `rea setup` on a machine where every static command worked. Its checks cover agent registration and engines, which this skill does not use.

## Changelog

- 1.0.1 — The same files as 1.0.0, submitted again because the registry scan did not finish.
- 1.0.0 — First release.
