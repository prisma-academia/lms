/**
 * Lesson-gating and scoring invariants.
 *
 * These functions decide whether a learner can progress and whether a
 * certificate gets issued, so a wrong answer here is either a learner locked
 * out of a course they paid for, or a credential handed to someone who didn't
 * earn it. Pure logic only — no database, so this runs in a second.
 *
 *   npm run verify:gating
 */
import { orderLessons, frontierIndex, isUnlocked, frontierLesson } from "../lib/courses/gating";
import { requiredDwellSeconds, mediaWatched } from "../lib/courses/content-gate";
import { scoreAttempt, gradeObjective, type ScorableQuestion } from "../lib/assessments/scoring";
import { rubricFraction, type EssayRubric, type EssayGrade } from "../lib/schemas/essay-grading";
import { parseVideoUrl } from "../lib/media/video-embed";
import { lessonRequiresWatch } from "../lib/media/media-gate";
import {
  attemptPasses,
  effectivePassMark,
  passingAttemptWhere,
  passMarkLabel,
} from "../lib/assessments/pass-mark";

let failed = 0;

function check(label: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  const ok = a === e;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `\n      got  ${a}\n      want ${e}`}`);
}

/* -------------------------------------------------------------------------- */
/* Ordering                                                                    */
/* -------------------------------------------------------------------------- */

// sortOrder is not unique, so the id tiebreak is what keeps the client and the
// server agreeing about which lesson is "N". Disagreement = a permanent lock.
check(
  "orderLessons breaks sortOrder ties by id",
  orderLessons([
    { id: "b", sortOrder: 0 },
    { id: "a", sortOrder: 0 },
    { id: "c", sortOrder: -1 },
  ]).map((l) => l.id),
  ["c", "a", "b"]
);

/* -------------------------------------------------------------------------- */
/* Unlock predicate                                                            */
/* -------------------------------------------------------------------------- */

const lessons = [{ id: "l1" }, { id: "l2" }, { id: "l3" }, { id: "l4" }, { id: "l5" }];

check("nothing completed: only the first lesson is unlocked", [
  isUnlocked(lessons, new Set(), "l1"),
  isUnlocked(lessons, new Set(), "l2"),
], [true, false]);

check(
  "completing in order advances the frontier by one",
  isUnlocked(lessons, new Set(["l1"]), "l2"),
  true
);

check("the frontier never skips ahead", isUnlocked(lessons, new Set(["l1"]), "l3"), false);

// The reason no backfill or migration of LessonProgress was needed: a learner
// who clicked around under the old ungated player keeps everything they
// finished, and legacy rows can only loosen the gate, never contradict it.
const legacy = new Set(["l1", "l3", "l5"]);
check(
  "legacy out-of-order progress unlocks up to the first gap, no further",
  [
    isUnlocked(lessons, legacy, "l2"),
    isUnlocked(lessons, legacy, "l3"),
    isUnlocked(lessons, legacy, "l4"),
  ],
  [true, true, false]
);

check("frontierIndex is the first incomplete lesson", frontierIndex(lessons, legacy), 1);

check(
  "a fully completed course reports the last lesson, not undefined",
  frontierLesson(lessons, new Set(["l1", "l2", "l3", "l4", "l5"]))?.id,
  "l5"
);

check("an unknown lesson id is never unlocked", isUnlocked(lessons, legacy, "nope"), false);

/* -------------------------------------------------------------------------- */
/* Dwell budget                                                                */
/* -------------------------------------------------------------------------- */

// Imported by BOTH the client hook and the route handler. If these drift, the
// button enables and then the request 409s.
check(
  "QUIZ needs no dwell — the 100% rule is its gate",
  requiredDwellSeconds({ contentType: "QUIZ", contentJson: { quizId: "q1" }, durationMin: null }),
  0
);

check(
  "a one-line lesson clamps to the 15s floor, not a punitive minute",
  requiredDwellSeconds({ contentType: "TEXT", contentJson: { body: "Hello there." }, durationMin: null }),
  15
);

check(
  "a long lesson scales with word count (~240wpm)",
  requiredDwellSeconds({
    contentType: "TEXT",
    contentJson: { body: "word ".repeat(400) },
    durationMin: null,
  }),
  100
);

check(
  "dwell clamps at 180s however long the lesson is",
  requiredDwellSeconds({
    contentType: "TEXT",
    contentJson: { body: "word ".repeat(50_000) },
    durationMin: null,
  }),
  180
);

check(
  "HTML is measured on its text, not its markup",
  requiredDwellSeconds({
    contentType: "HTML",
    contentJson: { html: `<p>${"word ".repeat(400)}</p>` },
    durationMin: null,
  }),
  100
);

check(
  "video dwell is a floor under the real media gate",
  requiredDwellSeconds({ contentType: "VIDEO_URL", contentJson: { url: "x" }, durationMin: 10 }),
  120
);

/* -------------------------------------------------------------------------- */
/* Media progress                                                              */
/* -------------------------------------------------------------------------- */

// mediaWatched now takes GENUINELY WATCHED seconds (merged ranges), not the
// playhead — see scripts/verify-watch-ranges.ts for how those are built.
check("90% genuinely watched counts as watched", mediaWatched(90, 100, false), true);
check("89% does not", mediaWatched(89, 100, false), false);
check("a server-derived completed flag wins (and legacy rows stay credited)", mediaWatched(0, 100, true), true);
check("unknown duration cannot satisfy the gate", mediaWatched(999, null, false), false);

const videoItem = (over: Record<string, unknown> = {}) => ({
  mediaKind: "VIDEO",
  contentType: "video/mp4",
  name: "clip.mp4",
  processingStatus: "NONE",
  hlsMasterKey: null,
  ...over,
});
check(
  "watch gate: FILE mp4 plays progressively, so it must be watched",
  lessonRequiresWatch({ contentType: "FILE", contentJson: {}, libraryItem: videoItem(), signal: true }),
  true
);
check(
  "watch gate: an .mkv still processing has nothing to watch yet → dwell only",
  lessonRequiresWatch({
    contentType: "FILE",
    contentJson: {},
    libraryItem: videoItem({ contentType: "video/x-matroska", name: "a.mkv", processingStatus: "PROCESSING" }),
    signal: true,
  }),
  false
);
check(
  "watch gate: the same .mkv once its HLS ladder is READY must be watched",
  lessonRequiresWatch({
    contentType: "FILE",
    contentJson: {},
    libraryItem: videoItem({ contentType: "video/x-matroska", name: "a.mkv", processingStatus: "READY", hlsMasterKey: "k" }),
    signal: true,
  }),
  true
);
check(
  "watch gate: a player that reported no signal drops the requirement (no stranded learner)",
  lessonRequiresWatch({ contentType: "FILE", contentJson: {}, libraryItem: videoItem(), signal: false }),
  false
);
check(
  "watch gate: PDFs and VIDEO_URL without a link never require watching",
  [
    lessonRequiresWatch({ contentType: "FILE", contentJson: {}, libraryItem: { mediaKind: "PDF", contentType: "application/pdf", name: "a.pdf", processingStatus: "NONE" }, signal: true }),
    lessonRequiresWatch({ contentType: "VIDEO_URL", contentJson: {}, libraryItem: null, signal: true }),
  ],
  [false, false]
);

/* -------------------------------------------------------------------------- */
/* Scoring                                                                     */
/* -------------------------------------------------------------------------- */

const mcq = (id: string, answer: number[]): ScorableQuestion & { effectivePoints: number } => ({
  id,
  type: "SINGLE_CHOICE",
  answerJson: answer,
  points: 1,
  effectivePoints: 1,
});

check(
  "all correct scores 100 and sets perfect",
  (() => {
    const r = scoreAttempt([mcq("a", [0]), mcq("b", [1])], { a: [0], b: [1] });
    return [r.scorePercent, r.perfect];
  })(),
  [100, true]
);

check(
  "one wrong answer is not perfect",
  (() => {
    const r = scoreAttempt([mcq("a", [0]), mcq("b", [1])], { a: [0], b: [0] });
    return [r.scorePercent, r.perfect];
  })(),
  [50, false]
);

check(
  "an unanswered question scores zero rather than throwing",
  scoreAttempt([mcq("a", [0])], {}).scorePercent,
  0
);

// THE ROUNDING GUARD. Without it, 0.997 rounds to 100 and unlocks the lesson.
const rubric: EssayRubric = {
  criteria: [
    { id: "c1", label: "Names the three phases", description: "", weight: 1 },
    { id: "c2", label: "Explains why it fails", description: "", weight: 1 },
  ],
  modelAnswer: null,
  minWords: null,
  maxWords: null,
};

const essayQ = (id: string, points: number): ScorableQuestion & { effectivePoints: number } => ({
  id,
  type: "ESSAY",
  answerJson: [],
  rubricJson: rubric,
  points,
  effectivePoints: points,
});

const nearPerfect: EssayGrade = {
  questionId: "e1",
  criteria: [
    { id: "c1", score01: 1, comment: "ok" },
    { id: "c2", score01: 0.99, comment: "nearly" },
  ],
  feedback: "Close.",
  flags: [],
};

check(
  "a 99.x% attempt is clamped to 99, never rounded up into a pass",
  (() => {
    const r = scoreAttempt(
      [mcq("a", [0]), mcq("b", [0]), mcq("c", [0]), mcq("d", [0]), essayQ("e1", 1)],
      { a: [0], b: [0], c: [0], d: [0], e1: "an answer" },
      { e1: nearPerfect }
    );
    return [r.scorePercent, r.perfect];
  })(),
  [99, false]
);

check(
  "a genuinely complete essay does reach 100",
  (() => {
    const r = scoreAttempt([essayQ("e1", 1)], { e1: "an answer" }, {
      e1: {
        ...nearPerfect,
        criteria: [
          { id: "c1", score01: 1, comment: "ok" },
          { id: "c2", score01: 1, comment: "ok" },
        ],
      },
    });
    return [r.scorePercent, r.perfect];
  })(),
  [100, true]
);

// Fail-closed: a grader that dies, skips a question, or returns junk must never
// be able to hand out a pass. Completion requires 100%.
check(
  "a missing essay grade scores zero, not full marks",
  scoreAttempt([essayQ("e1", 1)], { e1: "an answer" }, {}).scorePercent,
  0
);

check(
  "an essay with no rubric scores zero rather than passing by default",
  scoreAttempt(
    [{ id: "e1", type: "ESSAY", answerJson: [], rubricJson: null, points: 1, effectivePoints: 1 }],
    { e1: "an answer" }
  ).scorePercent,
  0
);

check(
  "gradeObjective returns null for ESSAY so callers can't silently treat it as wrong",
  gradeObjective({ id: "e", type: "ESSAY", answerJson: [], points: 1 }, "text"),
  null
);

/* -------------------------------------------------------------------------- */
/* Rubric folding                                                              */
/* -------------------------------------------------------------------------- */

check(
  "criteria the grader omitted score zero",
  rubricFraction(rubric, {
    questionId: "e1",
    criteria: [{ id: "c1", score01: 1, comment: "ok" }],
    feedback: "x",
    flags: [],
  }),
  0.5
);

check(
  "criteria the grader invented are discarded",
  rubricFraction(rubric, {
    questionId: "e1",
    criteria: [
      { id: "c1", score01: 1, comment: "ok" },
      { id: "c2", score01: 1, comment: "ok" },
      { id: "made-up", score01: 1, comment: "not in the rubric" },
    ],
    feedback: "x",
    flags: [],
  }),
  1
);

check("a null grade scores zero", rubricFraction(rubric, null), 0);

check(
  "weights are relative, not required to sum to 100",
  rubricFraction(
    {
      ...rubric,
      criteria: [
        { id: "c1", label: "a", description: "", weight: 3 },
        { id: "c2", label: "b", description: "", weight: 1 },
      ],
    },
    {
      questionId: "e1",
      criteria: [
        { id: "c1", score01: 1, comment: "" },
        { id: "c2", score01: 0, comment: "" },
      ],
      feedback: "x",
      flags: [],
    }
  ),
  0.75
);

/* -------------------------------------------------------------------------- */
/* Video URL parsing                                                           */
/* -------------------------------------------------------------------------- */

// A VIDEO_URL lesson that will not play is a lesson that cannot be completed:
// requiredDwellSeconds treats it as timed media, so an unplayable embed reports
// no progress and the learner sits behind a permanently disabled button. That
// makes URL parsing a gating invariant, not a formatting nicety.

const VID = "dQw4w9WgXcQ";

check(
  "every YouTube URL shape resolves to the same video id",
  [
    `https://www.youtube.com/watch?v=${VID}&t=90s&list=PLabc`,
    `https://youtu.be/${VID}?si=trackingparam`,
    `https://www.youtube.com/shorts/${VID}`,
    `https://www.youtube-nocookie.com/embed/${VID}`,
    `https://youtube.com/live/${VID}`,
    `https://m.youtube.com/watch?v=${VID}`,
  ].map((u) => parseVideoUrl(u)?.id),
  [VID, VID, VID, VID, VID, VID]
);

