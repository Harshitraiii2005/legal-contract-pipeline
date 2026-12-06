import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { contractsApi, errorStatus } from "../api/client";
import {
  negotiationsApi,
  streamNegotiation,
  type ClauseRoundEntry,
  type ClauseStatus,
  type Conceded,
  type Decision,
  type NegotiationRun,
  type RecordedMove,
  type RoundRecord,
  type WeightChange,
} from "../api/negotiations";
import { wordDiff } from "../utils/wordDiff";

const STATUS_BADGE: Record<ClauseStatus, string> = {
  agreed: "badge--low",
  contested: "badge--medium",
  deadlocked: "badge--critical",
  needs_human: "badge--info",
  open: "badge--neutral",
};
const ACTION_BADGE: Record<RecordedMove["action"], string> = {
  accept: "badge--low",
  counter: "badge--medium",
  hold: "badge--neutral",
  abstain: "badge--info",
};
const STOP_LABEL: Record<string, string> = {
  settled: "every clause settled",
  max_rounds: "round limit reached",
  budget: "cost cap reached",
  nothing_to_negotiate: "no high-risk clauses to negotiate",
};

const pct = (n: number) => `${Math.round(n * 100)}%`;
const label = (s: string) => s.replace(/_/g, " ");

function RedlineText({ before, after }: { before: string; after: string }) {
  return (
    <p className="redline">
      {wordDiff(before, after).map((p, i) =>
        p.type === "same" ? <span key={i}>{p.text}</span> : p.type === "del" ? <del key={i}>{p.text}</del> : <ins key={i}>{p.text}</ins>
      )}
    </p>
  );
}

function Meter({ leverage, conceded }: { leverage: number; conceded: Conceded }) {
  return (
    <div className="arena-meter">
      <div
        className="arena-meter__bar"
        role="meter"
        aria-label="Our leverage"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(leverage * 100)}
      >
        <span style={{ width: pct(leverage) }} />
      </div>
      <div className="arena-meter__legend">
        <span>We conceded {pct(Math.min(1, conceded.ours))}</span>
        <strong>Leverage {pct(leverage)}</strong>
        <span>They conceded {pct(Math.min(1, conceded.counterparty))}</span>
      </div>
    </div>
  );
}

