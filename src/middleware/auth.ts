import { and, eq, isNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { MiddlewareHandler } from 'hono';
import { db } from '../db/client';
import { appSettings, users } from '../db/schema';
import { checkAppVersion } from '../lib/app-version';
import { checkDevice, deviceId } from '../lib/devices';
import { APP_VERSION, DEVICE_RESTRICTION_ENABLED } from '../lib/settings';
import { forbidden, unauthorized } from '../lib/errors';
import type { AppBindings, AuthUser, Role } from '../types';

const FIREBASE_JWKS_URL = new URL(
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com',
);

// This is deliberately module-scoped: jose caches Firebase's cacheable signing
// keys, rather than making a key request for every API call.
const firebaseJwks = createRemoteJWKSet(FIREBASE_JWKS_URL);

export type FirebaseIdentity = {
  subject: string;
  email: string;
  emailVerified: boolean;
  name?: string;
  authTime: number;
};

type VerifyFirebaseIdTokenOptions = {
  /** Defaults to true so application routes never accept an unverified address. */
  requireVerifiedEmail?: boolean;
};

/**
 * Verifies the Firebase ID token issued by the project's securetoken issuer.
 * OAuth/Google sign-in itself happens in the client Firebase SDK; a Worker
 * needs only public keys for verification. Account deletion separately uses
 * server-side credentials; a client API key is not needed.
 */
export async function verifyFirebaseIdToken(
  token: string,
  env: Env,
  keyResolver: JWTVerifyGetKey = firebaseJwks,
  options: VerifyFirebaseIdTokenOptions = {},
): Promise<FirebaseIdentity | null> {
  const projectId = env.FIREBASE_PROJECT_ID;
  if (!projectId) return null;

  try {
    const { payload } = await jwtVerify(token, keyResolver, {
      algorithms: ['RS256'],
      audience: projectId,
      issuer: `https://securetoken.google.com/${projectId}`,
      requiredClaims: ['aud', 'auth_time', 'exp', 'iat', 'iss', 'sub'],
    });

    const nowSeconds = Math.floor(Date.now() / 1000);
    // jose checks expiry; explicitly reject a malformed or implausibly future
    // issuance time as well. A small clock-skew allowance matches Firebase's
    // normal distributed-client behaviour.
    if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || payload.iat > nowSeconds + 300) return null;
    if (typeof payload.auth_time !== 'number' || !Number.isFinite(payload.auth_time) || payload.auth_time > nowSeconds) return null;
    if (typeof payload.sub !== 'string' || payload.sub.trim().length === 0) return null;
    if (typeof payload.email !== 'string' || payload.email.trim().length === 0) return null;
    const emailVerified = payload.email_verified === true;
    if (options.requireVerifiedEmail !== false && !emailVerified) return null;

    return {
      subject: payload.sub,
      authTime: payload.auth_time,
      email: payload.email,
      emailVerified,
      name: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : undefined,
    };
  } catch {
    // JWT parsing, algorithm, signature, key, issuer, audience, and time
    // failures all intentionally look the same to callers.
    return null;
  }
}

const appVersionSettings = alias(appSettings, 'app_version_settings');

export async function resolveUser(
  token: string,
  env: Env,
  presentedDevice?: string,
  presentedAppVersion?: string,
  options: { skipAppVersionCheck?: boolean } = {},
): Promise<AuthUser | null> {
  const identity = await verifyFirebaseIdToken(token, env);
  if (!identity) return null;
  const user = await db(env.DB).select({
    id: users.id, email: users.email, name: users.name, role: users.role,
    device: users.device, restricted: appSettings.enabled,
    appVersionEnforced: appVersionSettings.enabled, minAppVersion: appVersionSettings.value,
  }).from(users)
    .leftJoin(appSettings, eq(appSettings.key, DEVICE_RESTRICTION_ENABLED))
    .leftJoin(appVersionSettings, eq(appVersionSettings.key, APP_VERSION))
    .where(and(eq(users.externalSubject, identity.subject), isNull(users.deletionRequestedAt))).get();
  if (!user) return null;
  if (!options.skipAppVersionCheck && (user.appVersionEnforced ?? true) && user.minAppVersion) {
    checkAppVersion(user.minAppVersion, presentedAppVersion);
  }
  if (user.role === 'USER' && user.restricted) checkDevice(user.device, deviceId(presentedDevice));
  return { id: user.id, email: user.email, name: user.name, role: user.role };
}

const createRequireAuth = (options: { skipAppVersionCheck?: boolean } = {}): MiddlewareHandler<AppBindings> => async (c, next) => {
  // Root-mounted routers can match the same request. Only this middleware
  // sets user, after all checks pass. Never reuse it across requests.
  if (c.get('user')) return next();
  const value = c.req.header('Authorization');
  if (!value?.startsWith('Bearer ')) throw unauthorized();
  const user = await resolveUser(value.slice(7), c.env, c.req.header('X-Device-ID'), c.req.header('version'), options);
  if (!user) throw unauthorized('Invalid or expired authentication token');
  c.set('user', user);
  await next();
};

export const requireAuth = createRequireAuth();
export const requireAuthAllowOutdatedApp = createRequireAuth({ skipAppVersionCheck: true });

export const requireRole = (...roles: Role[]): MiddlewareHandler<AppBindings> => async (c, next) => {
  const user = c.get('user');
  if (!roles.includes(user.role)) throw forbidden();
  await next();
};

export const requireAdmin = requireRole('ADMIN', 'SUPER_ADMIN');
export const requireSuperAdmin = requireRole('SUPER_ADMIN');
