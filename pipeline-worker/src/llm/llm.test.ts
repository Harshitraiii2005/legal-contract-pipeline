import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';
import { config } from '../config';
import { createLLMProvider, type LLMProvider } from './provider';
import { estimateCostUsd, Budget, type LlmCallRecord } from './cost';

// Keep test calls out of the committed eval cache.
process.env.LLM_CACHE_FILE = path.join(os.tmpdir(), `concord-llm-cache-${process.pid}.json`);

test('LLM_PROVIDER selects the implementation', () => {
  const openai = createLLMProvider({ ...config, llmProvider: 'openai', openaiModel: 'gpt-4o' });
  assert.equal(openai.name, 'openai');
  assert.equal(openai.modelId, 'gpt-4o');

  const bedrock = createLLMProvider({ ...config, llmProvider: 'bedrock', bedrockModel: 'global.anthropic.claude-opus-5-5' });
  assert.equal(bedrock.name, 'bedrock');
  assert.equal(bedrock.modelId, 'global.anthropic.claude-opus-5-5');

  assert.throws(() => createLLMProvider({ ...config, llmProvider: 'groq' }), /LLM_PROVIDER/);
});

test('cost estimate uses list price, strips Bedrock prefixes, adds regional premium', () => {
  // gpt-4o: $2.50 in / $10 out per 1M
  assert.equal(estimateCostUsd('gpt-4o', 1_000_000, 100_000), 3.5);
  // Opus 5.5: $4 / $20; global has no premium, us. adds 10%
  assert.equal(estimateCostUsd('global.anthropic.claude-opus-5-5', 1_000_000, 0), 4);
  assert.ok(Math.abs(estimateCostUsd('us.anthropic.claude-opus-5-5', 1_000_000, 0)! - 4.4) < 1e-9);
  assert.equal(estimateCostUsd('some-unknown-model', 10, 10), null);
});

test('BaseAgent logs tokens, latency and cost for every call', async () => {
  // Imported after LLM_CACHE_FILE is set, so the cache module picks it up.
  const { BaseAgent } = await import('../agents/base-agent');

  const mock = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: 'text', text: '{"answer":42}' }],
      finishReason: { unified: 'stop', raw: undefined },
      usage: {
        inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 200, text: 200, reasoning: 0 },
      },
      warnings: [],
    }),
  });
  const llm: LLMProvider = { name: 'openai', modelId: 'gpt-4o', model: mock };

  class ProbeAgent extends BaseAgent {
    readonly agentName = 'probe';
    async execute() {}
    ask(prompt: string) {
      return this.callLlmObject(prompt, z.object({ answer: z.number() }));
    }
  }

  const lines: string[] = [];
  const original = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    const out = await new ProbeAgent(llm).ask(`unique prompt ${Date.now()}`);
    assert.deepEqual(out, { answer: 42 });
  } finally {
    console.log = original;
  }

  const record = lines.map((l) => JSON.parse(l)).find((r) => r.event === 'llm_call');
  assert.ok(record, 'expected an llm_call log line');
  assert.equal(record.agent, 'probe');
  assert.equal(record.provider, 'openai');
  assert.equal(record.input_tokens, 1000);
  assert.equal(record.output_tokens, 200);
  assert.equal(record.cost_usd, (1000 * 2.5 + 200 * 10) / 1_000_000);
  assert.equal(record.cached, false);
  assert.ok(record.latency_ms >= 0);
  // OpenAI gets temperature; the request carried it through.
  assert.equal(mock.doGenerateCalls[0].temperature, 0);
});

test('Budget sums tokens and cost, ignores cache hits, trips at either cap', () => {
  const call = (input: number, output: number, cost: number | null, cached = false): LlmCallRecord => ({
    agent: 'a', provider: 'openai', model: 'm', input_tokens: input, output_tokens: output, latency_ms: 1, cost_usd: cost, cached, ok: true,
  });
  const byCost = new Budget(0.5, 1_000_000);
  byCost.record(call(100, 50, 0.3));
  byCost.record(call(100, 50, 0, true));
  assert.deepEqual(byCost.spent(), { cost_usd: 0.3, tokens: 150 });
  assert.equal(byCost.exceeded(), false);
  byCost.record(call(10, 10, 0.2));
  assert.equal(byCost.exceeded(), true);

  const byTokens = new Budget(100, 1000);
  byTokens.record(call(900, 100, null)); // unknown price still counts tokens
  assert.equal(byTokens.exceeded(), true);
});
