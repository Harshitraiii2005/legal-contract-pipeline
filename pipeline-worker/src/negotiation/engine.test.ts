import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wordSimilarity } from '../utils/text-diff';
import {
  locateQuote,
  negotiate,
  pickClauses,
  type AgentView,
  type Move,
  type NegotiationClause,
  type Negotiators,
  type RoundRecord,
} from './engine';

const LIABILITY = "The Supplier's total liability under this Agreement shall not exceed one hundred dollars in aggregate.";
const TERMINATION = 'The Supplier may terminate this Agreement at any time without notice.';
const CONTRACT = `MASTER SERVICES AGREEMENT\n\n1. ${LIABILITY}\n\n2. ${TERMINATION}\n\n3. Notices go to the addresses above.`;

const RULE = { id: 'r-cap', clause_type: 'limitation_of_liability', title: 'Mutual cap', guidance: '12 months fees', fallback: '6 months', weight: 1.5 };

function clauses(): NegotiationClause[] {
  return pickClauses(
    CONTRACT,
    [
      { id: 1, type: 'limitation_of_liability', heading: 'Liability', text: LIABILITY },
      { id: 2, type: 'termination', heading: 'Termination', text: TERMINATION },
    ],
    [
      { clause_id: 1, score: 80, severity: 'critical', reasoning: '', flags: [] },
      { clause_id: 2, score: 60, severity: 'high', reasoning: '', flags: [] },
    ],
    []
  ).map((c) => ({ ...c, playbook: c.clause_id === 1 ? [RULE] : [] }));
}

const move = (clause_id: number, action: Move['action'], text = '', citations: string[] = [], confidence = 0.9, playbook_rule_ids: string[] = []): Move => ({
  clause_id,
  action,
  text,
  rationale: `${action} on ${clause_id}`,
  citations,
  confidence,
  playbook_rule_ids,
});

const OUR_CAP = "Each party's total liability under this Agreement shall not exceed the fees paid in the twelve months before the claim.";
const OUR_TERM = 'Either party may terminate this Agreement on thirty days written notice.';
const COMPROMISE_CAP = "Each party's total liability under this Agreement shall not exceed the fees paid in the six months before the claim.";
const CITE_CAP = 'shall not exceed one hundred dollars';
const CITE_TERM = 'terminate this Agreement at any time';

type Script = Partial<Record<keyof Negotiators, (view: AgentView) => Move[]>>;

// Agents that play from a per-round script and record what they were shown.
function scripted(rounds: Script[]) {
  const calls: Array<{ agent: string; round: number; clauseIds: number[] }> = [];
  const agent = (name: keyof Negotiators) => async (view: AgentView) => {
    calls.push({ agent: name, round: view.round, clauseIds: view.clauses.map((c) => c.clause_id) });
    const play = rounds[view.round - 1]?.[name];
    if (!play) throw new Error(`no script for ${name} in round ${view.round}`);
    return play(view);
  };
  const agents: Negotiators = { ours: agent('ours'), counterparty: agent('counterparty'), mediator: agent('mediator') };
  return { agents, calls };
}

const unlimited = { exceeded: () => false, spent: () => ({ cost_usd: 0, tokens: 0 }) };

test('wordSimilarity is 1 for identical text, 0 for disjoint, ignores case and spacing', () => {
  assert.equal(wordSimilarity('Net  30 days', 'net 30\ndays'), 1);
  assert.equal(wordSimilarity('alpha beta', 'gamma delta'), 0);
  assert.equal(wordSimilarity('a b c d', 'a b x y'), 0.5);
});

test('pickClauses keeps high-risk, locatable, non-overlapping clauses, riskiest first', () => {
  const picked = pickClauses(
    CONTRACT,
    [
      { id: 1, type: 'limitation_of_liability', heading: 'Liability', text: LIABILITY },
      { id: 2, type: 'termination', heading: 'Termination', text: TERMINATION },
      { id: 3, type: 'other', heading: 'Low risk', text: 'Notices go to the addresses above.' },
      { id: 4, type: 'other', heading: 'Not in contract', text: 'This sentence was never in the contract.' },
      { id: 5, type: 'other', heading: 'Duplicate', text: TERMINATION },
    ],
    [
      { clause_id: 1, score: 50, severity: 'high', reasoning: '', flags: [] },
      { clause_id: 2, score: 90, severity: 'critical', reasoning: '', flags: [] },
      { clause_id: 3, score: 10, severity: 'low', reasoning: '', flags: [] },
      { clause_id: 4, score: 95, severity: 'critical', reasoning: '', flags: [] },
      { clause_id: 5, score: 85, severity: 'critical', reasoning: '', flags: [] },
    ],
    [{ clause_id: 1, original_text: LIABILITY, revised_text: OUR_CAP, changes: [] }]
  );
  assert.deepEqual(picked.map((c) => c.clause_id), [2, 1]);
  assert.equal(CONTRACT.slice(picked[1].start, picked[1].end), LIABILITY);
  assert.equal(picked[1].suggested_redline, OUR_CAP);
});

