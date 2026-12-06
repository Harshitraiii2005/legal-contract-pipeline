// Runs one negotiation from the "negotiation:jobs" queue (enqueued by the
// gateway's POST /api/v1/negotiations). Progress goes to Postgres
// (negotiation_rounds, negotiation_runs) and to Redis channel
// "negotiation:<run_id>", which the gateway relays to the browser as SSE.

import { pool, writeAuditEvent } from '../db';
import { errorMessage } from '../utils/errors';
import { config } from '../config';
import { Budget } from '../llm/cost';
import { COUNTERPARTY_STYLES, type CounterpartyStyle } from '../prompts/negotiation';
import { createNegotiators } from './agents';
import { negotiate, pickClauses, type Negotiators, type RoundRecord } from './engine';
import { ensurePlaybook, rulesForClause } from './playbook';

export type NegotiationEvent =
  | { type: 'status'; status: string }
  | { type: 'round'; round: RoundRecord }
  | { type: 'done' }
  | { type: 'error'; message: string };

export type Publish = (runId: string, event: NegotiationEvent) => Promise<unknown>;

export async function runNegotiationJob(
  runId: string,
  publish: Publish,
  makeAgents: typeof createNegotiators = createNegotiators
): Promise<void> {
  // Claim the run atomically; a duplicate delivery of the same job finds it
  // no longer queued and does nothing.
  const claimed = await pool.query(
    `UPDATE negotiation_runs SET status = 'running', updated_at = now()
     WHERE id = $1 AND status = 'queued' RETURNING id`,
    [runId]
  );
  if (claimed.rowCount === 0) {
    console.warn(`[negotiation] run ${runId} is not queued; skipping`);
    return;
  }
  await publish(runId, { type: 'status', status: 'running' });

  let contractId = '';
  let ownerId = '';
  try {
    const { rows } = await pool.query(
      `SELECT r.contract_id, r.owner_id, r.config, c.raw_text,
              v.clauses, v.risk_scores, v.redline_edits, v.represented_party
       FROM negotiation_runs r
       JOIN contracts c ON c.id = r.contract_id
       JOIN reviews v ON v.contract_id = r.contract_id
       WHERE r.id = $1`,
      [runId]
    );
    if (!rows.length) throw new Error('run, contract or review not found');
    const row = rows[0];
    contractId = row.contract_id;
    ownerId = row.owner_id;
    const style: CounterpartyStyle = row.config?.counterparty_style in COUNTERPARTY_STYLES ? row.config.counterparty_style : 'balanced';
    const maxRounds = Math.min(5, Math.max(1, Number(row.config?.rounds) || 3));

    await ensurePlaybook(ownerId);
    const picked = pickClauses(row.raw_text, row.clauses ?? [], row.risk_scores ?? [], row.redline_edits ?? []);
    const clauses = [];
    for (const c of picked) clauses.push({ ...c, playbook: await rulesForClause(ownerId, c) });

    const budget = new Budget(config.negotiationMaxCostUsd, config.negotiationMaxTokens);
    const agents: Negotiators = makeAgents({ representedParty: row.represented_party || 'Client', style, budget });

    const result = await negotiate({
      contractText: row.raw_text,
      clauses,
      maxRounds,
      agents,
      budget,
      onRound: async (record) => {
        await pool.query(
          `INSERT INTO negotiation_rounds (run_id, round, payload) VALUES ($1, $2, $3)
           ON CONFLICT (run_id, round) DO UPDATE SET payload = EXCLUDED.payload`,
          [runId, record.round, JSON.stringify(record)]
        );
        await publish(runId, { type: 'round', round: record });
      },
    });

    await pool.query(
      `UPDATE negotiation_runs
       SET status = 'completed', result = $2, stop_reason = $3, cost_usd = $4, tokens = $5, updated_at = now()
       WHERE id = $1`,
      [runId, JSON.stringify(result), result.stop_reason, result.spent.cost_usd, result.spent.tokens]
    );
    await publish(runId, { type: 'done' });
    await writeAuditEvent(contractId, 'negotiation_complete', ownerId, null, 'negotiation', {
      run_id: runId,
      stop_reason: result.stop_reason,
      rounds_run: result.rounds_run,
      cost_usd: result.spent.cost_usd,
      tokens: result.spent.tokens,
    });
    console.log(`[negotiation] run ${runId} completed (${result.stop_reason}, ${result.rounds_run} rounds, $${result.spent.cost_usd})`);
  } catch (err) {
    const message = String(errorMessage(err) ?? err).slice(0, 500);
    console.error(`[negotiation] run ${runId} failed: ${message}`);
    await pool
      .query(`UPDATE negotiation_runs SET status = 'failed', error = $2, updated_at = now() WHERE id = $1`, [runId, message])
      .catch((e) => console.error(`[negotiation] could not mark run failed: ${e.message}`));
    await publish(runId, { type: 'error', message }).catch(() => {});
  }
}
