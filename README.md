# Concord

**AI agent teams that review a contract, simulate its negotiation, and track obligations after signing.**

> [!WARNING]
> **Not legal advice.** Concord is a portfolio and research project. Its output can be wrong and must be checked by a qualified lawyer. Use only public or synthetic contracts (for example CUAD or SEC EDGAR filings).

<!-- Demo GIF: replace with a recording of the review and Negotiation Arena flows -->
<p align="center"><em>Demo GIF coming soon</em></p>

**Live demo:** _coming soon_ · **Roadmap:** [docs/PLAN.md](docs/PLAN.md)

## Status

| Capability | State |
|---|---|
| Contract review: clause extraction, risk scoring, compliance checks, tracked-change redlines, PDF report, human approval | Working |
| LLM provider switch: OpenAI or Claude on Amazon Bedrock, with per-call cost and latency logs | Working |
| S3 object storage (MinIO locally), one-command local stack | Working |
| Negotiation Arena: our counsel, counterparty counsel and a mediator negotiate the risky clauses, with cited offsets, confidence and a cost cap | Working |
| Obligation tracking and renewal alerts | Phase 3 |
| Public, reproducible evals on CUAD | Phase 4 |
| AWS deployment with Terraform | Phase 5 |

## Architecture

```mermaid
flowchart LR
    user["Browser"] --> fe["Frontend<br/>React + Vite, served by Express"]
    fe -->|"REST /api/v1"| gw["API gateway<br/>Go + Fiber"]
    gw --> pg[("PostgreSQL")]
    gw -->|"RPUSH pipeline:jobs, negotiation:jobs"| rd[("Redis")]
    gw -->|"store upload, fetch outputs"| s3[("S3 / MinIO")]
    rd -->|"BLPOP"| wk["Pipeline worker<br/>TypeScript"]
    wk -->|"PUBLISH negotiation:id"| rd
    rd -->|"SUBSCRIBE"| gw
    gw -.->|"SSE progress"| fe
    wk --> pg
    wk -->|"redlined DOCX, PDF report"| s3
    wk --> llm["LLMProvider<br/>OpenAI or Bedrock Claude"]
    mcp["MCP server<br/>stdio or SSE"] --> sdk["ConcordSDK"]
    sdk --> llm
```

1. The gateway accepts an upload (`.txt` or `.docx`), stores the original in S3, saves contract metadata to Postgres and pushes a job onto a Redis list.
2. The worker pops the job and runs five agents: the clause extractor first, then the risk scorer and compliance checker in parallel, then the redliner and report writer. Clause text is sliced from the source document in code, so the model never paraphrases it.
3. The worker writes the redlined DOCX and the PDF risk report to S3 and the review to Postgres. A human approves or rejects it in the UI.
4. From a finished review, the user can start a negotiation. The worker runs it round by round, saves each round to Postgres and publishes it on Redis, and the gateway streams it to the browser over Server-Sent Events.

There is no login. Each browser gets an anonymous session id, and contracts are visible only to the session that uploaded them.

## Quickstart

Requirements: Docker with Compose, and an OpenAI API key or AWS credentials with Bedrock access.

```bash
cp .env.example .env      # set OPENAI_API_KEY, or LLM_PROVIDER=bedrock
docker compose up --build
```

| Service | URL |
|---|---|
| App | http://localhost:8085 |
| API gateway | http://localhost:8000/health |
| MinIO console | http://localhost:9001 (user `concord`, password `concord-local-secret`) |

Postgres (with pgvector), Redis, MinIO and the bucket are created automatically. The gateway applies the SQL migrations in `backend-go/db/migrations/` when it starts, and records them in `lexai.schema_migrations`.

If you ran an earlier version of this stack, its database volume came from `postgres:16-alpine`. Run `docker compose down -v` once to start clean on the pgvector image.

### Choosing an LLM

| `LLM_PROVIDER` | Model variable | Credentials |
|---|---|---|
| `openai` (default) | `OPENAI_MODEL`, default `gpt-4o` | `OPENAI_API_KEY` |
| `bedrock` | `BEDROCK_MODEL`, default `global.anthropic.claude-opus-5-5` | Standard AWS chain: `AWS_PROFILE`, access keys, or an ECS task role |

Every LLM call logs one JSON line with the agent, provider, model, token counts, latency and estimated cost in USD:

```json
{"event":"llm_call","agent":"risk_scorer","provider":"bedrock","model":"global.anthropic.claude-opus-5-5","input_tokens":1840,"output_tokens":312,"latency_ms":4210,"cost_usd":0.01360,"cached":false,"ok":true}
```

Prices are list prices kept in `pipeline-worker/src/llm/cost.ts`. Check them against the provider's pricing page before quoting a number.

### Running services without Docker

```bash
docker compose up postgres redis minio minio-init   # infrastructure only
cd backend-go && go run .                           # gateway on :8000
cd pipeline-worker && npm install && npm run dev    # worker
cd frontend && npm install && npm run dev           # Vite on :5173
```

The gateway and worker read `.env` from the repo root.

### Tests

```bash
make test
```

