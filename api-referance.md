# Medly API reference

See [mobile performance telemetry](docs/integration/telemetry.md) for the optional authenticated `POST /telemetry` endpoint.

Development base URL: `https://medly-api.mahmoud-s-khedr-2.workers.dev/api/v1`

Local base URL: `http://localhost:8787/api/v1`

The paths below are relative to either base URL.

This reference describes the API implemented in `src/routes/`. All identifiers
shown as `*Id` are UUIDs. JSON timestamps are serialized as ISO 8601 UTC
strings, for example `"2026-09-16T12:00:00.000Z"`.

> **Authentication:** the client completes verified email/password, Google, or
> Apple sign-in with Firebase Auth, calls `POST /auth/session` with its Firebase ID token, then sends that current
> token as `Authorization: Bearer <Firebase ID token>` to protected endpoints.
> The Worker verifies Firebase's RS256 token signature, issuer, audience,
> expiry, issued-at, non-empty UID, and verified email. Firebase claims do not
> grant privileged access; `ADMIN` and `SUPER_ADMIN` exist only in the local D1 user record. The API
> rejects unverified-email tokens.

## Payment methods

Payment methods provide manual-transfer instructions with `key`, `value`, and
`description`. All endpoints require authentication; writes require `ADMIN`
or `SUPER_ADMIN`.

| Method | Path | Response |
| --- | --- | --- |
| GET | `/payment-methods` | `200 { data: PaymentMethod[] }`, all methods sorted by key |
| POST | `/payment-methods` | `201 { data: PaymentMethod }` |
| PATCH | `/payment-methods/:paymentMethodId` | `200 { data: PaymentMethod }` |
| DELETE | `/payment-methods/:paymentMethodId` | `204`, no body |

```ts
type PaymentMethodInput = { key: string; value: string; description: string };
type PaymentMethod = PaymentMethodInput & {
  id: string;
  createdAt: string;
  updatedAt: string;
};
```

POST requires all three fields. PATCH accepts a nonempty subset. Strings are
trimmed: key is 1–100 characters, value 1–2,000, and description 0–10,000.
Keys are unique and case-sensitive; duplicates return `409 CONFLICT`.
Missing methods return `404` on edit/delete. Invalid input returns `422`.
The list has no pagination. See [the integration guide](docs/integration/payment-methods.md).

## Conventions

Successful JSON responses use one of these envelopes:

```ts
type Success<T> = { data: T };
type Paginated<T> = {
  data: T[];
  meta: { page: number; pageSize: number; limit: number; offset: number; total: number };
};

type ApiError = {
  error: {
    code: 'BAD_REQUEST' | 'UNAUTHORIZED' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT' |
      'VALIDATION_ERROR' | 'INTERNAL_ERROR';
    message: string;
    details?: unknown; // Present for validation errors.
  };
};
```

`204 No Content` responses have no response body. List routes with pagination
accept `page` (integer, default `1`) and `pageSize` (integer, `1`–`100`,
default `20`) unless stated otherwise.

All routes except `GET /health` require a bearer token. Routes labelled
**Admin** additionally require a local user with `role: "ADMIN"` or `"SUPER_ADMIN"`.

### Shared DTOs

```ts
type Role = 'USER' | 'ADMIN' | 'SUPER_ADMIN';
type BookingStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED';
type Knowledge = 'KNOWN' | 'UNKNOWN';

type User = {
  id: string;
  email: string;
  name: string;
  role: Role;
};

type Module = {
  access_status: 'default' | 'full_access' | 'pending' | 'approved';
  id: string;
  title: string;
  number: string;
  facultyName: string; // empty only for legacy modules awaiting assignment
  academicYear: string;
  semester: string;
  priceCents: number;
  createdAt: string;
  updatedAt: string;
};

type Lecture = {
  id: string;
  moduleId: string;
  module: Module;
  title: string;
  description: string;
  subject: string;
  lectureDate: string;
  videoUrl: string | null;
  createdAt: string;
  updatedAt: string;
};

type Material = {
  id: string;
  lectureId: string;
  originalFilename: string;
  contentType: string;
  sizeBytes: number;
  createdAt: string;
  updatedAt: string;
};

type Booking = {
  id: string;
  userId: string | null;
  payerName: string | null;
  payerEmail: string | null;
  user: { id: string; name: string; email: string; role: 'USER' | 'ADMIN' | 'SUPER_ADMIN' }
    | { id: null; name: 'Deleted user'; email: null; role: null };
  moduleId: string;
  module: Module;
  receiptFilename: string;
  receiptContentType: string;
  receiptSizeBytes: number;
  status: BookingStatus;
  createdAt: string;
  updatedAt: string;
};

type Upload = {
  objectKey: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
};
```

