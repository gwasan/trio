.PHONY: dev start stop gate gate-all aws-check

dev:
	pnpm dev

start:
	docker compose -f deploy/compose.yaml up --build --wait

stop:
	docker compose -f deploy/compose.yaml down -v

gate:
	pnpm gate

gate-all: gate

aws-check:
	bash deploy/aws/check.sh