This runs `go vet` and `go test` on the gateway, type-checks the worker and runs its tests (Node's built-in test runner, no API key needed), and runs the frontend tests (Vitest) and build. With the stack running, `make test-db` also runs the migrations and a full negotiation job (with scripted agents, so no LLM calls) against the compose Postgres. LLM evals need a key: `make eval`.

## Negotiation Arena

Open a finished review, go to the **Negotiation** tab, pick the number of rounds (1 to 5, default 3) and a counterparty style (balanced, aggressive or cooperative), and start. The arena page shows the run live.

The contract is treated as the counterparty's paper. The review's high and critical risk clauses are negotiated, up to 8 per run. In each round:

1. **Our counsel** follows the playbook and responds to what is on the table: the counterparty's draft in round 1, then the mediator's compromise.
2. **Counterparty counsel** accepts our text, counters it, or holds its position, in the chosen style.
3. **The mediator** proposes a compromise for every clause still contested.

Each agent makes one batched call per round, so a 3-round run costs at most 9 LLM calls.

| Rule | How it works |
|---|---|
| Citations | Every move must quote the clause verbatim. The engine finds each quote in the contract and stores its character offsets. A counter without a quote that can be found is discarded. |
| Abstaining | If an agent abstains, its confidence is below 0.5, or it cites nothing it can verify, the clause goes to **Needs a human** and keeps its original text. |
| Concession | Measured from the text, not reported by the model: how much closer a side's new text is to the other side's (word-level similarity). |
| Leverage | 0.5 to start, plus half the difference between their total concessions and ours, plus a quarter of the difference between our counsel's confidence and theirs. Clamped to 0..1. |
| Status | **Agreed** when both sides hold the same text. **Deadlocked** when a round passes with neither side moving. Otherwise **contested**. |
| Stopping | The run stops when no clause is open or contested, after the last round, or at the cost cap: `NEGOTIATION_MAX_COST_USD` (default 1) or `NEGOTIATION_MAX_TOKENS` (default 300000), checked before every agent call. |

A finished run produces:

- The **most likely deal**: the contract with each clause replaced by its agreed text, or by the mediator's last compromise if the clause is still contested. You can download it as text.
- **Worth fighting for**: clauses whose likely outcome is still at least 5% away from our position, ranked by risk × leverage × playbook weight.
- The full **round-by-round transcript**, with every citation and confidence score.

**Playbook.** Each session gets a copy of 15 default rules (`pipeline-worker/src/negotiation/playbook.ts`) in Postgres, with MiniLM embeddings in pgvector. For each clause, our counsel sees the rules for its clause type, plus the nearest related rules by embedding. Accepting or rejecting our counsel's redline on a clause moves the weight of each rule it relied on by 0.1, kept between 0.2 and 2.0. Changing a decision reverses the earlier step, and each change is written to the audit trail. A rule's weight tells our counsel how hard to push on it.

**API** (all scoped to the `X-Session-Id` session):

| Method and path | Purpose |
|---|---|
| `POST /api/v1/negotiations` | Start a run: `{contract_id, rounds, counterparty_style}` |
| `GET /api/v1/negotiations?contract_id=` | List runs |
| `GET /api/v1/negotiations/:id` | Run, result, rounds and decisions |
| `GET /api/v1/negotiations/:id/events` | SSE progress: `status`, `round`, `done`, `error` |
| `POST /api/v1/negotiations/:id/decisions` | `{clause_id, decision: "accept" or "reject"}`; returns the weight changes |
| `GET /api/v1/playbook` | The session's rules and their current weights |

## MCP server

The worker ships a Model Context Protocol server that exposes `analyze_contract` to MCP clients such as Claude Desktop or Cursor.

```bash
cd pipeline-worker && npm install && npm run build
npm run mcp                      # stdio
MCP_TRANSPORT=sse npm run mcp    # SSE over HTTP on :8081 (MCP_PORT to change)
```

SSE listens on 127.0.0.1 by default. To expose it (`MCP_HOST=0.0.0.0`), set `MCP_AUTH_TOKEN` too; clients then send `Authorization: Bearer <token>`.

Claude Desktop (`claude_desktop_config.json`). Use the absolute path to your clone:

```json
{
  "mcpServers": {
    "concord": {
      "command": "node",
      "args": ["<path-to-repo>/pipeline-worker/dist/mcp-server.js"],
      "env": { "OPENAI_API_KEY": "your-api-key" }
    }
  }
}
```

## Repository layout

```
backend-go/        API gateway: Go, Fiber, pgx, S3 client
  db/migrations/   SQL migrations, applied on startup
pipeline-worker/   TypeScript worker, agents, LLM providers, MCP server, ConcordSDK
  src/agents/      Extractor, scorer, compliance checker, redliner, report writer
  src/negotiation/ Negotiation engine, agents, playbook and job
  src/llm/         LLMProvider (OpenAI, Bedrock) and cost/latency logging
  src/services/    S3 storage, DOCX and PDF builders, vector store, LLM cache
frontend/          React SPA and its Express static server
evals/             Labelled datasets and cached eval responses
docs/PLAN.md       Phase plan and open decisions
mlflow/            Local MLflow tracking server
k8s/, jenkins/     Legacy manifests for the old Python stack, replaced in Phases 4 and 5
```

## Limitations

- Only `.txt` and `.docx` uploads are parsed. PDF parsing is not implemented yet.
- The scoring dataset in `evals/datasets/` is not lawyer-reviewed (see [IMPROVEMENTS.md](IMPROVEMENTS.md)). Phase 4 moves the benchmark to CUAD labels.
- No authentication. Anonymous sessions keep contracts private between browsers, not between people sharing one.

## License and data

Use public or synthetic contracts only. CUAD is licensed CC BY 4.0. SEC EDGAR filings are public records.
