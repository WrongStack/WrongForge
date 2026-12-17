/**
 * MCP server section (GET /v1/mcp/servers): one row per configured server —
 * transport, what it runs or where it points, whether WrongForge holds a
 * connection, the last error — and a test per server (POST …/test) whose
 * result, with the definitions F3301 skipped (`warnings`), shows under the
 * row. Lives in its own file so the fetch/render logic is testable without
 * the singleton store (see McpSection.test.tsx); InfoView renders it with the
 * page's key.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api.js";

interface McpServerStatus {
  name: string;
  /** As the API returns it: headers, env and the url query are already redacted. */
  spec: { type?: string; url?: string; command?: string; args?: string[]; enabled?: boolean; description?: string };
  connected: boolean;
  tools_cached?: number;
  last_error?: string;
  server_info?: { name?: string; version?: string };
}

interface McpStatus {
  servers: McpServerStatus[];
  /** Entries of the config file that could not be loaded. */
  errors: { name: string; error: string }[];
  file: string;
}

interface McpTestResult {
  ok: boolean;
  error?: string;
  server_info?: { name?: string; version?: string };
  tools: { name: string; description: string }[];
  /** Definitions the server announced that could not be used, one line each. */
  warnings?: string[];
  duration_ms: number;
}

type TestState = { state: "testing" } | { state: "done"; result: McpTestResult } | { state: "failed"; message: string };

/** A test's duration: 212 ms · 30.1 s · 2m. */
function fmtDur(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms / 60_000)}m`;
}

/** What the server runs (stdio) or where it points (http, sse). The query is never shown. */
function target(spec: McpServerStatus["spec"]): string {
  if (spec.url) {
    try {
      const u = new URL(spec.url);
      return u.origin + u.pathname;
    } catch {
      return spec.url.split("?")[0];
    }
  }
  return [spec.command, ...(spec.args ?? [])].filter(Boolean).join(" ") || "—";
}

function state(s: McpServerStatus): { text: string; className: string } {
  if (s.spec.enabled === false) return { text: "disabled", className: "dim" };
  if (!s.connected) return { text: "not connected", className: "dim" };
  return { text: s.tools_cached === undefined ? "connected" : `connected · ${s.tools_cached} tools`, className: "ok-count" };
}

function TestOutcome({ test }: { test: TestState }) {
  if (test.state === "testing") return <span className="dim">testing…</span>;
  if (test.state === "failed") return <span className="err">test failed: {test.message}</span>;
  const r = test.result;
  if (!r.ok) {
    return (
      <div>
        <span className="fail-count">
          failed · {fmtDur(r.duration_ms)}
        </span>
        {r.error && <div className="err">{r.error}</div>}
      </div>
    );
  }
  const who = r.server_info?.name ? [r.server_info.name, r.server_info.version].filter(Boolean).join(" ") : "";
  const warnings = r.warnings ?? [];
  return (
    <div>
      <span className="ok-count">{["ok", fmtDur(r.duration_ms), who, `${r.tools.length} tools`].filter(Boolean).join(" · ")}</span>
      {warnings.length > 0 && (
        <div className="mcp-warn">
          {warnings.length} definition{warnings.length === 1 ? "" : "s"} skipped:
          <ul className="mcp-warn-list">
            {warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function McpSection({ clientKey }: { clientKey: string }) {
  const [data, setData] = useState<McpStatus | null>(null);
  const [error, setError] = useState("");
  const [tests, setTests] = useState<Record<string, TestState>>({});
  // a test can outlive the section; its answer must not touch unmounted state
  const alive = useRef(true);

  const load = useCallback(async (): Promise<void> => {
    try {
      const got = await api<McpStatus>("/v1/mcp/servers", clientKey);
      if (alive.current) {
        setData(got);
        setError("");
      }
    } catch (e) {
      if (alive.current) setError((e as Error).message);
    }
  }, [clientKey]);

  useEffect(() => {
    alive.current = true;
    void load();
    const timer = setInterval(() => void load(), 60_000);
    return () => {
      alive.current = false;
      clearInterval(timer);
    };
  }, [load]);

  const run = useCallback(
    async (name: string): Promise<void> => {
      setTests((t) => ({ ...t, [name]: { state: "testing" } }));
      try {
        const result = await api<McpTestResult>(`/v1/mcp/servers/${encodeURIComponent(name)}/test`, clientKey, { method: "POST", body: "{}" });
        if (alive.current) setTests((t) => ({ ...t, [name]: { state: "done", result } }));
      } catch (e) {
        if (alive.current) setTests((t) => ({ ...t, [name]: { state: "failed", message: (e as Error).message } }));
        return;
      }
      // the test opened (or failed to open) a connection: the state cell follows it
      if (alive.current) void load();
    },
    [clientKey, load],
  );

  const servers = data?.servers ?? [];
  return (
    <section className="info-sec">
      <div className="feed-toolbar" style={{ justifyContent: "space-between" }}>
        <h2 className="info-h" style={{ margin: 0 }}>
          mcp servers{data ? ` (${servers.length})` : ""}
        </h2>
        {data && (
          <button className="banner-btn" onClick={() => void load()}>
            refresh
          </button>
        )}
      </div>
      {error ? (
        <div className="dim">
          {error} —{" "}
          <button className="banner-btn" onClick={() => void load()}>
            retry
          </button>
        </div>
      ) : !data ? (
        <div className="dim">loading…</div>
      ) : (
        <>
          <div className="dim">config: {data.file}</div>
          {data.errors.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <div className="fail-count">mcp config errors ({data.errors.length})</div>
              {data.errors.map((e) => (
                <div key={e.name} className="err">
                  {e.name} — {e.error}
                </div>
              ))}
            </div>
          )}
          {servers.length === 0 ? (
            <div className="dim" style={{ marginTop: 8 }}>
              no MCP servers configured
            </div>
          ) : (
            <table className="info-table" style={{ marginTop: 10 }}>
              <thead>
                <tr>
                  <th>server</th>
                  <th>transport</th>
                  <th>target</th>
                  <th>state</th>
                  <th>last error</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {servers.flatMap((s) => {
                  const t = target(s.spec);
                  const st = state(s);
                  const test = tests[s.name];
                  return [
                    <tr key={s.name}>
                      <td className="mono">
                        {s.name}
                        {s.spec.description && <div className="dim">{s.spec.description}</div>}
                      </td>
                      <td className="mono dim">{s.spec.type ?? "—"}</td>
                      <td className="mono mcp-target" title={t}>
                        {t}
                      </td>
                      <td className={`${st.className} mcp-state`}>{st.text}</td>
                      <td className={s.last_error ? "fail-count mcp-target" : "dim"} title={s.last_error}>
                        {s.last_error ?? "—"}
                      </td>
                      <td className="row-actions">
                        <button className="btn btn-ghost" aria-label={`test ${s.name}`} disabled={test?.state === "testing"} onClick={() => void run(s.name)}>
                          {test?.state === "testing" ? "testing…" : "test"}
                        </button>
                      </td>
                    </tr>,
                    test && (
                      <tr key={`${s.name}: result`} className="mcp-result">
                        <td colSpan={6}>
                          <TestOutcome test={test} />
                        </td>
                      </tr>
                    ),
                  ];
                })}
              </tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}