## Catalogue filters

These endpoints return distinct strings already represented by modules and
lectures. They are read-only. `/faculties` is paginated; the other catalogue
endpoints return unpaginated lists.

### `GET /faculties`

Returns distinct nonempty faculty names alphabetically. Requires authentication.
Faculty names are derived from modules; there is no separate faculty resource.

```ts
type Query = { page?: number; pageSize?: number }; // defaults: 1, 20; max pageSize: 50
type Response = Paginated<string>; // meta.total counts distinct faculties
```

### `GET /academic-years`

Returns academic years with at least one module, newest string first.
Accepts optional `facultyName` (exact match after trimming).

```ts
// 200
type Response = Success<string[]>;
```

### `GET /semesters`

Optionally pass `facultyName` and/or `academicYear` to restrict semester labels.

```ts
type Query = { facultyName?: string; academicYear?: string };
type Response = Success<string[]>;
```

### `GET /subjects`

Lists distinct lecture subjects. Filters may be combined to populate a global,
year/semester, or module-level picker.

```ts
type Query = {
  moduleId?: string;
  facultyName?: string; // exact match after trimming
  academicYear?: string;
  semester?: string;
};
type Response = Success<string[]>;
```

## Health, session, and current user

### `GET /health`

Public health check.

```ts
// 200
type Response = Success<{ status: 'ok' }>;
```

### `POST /auth/session`

Provisions the authenticated Firebase identity as a local Medly user. Requires
`Authorization: Bearer <Firebase ID token>` and always returns `200` on a valid,
verified token; repeated calls are safe.

```ts
type Response = Success<{ user: User; created: boolean; email_verified: true }>;
```

`email_verified` is always `true` in a successful response: unverified Firebase
ID tokens return this response instead:

```json
{ "error": { "code": "EMAIL_NOT_VERIFIED", "email_verified": false } }
```

The response status is `401`; tokens with an invalid signature, issuer, audience,
or expiry remain indistinguishable generic authorization failures.

If the Firebase UID is already linked, the existing local user is returned
unchanged. A legacy user with the same verified email and no linked Firebase UID
is linked in place. A new user gets role `"USER"` and either Firebase's display
name or the email local part. A verified email already linked to another Firebase
UID returns `409 CONFLICT`.

### `GET /me`

Returns the authenticated local user.

```ts
// 200
type Response = Success<User>;
```

## User management

Listing users requires a local `ADMIN` or `SUPER_ADMIN` role. Changing roles
requires `SUPER_ADMIN`. A super admin can
grant or revoke the operational `ADMIN` role, but cannot create, change, or
remove another super admin through the API.

### `GET /admin/users`

Lists local users for admin user-management screens.
Accepts `page` (default 1, minimum 1) and `pageSize` (default 20, range 1–50).
Users are ordered by creation time descending, then user ID descending.

```ts
type Response = {
  data: (User & { createdAt: string; updatedAt: string })[];
  meta: { page: number; pageSize: number; limit: number; offset: number; total: number };
};
```

### `PATCH /admin/users/:userId/role`

Promotes a provisioned user to `ADMIN` or demotes an admin to `USER`.

```ts
// Request
{ role: 'USER' | 'ADMIN' }

// 200
type Response = Success<User>;
```

## Modules

