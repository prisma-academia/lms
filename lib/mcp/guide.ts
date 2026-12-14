import { z } from "zod";
import { lessonBlockGuide } from "@/lib/content/lesson-blocks";
import { CourseImportBody } from "@/lib/api/v1/content";

/**
 * What an AI agent needs to know to author a good course over MCP. Served as
 * the server's `instructions`, as the `lms://guide/authoring` resource and as
 * the `get_authoring_guide` tool (some clients ignore resources).
 */

export const SERVER_INSTRUCTIONS = `This MCP server manages ONE academy on Prisma LMS (the academy that owns the API key).
Tools map 1:1 to the Developer API (/api/v1). Tools you can see are limited by the key's scopes.

To build a course:
1. Call get_authoring_guide once and follow it (lesson HTML blocks, quality bar, video workflow).
2. create_course (DRAFT) → create_module for each module → create_lesson for each lesson.
   Or push everything at once with import_course_content.
3. Videos: render/record the MP4 locally, then create_media_upload → PUT the file to the returned URL(s) with curl →
   complete_media_upload → wait_for_media until READY → add_caption_track (WebVTT) → create_lesson with
   contentType "FILE" and libraryItemId. For a public file URL use import_media_from_url instead of uploading.
4. Quizzes: create_question_bank → create_question (see list_question_types) → create_quiz → set_quiz_questions →
   create_lesson with contentType "QUIZ" and content {quizId}.
5. create_course_thumbnail_upload → PUT the image → update_course {thumbnailKey}.
6. check_course_readiness, fix every error, then publish_course.

Reporting (analytics:read): get_analytics_overview, list_course_analytics / get_course_analytics,
list_learner_analytics / get_learner_analytics. Period figures cover from–to (default the last 30 days); progress
figures are current. Signing a learner in from another system: launch_learner_session (returns a one-time URL);
sign_out_learner ends their sessions.
Ids are opaque strings; never invent them. Errors come back as "<code>: <message>"; read and fix, don't retry blindly.`;

const HTML_RULES = `## Lesson HTML

A lesson is a designed page, not an essay. HTML is sanitized on save and themed by the academy's brand.

### Block classes (use only these; invented classes render as plain boxes)
${lessonBlockGuide()}

### Rules
- Open every teaching lesson with a .lesson-objectives block: 2–4 things the learner will be able to DO.
- Besides objectives, use two to four other blocks per lesson; most of the page is ordinary prose.
- Choose the form from the content: procedure → .lesson-steps; options/roles → .lesson-cards; same attributes across
  things → .lesson-compare; a relationship easier seen than read → .lesson-figure with an inline SVG diagram.
- Headings (h2/h3) roughly every 150–200 words. Optionally open with a .lesson-lead paragraph.
- Code: <pre><code class="language-ts">…</code></pre> (escape < > &). Inline code: <code>.
- Never use <script>, <iframe>, <form>, <img>, event handlers or inline colours/fonts. Videos are separate lessons.
- Diagrams: inline <svg viewBox="…" role="img" aria-label="…"> with rect/circle/ellipse/line/path/polygon/polyline/text only,
  stroke/fill "currentColor" or "none", font-size 12–16. At most one per lesson.
- Numbers in .lesson-chart / .lesson-stats must be true. Never invent statistics.
- Each lesson should actually teach: typically 400–900 words for a reading lesson.`;

const VIDEO_RULES = `## Video lessons

- Learners stream videos as HLS (720p/480p/360p) and a lesson completes only after ~90% real watch time.
- Upload flow: create_media_upload {filename, contentType:"video/mp4", totalBytes} → for each part n,
  \`curl -sS -X PUT --upload-file <chunk-or-file> "<parts[n].url>"\` → complete_media_upload {title, description}.
  Files up to one part (16 MB+) are a single PUT of the whole file. Split bigger files into partSizeBytes chunks.
- Processing takes ~0.5–2× the video length. Call wait_for_media (repeat until READY); FAILED → read processingError.
- Add captions with add_caption_track {lang:"en", label:"English", content:<WebVTT text>}. Always add captions.
- Create the lesson: create_lesson {contentType:"FILE", libraryItemId, title, durationMin, moduleId}.
- Put a short HTML companion lesson (key points, transcript highlights, links) next to each video where it helps.
- YouTube/Vimeo: contentType "VIDEO_URL" with content {url}. Never download YouTube videos.
- Only use footage you made or that is openly licensed; credit the source in the lesson text.`;

const ASSESSMENT_RULES = `## Assessment

- End most modules with a QUIZ lesson (4–8 questions). Quizzes grade instantly and gate the next lesson,
  so exam-only types (FILE_UPLOAD, AUDIO_RESPONSE, CODE) cannot go in a quiz.
- list_question_types gives the options/answer JSON for every type. Choice answers are zero-based indices.
- Set \`source\` {lessonId, anchor?} on each question to the lesson (and heading id) that teaches it: learners who
  get it wrong are linked back there. Heading ids are in the stored lesson HTML (get_lesson).
- Give every question an explanation; distractors must be plausible.
- passingScore on a quiz is a percent (null = 100%). 70–80 is typical.`;

export function authoringGuide(): string {
  return [`# Authoring guide — Prisma LMS`, SERVER_INSTRUCTIONS, HTML_RULES, VIDEO_RULES, ASSESSMENT_RULES].join("\n\n");
}

export function courseImportJsonSchema(): unknown {
  const out = z.toJSONSchema(CourseImportBody, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete out.$schema;
  return out;
}

export function buildCoursePrompt(args: { topic: string; audience?: string; modules?: string }): string {
  return `Build a complete, publish-ready course on this academy about: ${args.topic}.
Audience: ${args.audience || "motivated beginners"}. Target modules: ${args.modules || "5–7"}.

Work in this order and do not stop until check_course_readiness reports ready:
1. Read get_authoring_guide.
2. Plan the outline (modules → lessons, each with a clear outcome). Show it briefly, then build.
3. create_course, then modules and rich HTML lessons following the guide.
4. For each module, produce at least one video (render or record it with your local tools), upload it,
   wait until READY, add WebVTT captions, and add it as a FILE lesson.
5. A quiz per module; questions linked to their source lessons.
6. Thumbnail, readiness check, publish. Report the course id and what you built.`;
}
