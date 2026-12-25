# Akiba project map

Akiba is a KES account platform built as a service-oriented application around one PostgreSQL ledger. This plan records the implemented application surface and the external work required to operate it.

## Implemented application surface

- Registration, Argon2id password storage, short-lived access cookies, rotating hashed refresh sessions, logout, lockout, password changes, and TOTP MFA.
- KES accounts with ledger-derived balances, M-Pesa Express deposits, internal account transfers, idempotency, transfer risk holds, transaction history, and savings goals.
- PostgreSQL migrations, balanced ledger constraints, immutable ledger rows, audit records, transactional outbox, durable RabbitMQ delivery, retry/dead-letter handling, and in-app notifications.
- A user-scoped assistant with account tools, tool auditing, English/Kiswahili prompting, and draft-only transfers.
- Explainable fraud rules plus a reproducible synthetic Isolation Forest training path. The trained model artifact stays outside source control.
- Docker Compose for local operation, Prometheus metrics, an application Helm chart, AWS Terraform infrastructure, image scanning, and a full operations manual in the README.

## Core architecture decisions

| Decision | Implementation |
|---|---|
| Ledger authority | PostgreSQL integer minor units, balanced append-only double-entry records |
| Request retries | Caller idempotency keys scoped to a sender account and fingerprinted payload |
| Event delivery | Transactional outbox, RabbitMQ confirms, idempotent audit and notification consumers |
| Identity | API-signed access JWT in an HttpOnly cookie; rotating refresh token stored only as a hash |
| Assistant identity | Signed cookie checked by the assistant; model never supplies the user ID |
| Assistant actions | Read tools and transfer drafts only; transfer endpoint remains a separate user-confirmed action |
| Provider funding | Daraja M-Pesa Express; balance credit occurs only after a matching callback |
| Runtime scaling | Shared Redis rate limit counters, stateless API replicas, external managed state services |

## Integration values supplied by the operator

- OpenAI key and approved model name.
- Daraja app credentials, shortcode/party configuration, passkey, and a publicly reachable HTTPS callback URL.
- Secret values for production Postgres, Redis, RabbitMQ, access signing, TOTP encryption, and deployment image registry.
- A trained and reviewed fraud model artifact if model scoring is to replace the rules baseline.
- Domain, ingress controller, TLS certificate, and environment-specific service endpoints.

Keep all values out of Git. The README is the detailed setup, user, API, operations, and deployment manual.

## Payment and operating boundary

Akiba currently supports incoming M-Pesa Express deposits and internal transfers between Akiba accounts. The repository does not provide an outbound bank/M-Pesa disbursement rail, KYC/AML decision service, customer support tooling, or a regulated financial operating entity. These require provider approval, a settlement model, and business decisions before production money operations.
