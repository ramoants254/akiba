# Operations manual

## Start and stop locally

```sh
cp .env.example .env
# Replace signing, database, broker, and MFA secrets before use.
docker compose up --build -d
docker compose ps
docker compose logs -f --tail=100
docker compose down
```

`docker compose down` preserves database, Redis, RabbitMQ, and Prometheus volumes. `make reset` deletes all of them. Do not use `reset` where the data must be retained.

The API and assistant refuse to start if `JWT_SECRET` is the example placeholder or shorter than 32 characters.

## Configure provider credentials

Use the main README’s environment-variable tables. M-Pesa callback URLs must be public HTTPS and end in the same callback secret path configured in `MPESA_CALLBACK_SECRET`. A local callback requires a public HTTPS tunnel; do not expose a development host with real credentials. Keep OpenAI and Daraja keys out of shell history, logs, container images, and source control.

## Database changes

Add a new ordered SQL migration in `services/core-api/migrations/`, for example `002_add_account_status.sql`. Migrations are run once, in lexical order, inside a transaction and guarded by a PostgreSQL advisory lock. Never edit a migration already applied to a persistent database; add a forward migration instead.

## Backups and restore

Create a local dump:

```sh
make backup
```

The AWS foundation creates an encrypted, versioned S3 bucket with object lifecycle limits. Upload verified database backups there using an identity with write access to that bucket. Database backups contain customer records and must be protected as sensitive data.

Restore only into an isolated database after checking the target and backup:

```sh
docker compose exec postgres sh -c 'createdb -U "$POSTGRES_USER" akiba_restore'
docker compose exec -T postgres sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" akiba_restore' < akiba-backup.sql
```

Run a restore exercise in a disposable environment before relying on a backup. RDS automated backups are also enabled in the AWS foundation; configure the required retention and recovery-point objectives for the chosen environment.

## Payment reconciliation

- A `pending` M-Pesa deposit with a `checkout_request_id` is awaiting callback or reconciliation.
- A `completed` deposit has a unique receipt and balanced ledger transaction.
- A `failed` deposit creates no ledger entries.
- A pending request after an ambiguous API timeout may have reached Safaricom. Check its provider state before resubmitting; do not create a fresh key blindly.
- Callback mismatches are rejected and logged without posting a credit. Investigate the provider record and webhook route configuration.

## Event recovery

The worker retries failed event consumers through `akiba.events.retry` and moves exhausted messages to `akiba.events.dlq`. Inspect worker logs and the message payload, repair the cause, and redrive from RabbitMQ management. Audit and notification inserts are idempotent by event ID, so redeliveries do not duplicate those rows.

## Kubernetes deployment

1. Provision the cloud base and configure kube access.
2. Install the ingress controller, cert-manager/TLS certificate, Metrics Server, Prometheus scraper, and External Secrets integration.
3. Build and push immutable images. Build the web image with `/api` and `/assistant` public paths.
4. Add the runtime values to a managed secret store and expose the keys named by the Helm values file.
5. Review the Helm diff, then `helm upgrade --install` the chart.
6. If using a trained fraud model, populate a dedicated model PVC and set `fraudModel.existingClaim`; otherwise the rules baseline runs.
7. Verify rollout status, health endpoints, database migrations, event worker, payment callback, and metrics.

## Incident response

- **Core API unhealthy:** check Postgres connection/migration errors and Redis availability first; inspect `x-request-id` in logs.
- **Assistant unavailable:** account APIs and transfers remain independent; verify shared session signing secret, Redis, and model key/model configuration.
- **Fraud service unavailable:** transfer requests use the rules fallback. Review service health and model load logs before restoring the model service.
- **RabbitMQ unavailable:** outbox rows remain unpublished in PostgreSQL. Restore the broker and worker; the worker resumes publishing.
- **Deposit status pending:** verify the callback route and Daraja request status before any retry.
- **High-risk transfer held:** it has no ledger entries and does not affect balances. There is no user-side release action in this implementation.
