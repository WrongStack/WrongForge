/**
 * Models: the live list, the catalog, and the lineage a default-model task
 * falls back along.
 *
 * Live model list — GET {api}/v1/models (Anthropic Models API). With an OAuth
 * session it uses the same OAuth signing scheme: Bearer + anthropic-beta +
 * anthropic-version; with ANTHROPIC_API_KEY it is a plain API-key request,
 * like every other call in that mode. This keeps the app correct even when
 * the static list goes stale.
 *
 * A new generation arrives behind a plan gate before it is everywhere
 * (Claude Code 2.1.354: Opus 5.6 and Sonnet 5.6 are "off at first" on
 * Enterprise plans until an admin turns them on, while every other plan is
 * moved to them). WrongForge defaults to the newest generation like Claude
 * Code does, and steps a default-model task down to the previous one when the
 * account cannot use it (modelUnavailableReason / resolveDefaultModel below).
 */

import type { ClaudeOAuth } from "./oauth.js";
import { PROTOCOL } from "./oauth.js";

export interface ModelEntry {
  id: string;
  display_name: string;
  created_at: string;
}

function apiBase(): string {
  // same convention as the provider: ANTHROPIC_BASE_URL may include "/v1"
  const raw = process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com/v1";
  return raw.replace(/\/+$/, "").replace(/\/v1$/, "");
}

