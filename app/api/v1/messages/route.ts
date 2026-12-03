import { apiRoute } from "@/lib/api/v1/route";
import { DomainError } from "@/lib/api/errors";
import { MessageSend } from "@/lib/api/v1/admin-schemas";
import { apiKeyActor } from "@/lib/courses/actor";
import { sendMessage, type SendMessageInput } from "@/lib/messages/service";

/**
 * POST /api/v1/messages — a message or announcement to learners: their inbox,
 * the notification bell and an email, each as the learner's notification
 * preferences allow (the same delivery as sending from the admin screen).
 */
export const POST = apiRoute({ scope: "messages:write" }, async (ctx) => {
  const b = ctx.json(MessageSend);
  const need = (field: "learnerId" | "groupId" | "courseId") => {
    const v = b[field];
    if (!v) throw new DomainError(400, "validation_error", `${field}: required when audience is ${b.audience}`);
    return v;
  };
  const extra = (["learnerId", "groupId", "courseId"] as const).filter((f) => b[f] !== undefined);
  const expected = { ALL: [], LEARNER: ["learnerId"], GROUP: ["groupId"], COURSE: ["courseId"] }[b.audience] as string[];
  const stray = extra.filter((f) => !expected.includes(f));
  if (stray.length) throw new DomainError(400, "validation_error", `${stray[0]}: not used with audience ${b.audience}`);

  const base = { subject: b.subject, body: b.body, category: b.category };
  const input: SendMessageInput =
    b.audience === "LEARNER"
      ? { ...base, audience: "CLIENT", clientId: need("learnerId") }
      : b.audience === "GROUP"
        ? { ...base, audience: "GROUP", clientGroupId: need("groupId") }
        : b.audience === "COURSE"
          ? { ...base, audience: "COURSE", courseId: need("courseId") }
          : { ...base, audience: "ALL" };

  const { message, recipientCount } = await sendMessage(apiKeyActor(ctx), input);
  return {
    data: {
      id: message.id,
      subject: message.subject,
      category: message.category,
      audience: b.audience,
      learnerId: b.learnerId ?? null,
      groupId: b.groupId ?? null,
      courseId: b.courseId ?? null,
      recipientCount,
      createdAt: message.createdAt.toISOString(),
    },
    status: 201,
  };
});
