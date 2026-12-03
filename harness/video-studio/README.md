# LMS video studio

A standalone [Remotion](https://www.remotion.dev) project that turns a JSON **lesson script** into a
teaching video for the LMS. It is built for agent harnesses (Claude Code, Codex): an agent writes or
edits `scripts/<slug>.json`, runs one command, and gets

| Output | What it is |
| --- | --- |
| `out/<slug>.mp4` | 1920x1080, 30 fps, H.264 + AAC (a silent AAC track when there is no narration) |
| `out/<slug>.vtt` | WebVTT captions, generated from the same scene timings as the burned-in captions |
| `out/<slug>-poster.png` | Poster still (frame at `posterSec`, captions off) |
| `out/<slug>.props.json` | The exact props that were rendered (after narration fitting), for debugging |

It is its own npm project with its own `node_modules`. It is not part of the Next.js app.

```
harness/
  video-studio/
    cli/            render.ts, thumb.ts, validate.ts, probe.ts, contact-sheet.ts, lib.ts
    scripts/        <slug>.json lesson scripts + tts-windows.ps1
    public/         audio/ (generated narration), clips/ (MP4s used by clip scenes)
    src/            Remotion compositions: Lesson, Thumbnail, scenes/, components/, schema.ts, timing.ts
    out/            render output (gitignored)
  recorder/
    record.ts       Playwright screen recorder -> MP4
    steps/          example steps files
```

## Commands

Run everything from `harness/video-studio/`.

```bash
npm install                                   # once
npm run validate                              # schema-check every script, print timing and caption pacing
npm run render -- scripts/<slug>.json         # mp4 + vtt + poster (+ props.json)
npm run render -- <slug> --skip-video --stills   # fast check: poster, vtt and one still per scene
npm run sheet -- out/checks/<slug>            # tile those stills into 2x2 contact sheets to review
npm run render:all                            # every scripts/*.json
npm run thumb -- --title "Building AI Agents with MCP" --subtitle "From first tool call to production" --tag "Course"
npm run studio                                # interactive preview at http://localhost:3123
npm run probe -- out/<slug>.mp4               # duration/size/codecs via Remotion's ffprobe
npm run tts -- -Script scripts/<slug>.json    # Windows narration WAVs (see below)
npm run record -- ../recorder/steps/mcp-homepage.json   # record real footage
```

Render flags: `--no-captions` (do not burn in; the .vtt is still written), `--no-cache` (skip the
webpack cache in `node_modules/.cache`, which can reach a few hundred MB), `--no-audio` (ignore
narration WAVs), `--skip-video`, `--stills`, `--concurrency=N`, `--crf=N` (default 20).

The first render downloads Chrome Headless Shell (about 130 MB) into `node_modules/.remotion`.
Fonts (Inter, JetBrains Mono) are fetched from Google Fonts at render time, so renders need network.

## Writing a lesson script

```json
{
  "title": "How the Model Context Protocol works",
  "subtitle": "Hosts, clients, servers and the messages between them",
  "course": "Building AI Agents with MCP",
  "posterSec": 2.5,
  "captions": true,
  "theme": { "accent": "#7C9CFF", "accent2": "#2EE6C5" },
  "scenes": [
    { "type": "title", "durationSec": 7, "kicker": "Module 2", "title": "...", "subtitle": "...",
      "caption": "The narration line for this scene." }
  ]
}
```

Every scene has `type`, `durationSec` and `caption`. The caption is the narration: it is burned in
(split into short cues and paced over the scene), written to the `.vtt`, and spoken by the TTS script.
The schema is `src/schema.ts` (zod); `npm run validate` prints readable errors.

| type | fields (besides durationSec, caption) |
| --- | --- |
| `title` | `title`, `kicker?`, `subtitle?`, `meta?: string[]` (chips) |
| `bullets` | `heading`, `kicker?`, `points: (string \| {text, sub?})[]` (1-8), `numbered?` |
| `diagram` | `heading?`, `kicker?`, `nodes`, `edges` (see below) |
| `code` | `code: string \| string[]`, `language?: ts\|tsx\|js\|json\|python\|bash\|text`, `filename?`, `heading?`, `kicker?`, `reveal?: lines\|type\|all`, `highlights?: [{from, to?, note?, atSec?}]` |
| `terminal` | `steps: [{cmd, output?: string \| string[], pauseSec?}]`, `title?`, `prompt?` (default `$`), `typingCps?`, `heading?`, `kicker?` |
| `quote` | `text`, `attribution?` |
| `callout` | `title`, `text?`, `points?`, `variant?: info\|tip\|warning\|note` |
| `split` | `heading`, `kicker?`, `text?`, `points?`, `diagram: {nodes, edges}`, `diagramSide?: left\|right` |
| `recap` | `items: string[]` (1-10), `heading?` |
| `clip` | `src`, `startSec?`, `playbackRate?`, `volume?` (0 = muted, default), `framed?` (default true), `windowTitle?`, `fit?`, `lowerThird?: {title, subtitle?}` |
| `outro` | `title`, `kicker?`, `subtitle?`, `next?` (up-next lesson) |

Diagrams: `nodes: [{id, label, sub?, x?, y?, w?, tone?}]` where `x`/`y` are the node centre in percent
of the diagram area (omit both for an automatic row); `edges: [{from, to, label?, bidirectional?,
dashed?, curve?, flow?, tone?}]`. Nodes appear in array order and each edge appears once both its ends
are on screen. `curve` (-1..1) bends an edge; give a request/response pair between the same two nodes
the same positive `curve` and they bow to opposite sides. `flow: true` sends a message dot along the
edge. `tone` is a theme colour name (`accent`, `accent2`, `accent3`, `success`, `warning`, `danger`,
`muted`) or any CSS colour.

Guidelines that keep the output readable:

- Pace narration at about 2.3 words per second; `validate` flags scenes above 2.9.
- Headings: one line, about 40 characters. Bullet points: under about 60 characters.
- Code: keep lines under about 60 characters so notes fit beside the code; up to about 16 lines fit
  without scrolling. Longer files scroll automatically to follow the reveal and each highlight.
- Terminal: the font shrinks (down to 20 px) to fit the longest line; keep outputs short.
- Clips: the scene length should not exceed the footage (`render` warns when it does).
- Check before encoding: `--skip-video --stills`, then `npm run sheet` and look at the sheets.

The theme (colours and font stacks) lives in `src/theme.ts`; any subset can be overridden per script
with `"theme"`.

## Narration (Windows)

```powershell
npm run tts -- -ListVoices
npm run tts -- -Script scripts/<slug>.json [-Voice "Microsoft Zira Desktop"] [-Rate 0]
npm run render -- scripts/<slug>.json
```

`scripts/tts-windows.ps1` uses Windows SAPI (System.Speech) to write one WAV per scene to
`public/audio/<slug>/scene-NN.wav`. When those files exist the render CLI attaches them, sets each
scene's `durationSec` to `max(durationSec, narration + 0.5s)` and paces the captions over the
narration. `-Mode single` writes one `public/audio/<slug>.wav` instead, padded to the scene lengths
(no auto-fit). Delete `public/audio/<slug>/` or pass `--no-audio` to render silently again. Any other
WAV source works the same way if you drop files with those names into that folder.

## Real footage: the recorder

`harness/recorder/record.ts` launches the locally installed Chrome (`--browser msedge` for Edge)
through `playwright-core`, runs scripted steps, records the 1920x1080 viewport with Playwright's
`recordVideo`, and converts the WebM to H.264 MP4 with the ffmpeg that ships with Remotion. The page
load before the first `goto` finishes is trimmed off.

```bash
npm run record -- ../recorder/steps/mcp-homepage.json
npm run record -- --url https://example.com --out public/clips/example.mp4 --seconds 12 [--headed]
```

Steps: `goto {url}`, `wait {ms? selector?}`, `click {selector}`, `type {selector, text, delayMs?}`,
`press {key}`, `hover {selector}`, `scroll {by? | to: "top"|"bottom"|selector, durationMs?}`.
Put the result in `public/clips/` and reference it from a `clip` scene (`"src": "clips/name.mp4"`), or
upload it directly. A `clip` `src` can also be any path on disk; the render CLI copies it into
`public/clips/_imported/`.

Playwright needs its own small ffmpeg build to record. If recording fails with "Executable doesn't
exist ... ffmpeg", run `npx playwright-core install ffmpeg` once.

## Thumbnails

`npm run thumb -- --title ... [--subtitle ...] [--tag ...] [--out out/x.png] [--theme theme.json]`
renders the 1280x720 `Thumbnail` composition to `out/thumb-<title-slug>.png`.

## Studio

`npm run studio` opens Remotion Studio. `Lesson` uses the explainer script as its default props, and
every valid `scripts/*.json` also gets its own `script-<slug>` composition. `Thumbnail` is there too.

## Render speed and machine load

Rendering is CPU-bound: each frame is a Chrome screenshot. On this machine a 2.5-minute lesson
(about 5,000 frames) takes 10-11 minutes at `--concurrency=3` while other builds are running. Each
browser tab needs a few hundred MB of RAM, so lower `--concurrency` if Chrome reports it ran out of
memory, and raise it on an idle machine. Iterate with `--skip-video --stills` and encode once.

## Type checking and the app build

`npm run typecheck` checks `src/`, `cli/` and `../recorder` with this package's own `tsconfig.json`.
The app's root `tsconfig.json` and ESLint config exclude `harness/`. If the app's Docker build
context should not carry it either, add `harness` to the root `.dockerignore`.

## Content note: MCP protocol versions

The example scripts follow the MCP specification revision 2026-07-28 and the current TypeScript SDK
(`@modelcontextprotocol/server`, `serveStdio`). That revision is stateless: every request carries
its protocol version and client capabilities in `_meta`, and there is no `initialize` handshake.
Revisions 2025-11-25 and earlier (still widely deployed) use `initialize`; the explainer covers both.
Re-check facts against modelcontextprotocol.io before publishing a new lesson.

## License

Remotion is free for individuals and for companies with up to 3 people. Larger companies need a
company license: see https://www.remotion.dev/license.
