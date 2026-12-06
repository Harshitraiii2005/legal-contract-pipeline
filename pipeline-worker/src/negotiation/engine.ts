// Negotiation engine: a per-clause state machine driven by three agents
// (our counsel, counterparty counsel, mediator) over N rounds. Pure: agents,
// budget and persistence are injected, so tests run it with scripted agents.
//
// Model: the uploaded contract is the counterparty's paper. Each round, for
// every clause still open or contested:
//   1. our counsel responds to what is on the table (round 1: their draft;
//      later: the mediator's compromise, else their last counter);
//   2. counterparty counsel responds to our position;
//   3. the mediator proposes a compromise for clauses still contested
//      (after the last round, that compromise is the predicted landing).
// A clause is agreed when both sides hold the same text, deadlocked when a
// round passes with neither side moving, and handed to a human whenever an
// agent abstains, is unsure, or cannot cite the clause it argues about.

import { wordSimilarity } from '../utils/text-diff';
import { REDLINE_SCORE_THRESHOLD } from '../constants';
import type { ClauseExtract, ClauseRiskScore, RedlineEdit } from '../pipeline/state';

export type Action = 'accept' | 'counter' | 'hold' | 'abstain';
export type ClauseStatus = 'open' | 'contested' | 'agreed' | 'deadlocked' | 'needs_human';
export type StopReason = 'settled' | 'max_rounds' | 'budget' | 'nothing_to_negotiate';

// An agent's own confidence below this counts as "not sure".
export const ABSTAIN_CONFIDENCE = 0.5;
// Moving less than this toward the other side's text counts as not moving.
export const STALL_EPSILON = 0.02;
// A final text this close to our position means there is nothing left to fight for.
export const WON_GAP = 0.05;
// Each clause costs output tokens in every agent call; keep runs bounded.
export const MAX_NEGOTIATED_CLAUSES = 8;
// Shorter quotes ("the", "shall") would verify trivially and prove nothing.
const MIN_QUOTE_CHARS = 12;

export interface PlaybookRule {
  id: string;
  clause_type: string;
  title: string;
  guidance: string;
  fallback: string;
  weight: number;
}

// What an agent returns for one clause (validated by the zod schema in
// prompts/negotiation.ts). Citations are verbatim quotes from the clause.
export interface Move {
  clause_id: number;
  action: Action;
  text: string;
  rationale: string;
  citations: string[];
  confidence: number;
  playbook_rule_ids: string[];
}

// A quote located in the contract: [start, end) are character offsets into
// the full contract text, and quote is the contract's own text there.
export interface Citation {
  quote: string;
  start: number;
  end: number;
}

export interface RecordedMove {
  action: Action;
  text: string;
  rationale: string;
  citations: Citation[];
  confidence: number;
  concession: number;
  playbook_rule_ids: string[];
  note: string | null; // why the engine overrode or discarded the move
}

export interface NegotiationClause {
  clause_id: number;
  type: string;
  heading: string;
  original_text: string;
  start: number;
  end: number;
  risk_score: number;
  suggested_redline: string | null;
  playbook: PlaybookRule[];
}

export interface ClauseState extends NegotiationClause {
  status: ClauseStatus;
  ours_text: string;
  counterparty_text: string;
  compromise: string | null;
  agreed_text: string | null;
  conceded: { ours: number; counterparty: number };
  confidence: { ours: number; counterparty: number };
  leverage: number;
  rule_ids: string[]; // playbook rules our counsel cited, in any round
  human_reason: string | null;
}

export interface ClauseRoundEntry {
  clause_id: number;
  // Repeated per round so a live viewer can render a round on its own.
  heading: string;
  risk_score: number;
  original_text: string;
  ours: RecordedMove | null;
  counterparty: RecordedMove | null;
  mediator: RecordedMove | null;
  status: ClauseStatus;
  leverage: number;
  conceded: { ours: number; counterparty: number };
}

