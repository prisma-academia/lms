import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { requestMeta } from "@/lib/auth/audit";
import { ok } from "@/lib/api/respond";
import { handleError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { parsePagination, buildPageMeta } from "@/lib/api/pagination";
import { staffActor } from "@/lib/courses/actor";
import { sendMessage, type SendMessageInput } from "@/lib/messages/service";

const CreateBody = z
  .object({
    subject: z.string().min(1).max(200),
    body: z.string().min(1).max(10000),
    category: z.enum(["MESSAGE", "ANNOUNCEMENT", "REMINDER"]).optional(),
    audience: z.enum(["ALL", "CLIENT", "GROUP"]),
    clientId: z.string().min(1).nullable().optional(),
    clientGroupId: z.string().min(1).nullable().optional(),
  })
  .refine(
    (b) =>
      (b.audience === "ALL" && !b.clientId && !b.clientGroupId) ||
      (b.audience === "CLIENT" && b.clientId && !b.clientGroupId) ||
      (b.audience === "GROUP" && b.clientGroupId && !b.clientId),
    { message: "Audience target does not match the selected audience.", path: ["audience"] }
  );

export async function GET(request: Request) {
  try {
    const actor = await requireTenantActor(PERMISSIONS.TENANT_MESSAGES_READ.key);
    const { cursor, take } = parsePagination(new URL(request.url).searchParams);
    const rows = await prisma.message.findMany({
      where: { tenantId: actor.tenantId },
      orderBy: { createdAt: "desc" },
      take,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      include: { _count: { select: { recipients: true } } },
    });
    return ok(rows, buildPageMeta(rows, take));
  } catch (e) {
    return handleError(e);
  }
}

export async function POST(request: Request) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_MESSAGES_WRITE.key);
    const body = CreateBody.parse(await request.json());
    const base = { subject: body.subject, body: body.body, category: body.category };
    const input: SendMessageInput =
      body.audience === "CLIENT"
        ? { ...base, audience: "CLIENT", clientId: body.clientId! }
        : body.audience === "GROUP"
          ? { ...base, audience: "GROUP", clientGroupId: body.clientGroupId! }
          : { ...base, audience: "ALL" };
    const { message, recipientCount } = await sendMessage(staffActor(actor, requestMeta(request)), input);
    return ok({ message, recipientCount }, undefined, 201);
  } catch (e) {
    return handleError(e);
  }
}
