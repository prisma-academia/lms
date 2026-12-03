import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { DomainError } from "@/lib/api/errors";
import { parseTenantSettings } from "@/lib/tenant/settings";
import { brandingAssetUrls } from "@/lib/tenant/branding-assets";
import { publicUrlForKey, s3Configured } from "@/lib/storage/s3";
import { tenantOrigin } from "@/lib/email/branding";

/**
 * GET /api/v1/settings — the academy's public profile, locale and branding.
 * Public-safe fields only: no billing, integration credentials or secrets.
 */
export const GET = apiRoute({ scope: "settings:read" }, async (ctx) => {
  const t = await prisma.tenant.findUnique({
    where: { id: ctx.tenantId },
    select: {
      id: true,
      name: true,
      slug: true,
      companyEmail: true,
      companyPhone: true,
      website: true,
      addressLine1: true,
      addressLine2: true,
      city: true,
      region: true,
      postalCode: true,
      country: true,
      settingsJson: true,
      createdAt: true,
    },
  });
  if (!t) throw new DomainError(404, "not_found", "Academy not found.");
  const s = parseTenantSettings(t.settingsJson);
  const assets = brandingAssetUrls(s);
  const address = [t.addressLine1, t.addressLine2, t.city, t.region, t.postalCode, t.country].filter((p): p is string => Boolean(p && p.trim()));
  return {
    data: {
      id: t.id,
      name: t.name,
      slug: t.slug,
      url: tenantOrigin(t.slug),
      tagline: s.tagline ?? null,
      timezone: s.timezone,
      locale: s.locale,
      currency: s.currency,
      branding: {
        primaryColor: s.primaryColor,
        themePreset: s.themePreset,
        themePrimaryOverride: s.themePrimaryOverride,
        logoUrl: assets.logoUrl,
        faviconUrl: assets.faviconUrl,
        ogImageUrl: assets.og1200Url,
        heroImageUrl: s.heroImageKey && s3Configured() ? publicUrlForKey(s.heroImageKey) : null,
      },
      seo: { metaTitle: s.metaTitle ?? null, metaDescription: s.metaDescription ?? null },
      contact: {
        email: t.companyEmail?.trim() || null,
        phone: t.companyPhone?.trim() || null,
        website: t.website?.trim() || null,
        address: address.length ? address.join(", ") : null,
        country: t.country,
      },
      enabledModules: s.enabledModules,
      createdAt: t.createdAt.toISOString(),
    },
  };
});
