# Runtime benchmarks

This document records measured PostgreSQL 18.7 `FORCE ROW LEVEL SECURITY` and Rust/WASM `crm-kernel` performance for Archway CRM `v2.7.0` using `scripts/bench-runtime.mjs`.

## Test environment and methodology

All numbers below come from 5 consecutive runs on 2027-01-01 against a fresh isolated PostgreSQL 18.7 database per run. Each run dropped its scratch database on exit.

- **Hardware.** Apple M6 (12 CPU cores, 32 GiB RAM, `darwin` `arm64`). Load average during measurement was 4.12 before and 3.86 after on 12 cores with background macOS services active.
- **Database.** PostgreSQL 18.7 (Homebrew) on `127.0.0.1:5432`, running migrations `0001` through `0029` across all 93 `FORCE ROW LEVEL SECURITY` tables. All runtime operations connected as least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`).
- **Runtimes.** Node `v26.15.0`, pnpm `11.6.0`, Rust `1.100.1` (`wasm32-unknown-unknown --release`, `crm_kernel.wasm` binary size 391,614 bytes).
- **Seeded tenant dataset.** 500 companies, 200 people, 60 deals, 15 tasks, 15 activities, 1 quote, and 1 mailbox under a single `org_bench_*` tenant.
- **Correctness checks.** Every timed operation consumed and validated its response body or return count. Zero errors occurred across all 5 runs (`errors: 0`).
- **Reporting format.** Tables report the median across the 5 runs for average, p50, and p95 latency, plus the min to max range of run averages.

## PostgreSQL 18 `FORCE RLS` runtime operations

Each `withOrgReadQuery` and `withOrgWriteQuery` call queues `BEGIN [READ ONLY]; SELECT set_config('app.org_id', ..., true)`, the parameterized query, and `COMMIT` synchronously in one tick on a pooled `pg` connection. That produces 3 PostgreSQL protocol statements in 1 pipelined TCP round-trip (`1.0` RTT).

| Operation | Runs per trial | Avg (ms, median of 5) | Avg range (ms) | p50 (ms) | p95 (ms) | Pipelined RTTs | Protocol queries |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| `GET /v1/today` | 25 | 1.72 | 1.60 to 2.36 | 1.62 | 2.40 | 1.0 | 3.0 |
| `GET /v1/pipelines/board` | 25 | 1.30 | 1.02 to 1.78 | 1.26 | 1.74 | 1.0 | 3.0 |
| `POST /v1/objects/company/query` | 25 | 0.73 | 0.53 to 0.94 | 0.69 | 1.05 | 1.0 | 3.0 |
| `repo.getMetadata` (uncached PG18) | 25 | 0.36 | 0.34 to 0.57 | 0.35 | 0.41 | 1.0 | 3.0 |
| `repo.createRecord` (company, atomic audit) | 15 | 0.30 | 0.22 to 0.39 | 0.24 | 0.43 | 1.0 | 3.0 |
| `GET /v1/objects/deal/records/:id/context` | 25 | 0.94 | 0.85 to 1.32 | 0.86 | 1.30 | 2.0 | 6.0 |
| `GET /v1/objects/company/records/:id/context` | 25 | 0.95 | 0.73 to 1.16 | 0.81 | 2.68 | 3.0 | 9.0 |
| `GET /v1/shell` (5s per-actor TTL cache) | 25 | 0.05 | 0.03 to 0.07 | 0.04 | 0.07 | 0.0 | 0.0 |
| `GET /v1/metadata` (15s per-org TTL cache) | 25 | 0.08 | 0.03 to 0.13 | 0.07 | 0.10 | 0.0 | 0.0 |
| `POST /v1/objects/company/records` (full HTTP create) | 15 | 1.14 | 1.02 to 1.48 | 0.72 | 4.56 | 8.1 | 18.2 |
| `previewCsvDedupe` (250 rows vs 500 existing) | 5 | 6.91 | 6.50 to 8.10 | 6.52 | 9.42 | 2.0 | 4.4 |
| `ingestMailboxMessages` (100 emails) | 3 | 7.14 | 6.89 to 8.71 | 7.21 | 7.89 | 10.7 | 11.3 |
| `batchUpsert` (250 companies, 125 update + 125 insert) | 5 | 9.70 | 8.57 to 11.59 | 8.90 | 9.99 | 6.0 | 6.8 |
| `executeIncumbentMigration` (100c + 100p + 50d) | 3 | 10.19 | 9.93 to 12.52 | 10.43 | 10.97 | 10.7 | 11.3 |

### Notes on round-trips and caches

- **1-RTT pipelined `FORCE RLS` reads and writes.** `GET /v1/today`, `GET /v1/pipelines/board`, `POST /v1/objects/company/query`, uncached `repo.getMetadata`, and `repo.createRecord` each complete in 1 pipelined PostgreSQL round-trip on 1 pool checkout.
- **Parallel record context reads.** `GET /v1/objects/deal/records/:id/context` (2 checkouts) and `GET /v1/objects/company/records/:id/context` (3 checkouts) execute their 1-RTT queries in parallel via `Promise.all`, keeping median latency under 1 ms.
- **Warm TTL caches.** `GET /v1/shell` (5-second per-actor TTL) and `GET /v1/metadata` (15-second per-org TTL) serve repeated reads from memory with 0 database round-trips. Uncached `repo.getMetadata(orgId, { bypassCache: true })` is included above to show the cold 1-RTT PostgreSQL cost (`0.36 ms`).
- **Full HTTP record creation.** `POST /v1/objects/company/records` runs quota verification, territory auto-assignment, the 1-RTT record write, event emission, enrichment policy lookup, and playbook evaluation (`1.14 ms` median avg).

## Rust and WebAssembly `crm-kernel` micro-benchmark

Each trial ran 50 warmup iterations followed by 1,000 timed iterations in Node through `@archwayai/crm-kernel-wasm` (`crm_kernel.wasm`, 391,614 bytes).

| Operation | Iterations per run | Avg (us, median of 5) | Avg range (us) | p50 (us) | p95 (us) | Throughput (ops/s) |
| --- | ---: | ---: | --- | ---: | ---: | ---: |
| `compileViewQuery` (compound Filter AST + RBAC to SQL) | 1,000 | 15.98 | 15.02 to 16.44 | 14.38 | 19.96 | 62,559 |
| `evalFormula` (weighted ARR conditional expression) | 1,000 | 3.69 | 3.59 to 4.04 | 3.58 | 4.25 | 271,118 |
| `scoreDedupe` (fuzzy name, domain, and email match) | 1,000 | 2.58 | 2.50 to 3.80 | 2.46 | 3.21 | 388,172 |

## What limits the numbers

A separate diagnostic run profiled both the PostgreSQL query plan and the WebAssembly boundary to identify the limiting factor for each path.

- **PostgreSQL 18 `InitPlan` hoisting and HTTP query limiter.** Running `EXPLAIN (ANALYZE, BUFFERS)` as `crm_app` on the compiled `crm_companies` query (`lifecycle_stage = 'customer' LIMIT 50`) produced `InitPlan 1` (`Result`, actual time `0.004 ms`, `loops=1`) feeding `Index Scan using crm_companies_org_owner_idx` (`Index Cond: (org_id = (InitPlan 1).col1)`, `shared hit=10`). Server planning took `0.050 ms` and execution took `0.063 ms` (`0.113 ms` total inside PostgreSQL). Out of the `0.73 ms` (`730 us`) end-to-end `POST /v1/objects/company/query` request, Rust/WASM compilation accounts for `15.98 us` (`2.2%`), PostgreSQL planning and execution account for `113 us` (`15.5%`), and Hono routing, loopback TCP, `pg` protocol framing, RBAC projection, and JSON encoding account for the remaining `~600 us` (`~82%`).
- **WASM FFI serialization limiter.** Measuring `JSON.parse(decoder.decode(encoder.encode(JSON.stringify(req))))` alone across 1,000 iterations took `4.77 us` per call. `evalFormula` (`3.69 us`) and `scoreDedupe` (`2.58 us`) are therefore bound primarily by JS-to-WASM JSON and UTF-8 marshaling across linear memory, while `compileViewQuery` (`15.98 us`) spends roughly 30% in marshaling and 70% in Rust AST validation and SQL emission.

## Reproduce on your machine

Build the workspace and WebAssembly kernel first:

```sh
pnpm install --frozen-lockfile
pnpm run wasm:build
pnpm -r build
```

Run the standalone Rust/WASM `crm-kernel` micro-benchmark with no PostgreSQL dependency:

```sh
node scripts/bench-runtime.mjs --wasm-only
```

Run the full live PostgreSQL 18 `FORCE RLS` and WASM benchmark against a fresh disposable local database (requires PostgreSQL 18 on `127.0.0.1:5432` and drops the scratch database automatically on exit):

```sh
set -euo pipefail
DB="crm_bench_$(date +%s)"
PW="bench_$(openssl rand -hex 8)"
trap 'psql -h 127.0.0.1 -p 5432 -d postgres -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '\''$DB'\'' AND pid <> pg_backend_pid();" >/dev/null 2>&1 || true; dropdb -h 127.0.0.1 -p 5432 --if-exists "$DB"' EXIT
createdb -h 127.0.0.1 -p 5432 "$DB"
BENCH_ADMIN_URL="postgres://$USER@127.0.0.1:5432/$DB" \
BENCH_APP_URL="postgres://crm_app:$PW@127.0.0.1:5432/$DB" \
BENCH_APP_PASSWORD="$PW" \
node scripts/bench-runtime.mjs
```
