.DEFAULT_GOAL := help
.PHONY: help install dev dev-api dev-web dev-desktop build build-api build-web build-desktop \
	test typecheck typecheck-api typecheck-web start-api db-generate db-migrate db-deploy db-seed \
	infra-up infra-down infra-ps infra-logs docker-env docker-build docker-up docker-down docker-down-volumes docker-ps docker-logs

MIGRATION ?= init

help:
	@printf '%s\n' \
		'Mailer Hub commands:' \
		'  make install          Install npm workspace dependencies' \
		'  make dev              Run API, web, and Electron together' \
		'  make dev-api          Run only the API' \
		'  make dev-web          Run only the web app' \
		'  make dev-desktop      Run the Electron shell' \
		'  make build            Build all workspaces' \
		'  make build-api        Build the API' \
		'  make build-web        Build the web app' \
		'  make build-desktop    Build the desktop workspace' \
		'  make test             Run API security, verification, and contact-import tests' \
		'  make typecheck        Type-check all workspaces' \
		'  make typecheck-api    Type-check the API' \
		'  make typecheck-web    Type-check the web app' \
		'  make start-api        Start the built API' \
		'  make infra-up         Start PostgreSQL, Redis, and Mailpit' \
		'  make infra-down       Stop local infrastructure' \
		'  make infra-ps         Show infrastructure status' \
		'  make infra-logs       Follow infrastructure logs' \
		'  make docker-env       Create a local .env with fresh secrets if missing' \
		'  make docker-build     Build the API and web images' \
		'  make docker-up        Build and start the full Docker stack' \
		'  make docker-down      Stop and remove the full Docker stack' \
		'  make docker-down-volumes Stop the stack and delete its volumes (permanent data loss)' \
		'  make docker-ps        Show Docker stack status' \
		'  make docker-logs      Follow API and web container logs' \
		'  make db-generate      Generate the Prisma client' \
		'  make db-migrate       Apply a development migration (MIGRATION=name)' \
		'  make db-deploy        Apply migrations for deployment' \
		'  make db-seed          Insert development seed data'

install:
	npm install

dev:
	npm run dev

dev-api:
	npm run dev:api

dev-web:
	npm run dev:web

dev-desktop:
	npm run dev:desktop

build:
	npm run build

build-api:
	npm --workspace @mailer-hub/api run build

build-web:
	npm --workspace @mailer-hub/web run build

build-desktop:
	npm --workspace @mailer-hub/desktop run build

test:
	npm test

typecheck:
	npm run typecheck

typecheck-api:
	npm --workspace @mailer-hub/api run typecheck

typecheck-web:
	npm --workspace @mailer-hub/web run typecheck

start-api:
	npm --workspace @mailer-hub/api run start

infra-up:
	npm run infra:up

infra-down:
	npm run infra:down

infra-ps:
	docker compose ps

infra-logs:
	docker compose logs --follow postgres redis mailpit

docker-build:
	docker compose build api web migrate

docker-env:
	node scripts/prepare-docker-env.mjs

docker-up: docker-env
	docker compose up --build -d

docker-down:
	docker compose down

docker-down-volumes:
	docker compose down --volumes

docker-ps:
	docker compose ps

docker-logs:
	docker compose logs --follow api web migrate

db-generate:
	npm run db:generate

db-migrate:
	npm --workspace @mailer-hub/api run db:migrate -- --name "$(MIGRATION)"

db-deploy:
	npm run db:deploy

db-seed:
	npm run db:seed
