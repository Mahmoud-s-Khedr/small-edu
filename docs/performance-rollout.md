# Backend performance rollout

## Local evidence

The same Worker fixture ran against commit `d17398e` and the edited source. It used a student with device enforcement enabled, one paid module, one lecture, no materials, no bookings, no cards and 50 questions. The D1 wrapper counts executed SQL statements, including individual items in batches. An indexed subquery counts as part of its containing statement. This measures database calls at the application boundary. It cannot predict the reduction in latency.

| GET under /api/v1 | Before | After |
|---|---:|---:|
| /modules | 6 | 3 |
| /lectures | 8 | 3 |
| /modules/:id/lectures | 6 | 3 |
| /lectures/:id | 7 | 2 |
| /lectures/:id/materials | 6 | 2 |
| /lectures/:id/flashcards | 8 | 3 |
| /lectures/:id/flashcards/progress | 8 | 2 |
| /lectures/:id/mcqs | 60 | 4 |
| /bookings | 9 | 2 |

Run `npm test -- -t 'keeps student reads bounded'` to check current budgets. The full test suite covers registration, logout, device reset, permissions, hidden cards and paid video access. Each request checks the active user and current device policy. No authenticated identities or signed links are shared between requests.

For a paid module list plus eight materials calls, the model falls from 54 to 19 statements. The client still makes nine HTTP requests. Measure first usable screen time separately.

## Deployment checks

1. Generate bindings with `npm run types`, then run `npm run typecheck` and `npm test`. The telemetry limiter uses namespace 726401. Keep that namespace dedicated to this limit.
2. Verify `PRAGMA foreign_key_check` on the target database. Unfiltered counts rely on the existing non-null foreign key from lectures to modules. Apply `0009_lecture_order.sql` through the normal migration workflow. It only adds indexes and is compatible with the previous Worker.
3. Check both lecture plans using `EXPLAIN QUERY PLAN` before and after. Locally, global and module-specific date ordering used `lectures_date_idx` and `lectures_module_date_idx` respectively, removing both temporary sorts. The pending access check used `bookings_one_active_per_user_module`. Verify with representative data and compare rows read and write cost.
4. Compare route P50/P95/P99 and HTTP errors against comparable traffic. Track HTTP status separately from Worker execution success. Investigate the December 20 HTTP 500 burst before further high-rate tests. Roll back the Worker independently if access results, errors or response times regress.

## Mobile measurements

Share the [integration guide](integration/telemetry.md) with the mobile team. The endpoint emits one structured `mobile_performance` log per accepted event. Verify access to persisted Workers Logs and retention before depending on historical reports. The earlier review lacked historical query access. No telemetry table or new reporting endpoint is required. A 204 confirms acceptance only. Sampling, retention, client failures and rate limiting can affect coverage.

- Filter logs on `event = mobile_performance`. For `kind = screen`, chart P50 and P95 of `durationMs` for successful loads by screen, appVersion and network. Separate warm and cold caches. Report sample sizes and outcome counts, including failures.
- For a slow screen, group by `loadId`. Compare `requestCount` with the operations, retries and response sizes. Requests can overlap. Use the optional `rayId` to locate the original API invocation. The telemetry POST has its own unrelated Ray ID.
- Exclude telemetry uploads from normal route latency comparisons. Count client reports as untrusted samples. Users who never establish a valid session or lose connectivity may be underrepresented.

## Smart Placement decision

Leave current placement unchanged for this release. The saved second production phase showed differences within each route. These are pre-change client P95 values, grouped by the Ray ID location suffix.

| Route | MRS samples | MRS P95 | CDG samples | CDG P95 |
|---|---:|---:|---:|---:|
| Materials | 8,511 | 287 ms | 2,573 | 170 ms |
| Lecture detail | 1,105 | 290 ms | 325 | 172 ms |
| Module lectures | 1,100 | 216 ms | 331 | 137 ms |

The captures used one test student and did not control for network routing. Fewer backend calls change the potential benefit of placement. Collect a fresh baseline first. In a separate experiment, use `"placement": { "mode": "smart" }` with representative traffic from multiple locations. [Cloudflare's placement guidance](https://developers.cloudflare.com/workers/configuration/placement/) describes an analysis window of up to 15 minutes and a default 1% baseline. Allow enough samples for comparisons within each route and location. Compare request duration, mobile screen timing, HTTP failures and disconnects. Keep the change only if the improvement persists without regional regressions.
