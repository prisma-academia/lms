"use client";

import { useEffect, useRef, useState } from "react";
import { apiDelete, apiGet, apiPatch } from "@/lib/client/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { FormField, TextInput, SelectInput } from "@/components/form-field";
import { Icon } from "@/components/icon";
import { useConfirm } from "@/components/ui/confirm-dialog";

/**
 * Subtitle tracks for a library video. Upload a .vtt or .srt (SRT is converted
 * to WebVTT server-side), pick its language, and choose which one starts on.
 */

type Track = { id: string; kind: "SUBTITLES" | "CAPTIONS"; lang: string; label: string; isDefault: boolean };

const LANGUAGES: { value: string; label: string }[] = [
  { value: "en", label: "English" },
  { value: "fr", label: "French" },
  { value: "es", label: "Spanish" },
  { value: "pt", label: "Portuguese" },
  { value: "de", label: "German" },
  { value: "ar", label: "Arabic" },
  { value: "zh", label: "Chinese" },
  { value: "hi", label: "Hindi" },
  { value: "sw", label: "Swahili" },
  { value: "yo", label: "Yoruba" },
  { value: "ig", label: "Igbo" },
  { value: "ha", label: "Hausa" },
];

function readCsrf(): string {
  const m = document.cookie.match(/(?:^|;\s*)mt-csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

export function CaptionsManager({ itemId, canWrite }: { itemId: string; canWrite: boolean }) {
  const confirm = useConfirm();
  const [tracks, setTracks] = useState<Track[] | null>(null);
  const [lang, setLang] = useState("en");
  const [label, setLabel] = useState("English");
  const [kind, setKind] = useState<Track["kind"]>("SUBTITLES");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    void apiGet<{ tracks: Track[] }>(`/api/tenant/library/${itemId}/tracks`).then((res) => {
      if (!cancelled) setTracks(res.data?.tracks ?? []);
    });
    return () => {
      cancelled = true;
    };
  }, [itemId]);

  async function upload() {
    if (!file) return;
    setBusy(true);
    setError(null);
    const form = new FormData();
    form.set("file", file);
    form.set("lang", lang);
    form.set("label", label.trim() || lang);
    form.set("kind", kind);
    // multipart, so not through apiPost (JSON); same CSRF header it would send.
    const res = await fetch(`/api/tenant/library/${itemId}/tracks`, {
      method: "POST",
      credentials: "include",
      headers: { "x-csrf-token": readCsrf() },
      body: form,
    }).catch(() => null);
    setBusy(false);
    const json = (await res?.json().catch(() => null)) as { data?: { track: Track }; error?: { message: string } } | null;
    if (!res || !res.ok || !json?.data) {
      setError(json?.error?.message ?? "Couldn't upload the subtitles. Check your connection and try again.");
      return;
    }
    const added = json.data.track;
    setTracks((prev) => [...(prev ?? []).map((t) => (added.isDefault ? { ...t, isDefault: false } : t)), added]);
    setFile(null);
    if (inputRef.current) inputRef.current.value = "";
  }

  async function makeDefault(id: string) {
    const res = await apiPatch(`/api/tenant/library/${itemId}/tracks/${id}`, { isDefault: true });
    if (res.error) return setError(res.error.message);
    setTracks((prev) => (prev ?? []).map((t) => ({ ...t, isDefault: t.id === id })));
  }

  async function remove(t: Track) {
    const yes = await confirm({
      title: `Remove “${t.label}” subtitles?`,
      description: "Learners will no longer be able to turn these on.",
      confirmLabel: "Remove",
      destructive: true,
    });
    if (!yes) return;
    const res = await apiDelete(`/api/tenant/library/${itemId}/tracks/${t.id}`);
    if (res.error) return setError(res.error.message);
    setTracks((prev) => (prev ?? []).filter((x) => x.id !== t.id));
  }

  return (
    <div className="border-t-2 border-border pt-4">
      <div className="mb-2 flex items-center gap-2">
        <Icon name="captions" className="size-4" aria-hidden />
        <span className="text-sm font-bold">Subtitles</span>
      </div>

      {tracks == null ? (
        <p className="text-xs text-muted-foreground">Loading…</p>
      ) : tracks.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          No subtitles yet. Captions help learners in noisy places, with hearing loss, or watching in a second language.
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {tracks.map((t) => (
            <li key={t.id} className="flex items-center gap-2 rounded-[8px] border-2 border-border bg-background px-2 py-1.5">
              <span className="min-w-0 flex-1 truncate text-sm font-bold">{t.label}</span>
              <span className="num text-xs text-muted-foreground">{t.lang}</span>
              {t.kind === "CAPTIONS" ? <Badge>CC</Badge> : null}
              {t.isDefault ? (
                <Badge color="var(--success)">On by default</Badge>
              ) : canWrite ? (
                <Button type="button" size="sm" variant="ghost" onClick={() => makeDefault(t.id)}>
                  Make default
                </Button>
              ) : null}
              {canWrite ? (
                <Button type="button" size="sm" variant="ghost" aria-label={`Remove ${t.label}`} onClick={() => remove(t)}>
                  <Icon name="trash" aria-hidden />
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {canWrite ? (
        <div className="mt-3 flex flex-col gap-2 rounded-[10px] border-2 border-dashed border-border p-3">
          <input
            ref={inputRef}
            type="file"
            accept=".vtt,.srt,text/vtt,application/x-subrip"
            aria-label="Subtitle file (.vtt or .srt)"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            className="text-sm file:mr-2 file:rounded-[6px] file:border-2 file:border-border file:bg-card file:px-2 file:py-1 file:text-sm file:font-bold"
          />
          <div className="grid grid-cols-2 gap-2">
            <FormField label="Language" htmlFor="cap-lang">
              <SelectInput
                id="cap-lang"
                value={lang}
                onChange={(e) => {
                  const next = e.target.value;
                  const prevLabel = LANGUAGES.find((l) => l.value === lang)?.label;
                  setLang(next);
                  // Keep the label in step unless it was customised.
                  if (!label || label === prevLabel) setLabel(LANGUAGES.find((l) => l.value === next)?.label ?? next);
                }}
                options={LANGUAGES}
                allowEmpty={false}
              />
            </FormField>
            <FormField label="Label" htmlFor="cap-label">
              <TextInput id="cap-label" value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} />
            </FormField>
          </div>
          <label className="flex items-center gap-2 text-xs font-bold">
            <input
              type="checkbox"
              checked={kind === "CAPTIONS"}
              onChange={(e) => setKind(e.target.checked ? "CAPTIONS" : "SUBTITLES")}
            />
            Includes sound descriptions (closed captions)
          </label>
          {error ? (
            <p role="alert" className="text-xs font-bold text-destructive">
              {error}
            </p>
          ) : null}
          <Button type="button" size="sm" onClick={upload} disabled={!file || busy}>
            <Icon name="upload" aria-hidden /> {busy ? "Uploading…" : "Add subtitles"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
