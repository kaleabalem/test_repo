import "server-only";

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";

import type { Store } from "@/lib/db";
import type { ID, LlmUsage, Period } from "@/lib/db/types";
import { anthropicConfigured, deepModel, fastModel } from "@/lib/env";

import { costMicros, type TokenUsage } from "./pricing";

let cached: Anthropic | null = null;

/** The Anthropic client, or null when no API key is configured (the app then uses its rules engine only). */
export function anthropic(): Anthropic | null {
  if (!anthropicConfigured()) return null;
  if (!cached) cached = new Anthropic({ maxRetries: 3, timeout: 10 * 60 * 1000 });
  return cached;
}

export const llmAvailable = (): boolean => anthropicConfigured();

export class LlmError extends Error {
  constructor(
    message: string,
    readonly kind: "not_configured" | "refusal" | "truncated" | "invalid_output" | "rate_limited" | "auth" | "api",
    readonly retryable = false,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

export interface LlmScope {
  client_id?: ID | null;
  entity_id?: ID | null;
  period?: Period | null;
  job_id?: ID | null;
}

export type ContentBlock =
  | { type: "text"; text: string; cache_control?: { type: "ephemeral" } }
  | {
      type: "document";
      source: { type: "base64"; media_type: "application/pdf"; data: string };
      title?: string;
      cache_control?: { type: "ephemeral" };
    };

export interface StructuredCall<S extends z.ZodType> {
  task: LlmUsage["task"];
  /** fast: extraction and bulk classification. deep: tie-outs, settlement audits and commentary. */
  tier: "fast" | "deep";
  effort?: "low" | "medium" | "high";
  /**
   * System prompt as ordered blocks. Put what never changes first. The last block
   * marked `cache` ends the cached prefix (an entity's chart of accounts and
   * standing rules), so every later call for that entity reads it at a fraction
   * of the price.
   */
  system: { text: string; cache?: boolean }[];
  content: ContentBlock[];
  schema: S;
  maxTokens?: number;
  scope?: LlmScope;
}

export interface StructuredResult<T> {
  data: T;
  model: string;
  usage: TokenUsage;
  cost_micros: number;
}

/**
 * One Claude call with a strict JSON schema.
 *
 * - Structured outputs guarantee the reply parses against `schema`.
 * - Server-side fallbacks are on: if the requested model declines, the API
 *   re-runs the request on a fallback model inside the same call.
 * - A refusal, a truncated reply or a reply that fails validation is an error.
 *   Nothing downstream ever sees a partial or guessed result.
 * - Token usage and cost are recorded per client, entity and month.
 */
export async function callStructured<S extends z.ZodType>(
  store: Store,
  call: StructuredCall<S>,
): Promise<StructuredResult<z.infer<S>>> {
  const client = anthropic();
  if (!client) throw new LlmError("ANTHROPIC_API_KEY is not set.", "not_configured");
  const requested = call.tier === "deep" ? deepModel() : fastModel();

  let message;
  try {
    // Streamed so long extractions do not hit HTTP timeouts; the SDK assembles the final message.
    message = await client.beta.messages
      .stream({
        model: requested,
        max_tokens: call.maxTokens ?? 16_000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: call.system.map((b) => ({
          type: "text" as const,
          text: b.text,
          ...(b.cache ? { cache_control: { type: "ephemeral" as const } } : {}),
        })),
        messages: [{ role: "user", content: call.content }],
        output_config: {
          effort: call.effort ?? "medium",
          format: betaZodOutputFormat(call.schema),
        },
      })
      .finalMessage();
  } catch (err) {
    throw toLlmError(err);
  }

  const usage: TokenUsage = {
    input_tokens: message.usage.input_tokens ?? 0,
    output_tokens: message.usage.output_tokens ?? 0,
    cache_read_tokens: message.usage.cache_read_input_tokens ?? 0,
    cache_write_tokens: message.usage.cache_creation_input_tokens ?? 0,
  };
  const model = message.model || requested;
  const cost = costMicros(model, usage);
  // Usage is recorded even when the reply is unusable: it was still paid for.
  await store
    .insert("llm_usage", [
      {
        client_id: call.scope?.client_id ?? null,
        entity_id: call.scope?.entity_id ?? null,
        period: call.scope?.period ?? null,
        job_id: call.scope?.job_id ?? null,
        task: call.task,
        model,
        ...usage,
        cost_micros: cost,
      },
    ])
    .catch(() => undefined);

  if (message.stop_reason === "refusal") {
    throw new LlmError("Claude declined this request. Nothing was changed.", "refusal");
  }
  if (message.stop_reason === "max_tokens") {
    throw new LlmError("The reply was cut off before it finished. Try a smaller batch.", "truncated", true);
  }
  const parsed = message.parsed_output;
  if (parsed === null || parsed === undefined) {
    throw new LlmError("Claude returned output that did not match the required schema.", "invalid_output", true);
  }
  return { data: parsed as z.infer<S>, model, usage, cost_micros: cost };
}

export function toLlmError(err: unknown): LlmError {
  if (err instanceof LlmError) return err;
  if (err instanceof Anthropic.RateLimitError) {
    return new LlmError("Claude API rate limit reached. The job can be resumed in a minute.", "rate_limited", true);
  }
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return new LlmError("The Anthropic API key was rejected. Check ANTHROPIC_API_KEY.", "auth");
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new LlmError("Could not reach the Claude API. The job can be resumed.", "api", true);
  }
  if (err instanceof Anthropic.APIError) {
    const retryable = typeof err.status === "number" && err.status >= 500;
    return new LlmError(`Claude API error${err.status ? ` ${err.status}` : ""}: ${err.message}`, "api", retryable);
  }
  return new LlmError(err instanceof Error ? err.message : "Unknown Claude API error.", "api");
}