export interface RoundRecord {
  round: number;
  entries: ClauseRoundEntry[];
  spent: { cost_usd: number; tokens: number };
}

export interface AgentView {
  round: number;
  max_rounds: number;
  clauses: ClauseState[];
}

export interface Negotiators {
  ours(view: AgentView): Promise<Move[]>;
  counterparty(view: AgentView): Promise<Move[]>;
  mediator(view: AgentView): Promise<Move[]>;
}

export interface SpendGuard {
  exceeded(): boolean;
  spent(): { cost_usd: number; tokens: number };
}

export interface ClauseOutcome {
  clause_id: number;
  type: string;
  heading: string;
  status: ClauseStatus;
  risk_score: number;
  start: number;
  end: number;
  original_text: string;
  final_text: string;
  ours_text: string;
  counterparty_text: string;
  compromise: string | null;
  conceded: { ours: number; counterparty: number };
  leverage: number;
  weight: number;
  playbook_rule_ids: string[];
  human_reason: string | null;
}

export interface WorthFighting {
  clause_id: number;
  heading: string;
  risk_score: number;
  leverage: number;
  weight: number;
  gap: number;
  score: number;
  why: string;
}

export interface NegotiationResult {
  stop_reason: StopReason;
  rounds_run: number;
  clauses: ClauseOutcome[];
  most_likely_deal: string;
  worth_fighting: WorthFighting[];
  needs_human: Array<{ clause_id: number; heading: string; reason: string }>;
  spent: { cost_usd: number; tokens: number };
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0));
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const sameText = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Finds a quote in the clause (exact, then ignoring whitespace and case) and
// returns it with offsets into the contract. Paraphrases return null.
export function locateQuote(quote: string, clause: { original_text: string; start: number }): Citation | null {
  const q = quote.trim();
  if (q.length < MIN_QUOTE_CHARS) return null;
  let index = clause.original_text.indexOf(q);
  let length = q.length;
  if (index < 0) {
    const pattern = new RegExp(q.split(/\s+/).map(escapeRegExp).join('\\s+'), 'i');
    const match = pattern.exec(clause.original_text);
    if (!match) return null;
    index = match.index;
    length = match[0].length;
  }
  return {
    quote: clause.original_text.slice(index, index + length),
    start: clause.start + index,
    end: clause.start + index + length,
  };
}

// Chooses the clauses worth negotiating: the review's HIGH and CRITICAL
// ones, riskiest first, that can be located in the contract text (citation
// offsets are relative to it).
export function pickClauses(
  contractText: string,
  clauses: ClauseExtract[],
  scores: ClauseRiskScore[],
  redlines: RedlineEdit[],
  max = MAX_NEGOTIATED_CLAUSES
): Array<Omit<NegotiationClause, 'playbook'>> {
  const scoreById = new Map(scores.map((s) => [s.clause_id, s.score]));
  const redlineById = new Map(redlines.map((r) => [r.clause_id, r.revised_text]));
  return clauses
    .filter((c) => (scoreById.get(c.id) ?? 0) >= REDLINE_SCORE_THRESHOLD && c.text.trim())
    .sort((a, b) => (scoreById.get(b.id) ?? 0) - (scoreById.get(a.id) ?? 0))
    .map((c) => ({ c, start: contractText.indexOf(c.text) }))
    // Unlocatable, or a duplicate of an already-picked clause's text (its
    // range would overlap when the final texts are spliced in).
    .filter(({ c, start }, i, all) => start >= 0 && !all.slice(0, i).some((o) => o.start >= 0 && start < o.start + o.c.text.length && o.start < start + c.text.length))
    .slice(0, max)
    .map(({ c, start }) => ({
      clause_id: c.id,
      type: c.type,
      heading: c.heading,
      original_text: c.text,
      start,
      end: start + c.text.length,
      risk_score: scoreById.get(c.id) ?? 0,
      suggested_redline: redlineById.get(c.id) ?? null,
    }));
}