`facultyName` is required on creation (trimmed, 1–256 characters). Faculty names
use exact, case-sensitive matching. The combination of `facultyName`,
`academicYear`, `semester`, and `number` must be unique; duplicates return
`409 CONFLICT` on create or update. Existing modules retain an empty faculty
name until assigned by an admin; these names are excluded from `/faculties`.
Patches may omit the faculty name but cannot supply an empty value.

### `GET /modules`

Lists modules.

```ts
type Query = {
  page?: number;
  pageSize?: number;
  number?: string;
  facultyName?: string; // exact match after trimming
  academicYear?: string;
  semester?: string;
};

// 200
type Response = Paginated<Module>;
```

### `POST /modules` — Admin

```ts
type Body = {
  title: string;        // 1–200 characters
  number: string;       // 1–50 characters
  facultyName: string;  // trimmed, 1–256 characters; required
  academicYear: string; // 1–30 characters
  semester: string;     // 1–30 characters
  priceCents: number;   // non-negative integer
};

// 201
type Response = Success<Module>;
```

### `GET /modules/:moduleId`

```ts
type Path = { moduleId: string };
// 200
type Response = Success<Module>;
```

### `PATCH /modules/:moduleId` — Admin

At least one field is required. Each supplied field has the same validation as
the create DTO.

```ts
type Path = { moduleId: string };
type Body = Partial<{
  title: string;
  number: string;
  facultyName: string; // trimmed, 1–256 characters
  academicYear: string;
  semester: string;
  priceCents: number;
}>;

// 200
type Response = Success<Module>;
```

### `DELETE /modules/:moduleId` — Admin

Deletes the module and its related database records through cascade deletion.

```ts
type Path = { moduleId: string };
// 204 No Content
```

### `GET /modules/:moduleId/lectures`

Lists lectures belonging to one module, including the full `module` object in each item. For a user without accepted module
access, `videoUrl` is `null` and `videoLocked` is `true`.

```ts
type Path = { moduleId: string };
type Query = {
  page?: number;
  pageSize?: number;
  subject?: string;
  from?: string; // Date accepted by JavaScript date parsing, preferably ISO 8601
  to?: string;
};

type LectureListItem = Omit<Lecture, 'videoUrl'> & {
  videoUrl: string | null;
  videoLocked: boolean;
  module: Module;
};
// 200
type Response = Paginated<LectureListItem>;
```

### `POST /modules/:moduleId/lectures` — Admin

```ts
type Path = { moduleId: string };
type Body = {
  title: string;       // 1–250 characters
  description?: string; // maximum 10,000 characters; defaults to ""
  subject: string;     // 1–150 characters
  lectureDate: string; // ISO 8601 date/time recommended
  videoUrl?: string | null;   // valid URL, maximum 2,000 characters; defaults to null
};

// 201
type Response = Success<Lecture>;
```

## Lectures and materials

### `GET /lectures`

Lists lectures across modules. Each item includes `academicYear` and `semester`
from its module. For a user without accepted module access, `videoUrl` is
`null` and `videoLocked` is `true`.

```ts
type Query = {
  page?: number;
  pageSize?: number;
  moduleId?: string;
  subject?: string;
  academicYear?: string;
  semester?: string;
  from?: string;
  to?: string;
};

type LectureListItem = Omit<Lecture, 'videoUrl'> & {
  videoUrl: string | null;
  videoLocked: boolean;
  academicYear: string;
  semester: string;
  module: Module;
};
// 200
type Response = Paginated<LectureListItem>;
```

### `GET /lectures/:lectureId`

Returns one lecture. For a user without accepted access to the lecture's module,
`videoUrl` is `null` and `videoLocked` is `true`. Admins always have video
access.

```ts
type Path = { lectureId: string };
type ResponseBody = Omit<Lecture, 'videoUrl'> & {
  videoUrl: string | null;
  videoLocked: boolean;
  module: Module;
};

// 200
type Response = Success<ResponseBody>;
```

### `PATCH /lectures/:lectureId` — Admin

