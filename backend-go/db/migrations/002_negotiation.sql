-- Negotiation engine (Phase 2): runs, per-round transcripts, the user's
-- accept/reject decisions, and the per-session playbook with embeddings.

-- pgvector: available on RDS, Render and the pgvector/pgvector image.
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;

CREATE TABLE IF NOT EXISTS lexai.negotiation_runs (
    id           TEXT PRIMARY KEY,
    contract_id  TEXT NOT NULL REFERENCES lexai.contracts (id) ON DELETE CASCADE,
    owner_id     TEXT NOT NULL,
    status       VARCHAR(20) NOT NULL DEFAULT 'queued'
                 CHECK (status IN ('queued', 'running', 'completed', 'failed')),
    config       JSONB NOT NULL DEFAULT '{}',
    result       JSONB,
    stop_reason  VARCHAR(40) NOT NULL DEFAULT '',
    error        TEXT NOT NULL DEFAULT '',
    cost_usd     DOUBLE PRECISION NOT NULL DEFAULT 0,
    tokens       INTEGER NOT NULL DEFAULT 0,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_negotiation_runs_contract ON lexai.negotiation_runs (contract_id, created_at DESC);

CREATE TABLE IF NOT EXISTS lexai.negotiation_rounds (
    run_id      TEXT NOT NULL REFERENCES lexai.negotiation_runs (id) ON DELETE CASCADE,
    round       INTEGER NOT NULL,
    payload     JSONB NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (run_id, round)
);

CREATE TABLE IF NOT EXISTS lexai.negotiation_decisions (
    run_id      TEXT NOT NULL REFERENCES lexai.negotiation_runs (id) ON DELETE CASCADE,
    clause_id   INTEGER NOT NULL,
    decision    VARCHAR(10) NOT NULL CHECK (decision IN ('accept', 'reject')),
    decided_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (run_id, clause_id)
);

-- One playbook per anonymous session (owner_id), seeded from defaults on the
-- session's first negotiation. weight is nudged by accept/reject decisions
-- (exact 0.1 steps, hence NUMERIC) and bounded so no single rule can
-- dominate or vanish.
CREATE TABLE IF NOT EXISTS lexai.playbook_rules (
    id           TEXT PRIMARY KEY,
    owner_id     TEXT NOT NULL,
    clause_type  VARCHAR(100) NOT NULL,
    title        VARCHAR(200) NOT NULL,
    guidance     TEXT NOT NULL,
    fallback     TEXT NOT NULL DEFAULT '',
    weight       NUMERIC(3, 2) NOT NULL DEFAULT 1.00 CHECK (weight BETWEEN 0.20 AND 2.00),
    embedding    vector(384),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (owner_id, clause_type, title)
);
CREATE INDEX IF NOT EXISTS ix_playbook_rules_owner ON lexai.playbook_rules (owner_id);
