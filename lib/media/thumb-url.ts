/**
 * Stable, cacheable thumbnail URL for a library item (the route 302s to a
 * fresh signed URL). Versioned by processing time, so a poster produced after
 * upload replaces the browser's cached "no thumbnail" answer.
 */
export function thumbUrlFor(id: string, processedAt?: Date | string | null): string {
  const v = processedAt ? new Date(processedAt).getTime() : 0;
  return `/api/tenant/library/${id}/thumb${v ? `?v=${v}` : ""}`;
}
