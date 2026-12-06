# Minimal MLflow tracking server image.
# Backend store: Postgres (same cluster, separate DB/schema).
# Artifact store: S3.
FROM python:3.11-slim

ENV PYTHONUNBUFFERED=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    libpq-dev gcc \
    && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir \
    mlflow==2.14.1 \
    psycopg2-binary==2.9.9 \
    boto3==1.34.131

# Unprivileged user; /mlartifacts must be writable for local artifact serving.
RUN useradd --create-home --uid 10001 mlflow && mkdir -p /mlartifacts && chown mlflow /mlartifacts
USER mlflow

EXPOSE 5000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:5000/health', timeout=4)"

# BACKEND_STORE_URI and ARTIFACT_ROOT are supplied via env at runtime
# (see k8s/mlflow-deployment.yaml or mlflow/docker-compose.mlflow.yml)
CMD mlflow server \
    --host 0.0.0.0 \
    --port 5000 \
    --backend-store-uri "${BACKEND_STORE_URI}" \
    --default-artifact-root "${ARTIFACT_ROOT}" \
    --serve-artifacts
