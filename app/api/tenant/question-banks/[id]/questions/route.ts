import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { requestMeta } from "@/lib/auth/audit";
import { questionWriteSchema } from "@/lib/assessments/question-io";
import { createQuestion } from "@/lib/assessments/service";
import { staffActor } from "@/lib/courses/actor";

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_QUIZZES_WRITE.key);
    const { id: bankId } = await ctx.params;
    const body = questionWriteSchema.parse(await request.json());
    const { question, duplicates } = await createQuestion(staffActor(actor, requestMeta(request)), bankId, body);
    return ok({ question, duplicates }, undefined, 201);
  } catch (e) {
    return handleError(e);
  }
}
