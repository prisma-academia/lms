import { prisma } from "@/lib/db/client";
import { DomainError } from "@/lib/api/errors";

/**
 * Learners whose account the academy's own portal owns
 * (`Client.managedExternally`, set by portal SSO or the Developer API).
 *
 * For them the account is read-only inside the academy: name, email, phone,
 * profile and password change in the portal, and reach us through the next
 * sign-in's token claims or an API call. These guards are the enforcement;
 * the learner screens only reflect them.
 */

export const MANAGED_ACCOUNT_CODE = "account_managed_externally";

export function managedAccountError(): DomainError {
  return new DomainError(
    403,
    MANAGED_ACCOUNT_CODE,
    "Your account is managed by your organisation's portal. Make changes there; they reach the academy the next time you sign in."
  );
}

/** Throws 403 account_managed_externally for a learner the portal owns. Call inside tenant context. */
export async function assertAccountEditable(clientId: string): Promise<void> {
  const row = await prisma.client.findFirst({ where: { id: clientId }, select: { managedExternally: true } });
  if (row?.managedExternally) throw managedAccountError();
}
