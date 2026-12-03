import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { DomainError } from "@/lib/api/errors";
import { STAFF_SELECT, staffOut } from "@/lib/api/v1/admin-schemas";

/** GET /api/v1/staff/{id} */
export const GET = apiRoute<{ id: string }>({ scope: "staff:read" }, async (ctx) => {
  const user = await prisma.tenantUser.findFirst({ where: { id: ctx.params.id, tenantId: ctx.tenantId }, select: STAFF_SELECT });
  if (!user) throw new DomainError(404, "not_found", "Staff member not found.");
  const roles = await prisma.roleTemplate.findMany({ where: { scope: "TENANT", tenantId: ctx.tenantId }, select: { name: true, permissions: true } });
  return { data: staffOut(user, roles) };
});
