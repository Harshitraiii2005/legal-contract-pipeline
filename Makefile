.PHONY: help up down logs test test-db eval mlflow-up mlflow-down

help:
	@echo "make up           Build and run the full stack (docker compose)"
	@echo "make down         Stop it (add -v to docker compose down to wipe data)"
	@echo "make logs         Tail gateway and worker logs"
	@echo "make test         Go vet+test, worker typecheck+tests, frontend tests+build"
	@echo "make test-db      Database tests against the running compose Postgres"
	@echo "make eval         Run LLM evals (needs an LLM key)"
	@echo "make mlflow-up    Start a local MLflow server"

up:
	docker compose up --build

down:
	docker compose down

logs:
	docker compose logs -f gateway worker

test:
	cd backend-go && go vet ./... && go test ./...
	cd pipeline-worker && npx tsc --noEmit && npm test
	cd frontend && npm test && npm run build

# Migrations and the negotiation job against a real Postgres (make up first).
TEST_DATABASE_URL ?= postgresql://legal:legal@localhost:$(or $(POSTGRES_PORT),5432)/legaldb?sslmode=disable
test-db:
	cd backend-go && TEST_DATABASE_URL='$(TEST_DATABASE_URL)' go test -count=1 -run Postgres ./db/
	cd pipeline-worker && TEST_DATABASE_URL='$(TEST_DATABASE_URL)' node --require ts-node/register --test src/negotiation/job.test.ts

eval:
	cd pipeline-worker && npm run eval

mlflow-up:
	docker compose -f mlflow/docker-compose.mlflow.yml up -d

mlflow-down:
	docker compose -f mlflow/docker-compose.mlflow.yml down
