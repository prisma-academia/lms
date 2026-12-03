import { apiRoute } from "@/lib/api/v1/route";
import { DomainError } from "@/lib/api/errors";
import { examSettingsOut } from "@/lib/api/v1/admin-schemas";
import { apiKeyActor } from "@/lib/courses/actor";
import { publishExam } from "@/lib/exams/service";

/** POST /api/v1/exams/{id}/publish — runs the publish checklist; refuses (422 not_ready) while it has errors. */
export const POST = apiRoute<{ id: string }>({ scope: "exams:write" }, async (ctx) => {
  const result = await publishExam(apiKeyActor(ctx), ctx.params.id);
  if (!result.ok) {
    throw new DomainError(422, "not_ready", `The exam is not ready to publish: ${result.problems.slice(0, 8).join(" · ")}`);
  }
  return { data: { ...examSettingsOut(result.exam), checklist: result.checklist } };
});
