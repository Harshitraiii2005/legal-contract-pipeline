# Concord: plan

Concord turns this repo from a one-shot contract analyzer into a system where AI agent
teams simulate the negotiation of a contract, then track obligations after signing.
Not legal advice. Public and synthetic contracts only (CUAD, SEC EDGAR).

Each phase ends with green builds and tests, one commit, and a stop for review.

## What the repo read turned up (affects the plan)

| Finding | Consequence |
|---|---|
| `backend/.env` was tracked in git since the first commit, with keys for Groq, Pinecone, AWS, SMTP and `SECRET_KEY`. | Phase 1 deletes the file, but **git history still has it**. Rotate every one of those credentials. Purging history (`git filter-repo`) is the owner's call. |
| The Python `backend/` is dead code. Only `evals/run_evals.py` (which evaluates that same dead code), the `Makefile`, the `Jenkinsfile` and `k8s/` reference it. | Delete it rather than move it to `legacy/`: moving it would still count toward GitHub's language stats unless also marked vendored. It can be recovered from git history (last commit containing it: `d77377cb`). |
| The "BullMQ" queue is actually a plain Redis list (`RPUSH` in Go, `BLPOP` in the worker). | The README describes it accurately. Negotiation jobs get their own list. BullMQ comes in only for the Phase 3 repeatable alert job. |
| `pipeline-worker/dist/`, `storage_data/` (an uploaded contract plus its outputs) and `evals/.llm_cache.db` were committed. | Untracked and gitignored. |
| There is no Dockerfile for `backend-go/`. | Phase 1 adds one. |
| MinIO no longer publishes community images (`minio/minio` and `minio/mc` fail to pull from Docker Hub and quay.io). | Compose uses Chainguard's source-built MinIO images. |
| The worker forces `ssl` on Postgres. | Local runs use `?sslmode=disable` in `DATABASE_URL`, which `pg` honours over the code default, so no code change. |
| The agents send `temperature: 0`. Claude Opus 5.5 rejects sampling parameters. | `@ai-sdk/amazon-bedrock` already strips them and uses native JSON-schema output, which was checked against a captured request. The base agent sends `temperature` to OpenAI only, so Bedrock calls don't log a warning every time. |
| The existing scoring dataset's labels were reverse-engineered from a since-removed cheat (see `IMPROVEMENTS.md`). | Phase 4 benchmarks against CUAD labels, not `labelled_clauses.jsonl`. |
| The Postgres schema is named `lexai`, and the live Render database uses it. | The schema name stays (renaming it means a data migration for no user-visible gain). The browser's `lexai_session_id` key also stays, so existing visitors keep their contracts. |
| "Concord" is also the name of an existing contract-management SaaS company (Concord, concordnow.com). | **Owner decision.** A rename is one search and replace. Until then, the README calls this a portfolio project. |

## Phase 1: cleanup and foundation

- Rename to Concord: README, package names (`concord-worker`, `concord-frontend`, the Go module `github.com/concord/backend-go`), UI copy, the MCP server name, and the SDK class (`ConcordSDK`).
- Delete the Python `backend/`, `evals/run_evals.py`, `runner.txt` and the committed build outputs and data. Rewrite the `Makefile` around compose.
- Add `src/llm/`: an `LLMProvider` interface with OpenAI and Bedrock (Claude) implementations, chosen by `LLM_PROVIDER`. A per-call JSON log line records provider, model, tokens, latency and estimated USD.
- Replace local storage with S3 (`@aws-sdk/client-s3`, `aws-sdk-go-v2`). MinIO runs locally through `S3_ENDPOINT`. S3 credentials are separate (`S3_ACCESS_KEY_ID`) so local MinIO and real Bedrock credentials don't collide.
- Add `docker-compose.yml` with Postgres (schema loaded at init, replaced by migrations in Phase 2), Redis, MinIO plus a bucket-init container, gateway, worker and frontend.
- Rewrite the README: an accurate Mermaid diagram, quickstart, relative paths, the disclaimer, and placeholders for the demo GIF and live link. Add a "Not legal advice" line to the UI footer.
- Tests: worker tests use the stdlib `node:test` runner (`*.test.ts`); Go uses `go test`. Each S3 test runs against an in-process fake S3 server.

## Phase 2: negotiation engine

