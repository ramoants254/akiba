# Akiba architecture and trust boundaries

## Main services

```mermaid
flowchart LR
  Browser --> Web[Next.js web]
  Web -->|HttpOnly session + origin check| API[Core API]
  Web -->|same-site signed access cookie| Assistant[Assistant service]
  Assistant -->|verified bearer forwarded by server| API
  API --> DB[(PostgreSQL)]
  API --> Redis[(Redis rate limits)]
  API --> Fraud[Fraud scorer]
  API -->|transactional outbox| Worker[Worker]
  Worker --> MQ[(RabbitMQ durable queue)]
  MQ --> Worker
  Worker --> DB
  Safaricom[Daraja M-Pesa] -->|secret-path callback| API
```

PostgreSQL is the source of truth. Core API changes and database records are committed before external side effects. Domain events are written to the outbox within the same transaction as the account change. The worker publishes confirmed messages, writes audit records and notifications idempotently, retries transient errors, then routes exhausted events to a dead-letter queue.

## Ledger rules

- Money is stored as signed integer minor units; KES 1.00 is 100 units.
- A completed transfer or deposit writes a debit and credit entry in one database transaction.
- Account balance is the sum of ledger entries; no mutable balance column is used.
- Database triggers reject ledger updates/deletes and defer checks that every posted transaction has two or more entries summing to zero.
- Risk-held transfers have a transaction record but no ledger entries, so funds remain with the sender until an authorized review flow exists.
- Each client transfer key is scoped to the sending account. A request fingerprint prevents a key from being reused with changed details.

## Authentication

Passwords use Argon2id. The API issues a short-lived signed access cookie with HttpOnly and SameSite protections and rotates a 30-day refresh token stored only as a SHA-256 hash. Login attempts use a per-email lockout and shared Redis rate limits. MFA secrets are AES-GCM encrypted with `MFA_ENCRYPTION_KEY`; a TOTP time step cannot be reused after successful verification.

The access cookie is the only credential visible to the assistant service. The assistant verifies its signature and forwards the verified token to user-scoped API tools. Model parameters never include a caller-supplied user ID. Transfer drafts cannot create ledger entries.

## Deposit flow

1. An authenticated user requests an M-Pesa Express prompt with an idempotency key.
2. The API records a pending payment intent before contacting Daraja.
3. The customer confirms the STK request on their phone.
4. Daraja calls the configured HTTPS callback URL with merchant and checkout request IDs.
5. The API checks the callback secret path, request IDs, amount, expected phone, status, and unique receipt. In one transaction it creates the transaction, balanced ledger entries, and an outbox event.
6. Duplicate callback deliveries return success without adding a second ledger credit.

An ambiguous provider timeout remains pending. It is not silently retried because the provider may already have accepted it. Operations reconcile that payment with Daraja before acting.

## Assistant boundary

Read tools are `get_balance`, `list_transactions`, `spending_summary`, `explain_fee`, and `get_flagged_transactions`. `prepare_transfer` validates a recipient and returns a draft for the browser. Every tool call attempts an audit event. The assistant gets no direct database access and has no operation that posts a transfer.

## Deployment boundaries

Compose runs local PostgreSQL, RabbitMQ, Redis, and the five application services. Helm expects an existing Kubernetes cluster, ingress controller, TLS secret, and secret provider. AWS Terraform provisions EKS, ECR, private-network RDS PostgreSQL, TLS-enabled ElastiCache Redis, multi-AZ Amazon MQ RabbitMQ, and a versioned encrypted backup bucket. Data service ingress is limited to the EKS cluster security group. Cloud resources are not applied by this repository workflow.

The AWS database security groups currently permit their protocol from the VPC CIDR. Tighten that to workload security groups or an equivalent private network policy in the chosen cluster networking design.
