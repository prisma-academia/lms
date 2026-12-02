import { randomBytes } from "node:crypto";
import { prisma } from "@/lib/db/client";
import { requireTenantActor, PERMISSIONS } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError, DomainError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { putObjectBuffer, s3Configured } from "@/lib/storage/s3";
import { assertStorageQuota, recordStorageDelta } from "@/lib/storage/quota";
import { outputPrefixFor } from "@/lib/media/jobs";
import { resolveMediaKind } from "@/lib/media/kind";
import {
  MAX_SUBTITLE_BYTES,
  decodeSubtitleBytes,
  isLanguageTag,
  toWebVtt,
} from "@/lib/media/subtitles";

/**
 * Subtitle / caption tracks for a library video.
 *
 * Files are tiny, so they come through the app as multipart form data rather
 * than a presigned PUT: the server must read them anyway to convert SRT to
 * WebVTT and to reject anything that isn't subtitles. Stored under the item's
 * own folder, so deleting the item removes them with everything else.
 */

const MAX_TRACKS = 20;

export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireTenantActor(PERMISSIONS.TENANT_LIBRARY_READ.key);
    const { id } = await ctx.params;
    const tracks = await prisma.libraryItemTrack.findMany({
      where: { itemId: id, tenantId: actor.tenantId },
      orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
      select: { id: true, kind: true, lang: true, label: true, isDefault: true, createdAt: true },
    });
    return ok({ tracks });
  } catch (e) {
    return handleError(e);
  }
}

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireTenantActor(PERMISSIONS.TENANT_LIBRARY_WRITE.key);
    const { id } = await ctx.params;
    if (!s3Configured()) throw new DomainError(503, "storage_unconfigured", "Object storage is not configured.");

    const item = await prisma.libraryItem.findFirst({
      where: { id, tenantId: actor.tenantId },
      select: { id: true, mediaKind: true, contentType: true, name: true, _count: { select: { tracks: true } } },
    });
    if (!item) throw new DomainError(404, "not_found", "Library item not found.");
    if (resolveMediaKind(item) !== "VIDEO") {
      throw new DomainError(400, "not_video", "Subtitles can only be added to videos.");
    }
    if (item._count.tracks >= MAX_TRACKS) {
      throw new DomainError(400, "too_many_tracks", `A video can have at most ${MAX_TRACKS} subtitle tracks.`);
    }

    const form = await request.formData();
    const file = form.get("file");
    const lang = String(form.get("lang") ?? "").trim();
    const label = String(form.get("label") ?? "").trim().slice(0, 80);
    const kind = form.get("kind") === "CAPTIONS" ? "CAPTIONS" : "SUBTITLES";
    const makeDefault = form.get("isDefault") === "true";

    if (!(file instanceof File)) throw new DomainError(400, "no_file", "Choose a .vtt or .srt file.");
    if (file.size === 0) throw new DomainError(400, "empty_file", "That file is empty.");
    if (file.size > MAX_SUBTITLE_BYTES) throw new DomainError(400, "file_too_large", "Subtitle files must be 2 MB or smaller.");
    if (!/\.(vtt|srt)$/i.test(file.name)) throw new DomainError(400, "bad_type", "Upload a .vtt or .srt file.");
    if (!isLanguageTag(lang)) throw new DomainError(400, "bad_lang", "Pick the subtitle language.");
    if (!label) throw new DomainError(400, "bad_label", "Give the track a label, e.g. “English”.");

    let vtt: string;
    try {
      vtt = toWebVtt(decodeSubtitleBytes(new Uint8Array(await file.arrayBuffer())), file.name);
    } catch (err) {
      throw new DomainError(400, "bad_subtitles", err instanceof Error ? err.message : "Unreadable subtitle file.");
    }

    const body = Buffer.from(vtt, "utf8");
    await assertStorageQuota(actor.tenantId, body.length);
    const key = `${outputPrefixFor(actor.tenantId, id)}tracks/${lang}-${randomBytes(6).toString("hex")}.vtt`;
    await putObjectBuffer({ key, body, contentType: "text/vtt; charset=utf-8" });
    await recordStorageDelta(actor.tenantId, BigInt(body.length));

    const first = item._count.tracks === 0;
    if (makeDefault) {
      await prisma.libraryItemTrack.updateMany({ where: { itemId: id }, data: { isDefault: false } });
    }
    const track = await prisma.libraryItemTrack.create({
      data: {
        tenantId: actor.tenantId,
        itemId: id,
        kind,
        lang,
        label,
        key,
        // The first track is the default unless said otherwise: a single
        // track that never shows is the most common "captions don't work".
        isDefault: makeDefault || first,
      },
      select: { id: true, kind: true, lang: true, label: true, isDefault: true, createdAt: true },
    });
    return ok({ track }, undefined, 201);
  } catch (e) {
    return handleError(e);
  }
}
