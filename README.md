# Akiba

Akiba is a Kenyan KES account platform: identity and sessions, account balances, M-Pesa deposits, internal transfers, an append-only double-entry ledger, transaction risk scoring, savings goals, notifications, and a scoped financial assistant. This repository is the application and infrastructure source. It does not contain customer data, provider credentials, or a trained fraud model.

## Product and payment boundaries

Accounts start at KES 0. Deposits are credited only after the M-Pesa callback matches a pending request and is committed with balanced ledger entries. Transfers between Akiba accounts are internal book transfers. The current payment integration supports M-Pesa Express deposits; external withdrawals and bank settlement rails are not included.

The M-Pesa connector follows Safaricom Daraja’s M-Pesa Express request and callback flow. A real service needs a Daraja app, a business shortcode, the appropriate live product approval, a public HTTPS callback, and an approved settlement and operating model. Keep `MPESA_ENV=sandbox` until Safaricom provisions and approves production details. See [Safaricom Daraja M-Pesa Express](https://developer.safaricom.co.ke/apis/MpesaExpressSimulate) and [Daraja getting started](https://developer.safaricom.co.ke/apis/GettingStarted).

## 1. Local setup

Requirements: Docker Engine 24+ and Docker Compose v2. Node.js 22+ and Python 3.11+ are only needed for local service development or fraud-model training.

```sh
cp .env.example .env
```

Before starting, replace `JWT_SECRET`, `POSTGRES_PASSWORD`, `AKIBA_APP_PASSWORD`, and `RABBITMQ_PASSWORD`. Generate a 32-byte MFA key and a callback path secret:

```sh
openssl rand -base64 48   # JWT_SECRET
openssl rand -hex 32      # POSTGRES_PASSWORD
openssl rand -hex 32      # AKIBA_APP_PASSWORD
openssl rand -hex 32      # RABBITMQ_PASSWORD
openssl rand -hex 32      # MFA_ENCRYPTION_KEY
openssl rand -hex 32      # MPESA_CALLBACK_SECRET
```

Put those values into `.env`. The stack requires a unique `JWT_SECRET` of at least 32 characters. It starts without OpenAI or Daraja credentials; assistant model calls and deposits report that their provider is not configured until the matching values are added.
If you change `AKIBA_APP_PASSWORD`, update its URL-encoded value in `DATABASE_URL`. `POSTGRES_PASSWORD` is only for the local database administrator; the API and worker use the separate `akiba_app` role.

```sh
docker compose up --build -d
```

Open the account application at http://localhost:3000. Local service endpoints:

| Address | Service |
|---|---|
| http://localhost:3000 | Web application |
| http://localhost:4000/health | Core API health |
| http://localhost:4000/openapi.yaml | Core API OpenAPI document |
| http://localhost:4000/metrics | Prometheus metrics |
| http://localhost:4100/health | Assistant health and model configuration state |
| http://localhost:8000/docs | Fraud scoring API documentation |
| http://localhost:15672 | RabbitMQ management; local credentials are in `.env` |

Optional local metrics UI: `docker compose --profile observability up -d prometheus`, then open http://localhost:9090.

## 2. Environment and provider setup

### Core application

| Variable | Purpose |
|---|---|
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Local PostgreSQL administrator and database |
| `AKIBA_APP_USER`, `AKIBA_APP_PASSWORD` | Local application database role created during first initialization |
| `DATABASE_URL` | Restricted application database connection used by the API and worker |
| `REDIS_URL` | Shared rate-limit store |
| `RABBITMQ_USER`, `RABBITMQ_PASSWORD` | Local durable event broker credentials |
| `JWT_SECRET` | Signs short-lived access and MFA challenge tokens |
| `MFA_ENCRYPTION_KEY` | 32-byte hex AES-GCM key for encrypted TOTP secrets |
| `WEB_ORIGIN` | Exact allowed browser origin, comma-separated if required |

### OpenAI assistant

Set `OPENAI_API_KEY` and `OPENAI_MODEL`. The assistant verifies the signed Akiba access session, then calls user-scoped read tools through the core API. It never accepts a user ID from the model. `prepare_transfer` only returns a draft; the user reviews and sends it in the account UI.

### M-Pesa deposits

Create a Daraja app and configure the values below in `.env`. Use provider credentials from the selected Daraja environment; do not commit them.

| Variable | Purpose |
|---|---|
| `MPESA_ENV` | `sandbox` (default) or `production` |
| `MPESA_BASE_URL` | Optional endpoint override; normally leave blank |
| `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET` | Daraja app credentials |
| `MPESA_SHORTCODE`, `MPESA_PARTY_B`, `MPESA_PASSKEY` | M-Pesa Express merchant details; `PARTY_B` defaults to shortcode |
| `MPESA_TRANSACTION_TYPE` | `CustomerPayBillOnline` or `CustomerBuyGoodsOnline` |
| `MPESA_CALLBACK_SECRET` | Random path secret with at least 32 characters |
| `MPESA_CALLBACK_URL` | Public HTTPS URL ending in `/api/webhooks/mpesa/<callback-secret>` |

The callback URL must reach the core API directly or through the configured ingress. Deposits remain pending until the callback confirms result code, amount, phone, receipt, and checkout request. A request with an ambiguous provider response remains pending for reconciliation; do not create a new request until its provider state is checked.

## 3. Account workflow

1. Register with a name, email, and password. The account is created with a zero balance.
2. (Optional) Open **Two-step verification**, add the displayed secret to an authenticator app, then enter a current six-digit code to enable MFA.
3. Add funds with **Deposit with M-Pesa**. Confirm the STK prompt on the phone. The deposit status polls until the callback has been processed.
4. Create savings goals and record progress. Goal progress is planning data and does not move funds.
5. To transfer internally, choose another Akiba account, enter a KES amount, and review the confirmation prompt. Every request includes an idempotency key. A high-risk transfer is held without ledger entries and surfaced as under review.
6. Ask the assistant about balances, recent activity, spending totals, fee policy, or held transfers. If configured, it may prepare a transfer draft. Only the account transfer form can confirm it.
7. Account notifications are generated from durable events. Click an unread notification to mark it read.

## 4. Services and data flow

| Service | Port | Responsibility |
|---|---:|---|
| `web` | 3000 | Account UI, deposits, transfers, goals, notifications, MFA, assistant |
| `core-api` | 4000 | Authentication, profiles, payments, transfers, ledger, user-scoped assistant APIs |
| `fraud-ml` | 8000 | Fraud scoring with a rules fallback and optional trained model artifact |
| `assistant` | 4100 | OpenAI tool-calling service; identity comes from the signed session |
| `worker` | — | Outbox publisher, RabbitMQ consumer, audit log and notifications |
| `postgres` | 5432 | Application records, ledger, sessions, event outbox, audit |
| `redis` | — | Shared rate-limit counters |
| `rabbitmq` | 5672 / 15672 | Durable work queue, delayed retry, dead-letter queue |

The API writes ledger entries and an outbox event in a single database transaction. The worker publishes confirmed outbox messages to RabbitMQ. Consumers write audit records and notifications idempotently; failures retry with delay and then move to the dead-letter queue. Account balances are derived from the ledger. PostgreSQL rejects ledger updates/deletes and defers a check that each posted transaction has at least two entries summing to zero.

## 5. Commands and operations

```sh
make up       # Build and start local services
make down     # Stop services and keep persistent data
make ps       # List service status
make logs     # Follow service logs
make backup   # Write a timestamped PostgreSQL dump
make reset    # Remove local service data volumes
```

Restore a backup into a fresh disposable database:

```sh
docker compose exec postgres sh -c 'createdb -U "$POSTGRES_USER" akiba_restore'
docker compose exec -T postgres sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" akiba_restore' < akiba-backup.sql
```

Schema changes live in `services/core-api/migrations/`. The API applies unapplied versioned migrations under a PostgreSQL advisory lock before it starts accepting requests. The Postgres init file only enables `pgcrypto`.

RabbitMQ queues: `akiba.events`, `akiba.events.retry`, and `akiba.events.dlq`. Inspect worker failures with `docker compose logs worker`; inspect or redrive dead-letter messages through the RabbitMQ management interface after resolving the cause.

## 6. Fraud model lifecycle

The model artifact is intentionally external to this repository. Without it, the fraud service uses the explainable rules baseline. `services/fraud-ml/train.py` creates a reproducible synthetic Isolation Forest artifact for development; synthetic training data is not evidence of production fraud performance. A reviewed model, representative lawful data, threshold calibration, precision/recall and false-positive reporting are required before enabling model-based holds. For Kubernetes, set `fraudModel.existingClaim` to a read-only model PVC populated by your approved artifact delivery process; leave it empty for rules-only scoring.

To train in a Python environment, install `services/fraud-ml/requirements.txt`, run `python train.py` from `services/fraud-ml`, and supply `models/fraud_isolation_forest.joblib` to the fraud service. The generated artifact is ignored by Git.

## 7. Kubernetes, Helm, and Terraform

### Helm application chart

`infra/helm/akiba` deploys the five application workloads with health probes, non-root containers, resource limits, disruption budgets, and autoscaling. It expects an existing Kubernetes cluster, ingress controller, TLS secret, Prometheus-compatible scraper, and managed PostgreSQL, Redis, and RabbitMQ endpoints.

Build and publish immutable images first. The web image must be built with the public reverse-proxy paths compiled in:

```sh
docker build -t <registry>/akiba-web:<version> \
  --build-arg NEXT_PUBLIC_API_URL=/api \
  --build-arg NEXT_PUBLIC_ASSISTANT_URL=/assistant services/web
```

Set image references, hostname, TLS secret, origin, and existing Secret name in a deployment values file. Put `DATABASE_URL`, `REDIS_URL`, `RABBITMQ_URL`, `JWT_SECRET`, `MFA_ENCRYPTION_KEY`, and `OPENAI_API_KEY` in a secret manager and expose them as Kubernetes Secret keys; do not put values in Helm values or Git. Configure the Daraja callback URL to the public API path and add the M-Pesa secret values through a secret manager before enabling deposits.

Use TLS database and broker URLs (`sslmode=require` for Postgres, `rediss://` for Redis, and `amqps://` for RabbitMQ). Before deploying, create the restricted application role in RDS using `DATABASE_ADMIN_URL`, `AKIBA_APP_USER`, and `AKIBA_APP_PASSWORD` with `scripts/bootstrap-runtime-role.sh`; set the resulting runtime URL in the secret manager. The Terraform outputs provide service endpoints; assemble credential-bearing URLs in the secret manager. Local Compose URLs are intentionally unencrypted and should not be reused in a remote deployment.

```sh
helm upgrade --install akiba infra/helm/akiba \
  --namespace akiba --create-namespace \
  --values infra/helm/akiba/values-production.example.yaml
```

The chart uses NGINX ingress rewrite rules for `/api/*` and `/assistant/*`. If another ingress controller is selected, replace those rules. Install Metrics Server for HPA and a Prometheus scraper for the API service annotations.

### AWS Terraform foundation

`infra/terraform/aws` provisions a multi-AZ VPC, private and public subnets with one NAT gateway per zone, an EKS cluster and node group, cluster control-plane logs, immutable/scanned ECR repositories for all five services, private encrypted multi-AZ RDS PostgreSQL, TLS and at-rest encrypted multi-AZ ElastiCache Redis, a private multi-AZ Amazon MQ RabbitMQ broker, and an encrypted/versioned S3 backup bucket. TLS certificates, Kubernetes secrets, ingress controller, and secret management integration remain cluster/operator setup. Three NAT gateways improve zone independence and add cost. The example pins RabbitMQ 4.3; confirm that the selected version and `mq.m7g.large` are offered in the chosen region before applying.

Terraform creates billable infrastructure. Review the plan, quotas, region, EKS version, and fixed operator CIDR before applying. Use an encrypted remote S3 backend with state locking and tightly scoped access; Terraform state includes the database, Redis, and broker credential values supplied through sensitive variables. Example workflow:

```sh
cd infra/terraform/aws
cp terraform.tfvars.example terraform.tfvars
# Edit the operator CIDR and a currently supported EKS version for the chosen region.
# Set TF_VAR_database_password, TF_VAR_redis_auth_token, and TF_VAR_rabbitmq_password
# through your secret manager or protected shell environment.
terraform init \
  -backend-config="bucket=<precreated-encrypted-state-bucket>" \
  -backend-config="key=akiba/staging/terraform.tfstate" \
  -backend-config="region=af-south-1" \
  -backend-config="encrypt=true" \
  -backend-config="use_lockfile=true"
terraform plan
terraform apply
aws eks update-kubeconfig --region af-south-1 --name akiba-staging
```

`terraform destroy` removes infrastructure and should only be used after reviewing data retention and backup policy. RDS deletion protection is enabled; review final snapshots and retention before changing it.

## 8. CI and completion checks

GitHub Actions typechecks the TypeScript services, tests provider error handling and fraud rules, builds the web application and complete Compose image set, and validates the Helm chart and Terraform configuration. After installing dependencies, run the local unit and infrastructure checks with:

```sh
for service in core-api assistant worker web; do (cd "services/$service" && npm ci); done
make typecheck test infra-check
(cd services/web && npm run build)
```

Then run `docker compose up --build -d` and exercise registration/login/logout/refresh, MFA enrollment and challenge, password lockout, deposit success/failure/duplicate callbacks using Daraja sandbox values, balanced ledger totals, idempotency conflicts, concurrent transfers and overdraft prevention, high-risk holds, user isolation, goal ownership, assistant tool authorization when a model key is set, outbox retry/dead-letter recovery, notifications, and backup/restore. Checks that require Daraja credentials, an OpenAI key/model, or a trained fraud artifact remain operator-supplied. Do not run a live Daraja production payment during routine testing.

## 9. Project map

- `services/core-api/` — HTTP API and SQL migrations
- `services/web/` — Next.js web account experience
- `services/fraud-ml/` — scoring API and optional training pipeline
- `services/assistant/` — signed-session assistant and tools
- `services/worker/` — outbox and event consumer
- `infra/helm/akiba/` — Kubernetes workloads and ingress
- `infra/terraform/aws/` — AWS EKS, managed data services, ECR, and backup foundation
- `docs/architecture.md` — design and trust boundaries
- `docs/operations-manual.md` — operational procedures and recovery notes
- `AKIBA_PROJECT_PLAN.md` — scope and implementation map