test('locateQuote returns contract offsets, tolerates whitespace and case, rejects paraphrase', () => {
  const [cap] = clauses();
  const exact = locateQuote(CITE_CAP, cap)!;
  assert.equal(CONTRACT.slice(exact.start, exact.end), CITE_CAP);

  const loose = locateQuote('SHALL  NOT\nexceed one hundred', cap)!;
  assert.equal(loose.quote, 'shall not exceed one hundred');
  assert.equal(CONTRACT.slice(loose.start, loose.end), loose.quote);

  assert.equal(locateQuote('liability is capped at $100', cap), null);
  assert.equal(locateQuote('Supplier', cap), null); // too short to prove anything
});

test('clauses agreed in round 1 stop the run early with our text in the deal', async () => {
  const { agents, calls } = scripted([
    {
      ours: () => [move(1, 'counter', OUR_CAP, [CITE_CAP], 0.9, ['r-cap', 'made-up-rule']), move(2, 'counter', OUR_TERM, [CITE_TERM])],
      counterparty: () => [move(1, 'accept'), move(2, 'accept')],
    },
  ]);
  const rounds: RoundRecord[] = [];
  const result = await negotiate({ contractText: CONTRACT, clauses: clauses(), maxRounds: 3, agents, budget: unlimited, onRound: async (r) => void rounds.push(r) });

  assert.equal(result.stop_reason, 'settled');
  assert.equal(result.rounds_run, 1);
  assert.deepEqual(calls.map((c) => c.agent), ['ours', 'counterparty']); // no mediator needed
  assert.ok(result.clauses.every((c) => c.status === 'agreed'));
  assert.ok(result.most_likely_deal.includes(OUR_CAP) && result.most_likely_deal.includes(OUR_TERM));
  assert.ok(!result.most_likely_deal.includes(LIABILITY));
  assert.ok(result.most_likely_deal.startsWith('MASTER SERVICES AGREEMENT') && result.most_likely_deal.endsWith('addresses above.'));
  assert.deepEqual(result.worth_fighting, []); // we got everything

  const cap = result.clauses.find((c) => c.clause_id === 1)!;
  assert.deepEqual(cap.playbook_rule_ids, ['r-cap']); // invented rule id dropped
  // Accepting our text concedes exactly the gap between the two texts.
  assert.equal(cap.conceded.counterparty, Math.round((1 - wordSimilarity(LIABILITY, OUR_CAP)) * 1000) / 1000);
  assert.equal(cap.conceded.ours, 0);
  assert.ok(cap.leverage > 0.5);

  // The transcript cites the contract by offset.
  const cite = rounds[0].entries.find((e) => e.clause_id === 1)!.ours!.citations[0];
  assert.equal(CONTRACT.slice(cite.start, cite.end), CITE_CAP);
});

test('a round where neither side moves deadlocks the clause; the deal uses the compromise', async () => {
  const { agents } = scripted([
    {
      ours: () => [move(1, 'counter', OUR_CAP, [CITE_CAP], 0.9, ['r-cap']), move(2, 'counter', OUR_TERM, [CITE_TERM])],
      counterparty: () => [move(1, 'hold', '', [CITE_CAP]), move(2, 'accept')],
      mediator: (v) => {
        assert.deepEqual(v.clauses.map((c) => c.clause_id), [1]); // only contested clauses
        return [move(1, 'counter', COMPROMISE_CAP, [CITE_CAP], 0.8)];
      },
    },
    {
      ours: (v) => {
        assert.equal(v.clauses[0].compromise, COMPROMISE_CAP);
        return [move(1, 'hold')];
      },
      counterparty: () => [move(1, 'hold')],
    },
  ]);
  const result = await negotiate({ contractText: CONTRACT, clauses: clauses(), maxRounds: 3, agents, budget: unlimited });

  assert.equal(result.stop_reason, 'settled');
  assert.equal(result.rounds_run, 2);
  const cap = result.clauses.find((c) => c.clause_id === 1)!;
  assert.equal(cap.status, 'deadlocked');
  assert.equal(cap.final_text, COMPROMISE_CAP);
  assert.ok(result.most_likely_deal.includes(COMPROMISE_CAP));
  assert.equal(result.worth_fighting.length, 1);
  assert.equal(result.worth_fighting[0].clause_id, 1);
  assert.equal(cap.weight, 1.5); // from the playbook rule shown for the clause
  // Cited in round 1, not in round 2: the round-1 citation still counts.
  assert.deepEqual(cap.playbook_rule_ids, ['r-cap']);
  assert.equal(result.worth_fighting[0].score, Math.round(0.8 * cap.leverage * 1.5 * 1000) / 1000);
});