check(
  "timestamps survive, in both seconds and 1h2m3s form",
  [
    parseVideoUrl(`https://youtu.be/${VID}?t=90`)?.startSeconds,
    parseVideoUrl(`https://youtu.be/${VID}?t=1m30s`)?.startSeconds,
    parseVideoUrl(`https://youtu.be/${VID}?t=1h2m3s`)?.startSeconds,
    parseVideoUrl(`https://youtu.be/${VID}?t=garbage`)?.startSeconds,
  ],
  [90, 90, 3723, 0]
);

// Vimeo is observed through its postMessage player protocol; if the player
// never answers, the lesson player reports "no signal" and dwell takes over.
check(
  "providers with an observable player claim a progress signal",
  [
    parseVideoUrl(`https://youtu.be/${VID}`)?.hasProgressSignal,
    parseVideoUrl("https://vimeo.com/123456789")?.hasProgressSignal,
    parseVideoUrl("https://cdn.example.com/lesson.mp4")?.hasProgressSignal,
  ],
  [true, true, true]
);

check(
  "Vimeo: the start time is a #t fragment, unlisted hashes are kept",
  [
    parseVideoUrl("https://vimeo.com/123456789?t=90")?.src,
    parseVideoUrl("https://vimeo.com/123456789/abcdef1234")?.src,
    parseVideoUrl("https://player.vimeo.com/video/123456789?h=abcdef1234")?.hash,
  ],
  [
    "https://player.vimeo.com/video/123456789?playsinline=1&dnt=1#t=90s",
    "https://player.vimeo.com/video/123456789?playsinline=1&dnt=1&h=abcdef1234",
    "abcdef1234",
  ]
);

