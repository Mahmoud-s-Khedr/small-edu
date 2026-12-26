# Authentication and user-management integration guide

Read [README.md](README.md) first for the base URL and common envelopes.

## Client sign-in sequence

1. Sign in with the Firebase client SDK using verified email/password, Google,
   or Apple.
2. Obtain a current Firebase ID token with `getIdToken()`.
3. Call `POST /auth/session` using that token.
4. Use a current/refreshed token in the `Authorization` header for every later
   protected request.

The Worker does not receive a password. It rejects tokens whose email is not
verified. New local accounts are always created with the `USER` role; Firebase
claims cannot make someone an admin.

```ts
type Role = 'USER' | 'ADMIN' | 'SUPER_ADMIN';

type User = {
  id: string;
  email: string;
  name: string;
  role: Role;
};

// Returned only by GET /admin/users.
type AdminUser = User & {
  createdAt: string;
  updatedAt: string;
};

// Returned by PATCH /admin/users/:userId/role.
// `externalSubject` is the linked Firebase UID, or null for an unlinked legacy account.
type UpdatedAdminUser = AdminUser & {
  externalSubject: string | null;
};
```

## `POST /auth/session`

**Job:** creates or links the signed-in Firebase identity to a local Medly user.
Call once after every Firebase login, before protected API use. It is
idempotent, so retrying it is safe.

**Authentication:** Firebase bearer token required.

**Request DTO:** an optional body may provide a display name while creating a
new local account. The value is trimmed and must be 1–100 characters. It is
ignored for existing or legacy-linked local accounts, so this endpoint remains
safe to retry and is not a profile-edit endpoint.

```http
POST /auth/session
Authorization: Bearer <Firebase ID token>
Content-Type: application/json

{ "name": "Sara Ali" }
```

The body may be omitted. For a newly created account, the Worker chooses the
name in this order: supplied body value, Firebase `name` claim, then the email
prefix. Email/password registration should send the name collected at sign-up.

**Expected response — `200 OK`**

```ts
type Response = Success<{
  user: User;
  created: boolean; // true only when a new local Medly user was created
}>;
```

**Important errors:** `401` for an invalid, expired, different-project, or
unverified-email Firebase token; `409` when the verified email is already
linked to a different Firebase identity.

## `GET /me`

**Job:** returns the currently authenticated local Medly user and role. Use it
to restore client session state or decide whether to show admin controls.

**Authentication:** Firebase bearer token required.

**Request DTO:** none.

**Expected response — `200 OK`**

```ts
type Response = Success<User>;
```

## `PATCH /me`

**Job:** updates the current user’s local display name. It does not change the
Firebase profile, email address, sign-in methods, or role.

**Authentication:** Firebase bearer token required.

**Request DTO**

```ts
type Body = { name: string }; // Trimmed, 1–100 characters
```

**Expected response — `200 OK`**

```ts
type Response = Success<User>;
```

## `DELETE /me`

**Job:** durably request deletion of the authenticated Firebase/local account.
No target user ID, email, or request body is accepted as a deletion target.
New requests require a verified Firebase token with sign-in within five minutes.

**Expected response — `202 Accepted`:**

```ts
type Response = Success<{ status: 'pending' | 'completed' }>;
```

On acceptance, clear the local session and sign out of Firebase. Processing and
retries continue in the Worker. A valid token for the same UID can safely retry
an accepted request after the local account is blocked or removed.

**Errors:** `401 REAUTHENTICATION_REQUIRED` means reauthenticate with Firebase
and obtain a fresh token; token refresh alone is insufficient. `401 UNAUTHORIZED`
means invalid authentication or no linked local account. `503 SERVICE_UNAVAILABLE`
means server deletion credentials are missing and the account was not changed.

`/auth/session` returns `409` for a pending/deleted UID. After deletion completes,
signing up with the same email produces a new UID/local account with `USER` role.
Payment receipts and bookings remain separate; previous access/progress is lost.
See [the account deletion runbook](../account-deletion.md).

## `GET /admin/users` — Admin or super admin

**Job:** lists local users for admin user-management screens.

**Authentication:** local `ADMIN` or `SUPER_ADMIN` role required.

**Query DTO:**

```ts
type Query = {
  page?: number; // Default 1, minimum 1
  pageSize?: number; // Default 20, range 1–50
  search?: string; // Optional, trimmed, max 200 chars; case-insensitive, Arabic-normalized (alef, taa marbuta, alef maqsura, diacritics/tatweel) multi-word search across name or email (all space-separated terms must match in any order)
  role?: 'USER' | 'ADMIN' | 'SUPER_ADMIN'; // Optional exact role filter
};
```

Example: `GET /admin/users?page=1&pageSize=20&search=sara&role=USER`.
Users are ordered newest first, with descending user ID breaking timestamp ties.
Invalid pagination, role, or search parameters return `422`. Pages beyond the
last page return an empty `data` array and the filtered total count.

**Expected response — `200 OK`**

```ts
type Response = {
  data: AdminUser[];
  meta: { page: number; pageSize: number; limit: number; offset: number; total: number };
};
```

## `PATCH /admin/users/:userId/role` — Super admin only

**Job:** promotes a user to `ADMIN` or demotes an admin to `USER`.

**Authentication:** local `SUPER_ADMIN` role required.

**Path DTO**

```ts
type Path = { userId: string }; // UUID
```

**Request DTO**

```ts
type Body = { role: 'USER' | 'ADMIN' };
```

**Expected response — `200 OK`**

```ts
type Response = Success<UpdatedAdminUser>;
```

`SUPER_ADMIN` cannot be granted, changed, or removed through this endpoint; it
is controlled by deployment-time administration. Trying to modify a super
admin returns `409 CONFLICT`.

## Optional device enforcement

The D1 flag `DEVICE_RESTRICTION_ENABLED` defaults to disabled. When enabled,
only `USER` accounts require a persistent UUID v4 in `X-Device-ID` and registration
through `/auth/session`. `ADMIN` and `SUPER_ADMIN` always support unlimited
devices. See [device registration](device-registration-update.md) for the
admin setting endpoint, client changes, logout, and reset behavior.
