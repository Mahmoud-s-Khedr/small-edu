# Modules and lectures integration guide

Read [README.md](README.md) first for the base URL and common envelopes.

All endpoints in this guide require a Firebase bearer token. Routes marked
**Admin** require a local `ADMIN` or `SUPER_ADMIN` role.

```ts
type Module = {
  id: string;
  title: string;
  number: string;
  facultyName: string; // empty only for legacy modules awaiting assignment
  academicYear: string;
  semester: string;
  priceCents: number;
  access_status: 'default' | 'full_access' | 'pending' | 'approved';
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
  flashcardsCount: number;
  mcqsCount: number;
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
```

## Catalogue filters

These read-only endpoints return unique strings already in use by modules and
lectures. They require a Firebase bearer token. `/faculties` returns
`Paginated<string>`; the other catalogue endpoints return `Success<string[]>`.

### `GET /faculties?page=1&pageSize=20`

Returns distinct nonempty faculty names alphabetically. Pagination defaults to
page 1 and 20 items per page; `pageSize` must be between 1 and 50. `meta.total`
counts distinct faculties, not modules. Faculties are derived from modules:
creating or renaming a module can add a faculty, and removing the last module
for a faculty removes that name from the list.

```json
{
  "data": ["Faculty of Dentistry", "Faculty of Medicine"],
  "meta": { "page": 1, "pageSize": 20, "limit": 20, "offset": 0, "total": 2 }
}
```

### `GET /academic-years`

Returns the academic years with at least one module, newest string first.
Accepts optional `facultyName` to limit years to that faculty.

### `GET /semesters?academicYear=<year>`

Returns the distinct semester labels for modules in the selected academic year.
Both `academicYear` and `facultyName` are optional and can be combined.

### `GET /subjects`

Returns distinct lecture subjects. It accepts optional `moduleId` (UUID),
`facultyName`, `academicYear`, and `semester` filters, which can be combined. For a module's
subject picker, use `GET /subjects?moduleId=<moduleId>`.

## Modules

Each new module requires `facultyName` (trimmed, 1–256 characters). Faculty names
use exact, case-sensitive matching; use consistent spelling and capitalization.
The combination `facultyName + academicYear + semester + number` must be unique.
Duplicate creates or updates return `409 CONFLICT`.

Existing modules retain an empty `facultyName` after migration until an admin
assigns it using `PATCH /modules/:moduleId`. They remain accessible, but empty
names do not appear in `/faculties`. A patch can omit `facultyName`; supplying
an empty name is rejected. All module responses, including nested modules in
lectures and bookings, include `facultyName`.

Every returned module, including the `module` nested in lecture responses,
includes `access_status` for the authenticated user:

| Value | Meaning |
| --- | --- |
| `default` | Student has no video access and no pending booking, including rejected bookings. |
| `full_access` | User is an `ADMIN` or `SUPER_ADMIN`. |
| `pending` | Student submitted a payment receipt in a booking that is awaiting approval. |
| `approved` | Student has granted module access, or the module is free (`priceCents: 0`). |

Admin access takes precedence over all booking states; granted/free access
takes precedence over pending bookings. Status is computed per request and is
not a stored field on the module. A pending booking does not unlock videos.

### `GET /modules`

**Job:** list the module catalogue.

**Request DTO**

```ts
type Query = {
  page?: number;
  pageSize?: number;
  number?: string;
  facultyName?: string; // exact match after trimming
  academicYear?: string;
  semester?: string;
};
```

**Expected response — `200 OK`:** `Paginated<Module>`.

### `POST /modules` — Admin

**Job:** create a module.

**Request DTO**

```ts
type Body = {
  title: string;        // trimmed, 1–200 characters
  number: string;       // trimmed, 1–50 characters
  facultyName: string;  // trimmed, 1–256 characters; required
  academicYear: string; // trimmed, 1–30 characters
  semester: string;     // trimmed, 1–30 characters
  priceCents: number;   // non-negative integer
};
```

**Expected response — `201 Created`:** `Success<Module>`.

### `GET /modules/:moduleId`

**Job:** return one module.

**Path DTO:** `type Path = { moduleId: string }; // UUID`

**Expected response — `200 OK`:** `Success<Module>`.

### `PATCH /modules/:moduleId` — Admin

**Job:** update one or more module fields.

**Path DTO:** `type Path = { moduleId: string }; // UUID`

**Request DTO:** at least one property from `Partial<Body>` from the create
endpoint.

**Expected response — `200 OK`:** `Success<Module>`.

### `DELETE /modules/:moduleId` — Admin

**Job:** permanently delete a module and its related records. Associated
private lecture-material and flashcard-image objects are also removed.

**Path DTO:** `type Path = { moduleId: string }; // UUID`

**Expected response — `204 No Content`.**

## Module lectures

### `GET /modules/:moduleId/lectures`

**Job:** list lectures in one module, including the full `module` object in each item.

**Path DTO:** `type Path = { moduleId: string }; // UUID`

**Request DTO**

```ts
type Query = {
  page?: number;
  pageSize?: number;
  subject?: string;
  from?: string; // ISO 8601 recommended
  to?: string;
};
```

**Expected response — `200 OK`**

```ts
type LectureListItem = Omit<Lecture, 'videoUrl'> & {
  videoUrl: string | null;
  videoLocked: boolean;
  module: Module;
};

type Response = Paginated<LectureListItem>;
```

