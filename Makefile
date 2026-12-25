.PHONY: up down logs ps reset backup observability typecheck test infra-check
up:
	docker compose up --build -d
down:
	docker compose down
logs:
	docker compose logs -f --tail=100
ps:
	docker compose ps
reset:
	docker compose down -v
backup:
	./scripts/backup-postgres.sh
observability:
	docker compose --profile observability up --build -d
typecheck:
	@for service in core-api assistant worker; do (cd services/$$service && npm run typecheck) || exit $$?; done
test:
	(cd services/core-api && npm test)
	python3 -m unittest discover -s services/fraud-ml/tests
infra-check:
	helm lint infra/helm/akiba
	(cd infra/terraform/aws && terraform init -backend=false && terraform validate)