function initialState(c: NegotiationClause): ClauseState {
  return {
    ...c,
    status: 'open',
    ours_text: c.original_text,
    counterparty_text: c.original_text, // their paper is their opening position
    compromise: null,
    agreed_text: null,
    conceded: { ours: 0, counterparty: 0 },
    confidence: { ours: 1, counterparty: 1 },
    leverage: 0.5,
    rule_ids: [],
    human_reason: null,
  };
}

// Checks a move against the rules every claim must meet. Returns the move
// with verified citations, or a reason to hand the clause to a human.
function vet(move: Move | undefined, clause: ClauseState, who: string): { move: RecordedMove } | { reason: string; move: RecordedMove | null } {
  if (!move) return { reason: `${who} returned no move for this clause`, move: null };
  const citations = move.citations
    .map((q) => locateQuote(q, clause))
    .filter((c): c is Citation => c !== null);
  const recorded: RecordedMove = {
    action: move.action,
    text: move.text,
    rationale: move.rationale,
    citations,
    confidence: clamp01(move.confidence),
    concession: 0,
    playbook_rule_ids: move.playbook_rule_ids,
    note: null,
  };
  if (move.action === 'abstain') return { reason: `${who} abstained: ${move.rationale}`, move: recorded };
  if (recorded.confidence < ABSTAIN_CONFIDENCE) {
    return { reason: `${who} confidence ${recorded.confidence.toFixed(2)} is below ${ABSTAIN_CONFIDENCE}`, move: recorded };
  }
  if (move.action === 'counter' && !move.text.trim()) return { reason: `${who} countered with empty text`, move: recorded };
  if (move.action === 'counter' && citations.length === 0) {
    return { reason: `${who} countered without a verbatim quote from the clause`, move: recorded };
  }
  return { move: recorded };
}

function toHuman(c: ClauseState, reason: string, move: RecordedMove | null) {
  c.status = 'needs_human';
  c.human_reason = reason;
  if (move) move.note = reason;
}

function updateLeverage(c: ClauseState) {
  // 0.5 is even. Their concessions and our better-grounded arguments raise
  // it; ours lower it. Every input is shown in the transcript.
  c.leverage = round3(
    clamp01(
      0.5 +
        0.5 * (Math.min(1, c.conceded.counterparty) - Math.min(1, c.conceded.ours)) +
        0.25 * (c.confidence.ours - c.confidence.counterparty)
    )
  );
}

function applyOurs(c: ClauseState, raw: Move | undefined, round: number, entry: ClauseRoundEntry) {
  const vetted = vet(raw, c, 'our counsel');
  entry.ours = vetted.move;
  if ('reason' in vetted) return toHuman(c, vetted.reason, vetted.move);
  const move = vetted.move;

  const onTable = round === 1 ? c.original_text : (c.compromise ?? c.counterparty_text);
  const next = move.action === 'accept' ? onTable : move.action === 'counter' ? move.text : c.ours_text;
  move.text = next;
  move.concession = round3(
    Math.max(0, wordSimilarity(next, c.counterparty_text) - wordSimilarity(c.ours_text, c.counterparty_text))
  );
  c.ours_text = next;
  c.conceded.ours += move.concession;
  c.confidence.ours = move.confidence;

  const allowed = new Set(c.playbook.map((r) => r.id));
  move.playbook_rule_ids = move.playbook_rule_ids.filter((id) => allowed.has(id));
  for (const id of move.playbook_rule_ids) if (!c.rule_ids.includes(id)) c.rule_ids.push(id);

  if (sameText(next, c.counterparty_text)) {
    c.status = 'agreed';
    c.agreed_text = next;
  }
}

