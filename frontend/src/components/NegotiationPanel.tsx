import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { errorDetail } from "../api/client";
import { negotiationsApi, type CounterpartyStyle, type NegotiationRun } from "../api/negotiations";

export function NegotiationPanel({ contractId }: { contractId: string }) {
  const navigate = useNavigate();
  const [runs, setRuns] = useState<NegotiationRun[]>([]);
  const [rounds, setRounds] = useState(3);
  const [style, setStyle] = useState<CounterpartyStyle>("balanced");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    negotiationsApi
      .list(contractId)
      .then(({ data }) => setRuns(data))
      .catch(() => setError("Could not load past negotiations."));
  }, [contractId]);

  const start = async () => {
    setStarting(true);
    setError("");
    try {
      const { data } = await negotiationsApi.create(contractId, rounds, style);
      navigate(`/negotiate/${data.id}`);
    } catch (e) {
      setError(errorDetail(e) ?? "Could not start the negotiation.");
      setStarting(false);
    }
  };

  return (
    <div className="negotiation-panel">
      <p className="arena-dim">
        Our counsel follows your playbook against a simulated counterparty, with a mediator proposing compromises, on this contract's
        high and critical risk clauses. Runs stop early once every clause is settled, and at a hard cost cap.
      </p>
      <div className="negotiation-panel__form">
        <label>
          Rounds
          <select value={rounds} onChange={(e) => setRounds(Number(e.target.value))}>
            {[1, 2, 3, 4, 5].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
        <label>
          Counterparty
          <select value={style} onChange={(e) => setStyle(e.target.value as CounterpartyStyle)}>
            <option value="balanced">Balanced</option>
            <option value="aggressive">Aggressive</option>
            <option value="cooperative">Cooperative</option>
          </select>
        </label>
        <button className="btn btn--primary" onClick={start} disabled={starting}>
          {starting ? "Starting…" : "Start negotiation"}
        </button>
      </div>
      {error && (
        <div className="alert alert--error" role="alert">
          {error}
        </div>
      )}
      {runs.length > 0 && (
        <ul className="arena-list">
          {runs.map((r) => (
            <li key={r.id}>
              <Link to={`/negotiate/${r.id}`}>{new Date(r.created_at).toLocaleString()}</Link>{" "}
              <span className={`badge ${r.status === "completed" ? "badge--low" : r.status === "failed" ? "badge--critical" : "badge--info"}`}>
                {r.status}
              </span>{" "}
              <span className="arena-dim">
                {r.config.rounds} rounds · {r.config.counterparty_style}
                {r.stop_reason && ` · ${r.stop_reason.replace(/_/g, " ")}`}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