export async function fetchModelList(
  oauth: ClaudeOAuth,
): Promise<{ ok: true; models: ModelEntry[] } | { ok: false; error: string }> {
  try {
    // Same credential choice as createClaudeClient (provider.ts): an API key
    // bypasses OAuth entirely, so asking the OAuth client for a token here
    // would leave the documented "alternative without OAuth" setup unable to
    // list models at all.
    const apiKey = process.env.ANTHROPIC_API_KEY;
    const headers: Record<string, string> = apiKey
      ? { "x-api-key": apiKey, "anthropic-version": PROTOCOL.anthropicVersion }
      : {
          authorization: `Bearer ${await oauth.getAccessToken()}`,
          "anthropic-beta": PROTOCOL.oauthBeta,
          "anthropic-version": PROTOCOL.anthropicVersion,
        };
    const models: ModelEntry[] = [];
    let after: string | undefined;
    // pagination: has_more / first_id-last_id
    for (let page = 0; page < 10; page++) {
      const url = new URL(`${apiBase()}/v1/models`);
      url.searchParams.set("limit", "100");
      if (after) url.searchParams.set("after_id", after);
      const res = await fetch(url, { headers });
      if (res.status !== 200) {
        const text = await res.text();
        return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 200)}` };
      }
      const json: any = await res.json();
      for (const m of json.data ?? []) {
        if (m?.type === "model" && typeof m.id === "string") {
          models.push({
            id: m.id,
            display_name: m.display_name ?? m.id,
            created_at: m.created_at ?? "",
          });
        }
      }
      if (!json.has_more || !json.last_id) break;
      after = json.last_id;
    }
    // newest first
    models.sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""));
    return { ok: true, models };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// ------------------------------------------------------------------- catalog
// The lineup mirrors what Claude Code serves (platform.claude.com/docs/en/
// models/overview plus the CC release notes quoted per entry). Dateless IDs
// are pinned snapshots; the /models command queries GET /v1/models live.

/** The Sonnet generation Claude Code itself defaults to (CC 2.1.354). */
export const DEFAULT_MODEL = "claude-sonnet-5-6";

export const KNOWN_MODELS: Record<string, string> = {
  // current-generation defaults (the four an orchestrator usually picks)
  "claude-sonnet-5-6": "balanced default — coding and agent work ($2/$10 per MTok, 1M context)",
  "claude-opus-5-6": "Anthropic's recommendation for most workloads ($4/$20 per MTok, 1M context)",
  "claude-fable-5-2": "current default Fable — deepest reasoning ($8/$40 per MTok, $0.20 cache reads; CC 2.1.325 release notes)",
  "claude-mythos-5-2": "latest Mythos generation",
  "claude-haiku-5-5": "fast and economical, high volume ($0.10/$0.50 per MTok)",
  // prior generations still served by the API
  "claude-sonnet-5-5": "previous Sonnet generation — the default before 5.6 ($2/$10 per MTok)",
  "claude-opus-5-5": "previous Opus generation ($4/$20 per MTok)",
  "claude-sonnet-5": "first Sonnet 5 generation; superseded by 5-5",
  "claude-sonnet-4-6": "prior-generation Sonnet",
  "claude-sonnet-4-5-2": "prior-generation Sonnet 4.5 refresh",
  "claude-opus-5": "first Opus 5 generation; superseded by 5-5",
  "claude-opus-4-8": "Opus 4.8 (pre-5.x flagship)",
  "claude-opus-4-7": "prior Opus generation",
  "claude-opus-4-6": "prior Opus generation",
  "claude-opus-4-5-2": "prior-generation Opus 4.5 refresh",
  "claude-fable-5": "first Fable generation",
  "claude-fable-5-1": "prior Fable generation — long agent runs ($10/$50 per MTok)",
  "claude-mythos-5": "first Mythos generation",
  "claude-mythos-5-1": "prior Mythos generation",
  "claude-haiku-4-5-2": "Haiku 4.5 refresh",
};

// ------------------------------------------------------------------ lineage
/**
 * The generation before a model: where a task on the server's DEFAULT model
 * continues when the account cannot use it. Claude Code 2.1.352 does the same
 * for its aliases ("turns now move to the previous one" when a gateway
 * refuses the newest model). A model the request named is never swapped, and
 * a model absent here has nothing to step down to.
 */
export const PREVIOUS_GENERATION: Readonly<Record<string, string>> = {
  "claude-sonnet-5-6": "claude-sonnet-5-5",
  "claude-opus-5-6": "claude-opus-5-5",
};

export function previousGeneration(model: string): string | undefined {
  return PREVIOUS_GENERATION[model];
}

export type ModelUnavailableReason = "not_found" | "permission_denied";

/**
 * Whether an upstream error text says the ACCOUNT cannot use the model it
 * named — the two shapes Claude Code's own classifier accepts (2.1.337
 * source: Qve = 404 not_found_error, ufe = 403 permission_error, both also
 * requiring "model:" in the message). Live text of the first shape
 * (2026-12-21): `404 {"type":"error","error":{"type":"not_found_error",
 * "message":"model: claude-sonnet-9-9"},"request_id":"…"}` — the SDK prefixes
 * the body with the status; a stream error carries the body alone, so the
 * status is optional but, when present, must agree with the error type.
 * Anything else — a 400 that names the model in a validation message, an
 * organization-wide 403, an overloaded 529 — is not an availability answer
 * and never triggers a step-down.
 */
export function modelUnavailableReason(errorText: string): ModelUnavailableReason | undefined {
  if (!errorText.includes("model:")) return undefined;
  const status = /^(\d{3})\s/.exec(errorText)?.[1];
  if (/"type":\s*"not_found_error"/.test(errorText) && (status === undefined || status === "404")) return "not_found";
  if (/"type":\s*"permission_error"/.test(errorText) && (status === undefined || status === "403")) return "permission_denied";
  return undefined;
}

// ------------------------------------------------------- learned availability

/**
 * How long an "unavailable" answer is trusted. Short on purpose: an admin
 * who enables the model is picked up again within minutes, and re-learning
 * costs one refused request that bills nothing. In-process only — a restart
 * starts from the catalog's own assumption.
 */
export const MODEL_UNAVAILABLE_TTL_MS = 10 * 60 * 1000;

const unavailableUntil = new Map<string, number>();

/** Records that the account could not use `model` (see modelUnavailableReason). */
export function noteModelUnavailable(model: string): void {
  unavailableUntil.set(model, Date.now() + MODEL_UNAVAILABLE_TTL_MS);
}

/** True while a recent answer says the account cannot use `model`. */
export function modelUnavailable(model: string, now: number = Date.now()): boolean {
  const until = unavailableUntil.get(model);
  if (until === undefined) return false;
  if (now >= until) {
    unavailableUntil.delete(model);
    return false;
  }
  return true;
}

/**
 * The model a task that runs on the server's default `model` should use: the
 * newest generation of its lineage the account is not known to lack. Call it
 * for the default only — a model the request named goes out as named.
 */
export function resolveDefaultModel(model: string, now: number = Date.now()): string {
  let m = model;
  for (let hops = 0; hops < 8; hops++) {
    // bounded: a cycle in the table must not spin
    if (!modelUnavailable(m, now)) break;
    const previous = PREVIOUS_GENERATION[m];
    if (!previous) break;
    m = previous;
  }
  return m;
}

/** Test isolation: forget every learned answer. */
export function resetModelAvailability(): void {
  unavailableUntil.clear();
}