- `pipeline-worker/src/negotiation/` contains the `OurCounsel`, `CounterpartyCounsel` and `Mediator` agents, all on `BaseAgent`, so they share the provider, cache and cost log.
- A typed `NegotiationState` state machine runs N rounds (default 3) per clause. Each clause records its proposals, concessions, a leverage score, and a status (agreed, contested or deadlocked). The run stops early when every clause is settled, or at a hard token or USD cap (cost is summed from the Phase 1 log records).
- Every claim carries the clause id, the character offsets of the exact source text, and a confidence score. Below a confidence threshold, the agent abstains and the clause is marked "needs human". **Deferred to Phase 4:** doing the same for the existing scorer and redliner. It changes their output schemas, which invalidates the committed eval cache, so it belongs with the eval rework, where the new outputs get a baseline.
- Persistence: an embedded SQL migration runner in `backend-go/db` (`db/migrations/NNN_*.sql`, a `schema_migrations` table, and an advisory lock so replicas take turns). `schema.sql` became `001_initial.sql`. New tables: `negotiation_runs`, `negotiation_rounds`, `negotiation_decisions`, `playbook_rules`.
- API: create, list and get runs, `GET /negotiations/:id/events` (SSE), decisions, and the playbook. The worker publishes progress to Redis pub/sub, and the gateway relays it. The browser reads the stream with `fetch`, because `EventSource` can't send the session header.
- Playbook: rules live in Postgres, with embeddings in pgvector (available on RDS) from the existing local MiniLM encoder. This avoids a Pinecone dependency for local runs. Accepting or rejecting a redline adjusts a rule's weight by a fixed step, and the change is logged to `audit_logs`.
- Frontend: a Negotiation Arena page with a side-by-side redline battle, a round timeline, a leverage meter, and accept and reject controls.

## Phase 3: obligation tracker

- An obligation extractor reuses the clause slicer, so citations are exact offsets. It covers deadlines, renewals, payment terms, SLAs and notice windows, each with a confidence score.
- An `AlertScheduler` interface has two implementations: EventBridge Scheduler publishing to SNS (on AWS), and a BullMQ repeatable job (in dev).
- Portfolio Q&A: an LLM router chooses between SQL over the structured obligation and clause tables, and pgvector retrieval. Every answer cites `contract_id` plus offsets.
- Frontend: an obligations timeline, a calendar, and renewal alerts.

## Phase 4: evals

- `evals/`: clause-extraction F1 on a committed CUAD subset (CC BY 4.0), risk-score agreement, and negotiation quality (final deal against a one-shot redline, judged with a fixed rubric file by a different model family than the generator). Cost and latency are reported per provider and model.
- Output goes to `evals/RESULTS.md` and JSON, logged to MLflow over REST.
- CI: a GitHub Actions job runs a small cached subset and fails below `evals/thresholds.json`. It replaces the Jenkins setup, which only tests the deleted Python backend, so `Jenkinsfile` and `jenkins/` are removed then.
- Frontend: a risk graph (React Flow) of clauses, parties and obligations, with a risk heatmap.

## Phase 5: AWS with Terraform

- `infra/terraform/` modules: VPC, ALB and ACM, ECS Fargate (gateway and worker), S3 and CloudFront for the frontend, RDS Postgres with pgvector, ElastiCache, an S3 contracts bucket, Secrets Manager, CloudWatch logs and alarms, EventBridge and SNS, and least-privilege IAM.
- Optional: SQS between the gateway and the worker, with worker autoscaling on queue depth.
- GitHub Actions with OIDC builds images and pushes them to ECR, runs `plan` on PRs, and runs `apply` on main.
- Gateway: rate limiting, upload type allowlist (`.txt`, `.docx`, `.pdf`), optional Cognito behind a flag, PII redaction before LLM calls (Comprehend on AWS, regex in dev), and OpenTelemetry across gateway, queue and worker.
- `k8s/` (which deploys the deleted Python images) is removed, since ECS replaces it.
- `infra/terraform/README.md` covers the monthly cost estimate and `terraform destroy`.

## Phase 6: launch

- README final pass, GitHub About text and topics, `docs/BLOG.md`, and `docs/LINKEDIN_POST.md`.
- MCP tools: `analyze_contract`, `run_negotiation`, `list_obligations` and `query_portfolio`.

## Open decisions for the owner

1. Rotate the leaked credentials. Purge them from history or not.
2. Keep the name "Concord" given the existing company, or pick another.
3. Render: after Phase 1, the deployed services need `S3_*` environment variables (any S3-compatible bucket), or uploads fail. Alternatively, freeze Render until Phase 5.
4. Render, after Phase 2: the gateway now runs migrations at startup, and `002` runs `CREATE EXTENSION vector`. Render Postgres supports pgvector, but if the extension can't be created, the gateway refuses to start.
