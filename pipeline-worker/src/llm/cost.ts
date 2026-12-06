// USD per 1M tokens [input, output], keyed by base model id.
// ponytail: static list prices; verify against openai.com/api/pricing and
// aws.amazon.com/bedrock/pricing before quoting a number. Claude rows are
// Anthropic's first-party rates (2026-11), which Bedrock global endpoints match;
// regional prefixes add 10%. Haiku 5.5's >100K-token tier is ignored.
// Unknown models log cost_usd: null rather than a wrong number.
const PRICES: Record<string, [number, number]> = {
  'gpt-4o': [2.5, 10],
  'gpt-4o-mini': [0.15, 0.6],
  'claude-opus-5-5': [4, 20],
  'claude-sonnet-5-5': [2, 10],
  'claude-haiku-5-5': [0.1, 0.5],
};

const REGIONAL_PREFIX = /^(us|eu|jp|au|apac)\./;

export function estimateCostUsd(modelId: string, inputTokens: number, outputTokens: number): number | null {
  // "global.anthropic.claude-opus-5-5" -> "claude-opus-5-5"
  const base = modelId.replace(/^(global|us|eu|jp|au|apac)\./, '').replace(/^anthropic\./, '');
  const price = PRICES[base];
  if (!price) return null;
  const premium = REGIONAL_PREFIX.test(modelId) ? 1.1 : 1;
  return ((inputTokens * price[0] + outputTokens * price[1]) / 1_000_000) * premium;
}

export interface LlmCallRecord {
  agent: string;
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  latency_ms: number;
  cost_usd: number | null;
  cached: boolean;
  ok: boolean;
}

// One JSON line per LLM call, so CloudWatch / grep / jq can aggregate cost and
// latency per agent, provider and model.
export function logLlmCall(rec: LlmCallRecord): LlmCallRecord {
  console.log(JSON.stringify({ event: 'llm_call', ...rec }));
  return rec;
}

// Hard cap on what one job may spend. Agents report each call through
// BaseAgent.onLlmCall; callers check exceeded() before starting the next
// call, so a job overshoots by at most one call. Cached calls cost nothing.
// Unknown-price models only count tokens.
export class Budget {
  costUsd = 0;
  tokens = 0;
  constructor(readonly maxUsd: number, readonly maxTokens: number) {}
  record = (rec: LlmCallRecord) => {
    if (rec.cached) return;
    this.tokens += rec.input_tokens + rec.output_tokens;
    this.costUsd += rec.cost_usd ?? 0;
  };
  exceeded(): boolean {
    return this.costUsd >= this.maxUsd || this.tokens >= this.maxTokens;
  }
  spent() {
    return { cost_usd: Math.round(this.costUsd * 1e6) / 1e6, tokens: this.tokens };
  }
}