check(
  "YouTube embeds play inline on iPhone",
  new URL(parseVideoUrl(`https://youtu.be/${VID}`)!.src).searchParams.get("playsinline"),
  "1"
);

// Rejection must be total: a URL that falls through to a raw <video> is exactly
// the black box that cannot be completed which this parser exists to prevent.
check(
  "unplayable and unsafe URLs are rejected outright",
  [
    "https://example.com/watch-this",
    "https://youtube.com/watch?v=tooshort",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "",
    "   ",
  ].map((u) => parseVideoUrl(u)),
  [null, null, null, null, null, null]
);

/* -------------------------------------------------------------------------- */
/* Pass marks                                                                  */
/* -------------------------------------------------------------------------- */

// An unset pass mark has always behaved as "every answer correct". It must keep
// doing so now that the stored value is what actually gates.
check(
  "an unset pass mark means 100, so existing quizzes gate exactly as before",
  [effectivePassMark(null), effectivePassMark(undefined)],
  [100, 100]
);

check(
  "a stored pass mark is used as written, and clamped to 0-100",
  [effectivePassMark(70), effectivePassMark(0), effectivePassMark(100), effectivePassMark(140), effectivePassMark(-5), effectivePassMark(69.6)],
  [70, 0, 100, 100, 0, 70]
);