test('abstaining, low confidence, uncited counters and missing moves go to a human', async () => {
  const { agents } = scripted([
    {
      ours: () => [move(1, 'abstain', '', [], 0.2), move(2, 'counter', OUR_TERM, ['a paraphrase of the termination right'])],
    },
  ]);
  const result = await negotiate({ contractText: CONTRACT, clauses: clauses(), maxRounds: 3, agents, budget: unlimited });
  assert.equal(result.stop_reason, 'settled');
  assert.deepEqual(result.needs_human.map((h) => h.clause_id), [1, 2]);
  assert.match(result.needs_human[0].reason, /abstained/);
  assert.match(result.needs_human[1].reason, /verbatim quote/);
  assert.equal(result.most_likely_deal, CONTRACT); // untouched without a human decision

  const lowConfidence = scripted([{ ours: () => [move(1, 'counter', OUR_CAP, [CITE_CAP], 0.3)] }]);
  const r2 = await negotiate({ contractText: CONTRACT, clauses: clauses(), maxRounds: 3, agents: lowConfidence.agents, budget: unlimited });
  assert.match(r2.needs_human.find((h) => h.clause_id === 1)!.reason, /confidence 0.30/);
  assert.match(r2.needs_human.find((h) => h.clause_id === 2)!.reason, /no move/);
});

test('the budget cap stops the run before the next agent call', async () => {
  let callsMade = 0;
  const budget = { exceeded: () => callsMade >= 1, spent: () => ({ cost_usd: 1.23, tokens: 999 }) };
  const { agents, calls } = scripted([
    {
      ours: () => {
        callsMade++;
        return [move(1, 'counter', OUR_CAP, [CITE_CAP]), move(2, 'counter', OUR_TERM, [CITE_TERM])];
      },
      counterparty: () => [],
    },
  ]);
  const rounds: RoundRecord[] = [];
  const result = await negotiate({ contractText: CONTRACT, clauses: clauses(), maxRounds: 3, agents, budget, onRound: async (r) => void rounds.push(r) });
  assert.equal(result.stop_reason, 'budget');
  assert.deepEqual(calls.map((c) => c.agent), ['ours']);
  assert.equal(rounds.length, 1); // the partial round is still recorded
  assert.deepEqual(result.spent, { cost_usd: 1.23, tokens: 999 });
  // Our redlines were never answered: still open, original text in the deal.
  assert.ok(result.clauses.every((c) => c.status === 'open'));
  assert.equal(result.most_likely_deal, CONTRACT);
});

test('a run with nothing above the risk threshold makes no calls', async () => {
  const { agents, calls } = scripted([]);
  const result = await negotiate({ contractText: CONTRACT, clauses: [], maxRounds: 3, agents, budget: unlimited });
  assert.equal(result.stop_reason, 'nothing_to_negotiate');
  assert.equal(calls.length, 0);
});

test('worth-fighting ranks contested clauses by risk × leverage × weight', async () => {
  const { agents } = scripted([
    {
      ours: () => [move(1, 'counter', OUR_CAP, [CITE_CAP]), move(2, 'counter', OUR_TERM, [CITE_TERM])],
      counterparty: () => [move(1, 'hold'), move(2, 'hold')],
      mediator: () => [move(1, 'abstain', '', [], 0.9), move(2, 'abstain', '', [], 0.9)],
    },
  ]);
  const result = await negotiate({ contractText: CONTRACT, clauses: clauses(), maxRounds: 1, agents, budget: unlimited });
  assert.equal(result.stop_reason, 'max_rounds');
  assert.ok(result.clauses.every((c) => c.status === 'contested' && c.final_text === c.original_text));
  assert.deepEqual(result.worth_fighting.map((w) => w.clause_id), [1, 2]); // 80 × 1.5 beats 60 × 1
  assert.ok(result.worth_fighting[0].score > result.worth_fighting[1].score);
});
