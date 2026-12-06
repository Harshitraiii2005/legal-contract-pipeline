import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { CLAUSE_TYPES } from '../prompts/extraction';

// db.ts builds its pool from DATABASE_URL at import time, so point it at the
// test database before anything imports it (project modules are imported
// dynamically below for that reason).
const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
process.env.LLM_CACHE_FILE = path.join(os.tmpdir(), `concord-llm-cache-${process.pid}.json`);

test('default playbook rules are valid and unique per clause type', async () => {
  const { DEFAULT_PLAYBOOK } = await import('./playbook');
  const keys = new Set<string>();
  for (const r of DEFAULT_PLAYBOOK) {
    assert.ok((CLAUSE_TYPES as readonly string[]).includes(r.clause_type), `unknown clause type ${r.clause_type}`);
    assert.ok(r.title.length <= 200 && r.guidance.trim() && r.fallback.trim(), `incomplete rule ${r.title}`);
    const key = `${r.clause_type}/${r.title}`;
    assert.ok(!keys.has(key), `duplicate rule ${key}`);
    keys.add(key);
  }
});

// End to end against a real, migrated Postgres (e.g. the compose database):
// seeding, pgvector retrieval, persistence, events and idempotency, with
// scripted agents so no LLM is called.
test('negotiation job persists rounds, result, playbook and events', { skip: !url && 'TEST_DATABASE_URL not set' }, async () => {
  const { pool } = await import('../db');
  const { runNegotiationJob } = await import('./job');
  const { rulesForClause, DEFAULT_PLAYBOOK } = await import('./playbook');
  after(() => pool.end());

  const owner = `test-${crypto.randomUUID()}`;
  const contractId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const cap = "The Supplier's total liability under this Agreement shall not exceed one hundred dollars.";
  const text = `AGREEMENT\n\n1. ${cap}\n\n2. Notices go to the addresses above.`;
  const ourCap = "Each party's total liability shall not exceed the fees paid in the prior twelve months.";

  await pool.query(`INSERT INTO contracts (id, owner_id, name, raw_text, status) VALUES ($1, $2, 'test.txt', $3, 'awaiting_approval')`, [contractId, owner, text]);
  await pool.query(
    `INSERT INTO reviews (id, contract_id, clauses, risk_scores, redline_edits, represented_party) VALUES ($1, $2, $3, $4, '[]', 'Customer')`,
    [
      crypto.randomUUID(),
      contractId,
      JSON.stringify([{ id: 1, type: 'limitation_of_liability', heading: 'Liability', text: cap }]),
      JSON.stringify([{ clause_id: 1, score: 85, severity: 'critical', reasoning: '', flags: [] }]),
    ]
  );
  await pool.query(`INSERT INTO negotiation_runs (id, contract_id, owner_id, config) VALUES ($1, $2, $3, $4)`, [
    runId,
    contractId,
    owner,
    JSON.stringify({ rounds: 2, counterparty_style: 'aggressive' }),
  ]);

  try {
    const events: any[] = [];
    const publish = async (id: string, e: any) => {
      assert.equal(id, runId);
      events.push(e);
    };
    let ruleIdsShown: string[] = [];
    const fakeAgents = (opts: any) => {
      assert.equal(opts.representedParty, 'Customer');
      assert.equal(opts.style, 'aggressive');
      return {
        ours: async (v: any) => {
          ruleIdsShown = v.clauses[0].playbook.map((r: any) => r.id);
          return [{ clause_id: 1, action: 'counter' as const, text: ourCap, rationale: 'cap', citations: ['shall not exceed one hundred dollars'], confidence: 0.9, playbook_rule_ids: [] }];
        },
        counterparty: async () => [{ clause_id: 1, action: 'accept' as const, text: '', rationale: 'fine', citations: [], confidence: 0.8, playbook_rule_ids: [] }],
        mediator: async () => [],
      };
    };

    await runNegotiationJob(runId, publish, fakeAgents);

    const run = (await pool.query('SELECT status, result, stop_reason FROM negotiation_runs WHERE id = $1', [runId])).rows[0];
    assert.equal(run.status, 'completed', JSON.stringify(run));
    assert.equal(run.stop_reason, 'settled');
    assert.ok(run.result.most_likely_deal.includes(ourCap));
    // Seeded rules for the clause's type were shown and are what decisions will nudge.
    assert.ok(ruleIdsShown.length >= 2);
    assert.deepEqual(run.result.clauses[0].playbook_rule_ids.sort(), [...ruleIdsShown].sort());

    const rounds = await pool.query('SELECT round FROM negotiation_rounds WHERE run_id = $1', [runId]);
    assert.equal(rounds.rowCount, 1);
    assert.deepEqual(events.map((e) => e.type), ['status', 'round', 'done']);

    const seeded = await pool.query('SELECT count(*)::int AS n FROM playbook_rules WHERE owner_id = $1', [owner]);
    assert.equal(seeded.rows[0].n, DEFAULT_PLAYBOOK.length);
    const termination = await rulesForClause(owner, { type: 'termination', heading: 'Term', original_text: 'Either party may end this.' });
    assert.ok(termination.length > 0 && termination[0].clause_type === 'termination');

    const audit = await pool.query(`SELECT 1 FROM audit.audit_logs WHERE contract_id = $1 AND event_type = 'negotiation_complete'`, [contractId]);
    assert.equal(audit.rowCount, 1);

    // A duplicate delivery of the same job is a no-op.
    events.length = 0;
    await runNegotiationJob(runId, publish, fakeAgents);
    assert.deepEqual(events, []);
  } finally {
    await pool.query('DELETE FROM audit.audit_logs WHERE contract_id = $1', [contractId]);
    await pool.query('DELETE FROM negotiation_runs WHERE contract_id = $1', [contractId]);
    await pool.query('DELETE FROM reviews WHERE contract_id = $1', [contractId]);
    await pool.query('DELETE FROM contracts WHERE id = $1', [contractId]);
    await pool.query('DELETE FROM playbook_rules WHERE owner_id = $1', [owner]);
  }
});
