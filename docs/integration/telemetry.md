# Mobile performance telemetry

Send optional batches to `POST /api/v1/telemetry` after the app has a valid session. Existing screens work without reporting. Use the same Firebase bearer token and `X-Device-ID` policy as other protected requests. Set `Content-Type: application/json`. Keep the URL free of query parameters.

## Measure a lecture screen

1. Generate a fresh random UUID v4 as `loadId` when navigation starts. Start a monotonic stopwatch. Reuse this ID only for events from that navigation.
2. Record each network attempt separately, including retries and parallel requests. Start before sending and stop when the body has been read or the attempt fails. Capture the response's `CF-Ray` value when available. Never copy other headers or URLs.
3. Stop the screen timer after the first frame in which the student can interact with the list. Count attempts started by then, including retries. Do not add overlapping request durations together. On failure, stop when the error becomes visible. Record cancellation if the user leaves early.
4. Queue the measurements in memory and flush asynchronously, for example every 15 seconds or at 20 events. Separate batches by network. Split larger loads across batches using the same load ID. Exclude telemetry calls from instrumentation. Clear queued events on logout or account change.

```json
{
  "platform": "android",
  "appVersion": "1.4.2+53",
  "network": "wifi",
  "events": [
    {
      "kind": "request",
      "loadId": "a769609f-cb54-4b87-a110-b84b4f6f1490",
      "screen": "lectures",
      "operation": "module_lectures",
      "durationMs": 214,
      "outcome": "ok",
      "attempt": 1,
      "status": 200,
      "bytes": 12500,
      "rayId": "0123456789abcdef-MRS"
    },
    {
      "kind": "screen",
      "loadId": "a769609f-cb54-4b87-a110-b84b4f6f1490",
      "screen": "lectures",
      "durationMs": 328,
      "outcome": "ok",
      "requestCount": 1,
      "cache": "cold"
    }
  ]
}
```

## Accepted fields

| Field | Values |
|---|---|
| platform | `android`, `ios` |
| appVersion | Numeric major.minor.patch, up to four digits each, optional +build with up to nine digits |
| network | `wifi`, `cellular`, `offline`, `other`, `unknown` |
| events | 1–20 events, maximum 16 KiB for the entire body |
| kind | `request` or `screen` |
| loadId | Random navigation UUID v4. Never reuse an installation, account or content ID |
| screen | `startup`, `catalog`, `modules`, `lectures`, `lecture`, `materials`, `video`, `flashcards`, `quiz`, `bookings`, `profile` |
| durationMs | Whole milliseconds from 0 through 600000 |
| outcome | `ok`, `error`, `timeout`, `cancelled`, `offline` |
| occurredAt | Optional UTC event completion time with milliseconds, e.g. `2026-12-20T18:42:10.399Z` |

For **screen** events, optionally include `requestCount` (0–1000) and `cache` (`cold`, `warm`, `unknown`).

For **request** events, supply an `operation` from the following list.

```text
faculties  years  semesters  subjects  modules  module  module_lectures
lectures   lecture  materials  download  video  flashcards  progress  mcqs  bookings  me
```

Use `module_lectures` for a module's list and `lectures` for the global list. Optional fields include HTTP `status` (100–599, omit without a response), decoded response `bytes` (0–2147483647), `attempt` (1–100), and `rayId` (16 lowercase hex digits with an optional three-letter uppercase location suffix). Use `error` for HTTP failures. All counts are integers.

Unknown fields reject the entire batch. Never send tokens, device identifiers, personal data, content titles, request bodies, raw paths, signed links, or exception text in telemetry.

## Responses and failures

- **204** means the batch passed validation and was submitted to Workers Logs. There is no response body or durable delivery receipt.
- **400, 413, 415, 422** indicate malformed JSON, excessive size, wrong media type or invalid fields/device input. Drop the batch.
- **401** uses the normal authentication and device checks. Discard the batch and avoid triggering a new login from telemetry.
- **429** means the telemetry limit was reached. Pause reporting for a minute. The configured allowance is 12 batches per account per minute, [approximate per Cloudflare location](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/).
- Drop failed batches on timeout or server error. Never block a user action or retry a batch automatically. Duplicate events would distort the measurements.
