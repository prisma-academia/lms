import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { page, pageArgs, sinceFilter } from "@/lib/api/v1/list";
import { STAFF_SELECT, StaffListQuery, staffOut } from "@/lib/api/v1/admin-schemas";

/** GET /api/v1/staff — staff members with their role and groups. `updated_since` filters on the join time. */
export const GET = apiRoute({ scope: "staff:read" }, async (ctx) => {
  const q = ctx.query(StaffListQuery);
  const [rows, roles] = await Promise.all([
    prisma.tenantUser.findMany({
      where: {
        tenantId: ctx.tenantId,
        ...sinceFilter(q, "createdAt"),
        ...(q.status ? { status: q.status } : {}),
        ...(q.email ? { email: q.email.toLowerCase() } : {}),
      },
      select: STAFF_SELECT,
      ...pageArgs(q, "createdAt"),
    }),
    prisma.roleTemplate.findMany({ where: { scope: "TENANT", tenantId: ctx.tenantId }, select: { name: true, permissions: true } }),
  ]);
  return page(rows, q, (u) => staffOut(u, roles));
});
