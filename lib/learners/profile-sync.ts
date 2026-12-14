import { DomainError } from "@/lib/api/errors";
import { applySectionPatch, basicsSchema, describeProfileIssue, parseClientProfile } from "@/lib/schemas/client-profile";

/**
 * Profile fields pushed by an outside system (Developer API `profile`, portal
 * SSO `profile` claim). They land in the same "basics" section the learner
 * edits on their profile page, through the same schema, so a value the
 * learner could not have typed cannot arrive this way either.
 *
 * Partial: keys left out keep their stored value; null clears one.
 */
export type ExternalProfileInput = {
  displayName?: string;
  headline?: string | null;
  bio?: string | null;
  location?: string | null;
  dateOfBirth?: string | null;
  links?: Partial<Record<"website" | "linkedin" | "github" | "x", string | null>>;
};

/** The new `profileJson`, or throws 400 validation_error naming the bad field. */
export function mergeExternalProfile(stored: unknown, input: ExternalProfileInput, fallbackName: string): Record<string, unknown> {
  const current = parseClientProfile(stored);
  const pick = <K extends "headline" | "bio" | "location" | "dateOfBirth">(k: K) => (input[k] !== undefined ? input[k] : current[k]);
  const parsed = basicsSchema.safeParse({
    displayName: input.displayName ?? (current.displayName || fallbackName),
    // Name and phone live in their own columns; applySectionPatch ignores them.
    firstName: null,
    lastName: null,
    phone: null,
    headline: pick("headline"),
    bio: pick("bio"),
    location: pick("location"),
    dateOfBirth: pick("dateOfBirth"),
    links: { ...current.links, ...(input.links ?? {}) },
  });
  if (!parsed.success) {
    throw new DomainError(400, "validation_error", `profile: ${describeProfileIssue(parsed.error, "basics")}`);
  }
  return applySectionPatch(stored, { section: "basics", value: parsed.data });
}

/** "Ada Lovelace", else the email's local part: what a fresh profile is called. */
export function fallbackDisplayName(input: { firstName?: string | null; lastName?: string | null; email: string }): string {
  const full = [input.firstName, input.lastName].filter(Boolean).join(" ").trim();
  return full || input.email.split("@")[0] || "Learner";
}