For a paid module, a student without accepted access receives `videoUrl: null`
and `videoLocked: true`. Modules with `priceCents: 0` are freely available to
every authenticated user. Do not treat the absence of a URL as a missing
lecture; show the paid-video state instead.

### `POST /modules/:moduleId/lectures` — Admin

**Job:** create a lecture in a module.

**Path DTO:** `type Path = { moduleId: string }; // UUID`

**Request DTO**

```ts
type Body = {
  title: string;        // trimmed, 1–250 characters
  description?: string; // up to 10,000 characters; defaults to ''
  subject: string;      // trimmed, 1–150 characters
  lectureDate: string;  // ISO 8601 UTC recommended
  videoUrl?: string | null;    // valid URL, up to 2,000 characters; defaults to null
};
```

**Expected response — `201 Created`:** `Success<Lecture>`.

## Lecture catalogue and details

### `GET /lectures`

**Job:** list lectures across all modules, optionally filtered for a catalogue
or search screen.

**Request DTO**

```ts
type Query = {
  page?: number;
  pageSize?: number;
  moduleId?: string; // UUID
  subject?: string;
  academicYear?: string;
  semester?: string;
  from?: string;
  to?: string;
};
```

**Expected response — `200 OK`**

```ts
type LectureListItem = Omit<Lecture, 'videoUrl'> & {
  videoUrl: string | null;
  videoLocked: boolean;
  academicYear: string;
  semester: string;
  module: Module;
};

type Response = Paginated<LectureListItem>;
```

### `GET /lectures/:lectureId`

**Job:** return the data for a lecture-detail screen.

**Path DTO:** `type Path = { lectureId: string }; // UUID`

**Expected response — `200 OK`**

```ts
type Response = Success<Omit<Lecture, 'videoUrl'> & {
  videoUrl: string | null;
  videoLocked: boolean;
  module: Module;
}>;
```

### `PATCH /lectures/:lectureId` — Admin

**Job:** update one or more lecture fields.

**Path DTO:** `type Path = { lectureId: string }; // UUID`

**Request DTO:** at least one property from `Partial<Body>` in the
create-lecture DTO above. Omit `videoUrl` to keep its current value, or
send `videoUrl: null` to clear it.

**Expected response — `200 OK`:** `Success<Lecture>`.

### `DELETE /lectures/:lectureId` — Admin

**Job:** permanently delete one lecture and its database children. Its private
materials and flashcard images are also removed.

**Path DTO:** `type Path = { lectureId: string }; // UUID`

**Expected response — `204 No Content`.**

### `GET /lectures/:lectureId/video`

**Job:** explicitly retrieve the external video URL. This is the endpoint to
call when the user starts playback.

**Path DTO:** `type Path = { lectureId: string }; // UUID`

**Expected response — `200 OK`**

```ts
type Response = Success<{ videoUrl: string | null }>;
```

**Important error:** `403 FORBIDDEN` when the user is not an admin and lacks
accepted access to the lecture's module.

## Lecture materials

### `GET /lectures/:lectureId/materials`

**Job:** list downloadable material metadata and 10-minute signed R2 download
URLs. Private R2 object keys are never returned to the client. Any
authenticated user can list and download materials; unlike video playback,
these routes do not require accepted module access.

**Path DTO:** `type Path = { lectureId: string }; // UUID`

**Expected response — `200 OK`:** `Success<Material[]>`.

### Direct material upload — Admin

**Job:** upload one private lecture file without routing its bytes through the
Worker.

1. `POST /uploads` with:

   ```ts
   type Body = { purpose: 'lecture-material'; lectureId: string; filename: string; contentType: string; sizeBytes: number }; // max 100 MiB
   ```

2. `PUT` the file bytes to `data.uploadUrl`, using exactly
   `data.requiredHeaders`. Do not send the Firebase token to R2.
3. `POST /uploads/complete` with `purpose: 'lecture-material'`, the same
   `lectureId`, the returned `objectKey`, and the same `filename`,
   `contentType`, and `sizeBytes`. It returns a verified but unattached upload.
4. `POST /lectures/:lectureId/materials` with `{ uploadKey: data.objectKey }`
   to attach the completed upload.

The completion endpoint verifies R2 contains an object with the exact declared
size and MIME type. The attachment endpoint creates and returns
`Success<Material>` with `201 Created`.
Lecture materials have no MIME-type allowlist.

### `GET /lectures/:lectureId/materials/:materialId/download`

**Job:** obtain a newly signed private-material URL for legacy clients.

**Path DTO**

```ts
type Path = { lectureId: string; materialId: string }; // UUIDs
```

**Expected response — `302 Found`:** redirects to a 10-minute signed R2 `GET`
URL. Prefer the `downloadUrl` returned by the material list/create/update
responses.

### `PATCH /lectures/:lectureId/materials/:materialId` — Admin

**Job:** change the displayed/download filename without replacing the object.

**Path DTO:** `type Path = { lectureId: string; materialId: string };`

**Request DTO**

```ts
type Body = { originalFilename: string }; // trimmed, 1–255 characters
```

**Expected response — `200 OK`:** `Success<Material>`.

### `DELETE /lectures/:lectureId/materials/:materialId` — Admin

**Job:** permanently remove a material record and the corresponding private
file.

**Path DTO:** `type Path = { lectureId: string; materialId: string };`

**Expected response — `204 No Content`.**
