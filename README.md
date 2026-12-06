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
| Negotiation simulation (our counsel, counterparty counsel, mediator) | Phase 2 |
| Obligation tracking and renewal alerts | Phase 3 |
| Public, reproducible evals on CUAD | Phase 4 |
| AWS deployment with Terraform | Phase 5 |

## Architecture

```mermaid
flowchart LR
    user["Browser"] --> fe["Frontend<br/>React + Vite, served by Express"]
    fe -->|"REST /api/v1"| gw["API gateway<br/>Go + Fiber"]
    gw --> pg[("PostgreSQL")]
    gw -->|"RPUSH pipeline:jobs"| rd[("Redis")]
    gw -->|"store upload, fetch outputs"| s3[("S3 / MinIO")]
    rd -->|"BLPOP"| wk["Pipeline worker<br/>TypeScript"]
    wk --> pg
    wk -->|"redlined DOCX, PDF report"| s3
    wk --> llm["LLMProvider<br/>OpenAI or Bedrock Claude"]
    mcp["MCP server<br/>stdio or SSE"] --> sdk["ConcordSDK"]
    sdk --> llm
```

1. The gateway accepts an upload (`.txt` or `.docx`), stores the original in S3, saves contract metadata to Postgres and pushes a job onto a Redis list.
2. The worker pops the job and runs five agents: the clause extractor first, then the risk scorer and compliance checker in parallel, then the redliner and report writer. Clause text is sliced from the source document in code, so the model never paraphrases it.
3. The worker writes the redlined DOCX and the PDF risk report to S3 and the review to Postgres. A human approves or rejects it in the UI.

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

Postgres, Redis, MinIO and the bucket are created automatically. The schema in `backend-go/schema.sql` is applied the first time Postgres starts with an empty volume.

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

This runs `go vet` and `go test` on the gateway, type-checks the worker and runs its tests (Node's built-in test runner, no API key needed), and builds the frontend. LLM evals need a key: `make eval`.

## MCP server

The worker ships a Model Context Protocol server that exposes `analyze_contract` to MCP clients such as Claude Desktop or Cursor.

```bash
cd pipeline-worker && npm install && npm run build
npm run mcp                      # stdio
MCP_TRANSPORT=sse npm run mcp    # SSE over HTTP on :8081 (MCP_PORT to change)
```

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
pipeline-worker/   TypeScript worker, agents, LLM providers, MCP server, ConcordSDK
  src/agents/      Extractor, scorer, compliance checker, redliner, report writer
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
