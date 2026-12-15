.PHONY: dev start stop gate gate-all

dev:
	pnpm dev

start:
	docker compose -f deploy/compose.yaml up --build --wait

stop:
	docker compose -f deploy/compose.yaml down

gate:
	pnpm gate

gate-all: gate
