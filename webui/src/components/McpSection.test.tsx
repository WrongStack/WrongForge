/**
 * McpSection component tests: fetch/render behaviour of the MCP server
 * section — the list with each server's transport, target, state and last
 * error, a test whose result and skipped definitions (F3301's `warnings`)
 * show under the row, the failure and request-error paths, config-file
 * errors, the empty list and the load retry. The api module is mocked; the
 * fixtures mirror GET /v1/mcp/servers and POST /v1/mcp/servers/:name/test.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { McpSection } from "./McpSection.js";

const apiMock = vi.fn();
vi.mock("../lib/api.js", () => ({ api: (...a: unknown[]) => apiMock(...a) }));

const filesystem = {
  name: "filesystem",
  spec: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/work"] },
  connected: true,
  tools_cached: 2,
  server_info: { name: "filesystem", version: "1.1.0" },
};
const github = {
  name: "github",
  spec: { type: "http", url: "https://mcp.example.com/mcp?[redacted]", headers: { Authorization: "[redacted]" } },
  connected: false,
  last_error: 'listing the tools of "github" failed: connect ECONNREFUSED 127.0.0.1:9',
};
const status = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ file: "/data/mcp.json", errors: [], servers: [filesystem, github], ...over });
const okTest = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ok: true,
  server_info: { name: "filesystem", version: "1.1.0" },
  tools: [
    { name: "read_file", description: "Read a file" },
    { name: "write_file", description: "Write a file" },
  ],
  duration_ms: 212,
  ...over,
});
const LIST = "/v1/mcp/servers";
const TEST_PATH = "/v1/mcp/servers/filesystem/test";
const TEST_INIT = { method: "POST", body: "{}" };

/** Answers the list from `list` and the filesystem test from `test`; anything else rejects. */
function answer(list: () => unknown, test: () => unknown = () => Promise.reject(new Error("no test queued"))): void {
  apiMock.mockImplementation((path: string, _key?: string, init?: RequestInit) => {
    if (path === LIST && !init) return Promise.resolve(list());
    if (path === TEST_PATH && init?.method === "POST") return test();
    return Promise.reject(new Error(`unexpected api call: ${path}`));
  });
}
const row = (name: string): HTMLElement => screen.getByText(name).closest("tr") as HTMLElement;
const testButton = (): HTMLButtonElement => within(row("filesystem")).getByRole("button", { name: "test filesystem" }) as HTMLButtonElement;
const lists = (): number => apiMock.mock.calls.filter((c) => c[0] === LIST).length;

beforeEach(() => {
  apiMock.mockReset();
  cleanup();
});

