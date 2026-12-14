"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { apiPost } from "@/lib/client/api";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";

/**
 * Who owns this learner's account: the academy, or the academy's own portal
 * (Client.managedExternally). Handing it back lets the learner edit their
 * profile and set a password here again; the portal's next sign-in or API
 * call may take it over again if the connection is set to.
 */
export function ManagedAccountAction({
  clientId,
  managed,
  portalName,
  canWrite,
}: {
  clientId: string;
  managed: boolean;
  /** The connected portal's name, or null when no portal is connected. */
  portalName: string | null;
  canWrite: boolean;
}) {
  const router = useRouter();
  const confirm = useConfirm();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!managed && (!portalName || !canWrite)) return null;

  async function toggle() {
    const ok = await confirm(
      managed
        ? {
            title: "Hand this account back to the academy?",
            description:
              "The learner can edit their profile and set a password here again. If your portal signs them in while “Your portal owns these accounts” is on, it takes the account back.",
            confirmLabel: "Hand back",
          }
        : {
            title: `Let ${portalName} manage this account?`,
            description: "The learner can no longer change their name, email, phone, profile or password here. Your portal keeps them up to date.",
            confirmLabel: "Make read-only",
          }
    );
    if (!ok) return;
    setPending(true);
    setError(null);
    const res = await apiPost(`/api/tenant/clients/${clientId}/managed`, { managed: !managed });
    setPending(false);
    if (res.error) {
      setError(res.error.message);
      return;
    }
    router.refresh();
  }

  return (
    <div className="mt-6 border-t-2 border-dashed border-border pt-4">
      {managed ? (
        <p className="mb-2 text-sm font-medium text-foreground">
          This account is managed by <strong className="font-bold">{portalName ?? "your portal"}</strong>. The learner sees it read-only;
          password resets happen in the portal. Edits made here may be overwritten the next time the portal signs them in.
        </p>
      ) : null}
      {canWrite ? (
        <Button variant="outline" onClick={toggle} disabled={pending}>
          {pending ? "Saving…" : managed ? "Hand back to the academy" : `Let ${portalName} manage it`}
        </Button>
      ) : null}
      {canWrite && !managed ? (
        <p className="mt-2 text-xs font-medium text-muted-foreground">
          Makes the account read-only for the learner; your portal keeps it up to date.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 text-sm font-bold text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
