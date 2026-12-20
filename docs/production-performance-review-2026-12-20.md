# Medly backend performance review

**20 December 2026 · Production · Review only**

| Scope | Evidence |
|---|---|
| API | Cloudflare Worker `medly-api`, routes under `/api/v1` |
| Storage | D1 `medly-db` and R2 `medly-storage` |
| Local source | Git commit `ec4e5e3` |
| Latest deployment observed | 30 October 2026, 12:53 UTC, version `324750ea-a2d2-42d7-8ce4-be93c0f85c55`, 100% of traffic |
| Evidence sources | Cloudflare GraphQL Analytics, Wrangler D1 Insights, remote read-only SQL, live Worker Tail, local Worker tests, and a separate Antigravity review supplied by the project owner |

No production settings, data or application code were changed. The deployed bundle was not matched byte-for-byte to the local commit. All times below are UTC unless specified. The report contains aggregate evidence and sanitized examples only.

> **Production load test update.** **30,000 GETs completed in two phases.** The [initial ramp](#10-production-load-test) stopped after 8,607 requests when 33 of 840 final-stage calls returned HTTP 500. The [second phase](#11-repeated-peaks-and-combined-results) completed the remaining 21,393 without HTTP errors. Investigate the initial burst before testing higher rates. Sections 1–9 describe the pre-test baseline.

## 1. Decision summary

**Prioritize lecture loading and repeated authentication together.** A second reviewer saw one Flutter lecture-list request followed by eight materials requests from the same device. Our independent D1 sample recorded 59,242 material lookups in seven days. In the local router, a student materials request runs authentication twice. A screen that fetches materials for every lecture multiplies this work.

The backend has confirmed inefficiencies. The evidence does **not** establish a service-wide slowdown, a precise split of responsibility between Flutter and the API, or an exact screen load time. Successful Worker executions increased about 37% between the two windows. Median Worker time improved and P95 increased by about 7 ms. Individual routes, regions and screens can still experience delays.

| Priority | Decision | Owner | Evidence |
|---|---|---|---|
| P0 | Measure lecture-screen load and stop fetching materials for every list item | Flutter + API | [Request pattern](#3-lecture-screen-request-pattern) |
| P0 | Run authentication once per request and combine user and device-policy reads | API | [Local counts](#4-repeated-authentication) |
| P1 | Batch related reads, simplify lecture counts and test lecture indexes | API | [D1 evidence](#5-production-d1-evidence) |
| P1 | Measure per-route latency and test Smart Placement against a baseline | API + operations | [Experiments](#8-implementation-and-verification) |
| P2 | Optimize catalog reads, quizzes, flashcards and admin queries as usage warrants | API | [Other routes](#6-other-routes-and-scaling-risks) |

## 2. Cloudflare production measurements

### Worker traffic and duration

Cloudflare GraphQL `workersInvocationsAdaptive`, filtered by script and grouped by execution status. Percentiles below cover successful executions. Durations were converted from microseconds to milliseconds. The current window ended at collection around 18:21 on December 20, roughly 39 minutes short of a full week. The windows are nearly equal.

| Metric | Dec 6 19:00 to Dec 13 19:00 | Dec 13 19:00 to Dec 20 collection |
|---|---:|---:|
| Successful executions | 86,338 | 118,124 |
| Client disconnects | 8 | 12 |
| Worker execution errors | 0 | 0 |
| Median wall time | 165.9 ms | 151.0 ms |
| P95 wall time | 316.5 ms | 323.1 ms |
| P99 wall time | 448.3 ms | 428.3 ms |
| Median CPU time | 7.4 ms | 7.4 ms |
| P99 CPU time | 39.4 ms | 39.0 ms |

P95 means 95% of successful executions finished within that duration. Wall time includes time waiting inside the Worker. It excludes parts of the user's experience such as connection setup, network transit to the edge and Flutter rendering. The large gap between CPU and wall time makes waiting worth investigating. Aggregate percentiles cannot isolate D1 wait time.

Hourly examples from a separate query grouped by UTC hour with at least 100 successful executions per hour:

| Hour starting | Successful executions | P95 wall time |
|---|---:|---:|
| Dec 12 23:00 | 418 | 790 ms |
| Dec 14 13:00 | 1,407 | 654 ms |
| Dec 16 05:00 | 192 | 617 ms |

Zero execution errors does not rule out HTTP 4xx or 5xx responses returned by application code. The latest recorded deployment predates both windows. There is no evidence of a new Worker rollout during this comparison.

### Logging coverage and live sample

Production settings showed persisted invocation logs enabled with a sampling rate of 1.0 and tracing disabled. The authenticated historical telemetry query returned **Forbidden**. Historical route-level P95, HTTP error rates, repeated requests by screen and individual slow traces remain unverified. The available analytics and live tail worked.

Our separate live sample returned the following five requests in capture order. Identifiers and query strings are omitted.

| GET route | HTTP | Worker wall time |
|---|---:|---:|
| `/modules/:id/lectures` | 200 | 91 ms |
| `/lectures/:id/materials` | 200 | 153 ms |
| `/lectures/:id` | 200 | 138 ms |
| `/modules/:id` | 200 | 84 ms |
| `/lectures/:id/materials` | 200 | 157 ms |

This small sample cannot establish a typical screen sequence or a production error rate.

### R2 storage

GraphQL `r2OperationsAdaptiveGroups` for `medly-storage` from Dec 13 19:00 through collection.

| Operation | HTTP status | Requests |
|---|---:|---:|
| GetObject | 200 | 5,078 |
| GetObject | 206 | 185 |
| GetObject | 304 | 1 |
| HeadObject | 200 | 88 |
| PutObject | 200 | 83 |
| DeleteObject | 204 | 17 |
| HeadBucket | 200 | 1 |

No 4xx or 5xx groups appeared in this result. Download throughput, mobile connection quality, PDF rendering and external video playback were not measured.

## 3. Lecture screen request pattern

**Reported by Antigravity.** During a 15-second tail sample, the reviewer saw an Egyptian Flutter client request a module's lectures with a page size of 36 and a subject filter. The same device then requested materials for eight lectures. The list took 144 ms of Worker wall time and the materials requests took 92–332 ms each. The reviewer reported HTTP/1.1 and TCP RTTs of 65–165 ms. The original raw capture and Flutter source were unavailable for independent verification.

**Independently verified.** [Module lecture listing](../src/routes/modules.ts#L108-L129) returns lecture and module information without materials. [Materials handler](../src/routes/lectures.ts#L103-L109) checks lecture existence, fetches materials and signs download URLs. It ignores the reported `?page=1&limit=100` parameters. D1 Insights recorded 59,242 executions of the materials query, about 8,463 per day. Query counts alone do not establish how often Flutter prefetches or what share of API requests came from this screen.

### Estimated work for one screen

For a student viewing a paid module, the module-specific lecture list uses two authentication statements, two list/count statements and two access statements. Each materials request uses four authentication statements plus two route statements. With one materials request per lecture, the model is **1 + N HTTP requests and 6 + 6N SQL statements**. These are code-derived estimates, excluding retries, downloads and other screens.

| Lectures fetched | HTTP requests | SQL statements |
|---:|---:|---:|
| 8 | 9 | 54 |
| 20 | 21 | 126 |
| 36 | 37 | 222 |

Requests may overlap. Adding their durations would overstate elapsed time when they run concurrently. Neither the reported 2.6-second screen time nor a 60–70% client attribution is established by these observations.

**Recommended API contract.** Keep existing responses compatible. If the list only needs a badge, add an opt-in `materialsCount` computed in one grouped query for the page, including zero counts. If the list needs no materials, defer fetching until a lecture opens. If full details are essential, offer an opt-in bulk response and measure payload size and signing cost. Preserve access rules, URL expiry and ordering. Avoid shared caching of signed URLs or user-specific responses.

**Flutter acceptance check.** Capture the timeline from navigation to first usable list and to opened material. Record overlapping requests, retries and response sizes. For a list showing counts, expect one list request and zero individual materials requests before opening a lecture.

## 4. Repeated authentication

[Router registration](../src/index.ts#L39-L53) mounts the catalog, flashcard and MCQ routers at the API root. Each registers wildcard authentication before later routes. For example, a booking request passes through the [catalog](../src/routes/catalog.ts#L29), [flashcard](../src/routes/flashcards.ts#L62), [MCQ](../src/routes/mcqs.ts#L24) and [booking](../src/routes/bookings.ts#L27) middleware.

[Authentication](../src/middleware/auth.ts#L76-L95) verifies the token and fetches an active user. For students, [device policy](../src/lib/devices.ts#L5-L7) then reads [app settings](../src/lib/settings.ts#L3-L7). Production had device restriction disabled when checked. A database read still occurs to determine that. Commit `ac2a0e9` introduced this additional read. The timing of the complaints has not been linked to the deployment of that change.

### Local execution evidence

A temporary Vitest probe used the [existing Worker fixtures](../test/api.test.ts#L169-L183), a signed student token, a paid module, one lecture, 50 synthetic questions, no flashcards and no bookings. It wrapped the D1 binding to count `prepare()` calls and settings reads during `worker.fetch`. All five GETs returned 200 and the count assertions passed. The probe was removed after the review. These are local counts of prepared statements, not measured production network round trips. Settings reads serve as a proxy for student authentication passes in these handlers.

| Route | Settings reads | Total statements | Statements after one combined auth read only |
|---|---:|---:|---:|
| `/modules` | 1 | 6 | 5 |
| `/lectures` | 2 | 8 | 5 |
| `/lectures/:id/flashcards` | 3 | 8 | 3 |
| `/lectures/:id/mcqs` with 50 questions | 4 | 60 | 53 |
| `/bookings` empty | 4 | 9 | 2 |

The last column is a projection using `total − 2 × settings reads + 1`. The 60-statement quiz result includes eight authentication reads, one lecture lookup, one question list and 50 choice queries. The second review's estimate of 54 assumed only one authentication pass.

**Fix.** Scope middleware to protected routes or reuse the verified user only within the same request. Read the current device setting alongside the user with a scalar subquery. Keep token verification, deleted-account checks, role checks, device enforcement and the distinct session and account-deletion flows intact. Avoid cross-request identity caching. A batch can reduce trips while still executing multiple SQL statements.

## 5. Production D1 evidence

### Snapshot and query volume

Read-only production SQL confirmed 465 lectures, 955 materials, zero flashcards, zero MCQs and `DEVICE_RESTRICTION_ENABLED = 0`. The second reviewer additionally reported a 1.96 MB database, 942 users, 24 modules, no stuck deletion jobs, Western Europe placement and disabled read replication. Those additional details were not independently checked.

Wrangler D1 Insights, rolling seven days ending Dec 20 around 18:20 UTC. The 77 returned query patterns totaled **565,761 executions** and **8,698,358 rows read**. The table lists selected patterns. Durations are average database execution times, excluding the full Worker-to-D1 request lifecycle.

| SQL pattern | Executions | Rows read | Mean SQL time |
|---|---:|---:|---:|
| Active user by external subject | 184,198 | 184,189 | 0.243 ms |
| Setting by key | 170,512 | 170,512 | 0.177 ms |
| Lecture by ID | 61,950 | 61,950 | 0.227 ms |
| Materials by lecture ID | 59,242 | 110,834 | 0.234 ms |
| Unfiltered lecture list joined to modules, sorted by date | 2,987 | 4,088,628 | 1.086 ms |
| Unfiltered lecture count joined to modules | 3,001 | 2,740,294 | 0.311 ms |

- Authentication-related patterns accounted for `(184,198 + 170,512) / 565,761 = 62.7%` of executions. Other code paths may use the same SQL. Some of these reads are required.
- The two unfiltered lecture queries accounted for `(4,088,628 + 2,740,294) / 8,698,358 = 78.5%` of rows read. The list alone averaged 1,369 rows read per execution.
- Neither share measures the percentage of latency attributable to that work. Combining the user and settings queries reduces sequential waits even when both tables still need to be read.

**Separate 24-hour sample supplied by Antigravity.** The reviewer reported 112,243 reads, 50 writes, 1,813,845 rows read, 35,950 user lookups, 34,157 settings reads and 12,209 material lookups. The lecture list and count read 775,290 and 540,960 rows respectively, about 73% combined. This shorter window explains the different percentage. Exact collection boundaries were unavailable. The ratio of settings reads to user lookups cannot establish the percentage of unique requests checking device policy.

### Production query plan

The read-only plan below was obtained for the equivalent unfiltered first-page query in [GET /lectures](../src/routes/lectures.ts#L38-L61).

```sql
EXPLAIN QUERY PLAN
SELECT lectures.*, modules.*
FROM lectures
INNER JOIN modules ON lectures.module_id = modules.id
ORDER BY lectures.lecture_date DESC
LIMIT 20;
```

```text
SCAN lectures
SEARCH modules USING INDEX sqlite_autoindex_modules_1 (id=?)
USE TEMP B-TREE FOR ORDER BY
```

The plan confirms a scan and temporary sort. The [current indexes](../src/db/schema.ts#L65-L76) cover module ID and subject/date. Neither provides global date ordering. The count query has a separate cost. A date index alone will not remove its join.

**Candidates for staging only.** Compare plans, rows read, latency and write cost before creating a production migration.

```sql
CREATE INDEX lectures_date_idx ON lectures (lecture_date DESC);
CREATE INDEX lectures_module_date_idx ON lectures (module_id, lecture_date DESC);
```

For counts without module filters, test counting from lectures alone after verifying referential integrity and matching totals. Keep the join when filtering by academic year or semester. Check filtered and unfiltered pages and equal-date ordering. Review whether the existing module-only index remains useful.

## 6. Other routes and scaling risks

| Area | Evidence and next step |
|---|---|
| Module access | [Access helper](../src/lib/access.ts#L9-L36) already deduplicates paid module IDs. It waits for the page, then queries grants and pending bookings in parallel. Test indexed EXISTS expressions or batching. Preserve free, approved, pending and admin behavior. |
| Materials and video | [Lecture routes](../src/routes/lectures.ts#L103-L153) fetch a lecture before dependent reads. Batch the existence and materials reads while retaining 404 for missing lectures and an empty list for existing ones. Test joining video access data without changing locked-video behavior. |
| MCQs | [Quiz list](../src/routes/mcqs.ts#L26-L34) queries choices per question. Fetch choices in bulk by lecture and group by question, preserving order and questions without choices. [Answer check](../src/routes/mcqs.ts#L74-L83) can fetch selected and correct choices together. No production questions existed, so this is preventive work. |
| Flashcards | [List](../src/routes/flashcards.ts#L64-L75) loads all cards and filters hidden cards in memory. Consider SQL filtering for students, pagination, joining individual card state and one aggregate for [progress](../src/routes/flashcards.ts#L165). Preserve admin visibility. No production cards existed. |
| Signing and payloads | [Presigning](../src/lib/presigned-uploads.ts#L63-L90) constructs a client per download. Profile request-scoped client reuse and sign only needed items. Materials, student bookings, quizzes and flashcards lack bounded pagination. Coordinate response changes with clients. |
| Catalog | [Catalog routes](../src/routes/catalog.ts#L29-L80) and [payment methods](../src/routes/payment-methods.ts) read D1 on each call. The second reviewer reported about 1,652 faculty, 1,207 year, 801 semester and 663 subject requests per day. Verify route counts before caching. Cache only shared results after authentication, key by filters, invalidate on edits and avoid stale payment instructions. |
| Admin and booking indexes | Compare plans for [bookings](../src/routes/bookings.ts#L90-L110) on user/date and date, [users](../src/routes/users.ts) on creation date/ID and [modules](../src/routes/modules.ts#L37-L51) on creation date. The second reviewer reported mean admin booking and user SQL times of 4.27 and 1.97 ms. These are lower priority. |
| Index maintenance | Inspect [schema](../src/db/schema.ts#L130-L175) for duplicate choice ordering indexes and profile image-key cleanup scans before adding or removing indexes. |

## 7. What the evidence cannot establish

- The [Worker configuration](../wrangler.jsonc) has no explicit Smart Placement setting. The second reviewer reported 49–96 ms at Paris and 144–332 ms at Marseille. Different endpoints, CPU times, traffic and sample sizes confound this comparison. It cannot prove that database geography caused the difference.
- Parallel queries can overlap. Replacing parallel calls with a batch can reduce separate calls, but SQL count and elapsed time must be measured independently.
- Production had no quiz or flashcard content when checked. Their scaling defects do not explain current content-loading complaints.
- No client trace links a specific complaint to a slow API request. We lack the affected app version, screen, network, user-visible timing and exact complaint timestamps. There is insufficient evidence to recommend a database migration or infrastructure upgrade.

## 8. Implementation and verification

1. **Capture a baseline.** Collect route template, method, HTTP status, wall time, CPU time, D1 calls, rows read, time awaiting D1, signing time and payload bytes. Correlate with anonymous screen-load IDs and Flutter timing. Avoid tokens, device IDs, personal data, signed URLs and raw query strings.
2. **Fix authentication first.** Require one verified identity per protected request and one combined user/policy read. Test missing and invalid tokens, both device settings, mismatched devices, deleted accounts, role restrictions, session registration, account deletion and public endpoints.
3. **Remove list fan-out.** Compare 8, 20 and 36 lectures with cold and warm client caches on Egyptian mobile and Wi-Fi connections. Target one HTTP request for the initial list and a bounded SQL count independent of page length. Compare first usable screen P50/P95 and downloaded bytes.
4. **Optimize SQL independently.** Compare query plans, result equality, row counts and write costs on staging. Keep empty, free, paid, pending, approved and admin cases in regression tests. Verify quiz query count stays bounded as question count grows.
5. **Experiment with placement.** Test `"placement": { "mode": "smart" }` separately after reducing sequential calls. Compare the same routes, time windows, traffic volume and client regions. Keep the change only if client and Worker measurements improve without error or latency regressions.
6. **Roll out separately.** Compare weekdays and similar traffic levels. Monitor HTTP failures, disconnects, HTTP and SQL calls per screen, route P50/P95/P99 and client screen timing. Retain the previous Worker version and a compatible API path for rollback.

## 9. Reproducing the evidence

Run from the repository root with authorized Cloudflare access. These commands retrieve metadata, metrics or read-only plans. Rolling windows and production contents will change. Keep raw outputs private.

```bash
git rev-parse --short HEAD
npx wrangler deployments list
npx wrangler d1 info medly-db
npx wrangler d1 insights medly-db --time-period 7d --limit 100 --json
npx wrangler d1 insights medly-db --time-period 1d --limit 100 --json
npx wrangler d1 execute medly-db --remote --command "SELECT (SELECT COUNT(*) FROM lectures) AS lectures, (SELECT COUNT(*) FROM lecture_materials) AS materials, (SELECT COUNT(*) FROM mcqs) AS mcqs, (SELECT COUNT(*) FROM flashcards) AS cards, (SELECT enabled FROM app_settings WHERE key='DEVICE_RESTRICTION_ENABLED') AS device"
npx wrangler d1 execute medly-db --remote --command "EXPLAIN QUERY PLAN SELECT lectures.*, modules.* FROM lectures INNER JOIN modules ON lectures.module_id = modules.id ORDER BY lectures.lecture_date DESC LIMIT 20"
```

For D1 Insights, sum `numberOfTimesRun` and `totalRowsRead` over the returned patterns. Check whether the result reaches the requested limit before treating it as complete. Use `avgDurationMs` for each individual SQL pattern.

For Worker analytics, run this query in an authorized Cloudflare GraphQL client. Supply the account tag privately. Use the comparison boundaries in section 2 while retained, or substitute two comparable windows. The explicit end below approximates the original open-ended collection time.

```graphql
query WorkerReview {
  viewer {
    accounts(filter: {accountTag: "REPLACE_WITH_ACCOUNT_TAG"}) {
      workersInvocationsAdaptive(limit: 10, filter: {
        scriptName: "medly-api"
        datetime_geq: "2026-12-13T19:00:00Z"
        datetime_lt: "2026-12-20T18:21:00Z"
      }) {
        dimensions { status }
        sum { requests errors subrequests }
        quantiles { wallTimeP50 wallTimeP95 wallTimeP99 cpuTimeP50 cpuTimeP99 }
      }
    }
  }
}
```

For hourly results add `datetimeHour` to dimensions and increase the limit. For R2 use `r2OperationsAdaptiveGroups` with bucket name, matching time filters, dimensions `actionType` and `responseStatusCode`, and `sum { requests }`. For D1 daily analytics use `d1AnalyticsAdaptiveGroups` with the database ID from Wrangler configuration, dimension `date` and sums of `readQueries`, `writeQueries`, `rowsRead` and `rowsWritten`.

For live samples, run `npx wrangler tail medly-api --format json` in a private terminal during a controlled navigation. Stop after the test. Record only sanitized route templates, relative timestamps, status, duration, CPU and region. Do not paste raw logs into tickets.

### Local count probe

To reproduce section 4, use a disposable copy of the fixture setup in `test/api.test.ts` through its top-level hooks. Import the default Worker from `../src/index`. Seed a paid module and lecture using the existing fixture inserts, then insert 50 questions with unique IDs for that lecture. Run the following inside a Vitest test after seeding. This snippet targets the current handlers using `prepare`. If handlers move to batches, instrument batch submissions separately.

```ts
const paths = [
  'modules', 'lectures', `lectures/${lectureId}/flashcards`,
  `lectures/${lectureId}/mcqs`, 'bookings',
];
const counts = [];
for (const path of paths) {
  const sql: string[] = [];
  const DB = {
    prepare(statement: string) {
      sql.push(statement);
      return env.DB.prepare(statement);
    },
  };
  const request = new Request(`https://medly.test/api/v1/${path}`, {
    headers: auth(userId),
  });
  const response = await worker.fetch(request, { ...env, DB } as Env);
  counts.push([response.status, sql.length,
    sql.filter(statement => statement.includes('app_settings')).length]);
}
expect(counts).toEqual([
  [200, 6, 1], [200, 8, 2], [200, 8, 3], [200, 60, 4], [200, 9, 4],
]);
```

Run the disposable test with `npm test -- test/review-temp.test.ts`. The standard suite alone does not contain this probe. After changes, replace baseline counts with the intended budgets and run the complete test suite and typecheck.

## 10. Production load test

**20 December 2026, 18:31:30–18:35:36 UTC (20:31:30–20:35:36 Cairo).** The owner requested 30,000 read-only requests against live Medly with a gradual increase to 100 requests/second and automatic stopping. The first HTTP 500 halted new traffic. Already-started requests finished. The run ended at **8,607 requests**, leaving 21,393 unsent. No failures were retried. The owner subsequently approved a separate lower-rate run documented in section 11. Exclude this interval from organic traffic baselines.

### Results

| Target requests/s | Observed requests/s | Requests | HTTP 500 | P50 ms | P95 ms | P99 ms | Peak in flight |
|---:|---:|---:|---:|---:|---:|---:|---:|
| Preflight | — | 2 | 0 | 171 | 279 | 279 | 1 |
| 2 | 2.03 | 40 | 0 | 206 | 252 | 406 | 1 |
| 5 | 4.98 | 150 | 0 | 207 | 270 | 361 | 3 |
| 10 | 9.93 | 300 | 0 | 166 | 243 | 396 | 4 |
| 20 | 19.62 | 600 | 0 | 139 | 238 | 270 | 6 |
| 35 | 34.27 | 1,050 | 0 | 143 | 261 | 300 | 10 |
| 50 | 48.40 | 2,250 | 0 | 155 | 274 | 350 | 16 |
| 75 | 72.33 | 3,375 | 0 | 201 | 363 | 459 | 31 |
| 100 (stopped) | 88.89 | 840 | 33 | 297 | 515 | 567 | 40 |
| **Entire run** | **35.04** | **8,607** | **33** | **181** | **370** | **495** | **40** |

8,574 responses were HTTP 200. The error rate was 0.38% overall and **3.93% during the last stage**, which lasted only 9.45 seconds. The slowest response took 738 ms. Observed throughput divides completed requests by time from the first start to the last completion in each stage. Client timings include receiving the body. Percentiles use nearest rank across all statuses. The 75 target ran for about 47 seconds. These short stages do not establish a sustained capacity limit or a safe production rate.

### Workload and safeguards

One Node.js client used the existing production E2E student identity confirmed by `GET /me`. A super-admin would skip student checks. The run used one Firebase sign-in and GETs only against the Medly API. No session provisioning, mutations, file downloads or admin actions were performed. The Firebase sign-in and two later recovery GETs are outside the load totals.

After checking the profile and module list, the driver started 595 synthetic browsing sequences. Each fetched faculties, academic years, subjects and modules, rotated through the module list, fetched module details and up to 36 lectures, and queued materials for up to eight lectures plus one lecture detail when available. Every fifth eligible sequence also requested the global lecture list. Requests overlapped within a global rate limit. 524 sequences issued eight materials calls. These are simulated navigation sequences with one identity, not 595 independent users. This workload deliberately exercises the reported request pattern and cannot measure its frequency in organic traffic.

The driver capped concurrency at 40. Stop conditions included any non-200, request failure or missing response data, a response over 3 seconds, or a rolling 30-response P95 above 1.5 seconds. A 5-second request timeout was configured. It stopped scheduling on the first observed 500. The maximum in-flight count was reached in that stage.

### Where failures occurred

| GET route | Requests | 500s | P95 ms |
|---|---:|---:|---:|
| `/faculties` | 595 | 14 | 249 |
| `/lectures/:id/materials` | 4,435 | 12 | 411 |
| `/modules/:id/lectures` | 576 | 3 | 256 |
| `/modules/:id` | 578 | 2 | 256 |
| `/academic-years` | 579 | 1 | 180 |
| `/lectures/:id` | 572 | 1 | 400 |
| `/modules` | 579 | 0 | 265 |
| `/subjects` | 578 | 0 | 198 |
| `/lectures` | 114 | 0 | 411 |
| `/me` | 1 | 0 | 279 |

All 33 failed requests started between **18:35:35.353 and 18:35:35.866 UTC**. There were 22 through MRS and 11 through CDG. All returned 76 bytes, consistent with the [generic internal error response](../src/middleware/error.ts#L21-L35). Response bodies were deliberately discarded, so the underlying cause remains unknown. One useful match for Cloudflare logs is Ray ID `a6d0bf6c5dcbb8c3-CDG` on faculties. Another is `a6d0bf6a4a79e23c-MRS` on materials.

| Same route | MRS sample | MRS P50 / P95 | CDG sample | CDG P50 / P95 |
|---|---:|---:|---:|---:|
| Materials | 2,560 | 254 / 443 ms | 1,875 | 153 / 333 ms |
| Module lectures | 331 | 170 / 265 ms | 245 | 120 / 207 ms |

The location difference persisted within both route groups. Payloads, connection reuse, time and load varied. This comparison cannot isolate geography or prove that changing placement will solve the issue.

### Recovery and investigation

At 18:36:12–13 UTC two separate sequential student checks returned HTTP 200 for faculties (220 ms) and global lectures (176 ms). These checks establish that both routes responded again. They cannot exclude disruption to other users during the burst.

1. **Investigate first.** In Workers Logs, filter `medly-api` for 18:35:30–18:35:45 UTC, HTTP 500 and `unhandled_api_error`. Match the Ray IDs in the error log. Inspect error types, cause types and source locations. Compare D1 errors and Worker limits for the same seconds. Separate test Ray IDs from organic failures. Historical access was denied in this session.
2. **Do not attribute the burst to D1 without matching evidence.** Multiple routes failed together, making shared authentication and database access worth investigating. The test did not capture a server-side exception. Worker execution status can remain successful when the application catches an exception and returns 500.
3. **Reproduce in staging** with multiple synthetic students, representative data and request-level tracing. Compare the current workflow against deferred materials fetching and single-pass authentication. Use staging for any further attempt to reproduce the high-rate failure.

### Evidence files

The private evidence directory is `artifacts/load/2026-12-20T18-31-30.502Z/` in this workspace. It is excluded from Git. Keep the accompanying ZIP with this report when sharing internally. No tokens, device identifiers, user details, raw URLs, signed links or response bodies are present in the exported request logs.

- `requests.jsonl` contains 8,607 completion-ordered records with unique Ray IDs. SHA-256 is `273d96c8e8871a45f058fb63b5b580238cad18b244f589ab3bfc752ba5f5be70`.
- `requests.csv` is sorted by launch ID. Fields include UTC start, stage target, sequence number, route label, in-flight count at launch, HTTP status, decoded bytes, milliseconds to headers, Ray ID and full client duration in milliseconds. Stage 1 denotes preflight.
- `errors.jsonl` contains the 33 failures. `recovery.jsonl` holds the separate checks. `run.json` records the stop reason, planned stages and timestamps.
- `summary.json`, `stage.csv`, `route.csv`, `colo.csv` and `route-colo.csv` can be regenerated offline with `python3 summarize.py` inside the extracted evidence directory. The script performs no network requests.
- `cloudflare.json` contains a time-bounded GraphQL snapshot across all traffic. `post-tail.txt` contains only timestamp in epoch milliseconds, execution outcome, wall milliseconds, HTTP status and exception count from a brief post-test tail.

### Cloudflare comparison for the test window

From 18:31:30 inclusive to 18:35:37 exclusive, Worker analytics returned 8,764 successful executions across all traffic, zero execution errors, wall P50/P95/P99 of 124/302/419 ms and median CPU of 5.5 ms. The 33 HTTP failures remain visible in the client evidence. The post-test tail recorded 17 HTTP 200 responses, including traffic during the separate checks.

D1 results varied during ingestion. The ungrouped snapshot in `cloudflare.json` reported 18,244 reads. A separate query grouped by UTC minute over the same interval in `d1-minute.json` returned 45,510 reads, 987,919 rows read and zero writes. Do not add these overlapping snapshots or treat either as an exact count attributable to the test. The per-request client log is the source for the HTTP totals.

## 11. Repeated peaks and combined results

**30,000 production API GETs completed across two phases.** All 30,000 records have distinct Cloudflare Ray IDs. The separate two recovery checks in section 10 and Firebase sign-ins are excluded. The 33 failures count toward the total. These are requests from one test student, not distinct users or a continuous 30,000-request run at a fixed rate.

| Sample | GETs | HTTP 200 | HTTP 500 | P50 | P95 | P99 |
|---|---:|---:|---:|---:|---:|---:|
| Initial ramp | 8,607 | 8,574 | 33 | 181 ms | 370 ms | 495 ms |
| Repeated peak test | 21,393 | 21,393 | 0 | 185 ms | 272 ms | 345 ms |
| Combined | 30,000 | 29,967 | 33 | 183 ms | 299 ms | 423 ms |

The combined 0.11% failure rate masks the 3.93% failure rate in the short initial high-load stage. The second phase ran Dec 20, 18:42:10–18:58:45 UTC (20:42:10–20:58:45 Cairo). Exclude both test windows from organic traffic analysis.

### What happened during peaks

We reused the student browsing workflow and stop conditions, capped concurrency at 15, and started 1,432 sequences. Two preflight calls and a ramp through 5, 10, 15 and 20 requests/s accounted for 502 requests. Eight peaks each issued 2,400 requests targeting 25/s over about 98 seconds. Each was followed by 200 requests at a target of 10/s for about 20 seconds. The last lower-rate interval included an extra 91 requests to finish the exact budget.

| Cycle | Peak observed GETs/s | Peak P95 ms | Following interval P95 ms | Peak P99 ms | Peak max ms |
|---|---:|---:|---:|---:|---:|
| 1 | 24.55 | 290 | 277 | 387 | 610 |
| 2 | 24.60 | 272 | 261 | 329 | 598 |
| 3 | 24.59 | 268 | 263 | 371 | 558 |
| 4 | 24.56 | 267 | 273 | 351 | 975 |
| 5 | 24.57 | 259 | 261 | 301 | 556 |
| 6 | 24.58 | 263 | 268 | 310 | 703 |
| 7 | 24.60 | 269 | 251 | 318 | 582 |
| 8 | 24.60 | 258 | 265 | 304 | 514 |

Across 19,200 peak requests, pooled P95 was 270 ms versus 266 ms for 1,691 lower-rate requests. No progressive latency increase was evident across cycles. One response took 975 ms. The highest observed concurrency was 10. Client routing varied, with P95 of 278 ms for MRS and 163 ms for CDG across phase two. This limits causal comparisons. No production capacity threshold, simultaneous login performance or behavior above 25/s can be inferred from phase two alone.

### Offline evidence

Open `peak-test.html` in the combined archive to compare both timelines. Hover or tab through windows for percentiles and failures. The initial ramp uses two-second windows and the second phase uses five-second windows. The chart uses client request starts and includes all HTTP statuses.

The local files are under `artifacts/load/`. Phase two is in `2026-12-20T18-42-10.399Z/`. Its raw JSONL SHA-256 is `f908f3addc6e6e45183e8e1257ca99bce6c6d4b765341270cfc2362626c7b333`. See `peaks.csv` for intervals. In `combined.csv`, use phase and ID together. Segment numbers identify sequential intervals in phase two. The final two segments form the last recovery interval. The combined archive includes one report, both raw datasets and offline analysis scripts. Run `python3 combine.py` and `python3 chart.py` from the extracted root to rebuild the combined evidence without contacting production.

## 12. Isolated 300 requests/s burst

After the production failure burst, a separate local test ran Medly's Worker entry point with Miniflare, local D1 migrations, synthetic student authentication, mock signing credentials, 24 modules, 465 lectures and 955 material records. Only loopback requests were used. No production 300/s test was performed. This sample is excluded from the 30,000 production requests.

The driver scheduled 3,000 GETs over 10 seconds, with eight material calls per 15 requests. By second 10, 2,062 successful responses had finished. Final totals were 2,926 HTTP 200 responses and 74 client fetch TypeErrors with no recorded HTTP status. Median attempt time was 2.33 s, P95 4.46 s and P99 4.89 s. Final completion was at 13.72 s. Up to 1,097 client operations were pending. The load generator and emulator shared a machine. The results cannot isolate client connection limits, local runtime contention or database wait time and cannot predict production capacity.

Local evidence is in `artifacts/load/local-300/results.jsonl` and the loopback-only probe is `artifacts/load/local-300/probe.mjs`. The driver runs from the repository root. Cloudflare references include [automatic Worker scaling](https://developers.cloudflare.com/workers/platform/limits/) and [D1 concurrency and queueing](https://developers.cloudflare.com/d1/platform/limits/).