function applyCounterparty(c: ClauseState, raw: Move | undefined, round: number, entry: ClauseRoundEntry) {
  const vetted = vet(raw, c, 'counterparty counsel');
  entry.counterparty = vetted.move;
  if ('reason' in vetted) return toHuman(c, vetted.reason, vetted.move);
  const move = vetted.move;

  const next = move.action === 'accept' ? c.ours_text : move.action === 'counter' ? move.text : c.counterparty_text;
  move.text = next;
  move.concession = round3(
    Math.max(0, wordSimilarity(next, c.ours_text) - wordSimilarity(c.counterparty_text, c.ours_text))
  );
  c.counterparty_text = next;
  c.conceded.counterparty += move.concession;
  c.confidence.counterparty = move.confidence;

  if (sameText(next, c.ours_text)) {
    c.status = 'agreed';
    c.agreed_text = next;
  } else if (round > 1 && (entry.ours?.concession ?? 0) < STALL_EPSILON && move.concession < STALL_EPSILON) {
    c.status = 'deadlocked';
  } else {
    c.status = 'contested';
  }
}

function applyMediator(c: ClauseState, raw: Move | undefined, entry: ClauseRoundEntry) {
  const vetted = vet(raw && raw.action !== 'abstain' ? { ...raw, action: 'counter' } : raw, c, 'mediator');
  entry.mediator = vetted.move;
  if ('reason' in vetted) {
    // No usable compromise this round: the clause stays contested and the
    // parties respond to each other's last positions instead.
    if (vetted.move) vetted.move.note = vetted.reason;
    c.compromise = null;
    return;
  }
  c.compromise = vetted.move.text;
}

// The text each clause most likely ends up with if the deal closed now.
function likelyText(c: ClauseState): string {
  switch (c.status) {
    case 'agreed':
      return c.agreed_text ?? c.ours_text;
    case 'needs_human':
    case 'open':
      return c.original_text;
    default:
      // Contested or deadlocked: the mediator's compromise if there is one,
      // else their paper wins.
      return c.compromise ?? c.counterparty_text;
  }
}

export function buildResult(
  contractText: string,
  states: ClauseState[],
  stop: StopReason,
  roundsRun: number,
  spent: { cost_usd: number; tokens: number }
): NegotiationResult {
  const clauses: ClauseOutcome[] = states.map((c) => {
    // The rules a user's accept/reject will nudge: the ones counsel cited, or
    // every rule it was shown for this clause if it never cited one.
    const ruleIds = c.rule_ids.length ? c.rule_ids : c.playbook.map((r) => r.id);
    const weights = c.playbook.filter((r) => ruleIds.includes(r.id)).map((r) => r.weight);
    return {
      clause_id: c.clause_id,
      type: c.type,
      heading: c.heading,
      status: c.status,
      risk_score: c.risk_score,
      start: c.start,
      end: c.end,
      original_text: c.original_text,
      final_text: likelyText(c),
      ours_text: c.ours_text,
      counterparty_text: c.counterparty_text,
      compromise: c.compromise,
      conceded: { ours: round3(c.conceded.ours), counterparty: round3(c.conceded.counterparty) },
      leverage: c.leverage,
      weight: weights.length ? Math.max(...weights) : 1,
      playbook_rule_ids: ruleIds,
      human_reason: c.human_reason,
    };
  });

  // Splice final texts into the contract, last clause first so earlier
  // offsets stay valid.
  let deal = contractText;
  for (const c of [...clauses].sort((a, b) => b.start - a.start)) {
    deal = deal.slice(0, c.start) + c.final_text + deal.slice(c.end);
  }

  const worth_fighting = clauses
    .filter((c) => c.status !== 'needs_human')
    .map((c) => {
      const gap = round3(1 - wordSimilarity(c.final_text, c.ours_text));
      const score = round3((c.risk_score / 100) * c.leverage * c.weight);
      return {
        clause_id: c.clause_id,
        heading: c.heading,
        risk_score: c.risk_score,
        leverage: c.leverage,
        weight: c.weight,
        gap,
        score,
        why: `risk ${c.risk_score}/100 × leverage ${c.leverage.toFixed(2)} × playbook weight ${c.weight.toFixed(2)}; likely deal is ${Math.round(gap * 100)}% away from our position`,
      };
    })
    .filter((w) => w.gap >= WON_GAP)
    .sort((a, b) => b.score - a.score);

  return {
    stop_reason: stop,
    rounds_run: roundsRun,
    clauses,
    most_likely_deal: deal,
    worth_fighting,
    needs_human: clauses
      .filter((c) => c.status === 'needs_human')
      .map((c) => ({ clause_id: c.clause_id, heading: c.heading, reason: c.human_reason ?? '' })),
    spent,
  };
}

