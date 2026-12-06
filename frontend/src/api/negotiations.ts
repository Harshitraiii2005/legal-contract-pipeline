import { apiClient, BASE_URL, getSessionId } from "./client";

// Mirrors pipeline-worker/src/negotiation/engine.ts.
export type ClauseStatus = "open" | "contested" | "agreed" | "deadlocked" | "needs_human";
export type Decision = "accept" | "reject";
export type CounterpartyStyle = "balanced" | "aggressive" | "cooperative";

export interface Citation {
  quote: string;
  start: number;
  end: number;
}

export interface RecordedMove {
  action: "accept" | "counter" | "hold" | "abstain";
  text: string;
  rationale: string;
  citations: Citation[];
  confidence: number;
  concession: number;
  playbook_rule_ids: string[];
  note: string | null;
}

export interface Conceded {
  ours: number;
  counterparty: number;
}

export interface ClauseRoundEntry {
  clause_id: number;
  heading: string;
  risk_score: number;
  original_text: string;
  ours: RecordedMove | null;
  counterparty: RecordedMove | null;
  mediator: RecordedMove | null;
  status: ClauseStatus;
  leverage: number;
  conceded: Conceded;
}

export interface RoundRecord {
  round: number;
  entries: ClauseRoundEntry[];
  spent: { cost_usd: number; tokens: number };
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
  conceded: Conceded;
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
  stop_reason: string;
  rounds_run: number;
  clauses: ClauseOutcome[];
  most_likely_deal: string;
  worth_fighting: WorthFighting[];
  needs_human: { clause_id: number; heading: string; reason: string }[];
  spent: { cost_usd: number; tokens: number };
}

export interface NegotiationRun {
  id: string;
  contract_id: string;
  status: "queued" | "running" | "completed" | "failed";
  config: { rounds: number; counterparty_style: CounterpartyStyle };
  result: NegotiationResult | null;
  stop_reason: string;
  error: string;
  cost_usd: number;
  tokens: number;
  created_at: string;
  updated_at: string;
  rounds?: RoundRecord[];
  decisions?: Record<string, Decision>;
}

export interface WeightChange {
  rule_id: string;
  title: string;
  old_weight: number;
  new_weight: number;
}

export interface PlaybookRule {
  id: string;
  clause_type: string;
  title: string;
  guidance: string;
  fallback: string;
  weight: number;
  updated_at: string;
}

export type NegotiationEvent =
  | { type: "status"; status: NegotiationRun["status"] }
  | { type: "round"; round: RoundRecord }
  | { type: "done" }
  | { type: "error"; message: string };

export const negotiationsApi = {
  create: (contractId: string, rounds: number, counterpartyStyle: CounterpartyStyle) =>
    apiClient.post<NegotiationRun>("/negotiations/", {
      contract_id: contractId,
      rounds,
      counterparty_style: counterpartyStyle,
    }),
  list: (contractId?: string) =>
    apiClient.get<NegotiationRun[]>("/negotiations/", { params: { contract_id: contractId } }),
  get: (id: string) => apiClient.get<NegotiationRun>(`/negotiations/${id}`),
  decide: (id: string, clauseId: number, decision: Decision) =>
    apiClient.post<{ clause_id: number; decision: Decision; weight_changes: WeightChange[] }>(
      `/negotiations/${id}/decisions`,
      { clause_id: clauseId, decision }
    ),
  playbook: () => apiClient.get<PlaybookRule[]>("/playbook"),
};

// Splits a Server-Sent Events buffer into complete events' data payloads and
// the unfinished remainder. Comment lines (": ping") carry no data and are
// dropped.
export function parseSse(buffer: string): { events: string[]; rest: string } {
  const blocks = buffer.split(/\r?\n\r?\n/);
  const rest = blocks.pop() ?? "";
  const events = blocks
    .map((block) =>
      block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n")
    )
    .filter(Boolean);
  return { events, rest };
}

// EventSource can't send the X-Session-Id header the API scopes runs by, so
// the stream is read with fetch. Resolves when the server ends the stream.
export async function streamNegotiation(
  id: string,
  onEvent: (event: NegotiationEvent) => void,
  signal: AbortSignal
): Promise<void> {
  const res = await fetch(`${BASE_URL}/negotiations/${id}/events`, {
    headers: { "X-Session-Id": getSessionId() },
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`Progress stream failed (${res.status})`);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    const parsed = parseSse(buffer + value);
    buffer = parsed.rest;
    for (const data of parsed.events) onEvent(JSON.parse(data) as NegotiationEvent);
  }
}
