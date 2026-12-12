---
name: api-testing
description: Exercise and assert on the project's HTTP APIs the way Postman or Thunder Client does. Use when testing an endpoint, writing or running an API collection, or verifying a ticket's acceptance criteria against the running stack.
---

# API testing

A **collection** is one executable script per service in `api-tests/<service>.sh`; a **request** is one `scripts/api.sh` call with its assertions. The stack must be running (`curl localhost:3001/health` answers; if not, ask the user to start Compose, see `project-dev`).

## Send a request

```bash
./scripts/api.sh POST /orders \
  -H "Idempotency-Key: k1" -H "X-Customer-Id: c1" \
  -d '{"lines":[{"sku":"SKU-1","qty":1}],"simulate":"success"}' \
  --name "place order" --status 202 --jq '.orderId | type == "string"'
```

Options: `-d` body, `-H` header (repeatable), `--status` expected code (default any 2xx), `--jq` expression that must be true over the JSON body, `--name` label. Exit 0 is pass. `BASE_URL` selects the service (default `http://localhost:3001`).

## Chain requests (Postman variables)

Capture a value with `curl -s ... | jq -r`, keep it in a shell variable, reuse it in the next request:

```bash
id=$(curl -s -X POST "$BASE_URL/orders" -H "Idempotency-Key: k2" -H 'Content-Type: application/json' -d '{...}' | jq -r .orderId)
./scripts/api.sh GET "/orders/$id" --status 200
```

Asynchronous results (read models, sagas) arrive eventually: poll with a bounded loop (about 10s, 0.5s steps) and fail with the last response, rather than sleeping a fixed time.

## Write a collection

1. Copy the shape of `api-tests/order-service.sh`: `run` wrapper, one line per request, final `exit $fail`.
2. Cover per endpoint: the happy path, each validation failure (400), the idempotent repeat (same key, same result), the conflict or not-found case, and the response shape. Derive cases from the ticket's acceptance criteria and `docs/design/design.md`.
3. Make requests independent: unique idempotency keys per run (`$(date +%s%N)`), no reliance on earlier runs' data.
4. Done means every acceptance criterion maps to at least one request that fails when the criterion is broken. Prove a new assertion can fail by running it once against a wrong expectation.

## Report

State per request: PASS or FAIL, the name, and for failures the actual status and body. Summarise as `N passed, M failed`. Name any criterion left untested and why.

For a standalone QA pass, delegate to the `qa-api-tester` agent.
