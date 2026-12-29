# Mobile app version enforcement

The `APP_VERSION` row in `app_settings` stores both the minimum required version (`value`) and whether the server actively blocks older clients (`enabled`, exposed as `enforced`, defaulting to `true`). Enforcement only blocks requests once `APP_VERSION` is set.

All authenticated users (`USER`, `ADMIN`, and `SUPER_ADMIN`) are checked when `enforced` is `true`. `GET /api/v1/health`, `GET /api/v1/app-version`, `POST /api/v1/auth/logout`, `DELETE /api/v1/me`, and `/api/v1/admin/settings/*` are always exempt so super admins cannot lock themselves out of managing the setting.

## Admin endpoints

Read current version and enforcement status (admin or super admin):

```http
GET /api/v1/admin/settings/app-version
Authorization: Bearer <administrator Firebase token>
```

```json
{ "data": { "version": "1.5.0", "enforced": true } }
```

Set the minimum version (super admin):

```http
PUT /api/v1/admin/settings/app-version
Authorization: Bearer <super-admin Firebase token>
Content-Type: application/json

{ "version": "1.5.0" }
```

Toggle server-side enforcement (super admin):

```http
PATCH /api/v1/admin/settings/app-version
Authorization: Bearer <super-admin Firebase token>
Content-Type: application/json

{ "enforced": true }
```

- Enabling enforcement requires `APP_VERSION` to already be set to a valid semantic version (`major.minor.patch` or `major.minor.patch+build`, e.g. `1.5.0` or `1.5.0+12`).
- While enforcement is enabled, `PUT /api/v1/admin/settings/app-version` rejects non-semantic strings with `400`.
- If `APP_VERSION` specifies a `+build` suffix, clients must send a build number `>=` that build on the same `major.minor.patch`. If `APP_VERSION` omits `+build`, any `+build` on the same `major.minor.patch` is accepted.

## Mobile client integration

1. Attach the `version` header globally in the HTTP client alongside `Authorization` and `X-Device-ID` (only on `/api/v1/*`, not on presigned R2 URLs):

```http
Authorization: Bearer <Firebase ID token>
X-Device-ID: <installation-uuid-v4>
version: 2.5.22
```

2. Keep the startup `GET /api/v1/app-version` check so up-to-date clients show the force-update screen immediately on launch.
3. In the global HTTP error interceptor, catch `426` (`error.code === "APP_UPDATE_REQUIRED"`):

```json
{
  "error": {
    "code": "APP_UPDATE_REQUIRED",
    "message": "Please update the app to the latest version to continue."
  }
}
```

   - Show the blocking update screen (idempotently across parallel requests).
   - Do not sign the user out or clear their `X-Device-ID`.

## Rollout order

1. Deploy the backend (enforcement defaults to `true`, and takes effect once `APP_VERSION` is set).
2. Ship the mobile build that includes file protection, sends `version`, and handles `426 APP_UPDATE_REQUIRED`.
3. Once the new build is live in the stores, set `APP_VERSION` via `PUT /api/v1/admin/settings/app-version` (or toggle enforcement with `PATCH /api/v1/admin/settings/app-version`). Older builds without the `version` header are immediately blocked.
