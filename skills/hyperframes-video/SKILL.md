---
name: hyperframes-video
description: Turn an HTML page with GSAP or CSS animation into an MP4 video with HyperFrames (HeyGen, Apache-2.0), rendered locally only. Use for explainers, title cards, product or code demos, captions over a clip, animated charts, and any "make a video from this" or "HTML to MP4" ask. Render on a machine with spare CPU, never on a small board. No HeyGen cloud, sharing, Studio Pro or connector.
---

# HTML to MP4 with HyperFrames — TinkerClaw

> One of dozens of skills and plugins in **[TinkerClaw](https://github.com/globalcaos/tinkerclaw)**, a self-improving OpenClaw fork that has been running 24/7 for months.

You built the animation in a browser. Now someone wants a video file.

A screen recording drops frames. A video editor wants you to start again.

You can keep the page and still get a clean MP4.

With this skill your agent writes the animation as a small web page and renders it to MP4 on your own machine with HyperFrames, the open-source renderer. Headless Chrome captures every frame, FFmpeg puts them together, and the same page always gives the same video. Title cards, code demos, animated charts and captions all work. Nothing is sent to a cloud service, and telemetry stays off.

**Part of [TinkerClaw](https://github.com/globalcaos/tinkerclaw)**, the fork where this and dozens of other skills live.

👉 **https://github.com/globalcaos/tinkerclaw**

_Clone it. Fork it. Break it. Make it yours._

## How it works

You write a small HTML page that holds the animation. HyperFrames opens it in headless Chrome, takes every
frame and builds the MP4 with FFmpeg. The same input always gives the same video.

## Rules

0. **A film for a person's own channel starts with their review, never with a render.** Explainers made end
   to end with a synthetic narrator, drawn terminals and one shared template read as machine-made. Order
   for every channel film: (1) a one-page story the person marks (opening, the real proof, the end); (2) the
   real demo recorded in a clean project, silent, for their check; (3) their own voice over it; (4) a rough
   cut they mark; (5) they press publish. No synthetic narrator, no drawn result standing in for a real one,
   no shared template across films, and a limit sits next to the claim it limits. This rule does not cover a
   title card or an insert of 15 s or less inside a film they have approved.
1. Render on a machine with real CPU and memory (a desktop or a workstation over `ssh`). Chrome and FFmpeg at
   1080p are heavy work; a Raspberry Pi class board will stall.
2. Local renders only. Do not use `cloud`, `share`, `publish`, `auth login`, `lambda`, `cloudrun`, `templates`
   (Pro), the HeyGen connector, or `media-use` / `auto` steps that call HeyGen. They cost money or send files
   to HeyGen.
3. Telemetry off. The wrapper sets `HYPERFRAMES_NO_TELEMETRY=1` and `DO_NOT_TRACK=1`, and
   `~/.hyperframes/config.json` has `"telemetryEnabled": false`. Keep it that way.
4. Do not run `hyperframes init` or `skills update`. They install agent skills on the render machine. Write
   the HTML by hand (see below).

## Install (user install, no sudo)

- CLI: `npm install hyperframes gsap` into a folder such as `~/opt/hyperframes` (tested with 0.10.52 and GSAP 3).
- Wrapper `~/.local/bin/hyperframes`: set the Node version (22 works), turn telemetry off and point to the
  system Chrome (for example `/usr/bin/google-chrome`). If your home folder is group-writable, the CLI refuses
  its own browser cache, and without the Chrome path the render fails with "Chrome not found".
- FFmpeg in the PATH (8.0 tested). Run `hyperframes doctor` and make sure every required check passes.
- A 12 s title card at 1920x1080 rendered in about 12.5 s on a recent desktop CPU.

## How to make a video

1. Make a project folder: `~/hyperframes-projects/<name>/`. Copy `gsap.min.js` into it from
   `~/opt/hyperframes/node_modules/gsap/dist/` so the render does not need the internet.
2. Write `index.html`. The root element has `data-composition-id`, `data-start="0"`, `data-duration`
   (seconds), `data-width` and `data-height`. Each timed element has the class `clip` and `data-start`,
   `data-duration` and `data-track-index`. Make one paused GSAP timeline and register it as
   `window.__timelines["<composition-id>"]`. Keep one working project as your template and copy it.
3. Check it: `cd ~/hyperframes-projects/<name> && hyperframes lint .`. Fix every error. A tween that runs past
   `data-duration` is a real defect.
4. Render it:

   ```
   cd ~/hyperframes-projects/<name> && hyperframes render . -o renders/<name>.mp4 --fps 30 --quality standard
   ```

   Use `--quality draft` for fast drafts and `delivery` for the final file. Run a render longer than about
   2 minutes as a background job, not in a foreground wait.

5. Check it before you say it is done:
   `ffprobe -v error -show_entries format=duration,size:stream=width,height,r_frame_rate -of default=nw=1 <file>`.
   Take one frame with `ffmpeg -ss <t> -i <file> -frames:v 1 frame.png` and look at it.

## Good to know

- Captions, audio, video clips and Lottie also work (`<audio>` / `<video>` with `data-start` and
  `data-volume`). The local voice and music steps (Kokoro, MusicGen, whisper) need their own install.
- `hyperframes snapshot` takes PNG frames of a page. Use it for a quick look before a full render.
- The render log line "BeginFrame did not run" is only a speed note. The video is still correct.
- When you hand the file over, give its sha256 so the receiver can tell it is the same file.