check(
  "the pass mark is met at exactly the mark, not one below",
  [attemptPasses(69, 70), attemptPasses(70, 70), attemptPasses(71, 70)],
  [false, true, true]
);

check(
  "an ungraded attempt (no score) never passes, even at a pass mark of 0",
  [attemptPasses(null, 0), attemptPasses(undefined, 70)],
  [false, false]
);

// The scorer reports 100 only when every point was earned and clamps anything
// less to 99. That is what keeps a 100% pass mark meaning "all correct" once
// essays can contribute fractions of a point.
const almost: (ScorableQuestion & { effectivePoints: number })[] = Array.from({ length: 300 }, (_, i) => ({
  id: `q${i}`,
  type: "SINGLE_CHOICE",
  answerJson: [0],
  points: 1,
  effectivePoints: 1,
}));
const almostAnswers = Object.fromEntries(almost.map((q, i) => [q.id, i === 0 ? [1] : [0]]));
const almostScore = scoreAttempt(almost, almostAnswers);
check(
  "299 of 300 correct rounds to 100 but is reported as 99, so it does not pass a 100% mark",
  [almostScore.scorePercent, attemptPasses(almostScore.scorePercent, effectivePassMark(null))],
  [99, false]
);
check(
  "…and does pass a 99% mark",
  attemptPasses(almostScore.scorePercent, effectivePassMark(99)),
  true
);

