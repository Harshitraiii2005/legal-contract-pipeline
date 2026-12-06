import { generateText, generateObject, type LanguageModelUsage } from 'ai';
import { errorMessage } from '../utils/errors';
import type { ZodTypeAny, z } from 'zod';
import { SHARED_SYSTEM_PROMPT } from '../prompts/shared';
import { hashPrompt, getCachedResponse, setCachedResponse } from '../services/llm-cache';
import { createLLMProvider, type LLMProvider } from '../llm/provider';
import { estimateCostUsd, logLlmCall, type LlmCallRecord } from '../llm/cost';

// The smallest context window among supported models (gpt-4o, 128K). Used
// only as a backstop so a request can't ask for more output than fits
// alongside its input.
const CONTEXT_WINDOW_TOKENS = 128_000;

export abstract class BaseAgent {
  abstract readonly agentName: string;
  protected maxTokens: number = 4096;
  protected llm: LLMProvider;
  // Called with every logged call (e.g. Budget.record for a spend cap).
  onLlmCall?: (rec: LlmCallRecord) => void;

  constructor(llm: LLMProvider = createLLMProvider()) {
    this.llm = llm;
  }

  // Claude on Bedrock rejects sampling params (the provider drops them with a
  // warning per call); only send temperature where it's honoured.
  private temperatureFor(temperature: number): number | undefined {
    return this.llm.name === 'openai' ? temperature : undefined;
  }

  private logCall(started: number, usage: LanguageModelUsage | undefined, ok: boolean, cached = false) {
    const input = usage?.inputTokens ?? 0;
    const output = usage?.outputTokens ?? 0;
    const rec = logLlmCall({
      agent: this.agentName,
      provider: this.llm.name,
      model: this.llm.modelId,
      input_tokens: input,
      output_tokens: output,
      latency_ms: Date.now() - started,
      cost_usd: cached ? 0 : estimateCostUsd(this.llm.modelId, input, output),
      cached,
      ok,
    });
    this.onLlmCall?.(rec);
  }

  abstract execute(state: unknown): Promise<unknown>;

  protected systemPrompt(): string {
    return SHARED_SYSTEM_PROMPT;
  }

  private safeMaxTokens(sysPrompt: string, userPrompt: string, maxTokens?: number): number {
    // Keep requested output within what's left of the context window after
    // the input, so a large contract can't silently produce a request that
    // gets rejected for exceeding the model's context limit.
    const estimatedInput = Math.ceil((sysPrompt.length + userPrompt.length) / 4);
    const safeMaxTokens = Math.max(256, CONTEXT_WINDOW_TOKENS - estimatedInput - 1000);
    return Math.min(maxTokens || this.maxTokens, safeMaxTokens);
  }

  protected async callLlm(
    userPrompt: string,
    systemOverride?: string,
    temperature: number = 0.0,
    maxTokens?: number
  ): Promise<string> {
    const sysPrompt = systemOverride || this.systemPrompt();
    const finalMaxTokens = this.safeMaxTokens(sysPrompt, userPrompt, maxTokens);

    const promptHash = hashPrompt([this.llm.modelId, sysPrompt, userPrompt, temperature, finalMaxTokens]);
    const cached = getCachedResponse(promptHash);
    if (cached) {
      this.logCall(Date.now(), undefined, true, true);
      return cached;
    }

    // Call OpenAI with retries via the Vercel AI SDK
    let lastError: unknown;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const started = Date.now();
      try {
        const response = await generateText({
          model: this.llm.model,
          system: sysPrompt,
          prompt: userPrompt,
          temperature: this.temperatureFor(temperature),
          maxOutputTokens: finalMaxTokens,
        });

        const content = response.text || '';
        this.logCall(started, response.usage, true);
        setCachedResponse(promptHash, content);
        return content;
      } catch (err) {
        this.logCall(started, undefined, false);
        lastError = err;
        console.warn(`[llm_call_retry] Agent: ${this.agentName}, Attempt: ${attempt}, Error: ${err}`);
        await new Promise((resolve) => setTimeout(resolve, Math.pow(2, attempt) * 1000));
      }
    }

    throw lastError;
  }

  // Schema-validated structured output. Replaces the old callLlmJson, which
  // found JSON by brace-matching the raw text and had no guarantee the
  // result matched the shape callers expected — malformed or
  // partially-shaped responses only surfaced as a downstream crash or, worse,
  // silently wrong data. generateObject asks the model for output
  // constrained to `schema` (via OpenAI's native structured-output mode)
  // and validates it with zod before returning; on a validation failure
  // it's retried with the validation error appended to the prompt.
  protected async callLlmObject<T extends ZodTypeAny>(
    userPrompt: string,
    schema: T,
    options?: { systemOverride?: string; temperature?: number; maxTokens?: number; maxRetries?: number }
  ): Promise<z.infer<T>> {
    const sysPrompt = options?.systemOverride || this.systemPrompt();
    const temperature = options?.temperature ?? 0.0;
    const maxRetries = options?.maxRetries ?? 2;
    const finalMaxTokens = this.safeMaxTokens(sysPrompt, userPrompt, options?.maxTokens);

    let prompt = userPrompt;
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const promptHash = hashPrompt(['object', this.llm.modelId, sysPrompt, prompt, temperature, finalMaxTokens]);
      const cached = getCachedResponse(promptHash);
      if (cached) {
        this.logCall(Date.now(), undefined, true, true);
        return schema.parse(JSON.parse(cached));
      }

      const started = Date.now();
      try {
        const { object, usage } = await generateObject({
          model: this.llm.model,
          system: sysPrompt,
          prompt,
          schema,
          temperature: this.temperatureFor(temperature),
          maxOutputTokens: finalMaxTokens,
        });
        this.logCall(started, usage, true);
        setCachedResponse(promptHash, JSON.stringify(object));
        return object as z.infer<T>;
      } catch (err) {
        this.logCall(started, undefined, false);
        lastError = err;
        console.warn(
          `[llm_object_validation_failed_retrying] Agent: ${this.agentName}, Attempt: ${attempt + 1}, Error: ${errorMessage(err)}`
        );
        prompt =
          userPrompt +
          `\n\nCRITICAL: Your previous response did not match the required output schema. ` +
          `Error: ${errorMessage(err)}. Return output that matches the schema exactly.`;
      }
    }

    throw lastError;
  }
}