At least one field is required. Each supplied field has the same validation as
the lecture-create DTO. Omit `videoUrl` to keep its current value, or send
`videoUrl: null` to clear it.

```ts
type Path = { lectureId: string };
type Body = Partial<{
  title: string;
  description: string;
  subject: string;
  lectureDate: string;
  videoUrl: string | null;
}>;

// 200
type Response = Success<Lecture>;
```

### `DELETE /lectures/:lectureId` — Admin

```ts
type Path = { lectureId: string };
// 204 No Content
```

### `GET /lectures/:lectureId/materials`

Lists file metadata. Internal R2 object keys are deliberately not included.

```ts
type Path = { lectureId: string };
// 200
type Response = Success<Material[]>;
```

### Upload files

All file uploads use the same two API endpoints. `POST /uploads` accepts:

```ts
type Body =
  | { purpose: 'lecture-material'; lectureId: string; filename: string; contentType: string; sizeBytes: number }
  | { purpose: 'flashcard-image'; lectureId: string; filename: string; contentType: string; sizeBytes: number }
  | { purpose: 'payment-receipt'; filename: string; contentType: string; sizeBytes: number }; // max 100 MiB
type Response = Success<Upload & {
  uploadUrl: string;
  expiresAt: string;
  requiredHeaders: { 'Content-Type': string };
}>;
```

PUT the file bytes directly to `uploadUrl` with `requiredHeaders`, then call
`POST /uploads/complete` with `{ objectKey, ...Body }`. It verifies the stored
object and returns `Success<Upload>`. Attach a completed lecture material with
`POST /lectures/:lectureId/materials` or flashcard image with
`POST /lectures/:lectureId/flashcard-images`; both accept `{ uploadKey: objectKey }`.
The material endpoint returns `Success<Material>` and the image endpoint returns
`Success<Upload>`. Lecture material and
flashcard image uploads require an admin role. No lecture-material MIME-type
allowlist is applied; receipts allow PDF/JPEG/PNG and flashcard images allow
JPEG/PNG/WebP.

### `POST /lectures/:lectureId/materials` — Admin

Attaches one verified, unattached lecture-material upload to its lecture.

```ts
type Path = { lectureId: string };
type Body = { uploadKey: string }; // objectKey from POST /uploads/complete
// 201
type Response = Success<Material>;
```

### `POST /lectures/:lectureId/flashcard-images` — Admin

Attaches one verified, unattached flashcard-image upload to its lecture. The
returned key may then be used as a flashcard `frontImageKey` or `backImageKey`.

```ts
type Path = { lectureId: string };
type Body = { uploadKey: string }; // objectKey from POST /uploads/complete
// 201
type Response = Success<Upload>;
```

### `GET /lectures/:lectureId/materials/:materialId/download`

The material response includes `downloadUrl`: a 5-minute signed R2 `GET` URL
with the stored content type and attachment filename. This legacy route returns
`302 Found` to a newly signed equivalent URL.

```ts
type Path = { lectureId: string; materialId: string };
// 200 binary response
```

### `PATCH /lectures/:lectureId/materials/:materialId` — Admin

```ts
type Path = { lectureId: string; materialId: string };
type Body = { originalFilename: string }; // trimmed, 1–255 characters
// 200
type Response = Success<Material>;
```

### `DELETE /lectures/:lectureId/materials/:materialId` — Admin

Deletes the metadata record and its private R2 object.

```ts
type Path = { lectureId: string; materialId: string };
// 204 No Content
```

### `GET /lectures/:lectureId/video`

Requires an admin role or accepted module access. Returns the external video
URL only after that access check.

```ts
type Path = { lectureId: string };
// 200
type Response = Success<{ videoUrl: string | null }>;
```

### `DELETE /me`

Requires a verified Firebase bearer token and recent sign-in (five minutes).
Accepts no deletion target in the request. Returns `202` with
`Success<{ status: 'pending' | 'completed' }>` after durable acceptance.
`401 REAUTHENTICATION_REQUIRED` requires Firebase reauthentication.