// With a pass mark below 100, partial credit on an essay can be enough. This is
// the case that used to be impossible: one criterion short of full marks.
const mixed: (ScorableQuestion & { effectivePoints: number })[] = [
  { id: "mc", type: "SINGLE_CHOICE", answerJson: [1], points: 1, effectivePoints: 1 },
  {
    id: "essay",
    type: "ESSAY",
    answerJson: [],
    rubricJson: {
      criteria: [
        { id: "a", label: "A", description: "", weight: 1 },
        { id: "b", label: "B", description: "", weight: 1 },
      ],
      modelAnswer: null,
      minWords: null,
      maxWords: null,
    },
    points: 3,
    effectivePoints: 3,
  },
];
const mixedScore = scoreAttempt(
  mixed,
  { mc: [1], essay: "an answer" },
  {
    essay: {
      questionId: "essay",
      criteria: [
        { id: "a", score01: 1, comment: "ok" },
        { id: "b", score01: 0.8, comment: "nearly" },
      ],
      feedback: "Good.",
      flags: [],
    },
  }
);
check(
  "an essay one level short of full marks scores 93% — a fail at 100, a pass at 70",
  [mixedScore.scorePercent, attemptPasses(mixedScore.scorePercent, 100), attemptPasses(mixedScore.scorePercent, 70)],
  [93, false, true]
);

// The database filter the lesson gate uses.
check(
  "the gate accepts a graded attempt that meets today's mark, or one recorded as a pass under the mark it was graded at",
  passingAttemptWhere(80),
  {
    submittedAt: { not: null },
    gradingStatus: "GRADED",
    OR: [{ scorePercent: { gte: 80 } }, { passed: true, passMarkApplied: { not: null } }],
  }
);

/** The gate, applied in memory to the same fields the filter reads. */
function gateAccepts(
  attempt: { scorePercent: number | null; passed: boolean | null; passMarkApplied: number | null; gradingStatus: string },
  passMark: number
): boolean {
  return (
    attempt.gradingStatus === "GRADED" &&
    (attemptPasses(attempt.scorePercent, passMark) || (attempt.passed === true && attempt.passMarkApplied != null))
  );
}

check(
  "a learner who passed at 80 under a 70 mark is not re-locked when the mark is raised to 90",
  gateAccepts({ scorePercent: 80, passed: true, passMarkApplied: 70, gradingStatus: "GRADED" }, 90),
  true
);
check(
  "an old attempt flagged `passed` before pass marks were enforced does not count on that flag alone",
  gateAccepts({ scorePercent: 60, passed: true, passMarkApplied: null, gradingStatus: "GRADED" }, 100),
  false
);
check(
  "an old 100% attempt still passes any mark",
  [100, 70, 0].map((mark) => gateAccepts({ scorePercent: 100, passed: null, passMarkApplied: null, gradingStatus: "GRADED" }, mark)),
  [true, true, true]
);
check(
  "an attempt whose essay grading failed unlocks nothing, whatever the mark",
  [
    gateAccepts({ scorePercent: null, passed: null, passMarkApplied: null, gradingStatus: "PENDING" }, 0),
    gateAccepts({ scorePercent: null, passed: null, passMarkApplied: null, gradingStatus: "FAILED" }, 0),
  ],
  [false, false]
);

check(
  "the bar is described the way a learner would say it",
  [passMarkLabel(100), passMarkLabel(70)],
  ["every answer correct (100%)", "70% or more"]
);

console.log(failed === 0 ? "\nAll gating checks passed." : `\n${failed} check(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);
