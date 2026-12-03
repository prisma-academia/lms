import { apiRoute } from "@/lib/api/v1/route";
import { apiKeyActor } from "@/lib/courses/actor";
import { revokeCertificate } from "@/lib/certificates/service";

/** DELETE /api/v1/certificates/awards/{id} — revoke: the award is removed and its serial no longer verifies. */
export const DELETE = apiRoute<{ id: string }>({ scope: "certificates:write" }, async (ctx) => {
  await revokeCertificate(apiKeyActor(ctx), ctx.params.id);
  return { data: { id: ctx.params.id, deleted: true } };
});