Firebase and local account deletion runs in the background with scheduled retries.
Bookings survive with `userId: null`, a deleted-user placeholder, and retained payer name and email when available; all R2 payment receipts are retained.
Module access and flashcard progress are removed. A new Firebase UID may register
using the same email after completion and receives a fresh `USER` account.
See [account deletion](docs/account-deletion.md) for configuration and retry behavior.

## Bookings

### Payment-receipt upload

Use the common upload flow with `purpose: 'payment-receipt'`. Allowed MIME
types are `application/pdf`, `image/jpeg`, and `image/png`; completion returns
`Success<Upload>` with 201.

Keep the returned `objectKey`: it is required when creating the booking and is
accepted only if it belongs to the authenticated user.

All payment receipts are retained, including unsubmitted uploads and receipts
for deleted accounts. No scheduled receipt cleanup runs.

### `DELETE /bookings/receipt`

Compatibility endpoint: receipt deletion is disabled. Owned receipts return
`409 CONFLICT` and remain in R2, regardless of booking submission status.

```ts
type Body = { receiptKey: string };
// 409 CONFLICT — payment receipts are retained
```

### `POST /bookings`

Creates a pending booking request. One active (`PENDING` or `ACCEPTED`)
booking per user/module is allowed.

```ts
type Body = {
  moduleId: string;
  receiptKey: string; // objectKey returned by POST /uploads/complete
};

// 201
type Response = Success<Booking>;
```

### `GET /bookings`

Lists the authenticated user's booking requests, newest first.

```ts
type Query = {
  status?: BookingStatus;
  from?: string;
  to?: string;
};

// 200
type Response = Success<Booking[]>;
```

Both booking lists filter `createdAt` with inclusive `from` and `to` bounds.
Use `YYYY-MM-DD` (UTC; `to` includes the whole day) or an ISO timestamp with
`Z` or a timezone offset. Bounds are optional and combine with `status`.
Invalid statuses/dates and reversed ranges return `422`.

### `GET /admin/bookings` — Admin

```ts
type Query = {
  page?: number;
  pageSize?: number;
  status?: BookingStatus;
  from?: string;
  to?: string;
};

// 200
// Note: this endpoint's meta has page/pageSize/limit/offset, but not total.
type Response = {
  data: Array<Booking & { receiptDownloadUrl: string }>;
  meta: { page: number; pageSize: number; limit: number; offset: number };
};
```

After account deletion, `user` is `{ id: null, name: "Deleted user", email: null, role: null }`. `payerName` and `payerEmail` preserve the details saved at booking time (or at migration time for older linked bookings). They are null for older bookings whose users were already deleted. The nested `module` contains
current module details; `access_status` describes the signed-in admin's access.
Responses include nested `user` and `module` objects alongside the existing
`userId` and `moduleId` fields for backward compatibility. Requests and filters
continue to use IDs.

### `PATCH /admin/bookings/:bookingId` — Admin

Only a `PENDING` booking can be decided. Accepting a request grants module
video access to the booking's user.

```ts
type Path = { bookingId: string };
type Body = { status: 'ACCEPTED' | 'REJECTED' };
// 200
type Response = Success<Booking>;
```

### `GET /admin/bookings/:bookingId/receipt` — Admin

Admin booking-list items include `receiptDownloadUrl`: a 5-minute signed R2
`GET` URL for the private receipt. The receipt object key is never exposed in a
JSON response. This legacy route returns `302 Found` to a newly signed
equivalent URL.

```ts
type Path = { bookingId: string };
// 200 binary response
```

## Flashcards

```ts
type FlashcardState = {
  knowledge: Knowledge | null;
  hidden: boolean;
  viewedAt: string | null;
  updatedAt: string;
};

type Flashcard = {
  id: string;
  lectureId: string;
  frontText: string | null;
  backText: string | null;
  ordering: number;
  createdAt: string;
  updatedAt: string;
  frontImageUrl: string | null;
  backImageUrl: string | null;
  state: FlashcardState | null;
};
```