function MoveCard({ title, move, original, side }: { title: string; move: RecordedMove | null; original: string; side: string }) {
  if (!move) {
    return (
      <div className={`arena-move arena-move--${side} arena-move--empty`}>
        <h4>{title}</h4>
        <p className="arena-dim">No move this round.</p>
      </div>
    );
  }
  return (
    <div className={`arena-move arena-move--${side}`}>
      <header className="arena-move__head">
        <h4>{title}</h4>
        <span className={`badge ${ACTION_BADGE[move.action]}`}>{move.action}</span>
        <span className="arena-dim">confidence {pct(move.confidence)}</span>
        {move.concession > 0 && <span className="arena-dim">moved {pct(move.concession)}</span>}
      </header>
      {move.note && (
        <p className="arena-note" role="note">
          {move.note}
        </p>
      )}
      {move.text && <RedlineText before={original} after={move.text} />}
      <p className="arena-rationale">{move.rationale}</p>
      {move.citations.length > 0 && (
        <ul className="arena-cites" aria-label="Citations">
          {move.citations.map((c) => (
            <li key={`${c.start}-${c.end}`}>
              <q>{c.quote}</q> <span className="arena-dim">chars {c.start}–{c.end}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function upsertRound(rounds: RoundRecord[], next: RoundRecord): RoundRecord[] {
  // The stream can repeat a round already in the snapshot; keep one per number.
  return [...rounds.filter((r) => r.round !== next.round), next].sort((a, b) => a.round - b.round);
}

export default function NegotiationArena() {
  const { id = "" } = useParams<{ id: string }>();
  const [run, setRun] = useState<NegotiationRun | null>(null);
  const [rounds, setRounds] = useState<RoundRecord[]>([]);
  const [contractName, setContractName] = useState("");
  const [selectedRound, setSelectedRound] = useState<number | null>(null);
  const [decisions, setDecisions] = useState<Record<number, Decision>>({});
  const [weightChanges, setWeightChanges] = useState<Record<number, WeightChange[]>>({});
  const [busyClause, setBusyClause] = useState<number | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const { data } = await negotiationsApi.get(id);
      setRun(data);
      setRounds(data.rounds ?? []);
      setDecisions(Object.fromEntries(Object.entries(data.decisions ?? {}).map(([k, v]) => [Number(k), v])));
    } catch (e) {
      setError(errorStatus(e) === 404 ? "Negotiation not found." : "Could not load the negotiation.");
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (run?.contract_id) contractsApi.get(run.contract_id).then(({ data }) => setContractName(data.name)).catch(() => {});
  }, [run?.contract_id]);

  const live = run?.status === "queued" || run?.status === "running";
  useEffect(() => {
    if (!live) return;
    const ctrl = new AbortController();
    streamNegotiation(
      id,
      (event) => {
        if (event.type === "round") setRounds((rs) => upsertRound(rs, event.round));
        else if (event.type === "status") setRun((r) => (r ? { ...r, status: event.status } : r));
        else load(); // done or error: fetch the final state
      },
      ctrl.signal
    )
      .then(() => {
        if (!ctrl.signal.aborted) load();
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setError("Lost the live progress stream. Refresh to see the latest state.");
      });
    return () => ctrl.abort();
  }, [id, live, load]);

  // The latest state of every clause seen so far, from the transcript.
  const latest = useMemo(() => {
    const m = new Map<number, ClauseRoundEntry>();
    for (const r of rounds) for (const e of r.entries) m.set(e.clause_id, e);
    return [...m.values()];
  }, [rounds]);

  const decide = async (clauseId: number, decision: Decision) => {
    setBusyClause(clauseId);
    setError("");
    try {
      const { data } = await negotiationsApi.decide(id, clauseId, decision);
      setDecisions((d) => ({ ...d, [clauseId]: decision }));
      setWeightChanges((w) => ({ ...w, [clauseId]: data.weight_changes }));
    } catch {
      setError("Could not save that decision. Please try again.");
    } finally {
      setBusyClause(null);
    }
  };

  const downloadDeal = () => {
    if (!run?.result) return;
    const url = URL.createObjectURL(new Blob([run.result.most_likely_deal], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(contractName || "contract").replace(/\.[^.]+$/, "")}-most-likely-deal.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (!run) {
    return <div className="page-center">{error ? <div className="alert alert--error">{error}</div> : <div className="spinner" />}</div>;
  }

  const result = run.result;
  const shownRound = rounds.find((r) => r.round === selectedRound) ?? rounds[rounds.length - 1];
  const meterRows = result
    ? result.clauses.map((c) => ({ clause_id: c.clause_id, heading: c.heading, status: c.status, leverage: c.leverage, conceded: c.conceded }))
    : latest;

  return (
    <div className="page arena">
      <header className="review-header">
        <Link to={`/review/${run.contract_id}`} className="review-header__back">
          ← Back to review
        </Link>
        <div className="review-header__info">
          <h1 className="review-header__title">Negotiation Arena{contractName && `: ${contractName}`}</h1>
          <span className={`badge ${run.status === "completed" ? "badge--low" : run.status === "failed" ? "badge--critical" : "badge--info"}`}>
            {run.status}
          </span>
        </div>
        <p className="arena-dim arena-meta">
          {run.config.rounds} rounds max · {run.config.counterparty_style} counterparty
          {run.stop_reason && ` · stopped: ${STOP_LABEL[run.stop_reason] ?? label(run.stop_reason)}`}
          {run.status === "completed" && ` · $${run.cost_usd.toFixed(4)} · ${run.tokens.toLocaleString()} tokens`}
        </p>
      </header>

      <p className="arena-note" role="note">
        A simulated negotiation between AI agents. Every claim cites the clause text with character offsets and a confidence score;
        clauses the agents were unsure about are left for you. Not legal advice.
      </p>

      {error && (
        <div className="alert alert--error" role="alert">
          {error}
        </div>
      )}
      {run.status === "failed" && <div className="alert alert--error">The negotiation failed: {run.error}</div>}
      {live && (
        <div className="pipeline-progress">
          <div className="spinner spinner--sm" />
          <span>
            {rounds.length ? `Round ${rounds.length} of ${run.config.rounds} done, negotiating…` : "Agents are reading the clauses…"}
          </span>
        </div>
      )}

      {meterRows.length > 0 && (
        <section className="arena-section">
          <h2 className="arena-section__title">Leverage and concessions</h2>
          <div className="arena-meters">
            {meterRows.map((c) => (
              <div key={c.clause_id} className="arena-meter-row">
                <div className="arena-meter-row__head">
                  <span>
                    #{c.clause_id} {c.heading}
                  </span>
                  <span className={`badge ${STATUS_BADGE[c.status]}`}>{label(c.status)}</span>
                </div>
                <Meter leverage={c.leverage} conceded={c.conceded} />
              </div>
            ))}
          </div>
        </section>
      )}

      {rounds.length > 0 && shownRound && (
        <section className="arena-section">
          <h2 className="arena-section__title">Round by round</h2>
          <nav className="arena-timeline" aria-label="Rounds">
            {rounds.map((r) => {
              const agreed = r.entries.filter((e) => e.status === "agreed").length;
              return (
                <button
                  key={r.round}
                  className={`arena-timeline__step ${r.round === shownRound.round ? "arena-timeline__step--active" : ""}`}
                  aria-current={r.round === shownRound.round ? "step" : undefined}
                  onClick={() => setSelectedRound(r.round)}
                >
                  <strong>Round {r.round}</strong>
                  <span className="arena-dim">
                    {r.entries.length} clauses · {agreed} agreed
                  </span>
                </button>
              );
            })}
          </nav>

          {shownRound.entries.map((e) => (
            <article key={e.clause_id} className="arena-battle">
              <header className="arena-battle__head">
                <h3>
                  #{e.clause_id} {e.heading}
                </h3>
                <span className="arena-dim">risk {e.risk_score}/100</span>
                <span className={`badge ${STATUS_BADGE[e.status]}`}>{label(e.status)}</span>
              </header>
              <div className="arena-battle__sides">
                <MoveCard title="Our counsel" move={e.ours} original={e.original_text} side="ours" />
                <MoveCard title="Counterparty counsel" move={e.counterparty} original={e.original_text} side="theirs" />
              </div>
              {e.mediator && <MoveCard title="Mediator's compromise" move={e.mediator} original={e.original_text} side="mediator" />}
            </article>
          ))}
        </section>
      )}

      {result && (
        <>
          {result.worth_fighting.length > 0 && (
            <section className="arena-section">
              <h2 className="arena-section__title">Worth fighting for</h2>
              <ol className="arena-list">
                {result.worth_fighting.map((w) => (
                  <li key={w.clause_id}>
                    <strong>
                      #{w.clause_id} {w.heading}
                    </strong>{" "}
                    <span className="badge badge--high">score {w.score.toFixed(2)}</span>
                    <div className="arena-dim">{w.why}</div>
                  </li>
                ))}
              </ol>
            </section>
          )}

          {result.needs_human.length > 0 && (
            <section className="arena-section">
              <h2 className="arena-section__title">Needs a human</h2>
              <ul className="arena-list">
                {result.needs_human.map((h) => (
                  <li key={h.clause_id}>
                    <strong>
                      #{h.clause_id} {h.heading}
                    </strong>
                    <div className="arena-dim">{h.reason}</div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {result.clauses.length > 0 && (
            <section className="arena-section">
              <h2 className="arena-section__title">Outcome by clause</h2>
              <p className="arena-dim">
                Accepting or rejecting our counsel's redline adjusts the weights of the playbook rules it relied on (±0.1, between 0.2 and
                2.0). Each change is written to the audit trail.
              </p>
              {result.clauses.map((c) => {
                const decision = decisions[c.clause_id];
                const changes = weightChanges[c.clause_id];
                const canDecide = c.status !== "needs_human" && c.ours_text !== c.original_text;
                return (
                  <article key={c.clause_id} className="arena-outcome">
                    <header className="arena-battle__head">
                      <h3>
                        #{c.clause_id} {c.heading}
                      </h3>
                      <span className={`badge ${STATUS_BADGE[c.status]}`}>{label(c.status)}</span>
                    </header>
                    <div className="arena-battle__sides">
                      <div className="arena-move arena-move--ours">
                        <h4>Our final position</h4>
                        <RedlineText before={c.original_text} after={c.ours_text} />
                      </div>
                      <div className="arena-move arena-move--mediator">
                        <h4>Most likely final text</h4>
                        <RedlineText before={c.original_text} after={c.final_text} />
                      </div>
                    </div>
                    {canDecide && (
                      <div className="arena-decide">
                        <span>Our counsel's redline:</span>
                        <button
                          className={`btn btn--sm ${decision === "accept" ? "btn--approve" : "btn--ghost"}`}
                          aria-pressed={decision === "accept"}
                          disabled={busyClause === c.clause_id}
                          onClick={() => decide(c.clause_id, "accept")}
                        >
                          Accept
                        </button>
                        <button
                          className={`btn btn--sm ${decision === "reject" ? "btn--reject" : "btn--ghost"}`}
                          aria-pressed={decision === "reject"}
                          disabled={busyClause === c.clause_id}
                          onClick={() => decide(c.clause_id, "reject")}
                        >
                          Reject
                        </button>
                        {changes && (
                          <span className="arena-dim" aria-live="polite">
                            {changes.length
                              ? changes.map((w) => `${w.title}: ${w.old_weight.toFixed(2)} → ${w.new_weight.toFixed(2)}`).join("; ")
                              : "No playbook weights changed."}
                          </span>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </section>
          )}

          {result.clauses.length > 0 && (
            <section className="arena-section">
              <div className="arena-section__row">
                <h2 className="arena-section__title">Most likely deal</h2>
                <button className="btn btn--ghost btn--sm" onClick={downloadDeal}>
                  Download .txt
                </button>
              </div>
              <details>
                <summary>Show the full contract with the likely final clauses</summary>
                <pre className="arena-deal">{result.most_likely_deal}</pre>
              </details>
            </section>
          )}
        </>
      )}
    </div>
  );
}