describe("McpSection", () => {
  it("lists the servers with transport, target, state and last error", async () => {
    answer(() => status());
    render(<McpSection clientKey="k" />);
    expect(await screen.findByText("mcp servers (2)")).toBeTruthy();
    expect(apiMock).toHaveBeenCalledWith(LIST, "k");
    expect(screen.getByText("config: /data/mcp.json")).toBeTruthy();

    const fs = row("filesystem");
    expect(within(fs).getByText("stdio")).toBeTruthy();
    expect(within(fs).getByText("npx -y @modelcontextprotocol/server-filesystem /work")).toBeTruthy();
    expect(within(fs).getByText("connected · 2 tools").className).toContain("ok-count");
    expect(within(fs).getByText("—")).toBeTruthy();

    const gh = row("github");
    expect(within(gh).getByText("http")).toBeTruthy();
    expect(within(gh).getByText("https://mcp.example.com/mcp")).toBeTruthy(); // the query, redacted or not, is not shown
    expect(within(gh).getByText("not connected")).toBeTruthy();
    expect(within(gh).getByText('listing the tools of "github" failed: connect ECONNREFUSED 127.0.0.1:9').className).toContain("fail-count");
  });

  it("says so for a disabled server, and shows its description under the name", async () => {
    answer(() => status({ servers: [{ ...filesystem, spec: { ...filesystem.spec, enabled: false, description: "scratch dir" } }] }));
    render(<McpSection clientKey="k" />);
    await screen.findByText("mcp servers (1)");
    expect(within(row("filesystem")).getByText("disabled")).toBeTruthy();
    expect(within(row("filesystem")).getByText("scratch dir")).toBeTruthy();
  });

  it("runs a test from the row and shows its result with the skipped definitions (F3301)", async () => {
    const skipped = "skipped filesystem/bad: malformed tool definition (inputSchema.type: Invalid input: expected object, received string)";
    answer(() => status(), () => okTest({ warnings: [skipped] }));
    render(<McpSection clientKey="k" />);
    await screen.findByText("mcp servers (2)");

    fireEvent.click(testButton());
    expect(apiMock).toHaveBeenCalledWith(TEST_PATH, "k", TEST_INIT);
    const result = await screen.findByText("ok · 212 ms · filesystem 1.1.0 · 2 tools");
    expect(result.className).toContain("ok-count");
    expect(screen.getByText("1 definition skipped:").className).toContain("mcp-warn");
    expect(screen.getByText(skipped)).toBeTruthy();
    // the list follows the test, so the state cell reflects the connection it opened
    await waitFor(() => expect(lists()).toBe(2));
  });

  it("counts several skipped definitions", async () => {
    answer(() => status(), () => okTest({ warnings: ["skipped filesystem/a: malformed tool definition (name: too small)", "skipped filesystem/#9: malformed tool definition (definition: invalid)"] }));
    render(<McpSection clientKey="k" />);
    await screen.findByText("mcp servers (2)");
    fireEvent.click(testButton());
    expect(await screen.findByText("2 definitions skipped:")).toBeTruthy();
  });

  it("keeps the button busy until the test answers", async () => {
    let release!: (v: unknown) => void;
    answer(() => status(), () => new Promise((r) => (release = r)));
    render(<McpSection clientKey="k" />);
    await screen.findByText("mcp servers (2)");
    const btn = testButton();
    fireEvent.click(btn);
    await waitFor(() => expect(btn.disabled).toBe(true));
    expect(btn.textContent).toBe("testing…");
    release(okTest());
    await screen.findByText(/ok · 212 ms/);
    expect(btn.disabled).toBe(false);
  });

  it("shows a failed test with the server's error", async () => {
    answer(() => status(), () => ({ ok: false, error: 'server "github" exited before the handshake (code 1)', tools: [], duration_ms: 30_120 }));
    render(<McpSection clientKey="k" />);
    await screen.findByText("mcp servers (2)");
    fireEvent.click(testButton());
    const result = await screen.findByText("failed · 30.1 s");
    expect(result.className).toContain("fail-count");
    expect(screen.getByText('server "github" exited before the handshake (code 1)').className).toContain("err");
  });

  it("shows a test request that itself failed, not an empty result", async () => {
    answer(() => status(), () => Promise.reject(new Error('no MCP server named "filesystem"')));
    render(<McpSection clientKey="k" />);
    await screen.findByText("mcp servers (2)");
    fireEvent.click(testButton());
    const line = await screen.findByText('test failed: no MCP server named "filesystem"');
    expect(line.className).toContain("err");
    expect(screen.queryByText(/ok ·/)).toBeNull();
    expect(screen.queryByText(/failed ·/)).toBeNull();
  });

  it("shows config-file errors above the list", async () => {
    answer(() => status({ errors: [{ name: "typo", error: 'mcp.json: "typo": url must be a string' }] }));
    render(<McpSection clientKey="k" />);
    await screen.findByText("mcp servers (2)");
    const block = screen.getByText("mcp config errors (1)").parentElement as HTMLElement;
    expect(within(block).getByText('typo — mcp.json: "typo": url must be a string').className).toContain("err");
  });

  it("says so when no server is configured", async () => {
    answer(() => status({ servers: [] }));
    render(<McpSection clientKey="k" />);
    expect(await screen.findByText("no MCP servers configured")).toBeTruthy();
    expect(screen.getByText("mcp servers (0)")).toBeTruthy();
  });

  it("refresh refetches the list", async () => {
    answer(() => status());
    render(<McpSection clientKey="k" />);
    await screen.findByText("mcp servers (2)");
    fireEvent.click(screen.getByText("refresh"));
    await waitFor(() => expect(lists()).toBe(2));
  });

  it("surfaces a load error with a retry button that refetches", async () => {
    apiMock.mockRejectedValueOnce(new Error("HTTP 502")).mockImplementation((path: string) =>
      path === LIST ? Promise.resolve(status()) : Promise.reject(new Error(`unexpected api call: ${path}`)),
    );
    render(<McpSection clientKey="k" />);
    const err = await screen.findByText(/HTTP 502/);
    expect(err.textContent).toContain("retry");
    fireEvent.click(screen.getByText("retry"));
    await waitFor(() => expect(screen.queryByText(/HTTP 502/)).toBeNull());
    expect(screen.getByText("mcp servers (2)")).toBeTruthy();
  });
});