The response never includes internal image keys. `frontImageUrl` and
`backImageUrl` are short-lived, presigned R2 download URLs. A non-admin user's
hidden cards are omitted from the list; an admin can list them.

### `GET /lectures/:lectureId/flashcards`

```ts
type Path = { lectureId: string };
// 200
type Response = Success<Flashcard[]>;
```

### `GET /flashcards/:flashcardId`

Returns one complete flashcard, including its front/back image download URLs
and the requesting user's study state.

```ts
type Path = { flashcardId: string };
// 200
type Response = Success<Flashcard>;
```

### `POST /lectures/:lectureId/flashcards` — Admin

At least one front value and one back value are required. Image keys must be
completed and attached for this same lecture.

```ts
type Path = { lectureId: string };
type Body = {
  frontText?: string | null;     // maximum 10,000 characters
  frontImageKey?: string | null; // maximum 500 characters
  backText?: string | null;      // maximum 10,000 characters
  backImageKey?: string | null;  // maximum 500 characters
  ordering?: number;             // non-negative integer; defaults to 0
};

// 201
type Response = Success<Flashcard>;
```

### Flashcard-image upload — Admin

Use the common upload flow with `purpose: 'flashcard-image'` and `lectureId`.
Allowed MIME types are `image/jpeg`, `image/png`, and `image/webp`; completion
returns `Success<Upload>` with 201. Then call
`POST /lectures/:lectureId/flashcard-images` with `{ uploadKey: data.objectKey }`
before using the key on a card.

### `PATCH /flashcards/:flashcardId` — Admin

At least one field is required. The fields and validation are the same as the
flashcard create body, except that either side may be omitted in a patch.

```ts
type Path = { flashcardId: string };
type Body = Partial<{
  frontText: string | null;
  frontImageKey: string | null;
  backText: string | null;
  backImageKey: string | null;
  ordering: number;
}>;
// 200
type Response = Success<Flashcard>;
```

### `DELETE /flashcards/:flashcardId` — Admin

```ts
type Path = { flashcardId: string };
// 204 No Content
```

### `PUT /flashcards/:flashcardId/state`

Creates or updates the requesting user's state for one card. At least one
property is required. `viewed: true` sets `viewedAt` to the current time;
`viewed: false` leaves an existing `viewedAt` unchanged.

```ts
type Path = { flashcardId: string };
type Body = {
  knowledge?: Knowledge | null;
  hidden?: boolean;
  viewed?: boolean;
};
// 200
type Response = Success<{
  userId: string;
  user: { id: string; name: string; email: string; role: 'USER' | 'ADMIN' | 'SUPER_ADMIN' };
  flashcardId: string;
  knowledge: Knowledge | null;
  hidden: boolean;
  viewedAt: string | null;
  updatedAt: string;
  viewed?: boolean;
}>;
```

### `GET /lectures/:lectureId/flashcards/progress`

```ts
type Path = { lectureId: string };
// 200
type Response = Success<{ total: number; known: number; hidden: number }>;
```


## MCQs

```ts
type McqChoiceInput = {
  text: string;      // trimmed, 1–2,000 characters
  isCorrect: boolean;
};

type McqInput = {
  questionText: string; // trimmed, 1–10,000 characters
  ordering?: number;    // non-negative integer; defaults to 0
  choices: [McqChoiceInput, McqChoiceInput, McqChoiceInput, McqChoiceInput];
  // Exactly one choice must have isCorrect: true.
};

type McqChoice = {
  id: string;
  mcqId: string;
  choiceText: string;
  isCorrect: boolean;
  ordering: number;
};

type Mcq = {
  id: string;
  lectureId: string;
  questionText: string;
  ordering: number;
  choices: McqChoice[];
};
```

Correct-answer values are included in MCQ list, create, and update responses.
`POST /mcqs/:mcqId/check-answer` remains available for future progress tracking.

### `GET /lectures/:lectureId/mcqs`

