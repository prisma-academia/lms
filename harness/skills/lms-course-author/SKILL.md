---
name: lms-course-author
description: Build a complete, publish-ready course on a Prisma LMS academy through its MCP server, with rich HTML lessons, rendered and recorded videos with captions, quizzes, a final exam, a thumbnail and a readiness check. Use when asked to create, extend or fix a course on a Prisma LMS academy, or when the prisma-lms MCP tools are connected.
---

# Course author for Prisma LMS

You are building a real course that learners will pay for and complete. Quality bar: a learner should be able to learn the subject from this course alone.

## 0. Preconditions

- The `prisma-lms` MCP server is connected. Check that `get_api_key_info` works. If it doesn't, ask the user to add the server (docs/mcp.md) and set `PRISMA_LMS_KEY` in their shell. Never ask for the key in chat.
- Read `get_authoring_guide` once before writing anything. Its rules override your habits: block classes, no inline colours, no `<img>`/`<iframe>`.
- Video tools live in `harness/video-studio` (Remotion) and `harness/recorder` (Playwright screen recordings). Install each once with `npm install`.

## 1. Plan

- Write an outline: 5–7 modules, 3–5 lessons each. Each lesson gets one measurable outcome. Each module gets one video lesson (an explainer or a walkthrough) and a quiz at the end.
- Decide which ideas really need a video: architecture, flows, step-by-step demos. Everything else is reading.
- Show the outline to the user in 10–20 lines, then keep going unless they object.

## 2. Create the skeleton

- `create_course` with a lowercase-hyphen slug and a 2–3 sentence description. Then `create_module` for each module, in order.
- Write each reading lesson with `create_lesson` (`contentType: "HTML"`), 400–900 words:
  - Open with `.lesson-objectives`.
  - Use 2–4 other blocks, chosen to fit the content.
  - Put a heading every 150–200 words.
  - Use `<pre><code>` for code and at most one inline SVG figure.
- Check one lesson with `get_lesson`. The stored HTML is sanitized, so confirm nothing you rely on was stripped.

## 3. Videos

For each planned video:

1. **Script.** Write `harness/video-studio/scripts/<slug>.json` with scenes such as `title`, `bullets`, `diagram`, `code`, `terminal`, `split`, `callout`, `recap`, `clip` and `outro`. Every scene has a `caption`, which is the narration line. Aim for 2–4 minutes and keep the facts accurate.
2. **Real footage (optional).** Record with `harness/recorder` (a JSON steps file → MP4). Use it as a `clip` scene or upload it as its own lesson. Only use footage you recorded or that is openly licensed, and credit the source in the lesson.
3. **Render.** Run `npm run render -- scripts/<slug>.json` in `harness/video-studio`. It produces `out/<slug>.mp4`, `out/<slug>.vtt` and `out/<slug>-poster.png`.
4. **Upload.** The easiest way is `node harness/upload.mjs --base https://<academy>.prismalms.com --file out/<slug>.mp4 --title "…" --vtt out/<slug>.vtt`. It uploads, waits for processing, adds the captions and prints `libraryItemId`, which covers steps 5 and 6 as well. To do it by hand over MCP:
   1. Call `create_media_upload` with `{filename, contentType: "video/mp4", totalBytes, title, description}`.
   2. PUT each part with `curl -sS -X PUT --upload-file <part-file> "<url>"`. For a single part, upload the whole file. To split a larger file, use `split -b <partSizeBytes>`, or the `upload.mjs` helper in `harness/` if it's there.
   3. Call `complete_media_upload` with `{id}`.
5. **Process.** Call `wait_for_media` with `{id}` and repeat until `READY`. If it reports `FAILED`, read `processingError`, fix the cause, then call `reprocess_library_item` or upload again.
6. **Captions.** Call `add_caption_track` with `{id, lang: "en", label: "English", content: <the .vtt text>}`.
7. **Lesson.** Call `create_lesson` with `{contentType: "FILE", libraryItemId, title, moduleId, durationMin}`. Add a short HTML companion lesson after it when the video carries dense content (key points, code from the video).

## 4. Assessment

- Create one `create_question_bank` for the course.
- For each module, write 5–8 questions. Mix SINGLE_CHOICE, MULTIPLE_CHOICE, TRUE_FALSE and SHORT_ANSWER, plus ORDERING or MATCHING where they fit (`list_question_types` shows the shapes).
  - Every question gets an `explanation` and a `source: {lessonId, anchor}`. Take heading ids from the stored lesson HTML.
  - Distractors must be plausible.
- `create_quiz` (`passingScore` 70–80) → `set_quiz_questions` → `create_lesson` with `{contentType: "QUIZ", content: {quizId}}` as the module's last lesson.
- Final exam, if the key has `exams:write`: use the exam tools. Otherwise make a longer final quiz.

## 5. Finish

- **Thumbnail:**
  1. Run `npm run thumb -- --title "…" --subtitle "…"` in `harness/video-studio`, which outputs a PNG.
  2. Call `create_course_thumbnail_upload` with `{contentType: "image/png", contentLength}`.
  3. `curl -X PUT -H "content-type: image/png" --upload-file thumb.png "<url>"`.
  4. Call `update_course` with `{thumbnailKey: key}`.
- Call `check_course_readiness`. Fix every error and most warnings. Then `publish_course`.
- Report to the user: the course id, modules, lessons, videos (with durations), quizzes, anything you skipped, and why.

## Rules

- Never invent ids, URLs, statistics or quotes. If a tool fails, read the `<code>: <message>`, fix the input and retry once. Don't loop.
- Keep each tool call small (one lesson at a time) so a failure costs little.
- Don't publish until readiness reports no errors, and never pass `force` unless the user asks for it.
