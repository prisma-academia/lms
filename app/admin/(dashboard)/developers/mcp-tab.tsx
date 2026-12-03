"use client";

import { useState } from "react";
import { Card } from "@/components/shell";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { useToast } from "@/components/ui/toast";
import { Icon } from "@/components/icon";
import { apiPost } from "@/lib/client/api";
import { SCOPE_PRESETS } from "@/lib/api/v1/scopes";
import type { KeyView } from "@/lib/developers/admin";
import { SecretDialog } from "./secret-dialog";

type Client = "claude" | "codex" | "cursor" | "other";

const CLIENTS: { value: Client; label: string }[] = [
  { value: "claude", label: "Claude Code" },
  { value: "codex", label: "Codex" },
  { value: "cursor", label: "Cursor" },
  { value: "other", label: "Other" },
];

function snippet(client: Client, url: string): { file: string; code: string } {
  switch (client) {
    case "claude":
      return {
        file: "Terminal",
        code: `claude mcp add --transport http prisma-lms ${url} \\\n  --header "Authorization: Bearer $PRISMA_LMS_KEY"`,
      };
    case "codex":
      return {
        file: "~/.codex/config.toml",
        code: `[mcp_servers.prisma-lms]\nurl = "${url}"\nbearer_token_env_var = "PRISMA_LMS_KEY"`,
      };
    case "cursor":
      return {
        file: ".cursor/mcp.json",
        code: JSON.stringify({ mcpServers: { "prisma-lms": { url, headers: { Authorization: "Bearer ${env:PRISMA_LMS_KEY}" } } } }, null, 2),
      };
    default:
      return {
        file: "Any MCP client with Streamable HTTP",
        code: `URL:     ${url}\nHeader:  Authorization: Bearer <your course-author key>\nTransport: Streamable HTTP (stateless, JSON responses)`,
      };
  }
}

function CodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative">
      <pre className="overflow-x-auto rounded-[10px] border-2 border-border bg-background px-3 py-2.5 pr-20 font-mono text-[12.5px] leading-relaxed">
        <code>{code}</code>
      </pre>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="absolute right-2 top-2"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(code);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          } catch {
            setCopied(false);
          }
        }}
      >
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

/**
 * "AI agents" — connect Claude Code, Codex or Cursor to this academy's MCP
 * server. The server and its tools are the Developer API; a key with the
 * "AI course author" preset is all an agent needs.
 */
export function McpTab({
  mcpUrl,
  canWrite,
  onKeyCreated,
}: {
  mcpUrl: string;
  canWrite: boolean;
  onKeyCreated: (view: KeyView) => void;
}) {
  const { toast } = useToast();
  const [client, setClient] = useState<Client>("claude");
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const s = snippet(client, mcpUrl);

  const createKey = async () => {
    setBusy(true);
    const res = await apiPost<{ key: string; apiKey: KeyView }>("/api/tenant/developers/keys", {
      name: "AI agent (MCP)",
      scopes: SCOPE_PRESETS.course_author.scopes,
      ipAllowlist: [],
      expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
      rateLimitPerMin: 600,
    });
    setBusy(false);
    if (res.error || !res.data) return toast(res.error?.message ?? "Could not create the key.");
    onKeyCreated(res.data.apiKey);
    setSecret(res.data.key);
  };

  return (
    <div className="flex flex-col gap-5">
      <Card className="flex flex-col gap-4 p-5">
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-extrabold">Let an AI agent work in your academy</h2>
          <p className="max-w-3xl text-sm font-medium text-muted-foreground">
            Your academy runs its own MCP server. Connect Claude Code, Codex, Cursor or any MCP client and the agent can
            build courses end to end: modules, rich lessons, uploaded and captioned videos, quizzes, exams and
            certificates. Every action goes through the Developer API, so it is limited by the key&apos;s scopes,
            rate limited, and shown in Logs and the activity log.
          </p>
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-[13px] font-bold">Server URL</span>
          <CodeBlock code={mcpUrl} />
        </div>
      </Card>

      <Card className="flex flex-col gap-4 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex flex-col gap-1">
            <h3 className="text-base font-extrabold">1. Create a key for the agent</h3>
            <p className="max-w-2xl text-sm font-medium text-muted-foreground">
              Preset “{SCOPE_PRESETS.course_author.label}”: {SCOPE_PRESETS.course_author.description} It expires in 90
              days and allows 600 requests a minute. You can fine-tune scopes on the API keys tab instead.
            </p>
          </div>
          {canWrite ? (
            <Button type="button" onClick={createKey} disabled={busy}>
              <Icon name="plus" />
              {busy ? "Creating…" : "Create agent key"}
            </Button>
          ) : null}
        </div>
        <p className="rounded-[10px] border-2 border-dashed border-border px-3 py-2 text-sm font-medium">
          Keep the key out of chats and repositories. Put it in an environment variable named{" "}
          <code className="font-mono font-bold">PRISMA_LMS_KEY</code> on the machine that runs the agent — the
          configurations below read it from there.
        </p>
      </Card>

      <Card className="flex flex-col gap-4 p-5">
        <h3 className="text-base font-extrabold">2. Connect your agent</h3>
        <div className="max-w-full overflow-x-auto pb-1">
          <Segmented ariaLabel="MCP client" options={CLIENTS} value={client} onChange={setClient} />
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-bold text-muted-foreground">{s.file}</span>
          <CodeBlock code={s.code} />
        </div>
        <div className="flex flex-col gap-1.5">
          <h3 className="text-base font-extrabold">3. Ask for a course</h3>
          <p className="max-w-3xl text-sm font-medium text-muted-foreground">
            For example: “Use the prisma-lms tools to build a six-module course on customer service for new hires, with
            a short explainer video per module, captions, a quiz per module and a final exam. Publish it when the
            readiness check passes.” The server ships an authoring guide and a <code className="font-mono">build_course</code>{" "}
            prompt that the agent reads first.
          </p>
        </div>
      </Card>

      <SecretDialog
        secret={secret}
        title="Your agent key"
        description="Set it as PRISMA_LMS_KEY where the agent runs. Only its prefix is kept on our side."
        onClose={() => setSecret(null)}
      />
    </div>
  );
}