export async function negotiate(opts: {
  contractText: string;
  clauses: NegotiationClause[];
  maxRounds: number;
  agents: Negotiators;
  budget: SpendGuard;
  onRound?: (record: RoundRecord) => Promise<void>;
}): Promise<NegotiationResult> {
  const states = opts.clauses.map(initialState);
  if (states.length === 0) return buildResult(opts.contractText, states, 'nothing_to_negotiate', 0, opts.budget.spent());

  const active = () => states.filter((c) => c.status === 'open' || c.status === 'contested');
  const byId = (moves: Move[]) => new Map(moves.map((m) => [m.clause_id, m]));
  let stop: StopReason = 'max_rounds';
  let roundsRun = 0;

  for (let round = 1; round <= opts.maxRounds; round++) {
    if (opts.budget.exceeded()) {
      stop = 'budget';
      break;
    }
    roundsRun = round;
    const entries = new Map<number, ClauseRoundEntry>();
    const entryFor = (c: ClauseState) => {
      let e = entries.get(c.clause_id);
      if (!e) {
        e = { clause_id: c.clause_id, heading: c.heading, risk_score: c.risk_score, original_text: c.original_text, ours: null, counterparty: null, mediator: null, status: c.status, leverage: c.leverage, conceded: c.conceded };
        entries.set(c.clause_id, e);
      }
      return e;
    };
    const view = (clauses: ClauseState[]): AgentView => ({ round, max_rounds: opts.maxRounds, clauses });

    // Each step runs only if the budget allows; a step skipped for budget
    // leaves every clause in a consistent state (its last completed move).
    let budgetHit = false;
    const step = async (clauses: ClauseState[], call: (v: AgentView) => Promise<Move[]>, apply: (c: ClauseState, m: Move | undefined) => void) => {
      if (budgetHit || clauses.length === 0) return;
      if (opts.budget.exceeded()) {
        budgetHit = true;
        return;
      }
      const moves = byId(await call(view(clauses)));
      for (const c of clauses) apply(c, moves.get(c.clause_id));
    };

    await step(active(), opts.agents.ours, (c, m) => applyOurs(c, m, round, entryFor(c)));
    await step(active(), opts.agents.counterparty, (c, m) => applyCounterparty(c, m, round, entryFor(c)));
    await step(states.filter((c) => c.status === 'contested'), opts.agents.mediator, (c, m) => applyMediator(c, m, entryFor(c)));

    if (entries.size === 0) {
      // The budget ran out before anyone moved: nothing to record.
      roundsRun = round - 1;
      stop = 'budget';
      break;
    }

    for (const c of states) updateLeverage(c);
    for (const [id, e] of entries) {
      const c = states.find((s) => s.clause_id === id)!;
      e.status = c.status;
      e.leverage = c.leverage;
      e.conceded = { ours: round3(c.conceded.ours), counterparty: round3(c.conceded.counterparty) };
    }
    await opts.onRound?.({ round, entries: [...entries.values()], spent: opts.budget.spent() });

    if (budgetHit) {
      stop = 'budget';
      break;
    }
    if (active().length === 0) {
      stop = 'settled';
      break;
    }
  }

  return buildResult(opts.contractText, states, stop, roundsRun, opts.budget.spent());
}
