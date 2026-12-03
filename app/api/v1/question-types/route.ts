import { apiRoute } from "@/lib/api/v1/route";
import { questionTypeGuide } from "@/lib/api/v1/question-guide";

/** GET /api/v1/question-types — every question type with its options/answer shape and an example. */
export const GET = apiRoute({ scope: "assessments:read" }, async () => {
  return { data: questionTypeGuide() };
});
