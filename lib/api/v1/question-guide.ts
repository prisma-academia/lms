import { z } from "zod";
import { allQuestionTypes } from "@/lib/assessments/types";

/**
 * The question-type catalogue as an API client needs it: what `options` and
 * `answer` look like for each type, with the type's own defaults as a worked
 * example. Generated from the registry the grader uses, so it cannot drift.
 */
function schemaOf(s: z.ZodType): unknown {
  try {
    const out = z.toJSONSchema(s, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
    delete out.$schema;
    return out;
  } catch {
    return {};
  }
}

const NOTES: Partial<Record<string, string>> = {
  SINGLE_CHOICE: "options: array of option texts; answer: [index of the correct option].",
  MULTIPLE_CHOICE: "options: array of option texts; answer: indices of every correct option.",
  TRUE_FALSE: 'options must be exactly ["True","False"]; answer: [0] for True or [1] for False.',
  SHORT_ANSWER: "answer: accepted answers (matched per options.mode, case-insensitive unless options.caseSensitive).",
  ESSAY: "No options/answer. Send `rubric` instead (criteria with weights); graded by the AI marker against it.",
  FILL_BLANKS: "Put blanks in the prompt as [[1]], [[2]]…; options.blanks lists them; answer maps blank id → accepted answers.",
  ORDERING: "options.items in the CORRECT order; learners see them shuffled.",
};

export function questionTypeGuide() {
  return allQuestionTypes().map((def) => {
    const example = def.defaults();
    return {
      type: def.type,
      label: def.label,
      description: def.blurb,
      grading: def.grading,
      examOnly: def.examOnly,
      allowedInQuizzes: !def.examOnly,
      supportsPartialCredit: def.supportsPartialCredit,
      notes: NOTES[def.type] ?? null,
      optionsSchema: schemaOf(def.options),
      answerSchema: schemaOf(def.answer),
      example: { options: example.options, answer: example.answer },
    };
  });
}