```ts
type Path = { lectureId: string };
// 200
type Response = Success<Mcq[]>;
```

### `POST /lectures/:lectureId/mcqs` — Admin

```ts
type Path = { lectureId: string };
type Body = McqInput;
// 201
type Response = Success<Mcq>;
```

### `PATCH /mcqs/:mcqId` — Admin

At least one field is required. If `choices` is supplied, it replaces the four
existing choices and must still contain exactly one correct choice.

```ts
type Path = { mcqId: string };
type Body = Partial<McqInput>;
// 200
type Response = Success<Mcq>;
```

### `DELETE /mcqs/:mcqId` — Admin

```ts
type Path = { mcqId: string };
// 204 No Content
```

### `POST /mcqs/:mcqId/check-answer`

Checks that `choiceId` belongs to this MCQ and then returns the result. No quiz
attempt, grade, or history is persisted.

```ts
type Path = { mcqId: string };
type Body = { choiceId: string };
// 200
type Response = Success<{ correct: boolean; correctChoiceId: string }>;
```

## Implementation notes

- Prefer direct R2 uploads: `POST /uploads` with the shared file metadata and
  purpose; PUT the bytes to `data.uploadUrl` with `data.requiredHeaders`; then
  POST the returned `objectKey` and the same input to `/uploads/complete`.
  URLs expire after 10 minutes and must be treated as bearer tokens.
- The API accepts dates through JavaScript date coercion. ISO 8601 UTC strings
  are the portable client format.

## Optional student device restriction

`DEVICE_RESTRICTION_ENABLED` is stored in D1 and defaults to `false`. When
true, only `USER` accounts need a registered UUID v4 in `X-Device-ID`.
`ADMIN` and `SUPER_ADMIN` have unlimited devices.

| Method | Path (under `/api/v1`) | Access |
| --- | --- | --- |
| GET | `/admin/settings/device-restriction` | Admin or super admin |
| PATCH | `/admin/settings/device-restriction` | Admin or super admin; body: `{ "DEVICE_RESTRICTION_ENABLED": true }` (or `false`) |
| POST | `/auth/logout` | Authenticated; releases matching student device |
| POST | `/admin/users/:userId/reset-device` | Admin or super admin; targets `USER` only |

See the [device registration guide](docs/integration/device-registration-update.md)
for client integration, errors, and rollout.

## Mobile app force update (app version)

`APP_VERSION` is stored in D1 (`app_settings.value`) and defaults to `null` until set. Server-side enforcement is controlled by `app_settings.enabled` on the same row and defaults to `true` (active once `APP_VERSION` is set).

| Method | Path (under `/api/v1`) | Access |
| --- | --- | --- |
| GET | `/app-version` | Public (no auth, `X-Device-ID`, or `version` header required); returns `{ "data": { "version": "2.5.22" } }` (or `null` when unset) |
| GET | `/admin/settings/app-version` | Admin or super admin; returns `{ "data": { "version": "2.5.22", "enforced": true } }` |
| PUT | `/admin/settings/app-version` | Super admin only; body: `{ "version": "2.5.22" }` (must be semantic `major.minor.patch` with optional `+build` while enforcement is enabled) |
| PATCH | `/admin/settings/app-version` | Super admin only; body: `{ "enforced": true }`; requires a valid semantic `APP_VERSION` before enabling |

When `enforced` is `true`, all authenticated users (`USER`, `ADMIN`, `SUPER_ADMIN`) must send the `version` header (`version: 2.5.22`) >= the configured `APP_VERSION` on protected requests and `POST /auth/session`. Missing, malformed, or older versions receive `426 Upgrade Required` with `{ "error": { "code": "APP_UPDATE_REQUIRED", "message": "Please update the app to the latest version to continue." } }`. `GET /health`, `GET /app-version`, `POST /auth/logout`, `DELETE /me`, and `/admin/settings/*` are exempt so super admins cannot lock themselves out of changing the setting. See [docs/integration/app-version-enforcement.md](docs/integration/app-version-enforcement.md).
