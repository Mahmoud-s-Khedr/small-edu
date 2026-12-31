import worker from '../src/index';
import lectureIndexes from '../drizzle/0009_lecture_order.sql?raw';
import appVersionMigration from '../drizzle/0010_app_version.sql?raw';
import lectureCountsMigration from '../drizzle/0011_lecture_counts.sql?raw';
import orderIndexesMigration from '../drizzle/0012_booking_and_module_order_indexes.sql?raw';
import lectureSubjectIndexMigration from '../drizzle/0013_lecture_subject_index_and_cleanup.sql?raw';
import tableCountsMigration from '../drizzle/0014_table_counts.sql?raw';
import { invalidateFacultiesCache } from '../src/lib/cache';
import migration from '../drizzle/0000_initial.sql?raw';
import identityMigration from '../drizzle/0001_ordinary_morbius.sql?raw';
import deletionMigration from '../drizzle/0002_account_deletion.sql?raw';
import uploadsMigration from '../drizzle/0003_unique_kid_colt.sql?raw';
import paymentMethodsMigration from '../drizzle/0004_payment_methods.sql?raw';
import facultyMigration from '../drizzle/0007_module_faculties.sql?raw';
import payerMigration from '../drizzle/0008_harsh_hawkeye.sql?raw';
import deviceMigration from '../drizzle/0006_device_restriction.sql?raw';
import { releaseDevice } from '../src/lib/devices';
import nullableVideoMigration from '../drizzle/0005_cloudy_true_believers.sql?raw';
import { processAccountDeletion, retryAccountDeletions, requestAccountDeletion } from '../src/lib/account-deletion';
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExecutionContext, env, SELF } from 'cloudflare:test';
import { verifyFirebaseIdToken } from '../src/middleware/auth';

const userId = '11111111-1111-4111-8111-111111111111';
const secondUserId = '22222222-2222-4222-8222-222222222222';
const adminId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const superAdminId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const moduleId = '33333333-3333-4333-8333-333333333333';
const lectureId = '44444444-4444-4444-8444-444444444444';

const seedSubjects = new Map([
  [userId, 'seed-student'],
  [secondUserId, 'seed-second-student'],
  [adminId, 'seed-admin'],
  [superAdminId, 'seed-super-admin'],
]);
let deletionMode: 'success' | 'missing' | 'fail' | 'oauth-fail' = 'fail';
let deletedUids: string[] = [];
let oauthAssertions: string[] = [];
let authTokens = new Map<string, string>();

const auth = (id: string) => {
  const token = authTokens.get(id);
  if (!token) throw new Error(`Missing Firebase test token for user ${id}`);
  return { Authorization: `Bearer ${token}` };
};
const request = (path: string, init: RequestInit = {}) => SELF.fetch(`https://medly.test${path}`, init);
const json = (path: string, method: string, body: unknown, user = adminId) => request(path, {
  method, headers: { ...auth(user), 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

const firebaseProject = 'medly-test';
let firebasePrivateKey: CryptoKey;
let firebaseKid: string;

async function firebaseToken(
  overrides: Record<string, unknown> = {},
  header: Record<string, string> = {},
  options: { subject?: string; issuedAt?: number; expiresAt?: number } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    auth_time: now,
    email: 'firebase.student@example.test',
    email_verified: true,
    name: 'Firebase Student',
    ...overrides,
  })
    .setProtectedHeader({ alg: 'RS256', kid: firebaseKid, ...header })
    .setIssuer(`https://securetoken.google.com/${firebaseProject}`)
    .setAudience(firebaseProject)
    .setSubject(options.subject ?? 'firebase-user-1')
    .setIssuedAt(options.issuedAt ?? now)
    .setExpirationTime(options.expiresAt ?? now + 3600)
    .sign(firebasePrivateKey);
}

async function seed(): Promise<void> {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO users (id, external_subject, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(userId, seedSubjects.get(userId), 'student@example.test', 'Student', 'USER', now, now),
    env.DB.prepare('INSERT INTO users (id, external_subject, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(secondUserId, seedSubjects.get(secondUserId), 'other@example.test', 'Other Student', 'USER', now, now),
    env.DB.prepare('INSERT INTO users (id, external_subject, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(adminId, seedSubjects.get(adminId), 'admin@example.test', 'Admin', 'ADMIN', now, now),
    env.DB.prepare('INSERT INTO users (id, external_subject, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(superAdminId, seedSubjects.get(superAdminId), 'super-admin@example.test', 'Super Admin', 'SUPER_ADMIN', now, now),
  ]);
}

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  firebasePrivateKey = pair.privateKey;
  firebaseKid = 'firebase-test-key';
  const publicJwk = await exportJWK(pair.publicKey);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com') {
      return new Response(JSON.stringify({ keys: [{ ...publicJwk, kid: firebaseKid, use: 'sig', alg: 'RS256' }] }), {
        headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' },
      });
    }
    if (url === 'https://oauth2.googleapis.com/token') {
      oauthAssertions.push(new URLSearchParams(String(init?.body)).get('assertion')!);
      return Response.json(deletionMode === 'oauth-fail' ? { error: 'invalid_grant' } : { access_token: 'test-access-token' },
        { status: deletionMode === 'oauth-fail' ? 400 : 200 });
    }
    if (url === 'https://identitytoolkit.googleapis.com/v1/projects/medly-test/accounts:delete') {
      deletedUids.push(JSON.parse(String(init?.body)).localId);
      return Response.json(deletionMode === 'success' ? {} : { error: { message: deletionMode === 'missing' ? 'USER_NOT_FOUND' : 'PERMISSION_DENIED' } },
        { status: deletionMode === 'success' ? 200 : deletionMode === 'missing' ? 400 : 403 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }));
  await env.DB.batch(migration.split('--> statement-breakpoint').map((statement) => env.DB.prepare(statement)));
  await env.DB.batch(identityMigration.split('--> statement-breakpoint').map((statement) => env.DB.prepare(statement)));
  // Exercise the new migration against populated tables, not only an empty DB.
  await seed();
  const migrationTime = Date.now();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(moduleId, 'Migration course', '1', '2026', 'Spring', migrationTime, migrationTime),
    env.DB.prepare('INSERT INTO booking_requests (id, user_id, module_id, receipt_key, receipt_filename, receipt_content_type, receipt_size_bytes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind('migration-booking', userId, moduleId, 'payment-receipts/migration.pdf', 'migration.pdf', 'application/pdf', 1, migrationTime, migrationTime),
    env.DB.prepare('INSERT INTO module_access (user_id, module_id, granted_at) VALUES (?, ?, ?)').bind(userId, moduleId, migrationTime),
  ]);
  await env.DB.batch(deletionMigration.split('--> statement-breakpoint').map((statement) => env.DB.prepare(statement)));
  expect(await env.DB.prepare('SELECT user_id, receipt_key FROM booking_requests WHERE id = ?').bind('migration-booking').first())
    .toEqual({ user_id: userId, receipt_key: 'payment-receipts/migration.pdf' });
  await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(userId).run();
  expect(await env.DB.prepare('SELECT user_id, receipt_key FROM booking_requests WHERE id = ?').bind('migration-booking').first())
    .toEqual({ user_id: null, receipt_key: 'payment-receipts/migration.pdf' });
  expect(await env.DB.prepare('SELECT * FROM module_access WHERE user_id = ?').bind(userId).first()).toBeNull();
  await env.DB.batch(uploadsMigration.split('--> statement-breakpoint').map((statement) => env.DB.prepare(statement)));
  await env.DB.batch(paymentMethodsMigration.split('--> statement-breakpoint').map((statement) => env.DB.prepare(statement)));
  await env.DB.batch([
    env.DB.prepare("INSERT INTO lectures (id, module_id, title, subject, lecture_date, video_url, created_at, updated_at) VALUES (?, ?, 'Migration lecture', 'Subject', ?, 'https://example.test/video', ?, ?)").bind(lectureId, moduleId, migrationTime, migrationTime, migrationTime),
    env.DB.prepare("INSERT INTO lecture_materials (id, lecture_id, object_key, original_filename, content_type, size_bytes, created_at, updated_at) VALUES ('migration-material', ?, 'migration/material', 'notes.pdf', 'application/pdf', 1, ?, ?)").bind(lectureId, migrationTime, migrationTime),
    env.DB.prepare("INSERT INTO flashcards (id, lecture_id, front_text, back_text, created_at, updated_at) VALUES ('migration-card', ?, 'Front', 'Back', ?, ?)").bind(lectureId, migrationTime, migrationTime),
    env.DB.prepare("INSERT INTO user_flashcard_state (user_id, flashcard_id, knowledge, updated_at) VALUES (?, 'migration-card', 'KNOWN', ?)").bind(secondUserId, migrationTime),
    env.DB.prepare("INSERT INTO mcqs (id, lecture_id, question_text, created_at, updated_at) VALUES ('migration-mcq', ?, 'Question', ?, ?)").bind(lectureId, migrationTime, migrationTime),
    env.DB.prepare("INSERT INTO mcq_choices (id, mcq_id, choice_text, ordering, is_correct) VALUES ('migration-choice', 'migration-mcq', 'Answer', 0, 1)"),
  ]);
  const preservedTables = ['lectures', 'lecture_materials', 'flashcards', 'user_flashcard_state', 'mcqs', 'mcq_choices'];
  const beforeVideoMigration = await env.DB.batch(preservedTables.map((table) => env.DB.prepare(`SELECT * FROM ${table}`)));
  await env.DB.batch(nullableVideoMigration.split('--> statement-breakpoint').map((statement) => env.DB.prepare(statement)));
  const afterVideoMigration = await env.DB.batch(preservedTables.map((table) => env.DB.prepare(`SELECT * FROM ${table}`)));
  expect(afterVideoMigration.map((result) => result.results)).toEqual(beforeVideoMigration.map((result) => result.results));
  expect((await env.DB.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
  await env.DB.batch(deviceMigration.split('--> statement-breakpoint').map((statement) => env.DB.prepare(statement)));
  expect(await env.DB.prepare("SELECT enabled FROM app_settings WHERE key = 'DEVICE_RESTRICTION_ENABLED'").first()).toEqual({ enabled: 0 });
  const moduleBeforeFaculty = await env.DB.prepare('SELECT * FROM modules WHERE id = ?').bind(moduleId).first();
  const childrenBeforeFaculty = await env.DB.batch(preservedTables.map((table) => env.DB.prepare(`SELECT * FROM ${table}`)));
  await env.DB.batch(facultyMigration.split('--> statement-breakpoint').map((statement) => env.DB.prepare(statement)));
  expect(await env.DB.prepare('SELECT * FROM modules WHERE id = ?').bind(moduleId).first())
    .toEqual({ ...moduleBeforeFaculty, faculty_name: '' });
  const childrenAfterFaculty = await env.DB.batch(preservedTables.map((table) => env.DB.prepare(`SELECT * FROM ${table}`)));
  expect(childrenAfterFaculty.map((result) => result.results)).toEqual(childrenBeforeFaculty.map((result) => result.results));
  expect((await env.DB.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
  await env.DB.prepare('INSERT INTO booking_requests (id, user_id, module_id, receipt_key, receipt_filename, receipt_content_type, receipt_size_bytes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind('migration-linked', secondUserId, moduleId, 'migration-linked', 'receipt', 'application/pdf', 1, migrationTime, migrationTime).run();
  await env.DB.batch(lectureIndexes.split('--> statement-breakpoint').map((statement) => env.DB.prepare(statement)));
  await env.DB.batch(payerMigration.split('--> statement-breakpoint').map((statement) => env.DB.prepare(statement)));
  expect(await env.DB.prepare('SELECT payer_name, payer_email FROM booking_requests WHERE id = ?').bind('migration-linked').first())
    .toEqual({ payer_name: 'Other Student', payer_email: 'other@example.test' });
  expect(await env.DB.prepare('SELECT payer_name, payer_email FROM booking_requests WHERE id = ?').bind('migration-booking').first())
    .toEqual({ payer_name: null, payer_email: null });
  // The previous Worker can still insert bookings after the migration runs.
  await env.DB.prepare('INSERT INTO booking_requests (id, user_id, module_id, receipt_key, receipt_filename, receipt_content_type, receipt_size_bytes, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind('old-worker-booking', secondUserId, moduleId, 'old-worker-booking', 'receipt', 'application/pdf', 1, 'REJECTED', migrationTime, migrationTime).run();
  await env.DB.prepare('UPDATE users SET name = ?, email = ? WHERE id = ?').bind('Updated', 'updated@example.test', secondUserId).run();
  await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(secondUserId).run();
  expect(await env.DB.prepare('SELECT user_id, payer_name, payer_email FROM booking_requests WHERE id = ?').bind('old-worker-booking').first())
    .toEqual({ user_id: null, payer_name: 'Other Student', payer_email: 'other@example.test' });
  await env.DB.batch(appVersionMigration.split('--> statement-breakpoint').map((statement) => env.DB.prepare(statement)));
  expect(await env.DB.prepare("SELECT enabled, value FROM app_settings WHERE key = 'DEVICE_RESTRICTION_ENABLED'").first())
    .toEqual({ enabled: 0, value: null });
  await env.DB.batch(lectureCountsMigration.split('--> statement-breakpoint').map((statement) => env.DB.prepare(statement)));
  expect(await env.DB.prepare('SELECT flashcards_count, mcqs_count FROM lectures WHERE id = ?').bind(lectureId).first())
    .toEqual({ flashcards_count: 1, mcqs_count: 1 });
  await env.DB.batch(orderIndexesMigration.split('--> statement-breakpoint').map((statement) => env.DB.prepare(statement)));
  await env.DB.batch(lectureSubjectIndexMigration.split('--> statement-breakpoint').map((statement) => env.DB.prepare(statement)));
  const indexNames = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all<{ name: string }>()).results
    .map(({ name }) => name);
  expect(indexNames).toEqual(expect.arrayContaining([
    'bookings_created_at_idx',
    'modules_created_at_idx',
    'lectures_module_subject_idx',
  ]));
  expect(indexNames).not.toContain('lectures_module_idx');
  expect(indexNames).not.toContain('mcq_choices_question_idx');
  await env.DB.batch(tableCountsMigration.split('--> statement-breakpoint').map((statement) => env.DB.prepare(statement)));
  expect((await env.DB.prepare('SELECT table_name, row_count FROM table_counts ORDER BY table_name').all()).results)
    .toEqual([
      { table_name: 'lectures', row_count: 1 },
      { table_name: 'modules', row_count: 1 },
    ]);

});

afterAll(() => vi.unstubAllGlobals());

beforeEach(async () => {
  deletionMode = 'fail';
  deletedUids = [];
  oauthAssertions = [];
  await env.DB.batch([
    'payment_methods', 'account_deletion_jobs', 'user_flashcard_state', 'mcq_choices', 'mcqs', 'flashcards', 'lecture_materials', 'uploads', 'module_access', 'booking_requests', 'lectures', 'modules', 'users',
  ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  await env.DB.prepare("UPDATE app_settings SET enabled = 0 WHERE key = 'DEVICE_RESTRICTION_ENABLED'").run();
  await env.DB.prepare("DELETE FROM app_settings WHERE key = 'APP_VERSION'").run();
  await invalidateFacultiesCache();
  await seed();
  authTokens = new Map(await Promise.all([...seedSubjects.entries()].map(async ([id, subject]) => [
    id,
    await firebaseToken({ email: `${subject}@example.test` }, {}, { subject }),
  ] as const)));
});

describe('Medly API', () => {
  it('accepts only bounded, authenticated telemetry and logs no account or device fields', async () => {
    const path = '/api/v1/telemetry';
    const loadId = crypto.randomUUID();
    const screen = { kind: 'screen', loadId, screen: 'lectures', outcome: 'ok', durationMs: 500, requestCount: 9 };
    const timing = { kind: 'request', loadId, screen: 'lectures', outcome: 'ok', durationMs: 180, operation: 'materials', status: 200 };
    const context = { platform: 'android', appVersion: '1.2.3+45', network: 'wifi' };
    const batch = { ...context, events: [screen, timing] };
    const device = crypto.randomUUID();
    expect((await request(path, { method: 'POST' })).status).toBe(401);
    await env.DB.prepare('UPDATE app_settings SET enabled = 1').run();
    await env.DB.prepare('UPDATE users SET device = ? WHERE id = ?').bind(device, userId).run();
    const headers = { ...auth(userId), 'Content-Type': 'application/json', 'X-Device-ID': device };
    const post = (body: string, extra = {}) => request(path, { method: 'POST', headers: { ...headers, ...extra }, body });
    expect((await post(JSON.stringify(batch), { 'X-Device-ID': crypto.randomUUID() })).status).toBe(401);
    expect((await post('{}', { 'Content-Type': 'text/plain' })).status).toBe(415);
    expect((await post(' '.repeat(16385))).status).toBe(413);
    expect((await post('{')).status).toBe(400);
    for (const bad of [
      { ...batch, userId }, { ...batch, events: [] }, { ...batch, events: Array(21).fill(screen) },
      { ...batch, events: [screen, { ...timing, url: 'https://example.test' }] },
      { ...batch, events: [{ ...screen, durationMs: -1 }] },
    ]) expect((await post(JSON.stringify(bad))).status).toBe(422);
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const send = (success: boolean) => worker.fetch(new Request('https://medly.test' + path, {
        method: 'POST', headers, body: JSON.stringify(batch),
      }), { ...env, TELEMETRY_LIMIT: { limit: async () => ({ success }) } }, createExecutionContext());
      expect((await send(false)).status).toBe(429);
      expect(log).not.toHaveBeenCalled();
      expect((await send(true)).status).toBe(204);
      expect(log.mock.calls.map(([line]) => JSON.parse(line))).toEqual(
        batch.events.map((sample) => ({ event: 'mobile_performance', ...context, ...sample })),
      );
    } finally {
      log.mockRestore();
    }
    expect((await post(JSON.stringify(batch))).status).toBe(204);
  });

  it('keeps student reads bounded for paid content, including a 50-question quiz', async () => {
    const device = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare('UPDATE app_settings SET enabled = 1'),
      env.DB.prepare('UPDATE users SET device = ? WHERE id = ?').bind(device, userId),
      env.DB.prepare("INSERT INTO modules(id,title,number,academic_year,semester,price_cents,created_at,updated_at) VALUES (?,'Course','1','2026','Fall',100,1,1)").bind(moduleId),
      env.DB.prepare("INSERT INTO lectures(id,module_id,title,subject,lecture_date,created_at,updated_at) VALUES (?,?,'Lesson','Math',1,1,1)").bind(lectureId, moduleId),
      ...Array.from({ length: 50 }, (_, i) => env.DB.prepare('INSERT INTO mcqs(id,lecture_id,question_text,ordering,created_at,updated_at) VALUES (?,?,?,?,1,1)')
        .bind(String(i), lectureId, 'Question ' + i, i)),
      env.DB.prepare("INSERT INTO mcq_choices VALUES ('b','0','second',1,0),('a','0','first',0,1),('c','49','last',0,1)"),
    ]);
    const statements: string[] = [];
    // Drizzle sometimes prepares a parameterless batch item twice. Count
    // executions, including each statement actually submitted in a batch.
    const originals = new WeakMap<D1PreparedStatement, { query: string; stmt: D1PreparedStatement }>();
    function track(stmt: D1PreparedStatement, query: string): D1PreparedStatement {
      const wrapped = new Proxy(stmt, {
        get(target, key) {
          if (key === 'bind') return (...args: unknown[]) => track(target.bind(...args), query);
          const value = Reflect.get(target, key);
          if (typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            statements.push(query);
            return value.apply(target, args);
          };
        },
      });
      originals.set(wrapped, { query, stmt });
      return wrapped;
    }
    const DB = new Proxy(env.DB, {
      get(target, key) {
        if (key === 'prepare') return (query: string) => track(target.prepare(query), query);
        if (key === 'batch') return (batch: D1PreparedStatement[]) => target.batch(batch.map((item) => {
          const { query, stmt } = originals.get(item)!;
          statements.push(query);
          return stmt;
        }));
        return Reflect.get(target, key);
      },
    });
    const get = async (path: string, budget: number) => {
      statements.length = 0;
      const response = await worker.fetch(new Request('https://medly.test/api/v1' + path, {
        headers: { ...auth(userId), 'X-Device-ID': device },
      }), { ...env, DB }, createExecutionContext());
      expect(response.status, path).toBe(200);
      expect(statements.filter((q) => q.includes('app_settings')), path).toHaveLength(1);
      expect(statements.length, path).toBeLessThanOrEqual(budget);
      return response;
    };
    await get('/bookings', 2);
    await get('/modules', 3);
    await get('/lectures', 3);
    expect(await (await get('/lectures?academicYear=2025', 3)).json()).toMatchObject({ data: [], meta: { total: 0 } });
    expect(await (await get('/lectures?semester=Fall&page=2', 3)).json()).toMatchObject({ data: [], meta: { total: 1 } });
    await get('/modules/' + moduleId + '/lectures', 3);
    const base = '/lectures/' + lectureId;
    await get(base, 2);
    expect(await (await get(base + '/materials', 2)).json()).toEqual({ data: [] });
    await get(base + '/flashcards', 3);
    expect(await (await get(base + '/flashcards/progress', 2)).json()).toEqual({ data: { total: 0, known: 0, hidden: 0 } });
    const quiz = await (await get(base + '/mcqs', 4)).json<{ data: { choices: { id: string }[] }[] }>();
    expect(quiz.data).toHaveLength(50);
    expect(quiz.data[0]?.choices.map((item) => item.id)).toEqual(['a', 'b']);
    expect(quiz.data[1]?.choices).toEqual([]);
    expect(quiz.data[49]?.choices[0]?.id).toBe('c');
  });

  it('manages payment methods and exposes the current list to students', async () => {
    const path = '/api/v1/payment-methods';
    expect(await (await request(path, { headers: auth(userId) })).json()).toEqual({ data: [] });
    const create = await json(path, 'POST', { key: ' instapay ', value: ' medly@instapay ', description: ' Transfer to Medly ' });
    expect(create.status).toBe(201);
    const { data: item } = await create.json() as { data: { id: string; createdAt: string; updatedAt: string } };
    expect(await (await request(path, { headers: auth(userId) })).json()).toEqual({ data: [{
      ...item, key: 'instapay', value: 'medly@instapay', description: 'Transfer to Medly',
    }] });
    const duplicate = await json(path, 'POST', { key: 'instapay', value: 'other', description: '' });
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ error: { code: 'CONFLICT' } });
    const update = await json(`${path}/${item.id}`, 'PATCH', { value: 'new@instapay', description: '' }, superAdminId);
    expect(update.status).toBe(200);
    expect(await update.json()).toMatchObject({ data: { id: item.id, key: 'instapay', value: 'new@instapay', description: '', createdAt: item.createdAt } });
    const second = await json(path, 'POST', { key: 'bank', value: '12345', description: 'Bank transfer' });
    const { data: other } = await second.json() as { data: { id: string } };
    expect((await json(`${path}/${other.id}`, 'PATCH', { key: 'instapay' })).status).toBe(409);
    expect((await json(`${path}/${item.id}`, 'PATCH', { key: 'wallet' })).status).toBe(200);
    const list = await (await request(path, { headers: auth(userId) })).json() as { data: { key: string; value: string }[] };
    expect(list.data.map((entry) => entry.key)).toEqual(['bank', 'wallet']);
    expect(list.data[0]!.value).toBe('12345');
    expect((await request(`${path}/${item.id}`, { method: 'DELETE', headers: auth(adminId) })).status).toBe(204);
    expect((await request(`${path}/${item.id}`, { method: 'DELETE', headers: auth(adminId) })).status).toBe(404);
    expect((await json(`${path}/${item.id}`, 'PATCH', { description: 'missing' })).status).toBe(404);
    expect(await (await request(path, { headers: auth(userId) })).json()).toMatchObject({ data: [{ id: other.id, key: 'bank' }] });
  });

  it('protects payment method writes and validates input', async () => {
    const path = '/api/v1/payment-methods';
    const input = { key: 'instapay', value: 'medly@instapay', description: 'Transfer to Medly' };
    const target = `${path}/${moduleId}`;
    expect((await request(path)).status).toBe(401);
    expect((await request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })).status).toBe(401);
    expect((await request(target, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })).status).toBe(401);
    expect((await request(target, { method: 'DELETE' })).status).toBe(401);
    expect((await json(path, 'POST', input, userId)).status).toBe(403);
    expect((await json(target, 'PATCH', input, userId)).status).toBe(403);
    expect((await request(target, { method: 'DELETE', headers: auth(userId) })).status).toBe(403);
    for (const body of [
      { ...input, key: '   ' }, { ...input, value: '   ' },
      { key: 'instapay', value: 'account' }, { ...input, description: null },
      { ...input, key: 'x'.repeat(101) }, { ...input, value: 'x'.repeat(2001) },
      { ...input, description: 'x'.repeat(10001) },
    ]) expect((await json(path, 'POST', body)).status).toBe(422);
    expect((await json(target, 'PATCH', {})).status).toBe(422);
    expect((await json(target, 'PATCH', { unknown: 'field' })).status).toBe(422);
    expect((await json(`${path}/invalid`, 'PATCH', { value: 'account' })).status).toBe(422);
    expect((await request(`${path}/invalid`, { method: 'DELETE', headers: auth(adminId) })).status).toBe(422);
  });

  it('serves generated Swagger documentation without authentication', async () => {
    const [ui, spec] = await Promise.all([
      request('/api/v1/docs'),
      request('/api/v1/openapi'),
    ]);
    expect(ui.status).toBe(200);
    expect(spec.status).toBe(200);
    const document = await spec.json() as { paths: Record<string, unknown>; components: { schemas: Record<string, unknown> } };
    expect(document.paths).toHaveProperty('/modules');
    expect(document.paths['/telemetry']).toHaveProperty('post.responses.204');
    expect(document.paths).toHaveProperty('/faculties');
    expect(document.paths).toHaveProperty('/academic-years');
    expect(document.paths).toHaveProperty('/semesters');
    expect(document.paths).toHaveProperty('/subjects');
    expect(document.paths['/payment-methods']).toHaveProperty('get');
    expect(document.paths['/payment-methods']).toHaveProperty('post');
    expect(document.paths['/payment-methods/{paymentMethodId}']).toHaveProperty('patch');
    expect(document.paths['/payment-methods/{paymentMethodId}']).toHaveProperty('delete');
    expect(document.paths['/me']).toHaveProperty('delete.responses.202');
    expect(document.paths).toHaveProperty('/lectures/{lectureId}/mcqs');
    expect(document.components.schemas).toHaveProperty('Module');
  });

  it('serves health without authentication', async () => {
    const response = await request('/api/v1/health', { headers: { Origin: 'https://local-client.example.test' } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { status: 'ok' } });
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://local-client.example.test');
  });

  it('rejects invalid module input and anonymous access', async () => {
    expect((await request('/api/v1/modules')).status).toBe(401);
    const response = await json('/api/v1/modules', 'POST', { title: '' });
    expect(response.status).toBe(422);
    expect((await response.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
  });

  it('lets an authenticated user update only their display name', async () => {
    const update = await json('/api/v1/me', 'PATCH', { name: '  Updated Student  ' }, userId);
    expect(update.status).toBe(200);
    expect(await update.json()).toMatchObject({ data: { id: userId, name: 'Updated Student', email: 'student@example.test', role: 'USER' } });

    const current = await request('/api/v1/me', { headers: auth(userId) });
    expect(await current.json()).toMatchObject({ data: { name: 'Updated Student' } });

    const invalid = await json('/api/v1/me', 'PATCH', { name: '   ' }, userId);
    expect(invalid.status).toBe(422);
    const otherUser = await request('/api/v1/me', { headers: auth(secondUserId) });
    expect((await otherUser.json() as { data: { name: string } }).data.name).toBe('Other Student');
  });

  it('rejects anonymous and stale account deletion without changing the account', async () => {
    expect((await request('/api/v1/me', { method: 'DELETE' })).status).toBe(401);
    const stale = await firebaseToken({ auth_time: Math.floor(Date.now() / 1000) - 301 }, {}, { subject: 'seed-student' });
    const response = await request('/api/v1/me', { method: 'DELETE', headers: { Authorization: `Bearer ${stale}` } });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: 'REAUTHENTICATION_REQUIRED' } });
    expect(await env.DB.prepare('SELECT * FROM account_deletion_jobs').all()).toMatchObject({ results: [] });
    expect((await request('/api/v1/me', { headers: auth(userId) })).status).toBe(200);
  });

  it('accepts only the caller’s deletion, blocks access, and retries failures durably', async () => {
    const response = await json('/api/v1/me', 'DELETE', { userId: secondUserId }, userId);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ data: { status: 'pending' } });
    await vi.waitFor(async () => {
      expect(await env.DB.prepare('SELECT last_error FROM account_deletion_jobs WHERE firebase_uid = ?')
        .bind('seed-student').first()).toEqual({ last_error: 'FIREBASE_DELETE_FAILED' });
    });
    expect(deletedUids).toEqual(['seed-student']);
    expect((await request('/api/v1/me', { headers: auth(userId) })).status).toBe(401);
    expect((await request('/api/v1/me', { headers: auth(secondUserId) })).status).toBe(200);
    expect((await request('/api/v1/auth/session', { method: 'POST', headers: auth(userId) })).status).toBe(409);
    expect((await request('/api/v1/me', { method: 'DELETE', headers: auth(userId) })).status).toBe(202);
    expect((await env.DB.prepare('SELECT count(*) AS total FROM account_deletion_jobs').first())).toEqual({ total: 1 });
    await retryAccountDeletions(env); // Backoff prevents immediate provider hammering.
    expect(deletedUids).toHaveLength(1);
    deletionMode = 'missing'; // Firebase already deleted the identity on an earlier attempt.
    await env.DB.prepare('UPDATE account_deletion_jobs SET next_attempt_at = 0').run();
    await retryAccountDeletions(env);
    expect(await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(userId).first()).toBeNull();
    expect(await env.DB.prepare('SELECT completed_at, last_error FROM account_deletion_jobs').first())
      .toEqual({ completed_at: expect.any(Number), last_error: null });
    const completed = await request('/api/v1/me', { method: 'DELETE', headers: auth(userId) });
    expect(completed.status).toBe(202);
    expect(await completed.json()).toEqual({ data: { status: 'completed' } });
    expect((await request('/api/v1/auth/session', { method: 'POST', headers: auth(userId) })).status).toBe(409);
  });

  it('preserves receipts and bookings, removes personal progress, and permits fresh signup with the same email', async () => {
    const now = Date.now();
    const cardId = '55555555-5555-4555-8555-555555555555';
    const key = `payment-receipts/${userId}/retained.pdf`;
    const abandonedKey = `payment-receipts/${userId}/unsubmitted.pdf`;
    await env.STORAGE.put(key, 'retained receipt');
    await env.STORAGE.put(abandonedKey, 'unsubmitted receipt');
    await env.DB.batch([
      env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(moduleId, 'Anatomy', '1', '2026', 'Spring', now, now),
      env.DB.prepare('INSERT INTO lectures (id, module_id, title, subject, lecture_date, video_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(lectureId, moduleId, 'Bones', 'Anatomy', now, 'https://example.test/video', now, now),
      env.DB.prepare('INSERT INTO flashcards (id, lecture_id, front_text, back_text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(cardId, lectureId, 'Front', 'Back', now, now),
      env.DB.prepare('INSERT INTO user_flashcard_state (user_id, flashcard_id, knowledge, updated_at) VALUES (?, ?, ?, ?)')
        .bind(userId, cardId, 'KNOWN', now),
      env.DB.prepare('INSERT INTO module_access (user_id, module_id, granted_at) VALUES (?, ?, ?)').bind(userId, moduleId, now),
    ]);
    const created = await json('/api/v1/bookings', 'POST', { moduleId, receiptKey: key }, userId);
    expect(created.status).toBe(201);
    const { data: { id: bookingId } } = await created.json() as { data: { id: string } };
    await env.DB.prepare('UPDATE users SET name = ?, email = ? WHERE id = ?').bind('Changed Name', 'changed@example.test', userId).run();
    deletionMode = 'success';
    expect((await request('/api/v1/me', { method: 'DELETE', headers: auth(userId) })).status).toBe(202);
    await vi.waitFor(async () => {
      expect(await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(userId).first()).toBeNull();
    });
    expect(await env.DB.prepare('SELECT * FROM module_access WHERE user_id = ?').bind(userId).first()).toBeNull();
    expect(await env.DB.prepare('SELECT * FROM user_flashcard_state WHERE user_id = ?').bind(userId).first()).toBeNull();
    expect(await env.DB.prepare('SELECT user_id, receipt_key, status FROM booking_requests WHERE id = ?').bind(bookingId).first())
      .toEqual({ user_id: null, receipt_key: key, status: 'PENDING' });
    expect(await env.STORAGE.head(key)).not.toBeNull();
    expect(await env.STORAGE.head(abandonedKey)).not.toBeNull();
    const receiptDownload = await request(`/api/v1/admin/bookings/${bookingId}/receipt`, { headers: auth(adminId), redirect: 'manual' });
    expect(receiptDownload.status).toBe(302);
    expect(new URL(receiptDownload.headers.get('Location') ?? '').searchParams.get('X-Amz-Expires')).toBe('300');
    const decision = await json(`/api/v1/admin/bookings/${bookingId}`, 'PATCH', { status: 'ACCEPTED' });
    expect(decision.status).toBe(200);
    expect(await decision.json()).toMatchObject({ data: { userId: null, user: { id: null, name: 'Deleted user', email: null, role: null }, payerName: 'Student', payerEmail: 'student@example.test', status: 'ACCEPTED' } });
    expect(await env.DB.prepare('SELECT * FROM module_access').all()).toMatchObject({ results: [] });
    expect(await env.DB.prepare('SELECT id FROM flashcards WHERE id = ?').bind(cardId).first()).not.toBeNull();
    const freshToken = await firebaseToken({ email: 'student@example.test' }, {}, { subject: 'new-firebase-uid' });
    const fresh = await request('/api/v1/auth/session', { method: 'POST', headers: { Authorization: `Bearer ${freshToken}` } });
    expect(fresh.status).toBe(200);
    const payload = await fresh.json() as { data: { created: boolean; user: { id: string; role: string } } };
    expect(payload.data.created).toBe(true);
    expect(payload.data.user.id).not.toBe(userId);
    expect(payload.data.user.role).toBe('USER');
    expect(await (await request('/api/v1/bookings', { headers: { Authorization: `Bearer ${freshToken}` } })).json()).toEqual({ data: [] });
    expect(await env.DB.prepare('SELECT user_id FROM booking_requests WHERE id = ?').bind(bookingId).first()).toEqual({ user_id: null });
  });

  it('retains unsubmitted receipts and disables the former receipt deletion endpoint', async () => {
    const key = `payment-receipts/${userId}/cannot-delete.pdf`;
    await env.STORAGE.put(key, 'receipt');
    expect((await json('/api/v1/bookings/receipt', 'DELETE', { receiptKey: key }, userId)).status).toBe(409);
    await retryAccountDeletions(env);
    expect(await env.STORAGE.head(key)).not.toBeNull();
  });

  it('does not mark accounts when Firebase deletion credentials are missing', async () => {
    await expect(requestAccountDeletion({ ...env, FIREBASE_PRIVATE_KEY: undefined },
      { subject: 'seed-student', email: 'student@example.test', emailVerified: true, authTime: Math.floor(Date.now() / 1000) }))
      .rejects.toMatchObject({ status: 503 });
    expect(await env.DB.prepare('SELECT deletion_requested_at FROM users WHERE id = ?').bind(userId).first())
      .toEqual({ deletion_requested_at: null });
  });

  it('retries a failed D1 cleanup without repeating successful Firebase deletion', async () => {
    const identity = { subject: 'seed-student', email: 'student@example.test', emailVerified: true, authTime: Math.floor(Date.now() / 1000) };
    await requestAccountDeletion(env, identity);
    deletionMode = 'success';
    await env.DB.prepare("CREATE TRIGGER prevent_account_delete BEFORE DELETE ON users BEGIN SELECT RAISE(FAIL, 'test storage failure'); END").run();
    try {
      await processAccountDeletion(env, identity.subject);
      expect(await env.DB.prepare('SELECT firebase_deleted_at, completed_at, last_error FROM account_deletion_jobs').first())
        .toEqual({ firebase_deleted_at: expect.any(Number), completed_at: null, last_error: 'LOCAL_DELETE_FAILED' });
      expect(await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(userId).first()).not.toBeNull();
    } finally {
      await env.DB.prepare('DROP TRIGGER prevent_account_delete').run();
    }
    await env.DB.prepare('UPDATE account_deletion_jobs SET next_attempt_at = 0').run();
    await retryAccountDeletions(env);
    expect(deletedUids).toEqual(['seed-student']);
    expect(await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(userId).first()).toBeNull();
  });

  it('leases concurrent jobs, sanitizes OAuth errors, and removes only expired completed tombstones', async () => {
    const identity = { subject: 'seed-student', email: 'student@example.test', emailVerified: true, authTime: Math.floor(Date.now() / 1000) };
    await Promise.all([requestAccountDeletion(env, identity), requestAccountDeletion(env, identity)]);
    deletionMode = 'oauth-fail';
    await Promise.all([processAccountDeletion(env, identity.subject), processAccountDeletion(env, identity.subject)]);
    expect(oauthAssertions).toHaveLength(1);
    expect(decodeJwt(oauthAssertions[0]!)).toMatchObject({
      iss: 'deletion-test@medly-test.iam.gserviceaccount.com', aud: 'https://oauth2.googleapis.com/token',
      scope: 'https://www.googleapis.com/auth/identitytoolkit', iat: expect.any(Number), exp: expect.any(Number),
    });
    expect(deletedUids).toHaveLength(0);
    expect(await env.DB.prepare('SELECT attempts, last_error FROM account_deletion_jobs').first())
      .toEqual({ attempts: 1, last_error: 'FIREBASE_DELETE_FAILED' });
    deletionMode = 'success';
    await env.DB.prepare('UPDATE account_deletion_jobs SET next_attempt_at = 0').run();
    await retryAccountDeletions(env);
    await retryAccountDeletions(env);
    expect(await env.DB.prepare('SELECT firebase_uid FROM account_deletion_jobs').first()).not.toBeNull();
    await env.DB.prepare('UPDATE account_deletion_jobs SET completed_at = ?').bind(Date.now() - 66 * 60 * 1000).run();
    await retryAccountDeletions(env);
    expect(await env.DB.prepare('SELECT firebase_uid FROM account_deletion_jobs').first()).toBeNull();
  });

  it('performs admin module CRUD and restricts regular users', async () => {
    const payload = { facultyName: 'Medicine', title: 'Cardiology', number: '101', academicYear: '2026', semester: 'Fall', priceCents: 4900 };
    expect((await json('/api/v1/modules', 'POST', payload, userId)).status).toBe(403);
    const created = await json('/api/v1/modules', 'POST', payload);
    expect(created.status).toBe(201);
    const module = (await created.json() as { data: { id: string } }).data;
    expect((await request(`/api/v1/modules/${module.id}`, { headers: auth(userId) })).status).toBe(200);
    expect((await json(`/api/v1/modules/${module.id}`, 'PATCH', { title: 'Advanced Cardiology' })).status).toBe(200);
    expect((await request(`/api/v1/modules/${module.id}`, { method: 'DELETE', headers: auth(adminId) })).status).toBe(204);
  });

  it('validates faculty names and enforces module uniqueness within each faculty on create and update', async () => {
    const payload = { title: 'Anatomy', facultyName: ' Medicine ', number: '101', academicYear: '2026', semester: 'Fall', priceCents: 0 };
    for (const facultyName of [undefined, null, '', '   ', 'a'.repeat(257)]) {
      expect((await json('/api/v1/modules', 'POST', { ...payload, facultyName })).status).toBe(422);
    }
    const first = await json('/api/v1/modules', 'POST', payload);
    expect(first.status).toBe(201);
    const { data: module } = await first.json<{ data: { id: string; facultyName: string } }>();
    expect(module.facultyName).toBe('Medicine');
    const duplicate = await json('/api/v1/modules', 'POST', { ...payload, title: 'Another title' });
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ error: { code: 'CONFLICT' } });
    const other = await json('/api/v1/modules', 'POST', { ...payload, facultyName: 'Dentistry' });
    expect(other.status).toBe(201);
    const { data: second } = await other.json<{ data: { id: string } }>();
    expect((await json(`/api/v1/modules/${second.id}`, 'PATCH', { facultyName: 'Medicine' })).status).toBe(409);
    expect((await json(`/api/v1/modules/${second.id}`, 'PATCH', { facultyName: '   ' })).status).toBe(422);
    const unchanged = await request(`/api/v1/modules/${second.id}`, { headers: auth(userId) });
    expect(await unchanged.json()).toMatchObject({ data: { facultyName: 'Dentistry' } });
    expect((await json('/api/v1/modules', 'POST', { ...payload, number: '102' })).status).toBe(201);
    expect((await json(`/api/v1/modules/${second.id}`, 'PATCH', { facultyName: 'Medicine', number: '102' })).status).toBe(409);
    expect((await json(`/api/v1/modules/${second.id}`, 'PATCH', { facultyName: ' Pharmacy ' })).status).toBe(200);
    expect(await (await request(`/api/v1/modules/${second.id}`, { headers: auth(userId) })).json())
      .toMatchObject({ data: { facultyName: 'Pharmacy' } });
    const longName = 'a'.repeat(256);
    expect((await json('/api/v1/modules', 'POST', { ...payload, facultyName: ` ${longName} ` })).status).toBe(201);
    expect((await json(`/api/v1/modules/${second.id}`, 'PATCH', { facultyName: longName })).status).toBe(409);
    expect((await json(`/api/v1/modules/${second.id}`, 'PATCH', { facultyName: longName, number: '103' })).status).toBe(200);
    expect((await json(`/api/v1/modules/${second.id}`, 'PATCH', { facultyName: 'a'.repeat(257) })).status).toBe(422);
    for (const path of ['/modules', '/academic-years', '/semesters', '/subjects']) {
      expect((await request(`/api/v1${path}?facultyName=${longName}`, { headers: auth(userId) })).status).toBe(200);
      expect((await request(`/api/v1${path}?facultyName=${longName}a`, { headers: auth(userId) })).status).toBe(422);
    }

  });

  it('paginates distinct faculties alphabetically and excludes unassigned legacy modules', async () => {
    expect((await request('/api/v1/faculties')).status).toBe(401);
    const list = async (query = '') => {
      const response = await request(`/api/v1/faculties${query}`, { headers: auth(userId) });
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await list()).toEqual({ data: [], meta: { page: 1, pageSize: 20, limit: 20, offset: 0, total: 0 } });
    const now = Date.now();
    await env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(moduleId, 'Legacy module', '0', '2026', 'Fall', now, now).run();
    for (const [index, facultyName] of ['Medicine', 'Dentistry', 'Medicine', 'Pharmacy'].entries()) {
      expect((await json('/api/v1/modules', 'POST', { title: 'Course', facultyName, number: String(index + 1), academicYear: '2026', semester: 'Fall', priceCents: 0 })).status).toBe(201);
    }
    expect(await list()).toMatchObject({ data: ['Dentistry', 'Medicine', 'Pharmacy'], meta: { total: 3 } });
    expect(await list('?page=2&pageSize=1')).toEqual({ data: ['Medicine'], meta: { page: 2, pageSize: 1, limit: 1, offset: 1, total: 3 } });
    expect(await list('?page=3&pageSize=1')).toMatchObject({ data: ['Pharmacy'], meta: { total: 3 } });
    expect(await list('?page=4&pageSize=1')).toMatchObject({ data: [], meta: { total: 3 } });
    for (const query of ['page=0', 'page=1.5', 'page=abc', 'pageSize=0', 'pageSize=51']) {
      expect((await request(`/api/v1/faculties?${query}`, { headers: auth(userId) })).status).toBe(422);
    }
    expect((await json(`/api/v1/modules/${moduleId}`, 'PATCH', { facultyName: 'Engineering' })).status).toBe(200);
    expect(await list()).toMatchObject({ data: ['Dentistry', 'Engineering', 'Medicine', 'Pharmacy'], meta: { total: 4 } });
    expect((await request(`/api/v1/modules/${moduleId}`, { method: 'DELETE', headers: auth(adminId) })).status).toBe(204);
    expect(await list()).toMatchObject({ data: ['Dentistry', 'Medicine', 'Pharmacy'], meta: { total: 3 } });
  });

  it('combines faculty filters with module and catalogue filters', async () => {
    const created = [];
    for (const item of [
      { facultyName: 'Medicine', academicYear: '2026', semester: 'Spring', subject: 'Anatomy' },
      { facultyName: 'Medicine', academicYear: '2025', semester: 'Fall', subject: 'Physiology' },
      { facultyName: 'Dentistry', academicYear: '2024', semester: 'Winter', subject: 'Dentistry' },
    ]) {
      const response = await json('/api/v1/modules', 'POST', { ...item, title: 'Course', number: '101', priceCents: 0 });
      expect(response.status).toBe(201);
      const { data: module } = await response.json<{ data: { id: string } }>();
      created.push(module);
      const lecture = await json(`/api/v1/modules/${module.id}/lectures`, 'POST', { title: 'Lecture', subject: item.subject, lectureDate: new Date().toISOString() });
      expect(lecture.status).toBe(201);
      expect(await lecture.json()).toMatchObject({ data: { module: { facultyName: item.facultyName } } });
    }
    const get = async (path: string) => (await request(`/api/v1${path}`, { headers: auth(userId) })).json();
    expect(await get('/modules?facultyName=Medicine&pageSize=1')).toMatchObject({ data: [expect.objectContaining({ facultyName: 'Medicine' })], meta: { total: 2 } });
    expect(await get('/modules?facultyName=%20Medicine%20&academicYear=2026&semester=Spring&number=101'))
      .toMatchObject({ data: [{ id: created[0]!.id, facultyName: 'Medicine' }], meta: { total: 1 } });
    expect(await get('/modules?facultyName=Unknown')).toMatchObject({ data: [], meta: { total: 0 } });
    expect(await get('/academic-years?facultyName=Medicine')).toEqual({ data: ['2026', '2025'] });
    expect(await get('/semesters?facultyName=Medicine&academicYear=2026')).toEqual({ data: ['Spring'] });
    expect(await get('/subjects?facultyName=Medicine')).toEqual({ data: ['Anatomy', 'Physiology'] });
    expect(await get('/subjects?facultyName=Medicine&academicYear=2025&semester=Fall')).toEqual({ data: ['Physiology'] });
    expect(await get(`/subjects?facultyName=Dentistry&moduleId=${created[0]!.id}`)).toEqual({ data: [] });
    for (const path of ['/modules', '/academic-years', '/semesters', '/subjects']) {
      expect((await request(`/api/v1${path}?facultyName=%20`, { headers: auth(userId) })).status).toBe(422);
    }
  });

  it('lists distinct academic years, semesters, and subjects for catalogue filters', async () => {
    const subjects = () => request('/api/v1/subjects', { headers: auth(userId) });
    expect((await request('/api/v1/subjects')).status).toBe(401);
    expect(await (await subjects()).json()).toEqual({ data: [] });
    const now = Date.now();
    const otherModuleId = '88888888-8888-4888-8888-888888888888';
    const otherLectureId = '99999999-9999-4999-8999-999999999999';
    await env.DB.batch([
      env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(moduleId, 'Human Anatomy', '101', '2026', 'Spring', 0, now, now),
      env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(otherModuleId, 'Physiology', '201', '2025', 'Fall', 0, now, now),
      env.DB.prepare('INSERT INTO lectures (id, module_id, title, description, subject, lecture_date, video_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(lectureId, moduleId, 'Bones', '', 'Anatomy', now, 'https://video.example.test/bones', now, now),
      env.DB.prepare('INSERT INTO lectures (id, module_id, title, description, subject, lecture_date, video_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(otherLectureId, moduleId, 'Muscles', '', 'Anatomy', now, 'https://video.example.test/muscles', now, now),
      env.DB.prepare('INSERT INTO lectures (id, module_id, title, description, subject, lecture_date, video_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind('aaaaaaaa-1111-4111-8111-111111111111', otherModuleId, 'Heart', '', 'Physiology', now, 'https://video.example.test/heart', now, now),
    ]);

    expect((await request('/api/v1/academic-years')).status).toBe(401);
    expect(await (await subjects()).json()).toEqual({ data: ['Anatomy', 'Physiology'] });
    expect(await (await request('/api/v1/academic-years', { headers: auth(userId) })).json())
      .toEqual({ data: ['2026', '2025'] });
    expect(await (await request('/api/v1/semesters?academicYear=2026', { headers: auth(userId) })).json())
      .toEqual({ data: ['Spring'] });
    expect(await (await request(`/api/v1/subjects?moduleId=${moduleId}`, { headers: auth(userId) })).json())
      .toEqual({ data: ['Anatomy'] });
    expect(await (await request('/api/v1/subjects?academicYear=2025&semester=Fall', { headers: auth(userId) })).json())
      .toEqual({ data: ['Physiology'] });
  });

  it('paginates users with a total count and stable ordering for tied timestamps', async () => {
    await env.DB.prepare('UPDATE users SET created_at = ?').bind(1_000).run();
    await env.DB.prepare('UPDATE users SET created_at = ? WHERE id = ?').bind(2_000, userId).run();
    const list = async (query = '') => {
      const response = await request(`/api/v1/admin/users${query}`, { headers: auth(superAdminId) });
      expect(response.status).toBe(200);
      return response.json<{ data: { id: string }[]; meta: Record<string, number> }>();
    };

    const defaults = await list();
    expect(defaults.meta).toEqual({ page: 1, pageSize: 20, limit: 20, offset: 0, total: 4 });
    expect(defaults.data.map((user) => user.id)).toEqual([userId, superAdminId, adminId, secondUserId]);
    const first = await list('?page=1&pageSize=2');
    const second = await list('?page=2&pageSize=2');
    expect(first.data.map((user) => user.id)).toEqual([userId, superAdminId]);
    expect(second.data.map((user) => user.id)).toEqual([adminId, secondUserId]);
    expect(second.meta).toEqual({ page: 2, pageSize: 2, limit: 2, offset: 2, total: 4 });
    expect(await list('?page=3&pageSize=2')).toEqual({
      data: [], meta: { page: 3, pageSize: 2, limit: 2, offset: 4, total: 4 },
    });
    expect((await list('?pageSize=50')).data).toHaveLength(4);
  });

  it.each(['page=0', 'page=-1', 'page=1.5', 'page=abc', 'pageSize=0', 'pageSize=51', 'pageSize=1.5', 'pageSize=abc', 'role=INVALID', `search=${'a'.repeat(201)}`])(
    'rejects invalid user query parameters: %s', async (query) => {
      const response = await request(`/api/v1/admin/users?${query}`, { headers: auth(superAdminId) });
      expect(response.status).toBe(422);
      await response.body?.cancel();
    },
  );

  it('filters and searches users by name, email, and role with accurate pagination totals', async () => {
    const specialId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const now = Date.now() + 10_000;
    await env.DB.prepare('INSERT INTO users (id, external_subject, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(specialId, 'seed-special', 'sara_100%@example.test', 'Sara Ali', 'USER', now, now).run();

    const list = async (query = '') => {
      const response = await request(`/api/v1/admin/users${query}`, { headers: auth(adminId) });
      expect(response.status).toBe(200);
      return response.json<{ data: { id: string; role: string }[]; meta: Record<string, number> }>();
    };

    // Case-insensitive search by name
    const byName = await list('?search=sArA');
    expect(byName.data.map((u) => u.id)).toEqual([specialId]);
    expect(byName.meta.total).toBe(1);

    // Case-insensitive search by email
    const byEmail = await list('?search=OTHER@EXAMPLE');
    expect(byEmail.data.map((u) => u.id)).toEqual([secondUserId]);
    expect(byEmail.meta.total).toBe(1);

    // Escapes SQL LIKE wildcards (% and _)
    const byWildcard = await list(`?search=${encodeURIComponent('100%')}`);
    expect(byWildcard.data.map((u) => u.id)).toEqual([specialId]);
    const percentOnly = await list(`?search=${encodeURIComponent('%')}`);
    expect(percentOnly.data.map((u) => u.id)).toEqual([specialId]);
    const underscoreOnly = await list(`?search=${encodeURIComponent('_')}`);
    expect(underscoreOnly.data.map((u) => u.id)).toEqual([specialId]);

    // Blank / whitespace-only search behaves like no search filter
    const blank = await list('?search=%20%20%20');
    expect(blank.meta.total).toBe(5);

    // Filter by role
    const onlyUsers = await list('?role=USER');
    expect(onlyUsers.meta.total).toBe(3);
    expect(onlyUsers.data.every((u) => u.role === 'USER')).toBe(true);

    const onlyAdmins = await list('?role=ADMIN');
    expect(onlyAdmins.data.map((u) => u.id)).toEqual([adminId]);
    expect(onlyAdmins.meta.total).toBe(1);

    const onlySuperAdmins = await list('?role=SUPER_ADMIN');
    expect(onlySuperAdmins.data.map((u) => u.id)).toEqual([superAdminId]);
    expect(onlySuperAdmins.meta.total).toBe(1);

    // Combined search + role + pagination
    const combined = await list('?search=admin&role=ADMIN');
    expect(combined.data.map((u) => u.id)).toEqual([adminId]);
    expect(combined.meta.total).toBe(1);

    const pagedStudents = await list('?search=student&role=USER&page=1&pageSize=1');
    expect(pagedStudents.data).toHaveLength(1);
    expect(pagedStudents.meta).toEqual({ page: 1, pageSize: 1, limit: 1, offset: 0, total: 2 });
  });

  it('supports Arabic search with alef, taa marbuta, alef maqsura, tatweel, and diacritic normalization', async () => {
    const ahmedId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const fatimaId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const mostafaId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const now = Date.now() + 20_000;
    await env.DB.batch([
      env.DB.prepare('INSERT INTO users (id, external_subject, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(ahmedId, 'seed-ahmed', 'ahmed@example.test', 'أَحْمَد مُحَمَّد', 'USER', now, now),
      env.DB.prepare('INSERT INTO users (id, external_subject, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(fatimaId, 'seed-fatima', 'fatima@example.test', 'فاطمة علي', 'ADMIN', now + 1, now + 1),
      env.DB.prepare('INSERT INTO users (id, external_subject, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(mostafaId, 'seed-mostafa', 'mostafa@example.test', 'مصطفى إبراهيم', 'USER', now + 2, now + 2),
    ]);

    const search = async (term: string, extra = '') => {
      const response = await request(`/api/v1/admin/users?search=${encodeURIComponent(term)}${extra}`, { headers: auth(adminId) });
      expect(response.status).toBe(200);
      return response.json<{ data: { id: string }[]; meta: Record<string, number> }>();
    };

    // Alef normalization (أ / إ / آ / ا) + diacritics stripped
    expect((await search('احمد')).data.map((u) => u.id)).toEqual([ahmedId]);
    expect((await search('أحمد')).data.map((u) => u.id)).toEqual([ahmedId]);
    expect((await search('محمد')).data.map((u) => u.id)).toEqual([ahmedId]);
    expect((await search('محـمد')).data.map((u) => u.id)).toEqual([ahmedId]);
    expect((await search('ابراهيم')).data.map((u) => u.id)).toEqual([mostafaId]);

    // Taa marbuta (ة <-> ه)
    expect((await search('فاطمه')).data.map((u) => u.id)).toEqual([fatimaId]);
    expect((await search('فاطمة')).data.map((u) => u.id)).toEqual([fatimaId]);

    // Alef maqsura (ى <-> ي)
    expect((await search('مصطفي')).data.map((u) => u.id)).toEqual([mostafaId]);
    expect((await search('على')).data.map((u) => u.id)).toEqual([fatimaId]);

    // Combined with role filter
    expect((await search('فاطمه', '&role=USER')).data).toEqual([]);
    expect((await search('فاطمه', '&role=ADMIN')).data.map((u) => u.id)).toEqual([fatimaId]);

    // Multi-word / space-separated search: extra spaces, reversed order, skipping middle name, name + email
    const fullNameId = '99999999-9999-4999-8999-999999999999';
    await env.DB.prepare('INSERT INTO users (id, external_subject, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(fullNameId, 'seed-fullname', 'youssef.hassan@example.test', 'أحمد محمد علي', 'USER', now + 3, now + 3).run();

    expect((await search('احمد علي')).data.map((u) => u.id)).toEqual([fullNameId]);
    expect((await search('على   أحمد')).data.map((u) => u.id)).toEqual([fullNameId]);
    expect((await search('احمد   youssef.hassan')).data.map((u) => u.id)).toEqual([fullNameId]);
    expect((await search('احمد خالد')).data).toEqual([]);
    expect((await search('Student   Other')).data.map((u) => u.id)).toEqual([secondUserId]);
  });

  it('lets admins and super admins list users while rejecting students and unauthenticated callers', async () => {
    expect((await request('/api/v1/admin/users')).status).toBe(401);
    expect((await request('/api/v1/admin/users', { headers: auth(userId) })).status).toBe(403);
    for (const actor of [adminId, superAdminId]) {
      const response = await request('/api/v1/admin/users?page=1&pageSize=2', { headers: auth(actor) });
      expect(response.status).toBe(200);
      const body = await response.json<{ data: { id: string }[]; meta: Record<string, number> }>();
      expect(body.data).toHaveLength(2);
      expect(body.meta).toEqual({ page: 1, pageSize: 2, limit: 2, offset: 0, total: 4 });
    }
  });

  it('lets only a super admin manage operational admin roles', async () => {
    expect((await json(`/api/v1/admin/users/${userId}/role`, 'PATCH', { role: 'ADMIN' }, adminId)).status).toBe(403);

    const listed = await request('/api/v1/admin/users', { headers: auth(superAdminId) });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({ data: expect.arrayContaining([
      expect.objectContaining({ id: userId, role: 'USER' }),
    ]) });

    const promoted = await json(`/api/v1/admin/users/${userId}/role`, 'PATCH', { role: 'ADMIN' }, superAdminId);
    expect(promoted.status).toBe(200);
    expect(await promoted.json()).toMatchObject({ data: { id: userId, role: 'ADMIN' } });
    expect((await env.DB.prepare('SELECT role FROM users WHERE id = ?').bind(userId).first<{ role: string }>())?.role).toBe('ADMIN');

    expect((await json(`/api/v1/admin/users/${secondUserId}/role`, 'PATCH', { role: 'SUPER_ADMIN' }, superAdminId)).status).toBe(422);
    expect((await json(`/api/v1/admin/users/${superAdminId}/role`, 'PATCH', { role: 'USER' }, superAdminId)).status).toBe(409);

    const module = { facultyName: 'Medicine', title: 'Super-admin course', number: '901', academicYear: '2026', semester: 'Fall', priceCents: 0 };
    expect((await json('/api/v1/modules', 'POST', module, superAdminId)).status).toBe(201);
  });

  it.each([{}, { videoUrl: null }])('allows creating a lecture without a video: %j', async (video) => {
    await json('/api/v1/modules', 'POST', { facultyName: 'Medicine', title: 'Optional videos', number: '1', academicYear: '2026', semester: 'Fall', priceCents: 0 });
    const module = await env.DB.prepare('SELECT id FROM modules LIMIT 1').first<{ id: string }>();
    const created = await json(`/api/v1/modules/${module!.id}/lectures`, 'POST', {
      title: 'No video', description: 'Keep this description', subject: 'Subject', lectureDate: new Date().toISOString(), ...video,
    });
    expect(created.status).toBe(201);
    const { data: lecture } = await created.json() as { data: { id: string; videoUrl: string | null } };
    expect(lecture.videoUrl).toBeNull();
    const path = `/api/v1/lectures/${lecture.id}`;
    expect(await (await request(path, { headers: auth(userId) })).json()).toMatchObject({ data: { videoUrl: null, videoLocked: false } });
    expect(await (await request(`${path}/video`, { headers: auth(userId) })).json()).toEqual({ data: { videoUrl: null } });

    const url = 'https://example.test/video';
    expect(await (await json(path, 'PATCH', { videoUrl: url })).json()).toMatchObject({ data: { videoUrl: url } });
    expect(await (await json(path, 'PATCH', { title: 'Renamed' })).json()).toMatchObject({ data: { title: 'Renamed', description: 'Keep this description', videoUrl: url } });
    expect(await (await json(path, 'PATCH', { videoUrl: null })).json()).toMatchObject({ data: { videoUrl: null } });
    expect(await env.DB.prepare('SELECT video_url FROM lectures WHERE id = ?').bind(lecture.id).first()).toEqual({ video_url: null });
    expect((await json(path, 'PATCH', {})).status).toBe(422);
    for (const videoUrl of ['', 'invalid', 'https://example.test/' + 'a'.repeat(2000)]) {
      expect((await json(path, 'PATCH', { videoUrl })).status).toBe(422);
      expect((await json(`/api/v1/modules/${module!.id}/lectures`, 'POST', { title: 'Invalid', subject: 'Subject', lectureDate: new Date().toISOString(), videoUrl })).status).toBe(422);
    }
  });

  it('enforces the module-to-lecture relationship and cascade deletion', async () => {
    const now = Date.now();
    await env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(moduleId, 'Anatomy', '1', '2026', 'Spring', 100, now, now).run();
    const lecture = await json(`/api/v1/modules/${moduleId}/lectures`, 'POST', {
      title: 'Bones', description: '', subject: 'Anatomy', lectureDate: new Date(now).toISOString(), videoUrl: 'https://youtube.com/watch?v=test',
    });
    expect(lecture.status).toBe(201);
    expect((await request(`/api/v1/modules/${moduleId}/lectures`, { headers: auth(userId) })).status).toBe(200);
    await request(`/api/v1/modules/${moduleId}`, { method: 'DELETE', headers: auth(adminId) });
    expect((await env.DB.prepare('SELECT count(*) AS count FROM lectures WHERE module_id = ?').bind(moduleId).first<{ count: number }>())?.count).toBe(0);
  });

  it('removes R2 material and flashcard assets when a lecture is deleted', async () => {
    const now = Date.now();
    const materialKey = `lecture-materials/${lectureId}/material.pdf`;
    const imageKey = `flashcards/${lectureId}/card.png`;
    const cardId = '55555555-5555-4555-8555-555555555555';
    await env.DB.batch([
      env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(moduleId, 'Assets', '11', '2026', 'Fall', 0, now, now),
      env.DB.prepare('INSERT INTO lectures (id, module_id, title, description, subject, lecture_date, video_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(lectureId, moduleId, 'Cleanup', '', 'Assets', now, 'https://video.example.test/cleanup', now, now),
      env.DB.prepare('INSERT INTO lecture_materials (id, lecture_id, object_key, original_filename, content_type, size_bytes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind('66666666-6666-4666-8666-666666666666', lectureId, materialKey, 'material.pdf', 'application/pdf', 1, now, now),
      env.DB.prepare('INSERT INTO flashcards (id, lecture_id, front_text, back_text, front_image_key, ordering, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(cardId, lectureId, 'Q', 'A', imageKey, 0, now, now),
    ]);
    await Promise.all([env.STORAGE.put(materialKey, 'm'), env.STORAGE.put(imageKey, 'i')]);

    expect((await request(`/api/v1/lectures/${lectureId}`, { method: 'DELETE', headers: auth(adminId) })).status).toBe(204);
    expect(await env.STORAGE.head(materialKey)).toBeNull();
    expect(await env.STORAGE.head(imageKey)).toBeNull();
  });

  it('does not disclose locked video URLs in either lecture list', async () => {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(moduleId, 'Protected course', '2', '2026', 'Fall', 100, now, now),
      env.DB.prepare('INSERT INTO lectures (id, module_id, title, description, subject, lecture_date, video_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(lectureId, moduleId, 'Protected lecture', '', 'Subject', now, 'https://video.example.test/private', now, now),
    ]);

    const byModule = await request(`/api/v1/modules/${moduleId}/lectures`, { headers: auth(userId) });
    expect(await byModule.json()).toMatchObject({ data: [{
      id: lectureId, videoUrl: null, videoLocked: true,
      module: {
        id: moduleId, title: 'Protected course', number: '2', academicYear: '2026', semester: 'Fall', priceCents: 100,
        createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
      },
    }] });

    const acrossModules = await request('/api/v1/lectures', { headers: auth(userId) });
    expect(await acrossModules.json()).toMatchObject({ data: [{ id: lectureId, videoUrl: null, videoLocked: true }] });

    await env.DB.prepare('INSERT INTO module_access (user_id, module_id, granted_at) VALUES (?, ?, ?)').bind(userId, moduleId, now).run();
    const unlocked = await request('/api/v1/lectures', { headers: auth(userId) });
    expect(await unlocked.json()).toMatchObject({ data: [{ id: lectureId, videoUrl: 'https://video.example.test/private', videoLocked: false }] });
  });

  it('makes zero-priced module videos available without a booking', async () => {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(moduleId, 'Free course', '3', '2026', 'Fall', 0, now, now),
      env.DB.prepare('INSERT INTO lectures (id, module_id, title, description, subject, lecture_date, video_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(lectureId, moduleId, 'Free lecture', '', 'Subject', now, 'https://video.example.test/free', now, now),
    ]);

    const byModule = await request(`/api/v1/modules/${moduleId}/lectures`, { headers: auth(userId) });
    expect(await byModule.json()).toMatchObject({ data: [{ id: lectureId, videoUrl: 'https://video.example.test/free', videoLocked: false }] });

    const acrossModules = await request('/api/v1/lectures', { headers: auth(userId) });
    expect(await acrossModules.json()).toMatchObject({ data: [{ id: lectureId, videoUrl: 'https://video.example.test/free', videoLocked: false }] });

    const detail = await request(`/api/v1/lectures/${lectureId}`, { headers: auth(userId) });
    expect(await detail.json()).toMatchObject({ data: { id: lectureId, videoUrl: 'https://video.example.test/free', videoLocked: false } });

    expect((await request(`/api/v1/lectures/${lectureId}/video`, { headers: auth(userId) })).status).toBe(200);
  });

  it.each([
    { name: 'student without access', actor: userId, price: 100, booking: null, granted: false, status: 'default' },
    { name: 'student with rejected payment', actor: userId, price: 100, booking: 'REJECTED', granted: false, status: 'default' },
    { name: 'student awaiting approval', actor: userId, price: 100, booking: 'PENDING', granted: false, status: 'pending' },
    { name: 'student with granted access', actor: userId, price: 100, booking: 'ACCEPTED', granted: true, status: 'approved' },
    { name: 'student with access and pending booking', actor: userId, price: 100, booking: 'PENDING', granted: true, status: 'approved' },
    { name: 'student with a free module', actor: userId, price: 0, booking: null, granted: false, status: 'approved' },
    { name: 'admin', actor: adminId, price: 100, booking: 'PENDING', granted: false, status: 'full_access' },
    { name: 'super admin', actor: superAdminId, price: 100, booking: null, granted: false, status: 'full_access' },
  ])('returns module access_status for $name in every read response', async ({ actor, price, booking, granted, status }) => {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(moduleId, 'Access status course', '8', '2026', 'Fall', price, now, now),
      env.DB.prepare('INSERT INTO lectures (id, module_id, title, description, subject, lecture_date, video_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(lectureId, moduleId, 'Access status lecture', '', 'Subject', now, 'https://video.example.test/status', now, now),
    ]);
    if (booking) {
      await env.DB.prepare('INSERT INTO booking_requests (id, user_id, module_id, receipt_key, receipt_filename, receipt_content_type, receipt_size_bytes, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(crypto.randomUUID(), actor, moduleId, `payment-receipts/${actor}/status.pdf`, 'status.pdf', 'application/pdf', 1, booking, now, now).run();
    }
    if (granted) {
      await env.DB.prepare('INSERT INTO module_access (user_id, module_id, granted_at) VALUES (?, ?, ?)').bind(actor, moduleId, now).run();
    }
    const module = { id: moduleId, access_status: status };
    const canWatch = status === 'approved' || status === 'full_access';
    const lecture = { id: lectureId, module, videoLocked: !canWatch, videoUrl: canWatch ? 'https://video.example.test/status' : null };
    for (const [path, expected] of [
      ['/api/v1/modules', { data: [module] }],
      [`/api/v1/modules/${moduleId}`, { data: module }],
      [`/api/v1/modules/${moduleId}/lectures`, { data: [lecture] }],
      ['/api/v1/lectures', { data: [lecture] }],
      [`/api/v1/lectures/${lectureId}`, { data: lecture }],
    ] as const) {
      const response = await request(path, { headers: auth(actor) });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject(expected);
    }
    expect((await request(`/api/v1/lectures/${lectureId}/video`, { headers: auth(actor) })).status).toBe(canWatch ? 200 : 403);
    if (price > 0) {
      const otherStudent = await request(`/api/v1/modules/${moduleId}`, { headers: auth(secondUserId) });
      expect(await otherStudent.json()).toMatchObject({ data: { access_status: 'default' } });
    }
  });

  it('returns independent module statuses in a mixed catalogue', async () => {
    const now = Date.now();
    const cases = [
      { id: crypto.randomUUID(), price: 0, status: 'approved' },
      { id: crypto.randomUUID(), price: 100, status: 'default' },
      { id: crypto.randomUUID(), price: 100, status: 'pending' },
      { id: crypto.randomUUID(), price: 100, status: 'approved' },
    ];
    await env.DB.batch(cases.map((item, index) => env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(item.id, 'Mixed catalogue', String(index), '2026', 'Fall', item.price, now, now)));
    await env.DB.prepare('INSERT INTO booking_requests (id, user_id, module_id, receipt_key, receipt_filename, receipt_content_type, receipt_size_bytes, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), userId, cases[2]!.id, `payment-receipts/${userId}/mixed.pdf`, 'mixed.pdf', 'application/pdf', 1, 'PENDING', now, now).run();
    await env.DB.prepare('INSERT INTO module_access (user_id, module_id, granted_at) VALUES (?, ?, ?)').bind(userId, cases[3]!.id, now).run();
    const response = await request('/api/v1/modules', { headers: auth(userId) });
    const body = await response.json() as { data: Array<{ id: string; access_status: string }> };
    expect(body.data).toHaveLength(4);
    for (const item of cases) {
      expect(body.data.find((module) => module.id === item.id)?.access_status).toBe(item.status);
    }
  });

  it('includes full_access when admins create or update modules', async () => {
    const created = await json('/api/v1/modules', 'POST', {
      facultyName: 'Medicine', title: 'Admin module', number: '9', academicYear: '2026', semester: 'Fall', priceCents: 100,
    });
    expect(created.status).toBe(201);
    const body = await created.json() as { data: { id: string; access_status: string } };
    expect(body.data.access_status).toBe('full_access');
    const updated = await json(`/api/v1/modules/${body.data.id}`, 'PATCH', { title: 'Updated module' }, superAdminId);
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ data: { title: 'Updated module', access_status: 'full_access' } });
  });

  it.each([adminId, superAdminId])('includes user and module objects in the admin booking queue for %s', async (actor) => {
    const now = Date.now();
    const otherModuleId = crypto.randomUUID();
    const bookingIds = [crypto.randomUUID(), crypto.randomUUID()];
    await env.DB.batch([
      env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(moduleId, 'Physiology', '2', '2026', 'Fall', 100, now, now),
      env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(otherModuleId, 'Anatomy', '3', '2026', 'Fall', 200, now, now),
      ...[userId, secondUserId].map((owner, index) => env.DB.prepare('INSERT INTO booking_requests (id, user_id, module_id, receipt_key, receipt_filename, receipt_content_type, receipt_size_bytes, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(bookingIds[index], owner, index === 0 ? moduleId : otherModuleId, `payment-receipts/${owner}/queue.pdf`, 'queue.pdf', 'application/pdf', 1, 'PENDING', now + index, now + index)),
    ]);
    const list = async () => {
      const response = await request('/api/v1/admin/bookings?status=PENDING', { headers: auth(actor) });
      expect(response.status).toBe(200);
      return await response.json() as { data: Array<{ id: string; user: unknown; module: unknown; receiptDownloadUrl: string }> };
    };
    const result = await list();
    expect(result.data.map((row) => row.id)).toEqual([bookingIds[1], bookingIds[0]]);
    for (const row of result.data) {
      expect(row).toHaveProperty('userId', (row.user as { id: string }).id);
      expect(row).toHaveProperty('moduleId', (row.module as { id: string }).id);
    }
    expect(result.data[1]!.user).toEqual({ id: userId, name: 'Student', email: 'student@example.test', role: 'USER' });
    expect(result.data[0]!.user).toEqual({ id: secondUserId, name: 'Other Student', email: 'other@example.test', role: 'USER' });
    expect(result.data[1]!.module).toEqual({
      id: moduleId, facultyName: '', title: 'Physiology', number: '2', academicYear: '2026', semester: 'Fall', priceCents: 100,
      createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), access_status: 'full_access',
    });
    expect(result.data[0]!.module).toMatchObject({ id: otherModuleId, title: 'Anatomy', priceCents: 200 });
    await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(secondUserId).run();
    const retained = await list();
    expect(retained.data).toHaveLength(2);
    expect(retained.data[0]).toMatchObject({ id: bookingIds[1], userId: null, user: { id: null, name: 'Deleted user', email: null, role: null }, payerName: 'Other Student', payerEmail: 'other@example.test', moduleId: otherModuleId, module: { id: otherModuleId } });
    expect(retained.data[0]!.receiptDownloadUrl).toContain('X-Amz-Signature=');
    expect(retained.data[0]).not.toHaveProperty('receiptKey');
    const studentList = await request('/api/v1/bookings', { headers: auth(userId) });
    const studentBody = await studentList.json() as { data: unknown[] };
    expect(studentBody.data[0]).toHaveProperty('user.id', userId);
    expect(studentBody.data[0]).toHaveProperty('userId', userId);
    expect(studentBody.data[0]).toHaveProperty('module.id', moduleId);
    expect(studentBody.data[0]).toHaveProperty('moduleId', moduleId);
  });

  it('preserves IDs alongside nested references across lecture, booking, and flashcard-state responses', async () => {
    const now = Date.now();
    await env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(moduleId, 'Nested references', '10', '2026', 'Fall', 100, now, now).run();
    const read = async (response: Response, status = 200) => {
      expect(response.status).toBe(status);
      const body = await response.json() as { data: Record<string, unknown> | Array<Record<string, unknown>> };
      for (const item of Array.isArray(body.data) ? body.data : [body.data]) {
        if ('module' in item) expect(item.moduleId).toBe((item.module as { id: string }).id);
        if ('user' in item) expect(item.userId).toBe((item.user as { id: string } | null)?.id ?? null);
      }
      return body.data;
    };
    const created = await read(await json(`/api/v1/modules/${moduleId}/lectures`, 'POST', {
      title: 'Lecture', subject: 'Anatomy', lectureDate: new Date(now).toISOString(), videoUrl: 'https://example.test/video',
    }), 201) as Record<string, unknown>;
    expect(created).toMatchObject({ module: { id: moduleId, title: 'Nested references', access_status: 'full_access' } });
    const id = created.id as string;
    const updated = await read(await json(`/api/v1/lectures/${id}`, 'PATCH', { title: 'Updated lecture' }));
    expect(updated).toMatchObject({ title: 'Updated lecture', module: { id: moduleId } });
    for (const path of ['/lectures', `/lectures/${id}`, `/modules/${moduleId}/lectures`]) {
      const data = await read(await request(`/api/v1${path}`, { headers: auth(userId) }));
      const lecture = Array.isArray(data) ? data[0] : data;
      expect(lecture).toMatchObject({ videoUrl: null, module: { id: moduleId, access_status: 'default' } });
    }
    const key = `payment-receipts/${userId}/nested.pdf`;
    await env.STORAGE.put(key, 'receipt', { httpMetadata: { contentType: 'application/pdf' } });
    const booking = await read(await json('/api/v1/bookings', 'POST', { moduleId, receiptKey: key }, userId), 201) as Record<string, unknown>;
    expect(booking).toMatchObject({ payerName: 'Student', payerEmail: 'student@example.test', user: { id: userId, name: 'Student' }, module: { id: moduleId, access_status: 'pending' } });
    const decided = await read(await json(`/api/v1/admin/bookings/${booking.id}`, 'PATCH', { status: 'ACCEPTED' }));
    expect(decided).toMatchObject({ user: { id: userId }, module: { id: moduleId, access_status: 'full_access' } });
    const history = await read(await request('/api/v1/bookings', { headers: auth(userId) }));
    expect(history).toMatchObject([{ user: { id: userId }, module: { id: moduleId, access_status: 'approved' } }]);
    const cardResponse = await json(`/api/v1/lectures/${id}/flashcards`, 'POST', { frontText: 'Front', backText: 'Back' });
    const card = await cardResponse.json() as { data: { id: string } };
    const state = await read(await json(`/api/v1/flashcards/${card.data.id}/state`, 'PUT', { knowledge: 'KNOWN' }, userId));
    expect(state).toMatchObject({ user: { id: userId, name: 'Student' }, knowledge: 'KNOWN' });
  });

  it('tracks denormalized flashcard and MCQ counts on lecture responses', async () => {
    const now = Date.now();
    await env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(moduleId, 'Counts module', '11', '2026', 'Fall', 0, now, now).run();
    const createdRes = await json(`/api/v1/modules/${moduleId}/lectures`, 'POST', {
      title: 'Counts lecture', subject: 'Physiology', lectureDate: new Date(now).toISOString(),
    });
    expect(createdRes.status).toBe(201);
    const created = await createdRes.json() as { data: { id: string; flashcardsCount: number; mcqsCount: number } };
    expect(created.data).toMatchObject({ flashcardsCount: 0, mcqsCount: 0 });
    const id = created.data.id;

    const expectCounts = async (flashcardsCount: number, mcqsCount: number) => {
      for (const path of [`/modules/${moduleId}/lectures`, `/lectures/${id}`, '/lectures']) {
        const res = await request(`/api/v1${path}`, { headers: auth(userId) });
        expect(res.status).toBe(200);
        const body = await res.json() as { data: Record<string, unknown> | Array<Record<string, unknown>> };
        const lecture = Array.isArray(body.data) ? body.data[0] : body.data;
        expect(lecture).toMatchObject({ id, flashcardsCount, mcqsCount });
      }
    };

    await expectCounts(0, 0);

    const card1Res = await json(`/api/v1/lectures/${id}/flashcards`, 'POST', { frontText: 'F1', backText: 'B1' });
    expect(card1Res.status).toBe(201);
    const card1 = await card1Res.json() as { data: { id: string } };
    expect((await json(`/api/v1/lectures/${id}/flashcards`, 'POST', { frontText: 'F2', backText: 'B2' })).status).toBe(201);
    const mcq1Res = await json(`/api/v1/lectures/${id}/mcqs`, 'POST', {
      questionText: 'Q1?', ordering: 0, choices: [
        { text: 'A', isCorrect: true }, { text: 'B', isCorrect: false },
        { text: 'C', isCorrect: false }, { text: 'D', isCorrect: false },
      ],
    });
    expect(mcq1Res.status).toBe(201);
    const mcq1 = await mcq1Res.json() as { data: { id: string } };

    await expectCounts(2, 1);

    const patched = await json(`/api/v1/lectures/${id}`, 'PATCH', { title: 'Counts lecture updated' });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ data: { id, flashcardsCount: 2, mcqsCount: 1 } });

    // Hiding a card for a student does not alter the lecture's total flashcard count.
    expect((await json(`/api/v1/flashcards/${card1.data.id}/state`, 'PUT', { hidden: true }, userId)).status).toBe(200);
    await expectCounts(2, 1);

    expect((await request(`/api/v1/flashcards/${card1.data.id}`, { method: 'DELETE', headers: auth(adminId) })).status).toBe(204);
    expect((await request(`/api/v1/mcqs/${mcq1.data.id}`, { method: 'DELETE', headers: auth(adminId) })).status).toBe(204);
    await expectCounts(1, 0);
  });

  it('filters both booking lists by status and creation date before admin pagination', async () => {
    const rows = [
      { id: crypto.randomUUID(), user: userId, status: 'REJECTED', date: '2026-09-30T23:59:59.999Z' },
      { id: crypto.randomUUID(), user: userId, status: 'ACCEPTED', date: '2026-10-01T00:00:00.000Z' },
      { id: crypto.randomUUID(), user: userId, status: 'REJECTED', date: '2026-10-01T12:00:00.000Z' },
      { id: crypto.randomUUID(), user: userId, status: 'REJECTED', date: '2026-10-01T23:59:59.999Z' },
      { id: crypto.randomUUID(), user: secondUserId, status: 'PENDING', date: '2026-10-01T18:00:00.000Z' },
      { id: crypto.randomUUID(), user: userId, status: 'REJECTED', date: '2026-10-02T00:00:00.000Z' },
    ];
    await env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(moduleId, 'Booking filters', '2', '2026', 'Fall', 100, Date.now(), Date.now()).run();
    await env.DB.batch(rows.map((row) => env.DB.prepare('INSERT INTO booking_requests (id, user_id, module_id, receipt_key, receipt_filename, receipt_content_type, receipt_size_bytes, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(row.id, row.user, moduleId, `payment-receipts/${row.user}/${row.id}.pdf`, 'receipt.pdf', 'application/pdf', 1, row.status, Date.parse(row.date), Date.parse(row.date))));
    const list = async (path: string, query = '', actor = userId) => {
      const response = await request(`/api/v1/${path}${query ? `?${query}` : ''}`, { headers: auth(actor) });
      expect(response.status).toBe(200);
      return await response.json() as { data: Array<{ id: string; receiptDownloadUrl?: string; receiptKey?: string }>; meta?: unknown };
    };
    const day = 'from=2026-10-01&to=2026-10-01';
    expect((await list('bookings')).data.map((row) => row.id)).toEqual([rows[5]!.id, rows[3]!.id, rows[2]!.id, rows[1]!.id, rows[0]!.id]);
    expect((await list('bookings', day)).data.map((row) => row.id)).toEqual([rows[3]!.id, rows[2]!.id, rows[1]!.id]);
    expect((await list('bookings', `${day}&status=REJECTED`)).data.map((row) => row.id)).toEqual([rows[3]!.id, rows[2]!.id]);
    expect((await list('bookings', 'status=ACCEPTED')).data.map((row) => row.id)).toEqual([rows[1]!.id]);
    expect((await list('bookings', 'status=PENDING')).data).toEqual([]);
    expect((await list('bookings', 'from=2026-10-02')).data.map((row) => row.id)).toEqual([rows[5]!.id]);
    expect((await list('bookings', 'to=2026-09-30')).data.map((row) => row.id)).toEqual([rows[0]!.id]);
    const instant = new URLSearchParams({ from: '2026-10-01T15:00:00+03:00', to: '2026-10-01T12:00:00Z' });
    expect((await list('bookings', instant.toString())).data.map((row) => row.id)).toEqual([rows[2]!.id]);
    const admin = await list('admin/bookings', `${day}&status=REJECTED&page=2&pageSize=1`, adminId);
    expect(admin.data.map((row) => row.id)).toEqual([rows[2]!.id]);
    expect(admin.meta).toEqual({ page: 2, pageSize: 1, limit: 1, offset: 1 });
    expect(admin.data[0]!.receiptDownloadUrl).toContain('X-Amz-Signature=');
    expect(admin.data[0]).not.toHaveProperty('receiptKey');
    expect((await list('admin/bookings', `${day}&status=PENDING`, adminId)).data.map((row) => row.id)).toEqual([rows[4]!.id]);
    expect((await list('admin/bookings', day, adminId)).data).toHaveLength(4);
    expect((await list('admin/bookings', '', adminId)).data).toHaveLength(6);
    expect((await request(`/api/v1/admin/bookings?${day}`, { headers: auth(userId) })).status).toBe(403);
  });

  it.each([
    'status=INVALID', 'from=bad-date', 'to=2026-02-30', 'from=',
    'from=2026-10-02&to=2026-10-01',
    'from=2026-10-01T13:00:00Z&to=2026-10-01T12:00:00Z',
    'from=2026-10-01T12:00:00',
  ])('rejects invalid booking filters: %s', async (query) => {
    for (const path of ['bookings', 'admin/bookings']) {
      const response = await request(`/api/v1/${path}?${query}`, { headers: auth(adminId) });
      expect(response.status).toBe(422);
    }
  });

  it('creates a booking and grants video access only when accepted', async () => {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(moduleId, 'Physiology', '2', '2026', 'Fall', 100, now, now),
      env.DB.prepare('INSERT INTO lectures (id, module_id, title, description, subject, lecture_date, video_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(lectureId, moduleId, 'Heart', '', 'Physiology', now, 'https://youtube.com/watch?v=heart', now, now),
    ]);
    const key = `payment-receipts/${userId}/receipt.pdf`;
    await env.STORAGE.put(key, 'receipt', { httpMetadata: { contentType: 'application/pdf' } });
    const created = await json('/api/v1/bookings', 'POST', { moduleId, receiptKey: key }, userId);
    expect(created.status).toBe(201);
    const bookingId = (await created.json() as { data: { id: string } }).data.id;
    expect(await (await request(`/api/v1/modules/${moduleId}`, { headers: auth(userId) })).json())
      .toMatchObject({ data: { access_status: 'pending' } });
    expect((await request(`/api/v1/lectures/${lectureId}/video`, { headers: auth(userId) })).status).toBe(403);
    expect((await request(`/api/v1/admin/bookings/${bookingId}/receipt`, { headers: auth(userId) })).status).toBe(403);
    const receipt = await request(`/api/v1/admin/bookings/${bookingId}/receipt`, { headers: auth(adminId), redirect: 'manual' });
    expect(receipt.status).toBe(302);
    const receiptUrl = new URL(receipt.headers.get('Location') ?? '');
    expect(receiptUrl.origin).toBe('https://medly-storage.test-account.r2.cloudflarestorage.com');
    expect(receiptUrl.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(receiptUrl.searchParams.get('X-Amz-Signature')).toBeTruthy();
    expect((await json(`/api/v1/admin/bookings/${bookingId}`, 'PATCH', { status: 'ACCEPTED' })).status).toBe(200);
    expect(await (await request(`/api/v1/modules/${moduleId}`, { headers: auth(userId) })).json())
      .toMatchObject({ data: { access_status: 'approved' } });
    expect((await request(`/api/v1/lectures/${lectureId}/video`, { headers: auth(userId) })).status).toBe(200);
    expect((await json(`/api/v1/admin/bookings/${bookingId}`, 'PATCH', { status: 'REJECTED' })).status).toBe(409);
  });

  it('does not grant access when a conditional booking decision loses the race', async () => {
    const now = Date.now();
    const bookingId = '66666666-6666-4666-8666-666666666666';
    await env.DB.batch([
      env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(moduleId, 'Race course', '22', '2026', 'Fall', 100, now, now),
      env.DB.prepare('INSERT INTO booking_requests (id, user_id, module_id, receipt_key, receipt_filename, receipt_content_type, receipt_size_bytes, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(bookingId, userId, moduleId, `payment-receipts/${userId}/race.pdf`, 'race.pdf', 'application/pdf', 1, 'REJECTED', now, now),
    ]);
    expect((await json(`/api/v1/admin/bookings/${bookingId}`, 'PATCH', { status: 'ACCEPTED' })).status).toBe(409);
    expect(await env.DB.prepare('SELECT * FROM module_access WHERE user_id = ? AND module_id = ?').bind(userId, moduleId).first()).toBeNull();
  });

  it('uses only presigned upload endpoints and validates upload metadata before signing', async () => {
    expect((await request('/api/v1/bookings/receipt', {
      method: 'POST', headers: { ...auth(userId), 'Content-Type': 'application/pdf' }, body: 'receipt',
    })).status).toBe(404);
    expect((await json('/api/v1/uploads', 'POST', {
      purpose: 'payment-receipt', filename: 'receipt.pdf', contentType: 'application/pdf', sizeBytes: 100 * 1024 * 1024 + 1,
    }, userId)).status).toBe(422);
    expect((await json('/api/v1/uploads', 'POST', {
      purpose: 'payment-receipt', filename: 'receipt.gif', contentType: 'image/gif', sizeBytes: 1,
    }, userId)).status).toBe(400);
  });

  it('verifies a direct R2 upload before a separate material attachment', async () => {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(moduleId, 'Direct files', '23', '2026', 'Fall', 0, now, now),
      env.DB.prepare('INSERT INTO lectures (id, module_id, title, description, subject, lecture_date, video_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(lectureId, moduleId, 'Direct upload', '', 'Files', now, 'https://video.example.test/files', now, now),
    ]);
    const details = { filename: 'notes.pdf', contentType: 'application/pdf', sizeBytes: 5 };
    const initiated = await json('/api/v1/uploads', 'POST', { purpose: 'lecture-material', lectureId, ...details });
    expect(initiated.status).toBe(201);
    const plan = (await initiated.json() as { data: { objectKey: string; uploadUrl: string; requiredHeaders: { 'Content-Type': string } } }).data;
    expect(plan.objectKey).toMatch(new RegExp(`^lecture-materials/${lectureId}/`));
    expect(plan.uploadUrl).toContain('X-Amz-Expires=600');
    expect(plan.requiredHeaders).toEqual({ 'Content-Type': 'application/pdf' });

    await env.STORAGE.put(plan.objectKey, 'notes', { httpMetadata: { contentType: 'application/pdf' } });
    const completed = await json('/api/v1/uploads/complete', 'POST', { purpose: 'lecture-material', lectureId, objectKey: plan.objectKey, ...details });
    expect(completed.status).toBe(201);
    expect(await completed.json()).toMatchObject({ data: { objectKey: plan.objectKey, filename: 'notes.pdf', sizeBytes: 5 } });
    expect((await request(`/api/v1/lectures/${lectureId}/materials`, { headers: auth(adminId) }).then((response) => response.json()) as { data: unknown[] }).data).toHaveLength(0);

    const attached = await json(`/api/v1/lectures/${lectureId}/materials`, 'POST', { uploadKey: plan.objectKey });
    expect(attached.status).toBe(201);
    const attachedMaterial = await attached.json() as { data: { id: string; lectureId: string; originalFilename: string; sizeBytes: number; downloadUrl: string } };
    expect(attachedMaterial).toMatchObject({ data: { lectureId, originalFilename: 'notes.pdf', sizeBytes: 5 } });
    expect(new URL(attachedMaterial.data.downloadUrl).searchParams.get('X-Amz-Expires')).toBe('300');
    const materialDownload = await request(`/api/v1/lectures/${lectureId}/materials/${attachedMaterial.data.id}/download`, { headers: auth(userId), redirect: 'manual' });
    expect(materialDownload.status).toBe(302);
    expect(new URL(materialDownload.headers.get('Location') ?? '').searchParams.get('X-Amz-Expires')).toBe('300');
    expect(new URL(materialDownload.headers.get('Location') ?? '').searchParams.get('X-Amz-Signature')).toBeTruthy();
    expect((await json(`/api/v1/lectures/${lectureId}/materials`, 'POST', { uploadKey: plan.objectKey })).status).toBe(409);

    const imageDetails = { filename: 'card.png', contentType: 'image/png', sizeBytes: 3 };
    const imagePlanResponse = await json('/api/v1/uploads', 'POST', { purpose: 'flashcard-image', lectureId, ...imageDetails });
    const imagePlan = (await imagePlanResponse.json() as { data: { objectKey: string } }).data;
    await env.STORAGE.put(imagePlan.objectKey, 'png', { httpMetadata: { contentType: 'image/png' } });
    expect((await json('/api/v1/uploads/complete', 'POST', { purpose: 'flashcard-image', lectureId, objectKey: imagePlan.objectKey, ...imageDetails })).status).toBe(201);
    expect((await json(`/api/v1/lectures/${lectureId}/flashcards`, 'POST', { frontImageKey: imagePlan.objectKey, backText: 'Answer' })).status).toBe(400);
    expect((await json(`/api/v1/lectures/${lectureId}/flashcard-images`, 'POST', { uploadKey: imagePlan.objectKey })).status).toBe(201);
    expect((await json(`/api/v1/lectures/${lectureId}/flashcards`, 'POST', { frontImageKey: imagePlan.objectKey, backText: 'Answer' })).status).toBe(201);
    expect((await json(`/api/v1/lectures/${lectureId}/flashcard-images`, 'POST', { uploadKey: imagePlan.objectKey })).status).toBe(409);

    const missingDetails = { filename: 'missing.pdf', contentType: 'application/pdf', sizeBytes: 1 };
    const missingPlan = await json('/api/v1/uploads', 'POST', { purpose: 'payment-receipt', ...missingDetails }, userId);
    const { objectKey: missingKey } = (await missingPlan.json() as { data: { objectKey: string } }).data;
    const wrongSize = await json('/api/v1/uploads/complete', 'POST', {
      purpose: 'payment-receipt', objectKey: missingKey, ...missingDetails,
    }, userId);
    expect(wrongSize.status).toBe(400);
  });

  it('isolates flashcard progress and hiding never deletes the global card', async () => {
    const now = Date.now();
    const cardId = '55555555-5555-4555-8555-555555555555';
    await env.DB.batch([
      env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(moduleId, 'Neuro', '3', '2026', 'Fall', 0, now, now),
      env.DB.prepare('INSERT INTO lectures (id, module_id, title, description, subject, lecture_date, video_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(lectureId, moduleId, 'Brain', '', 'Neuro', now, 'https://youtube.com/watch?v=brain', now, now),
      env.DB.prepare('INSERT INTO flashcards (id, lecture_id, front_text, back_text, ordering, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(cardId, lectureId, 'Q', 'A', 0, now, now),
    ]);
    expect((await json(`/api/v1/flashcards/${cardId}/state`, 'PUT', { knowledge: 'KNOWN', hidden: true }, userId)).status).toBe(200);
    expect((await json(`/api/v1/flashcards/${cardId}/state`, 'PUT', { viewed: true }, userId)).status).toBe(200);
    expect(await env.DB.prepare('SELECT knowledge, hidden, viewed_at FROM user_flashcard_state WHERE user_id = ? AND flashcard_id = ?')
      .bind(userId, cardId).first()).toEqual({ knowledge: 'KNOWN', hidden: 1, viewed_at: expect.any(Number) });
    const deck = `/api/v1/lectures/${lectureId}/flashcards`;
    expect(await (await request(deck, { headers: auth(userId) })).json()).toEqual({ data: [] });
    expect((await request(`/api/v1/flashcards/${cardId}`, { headers: auth(userId) })).status).toBe(404);
    expect(await (await request(deck + '/progress', { headers: auth(userId) })).json())
      .toEqual({ data: { total: 1, known: 1, hidden: 1 } });
    const other = await request(`/api/v1/lectures/${lectureId}/flashcards`, { headers: auth(secondUserId) });
    expect((await other.json() as { data: unknown[] }).data).toHaveLength(1);
    expect((await env.DB.prepare('SELECT id FROM flashcards WHERE id = ?').bind(cardId).first())?.id).toBe(cardId);
  });

  it('returns presigned R2 image URLs with list and single-card responses', async () => {
    const now = Date.now();
    const cardId = '56555555-5555-4555-8555-555555555555';
    await env.DB.batch([
      env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(moduleId, 'Image cards', '13', '2026', 'Fall', 0, now, now),
      env.DB.prepare('INSERT INTO lectures (id, module_id, title, description, subject, lecture_date, video_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(lectureId, moduleId, 'Images', '', 'Visual', now, 'https://video.example.test/images', now, now),
      env.DB.prepare('INSERT INTO flashcards (id, lecture_id, front_text, back_text, front_image_key, back_image_key, ordering, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(cardId, lectureId, 'Question', 'Answer', `flashcards/${lectureId}/front.png`, `flashcards/${lectureId}/back.png`, 0, now, now),
    ]);

    const response = await request(`/api/v1/lectures/${lectureId}/flashcards`, { headers: auth(userId) });
    expect(response.status).toBe(200);
    const list = await response.json() as { data: Array<{ frontImageUrl: string; backImageUrl: string }> };
    const listedCard = list.data[0];
    if (!listedCard) throw new Error('Expected the seeded flashcard');
    for (const imageUrl of [listedCard.frontImageUrl, listedCard.backImageUrl]) {
      const parsed = new URL(imageUrl);
      expect(parsed.origin).toBe('https://medly-storage.test-account.r2.cloudflarestorage.com');
      expect(parsed.searchParams.get('X-Amz-Expires')).toBe('300');
      expect(parsed.searchParams.get('X-Amz-Signature')).toBeTruthy();
    }

    const single = await request(`/api/v1/flashcards/${cardId}`, { headers: auth(userId) });
    expect(single.status).toBe(200);
    const card = (await single.json() as { data: { frontImageUrl: string; backImageUrl: string } }).data;
    expect(new URL(card.frontImageUrl).pathname).toBe(`/flashcards/${lectureId}/front.png`);
    expect(new URL(card.backImageUrl).pathname).toBe(`/flashcards/${lectureId}/back.png`);
  });

  it('rejects flashcard patches that reference a private object outside the lecture', async () => {
    const now = Date.now();
    const cardId = '55555555-5555-4555-8555-555555555555';
    const receiptKey = `payment-receipts/${userId}/private.pdf`;
    await env.DB.batch([
      env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(moduleId, 'Secure cards', '12', '2026', 'Fall', 0, now, now),
      env.DB.prepare('INSERT INTO lectures (id, module_id, title, description, subject, lecture_date, video_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(lectureId, moduleId, 'Private keys', '', 'Secure cards', now, 'https://video.example.test/secure', now, now),
      env.DB.prepare('INSERT INTO flashcards (id, lecture_id, front_text, back_text, ordering, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(cardId, lectureId, 'Question', 'Answer', 0, now, now),
    ]);
    await env.STORAGE.put(receiptKey, 'private receipt');

    expect((await json(`/api/v1/flashcards/${cardId}`, 'PATCH', { frontImageKey: receiptKey })).status).toBe(400);
    expect((await json(`/api/v1/flashcards/${cardId}`, 'PATCH', { frontText: null })).status).toBe(400);
  });

  it('returns MCQ answers while retaining answer checks', async () => {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO modules (id, title, number, academic_year, semester, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(moduleId, 'Pharmacology', '4', '2026', 'Fall', 0, now, now),
      env.DB.prepare('INSERT INTO lectures (id, module_id, title, description, subject, lecture_date, video_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(lectureId, moduleId, 'Drugs', '', 'Pharm', now, 'https://youtube.com/watch?v=drugs', now, now),
    ]);
    const created = await json(`/api/v1/lectures/${lectureId}/mcqs`, 'POST', { questionText: 'Best?', ordering: 0, choices: [
      { text: 'A', isCorrect: false }, { text: 'B', isCorrect: true }, { text: 'C', isCorrect: false }, { text: 'D', isCorrect: false },
    ] });
    const question = (await created.json() as { data: { id: string; choices: Array<{ id: string }> } }).data;
    const listed = await request(`/api/v1/lectures/${lectureId}/mcqs`, { headers: auth(userId) });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({ data: [{ choices: [{ isCorrect: false }, { isCorrect: true }, { isCorrect: false }, { isCorrect: false }] }] });
    const checked = await json(`/api/v1/mcqs/${question.id}/check-answer`, 'POST', { choiceId: question.choices[1]!.id }, userId);
    expect((await checked.json() as { data: { correct: boolean } }).data.correct).toBe(true);
  });

  it('verifies Firebase ID tokens and rejects invalid Firebase claims or signatures', async () => {
    const valid = await firebaseToken();
    expect(await verifyFirebaseIdToken(valid, env)).toMatchObject({
      subject: 'firebase-user-1', email: 'firebase.student@example.test', name: 'Firebase Student',
    });

    expect(await verifyFirebaseIdToken(await firebaseToken({}, {}, { expiresAt: Math.floor(Date.now() / 1000) - 1 }), env)).toBeNull();
    expect(await verifyFirebaseIdToken(await firebaseToken({}, { kid: 'unknown-key' }), env)).toBeNull();
    expect(await verifyFirebaseIdToken('not-a-jwt', env)).toBeNull();
    expect(await verifyFirebaseIdToken(await firebaseToken({ email_verified: false }), env)).toBeNull();
    expect(await verifyFirebaseIdToken(
      await firebaseToken({ email_verified: false }), env, undefined, { requireVerifiedEmail: false },
    )).toMatchObject({ emailVerified: false });
    expect(await verifyFirebaseIdToken(await firebaseToken({ auth_time: undefined }), env)).toBeNull();
    expect(await verifyFirebaseIdToken(await firebaseToken({ auth_time: Math.floor(Date.now() / 1000) + 3600 }), env)).toBeNull();

    const wrongProject = await new SignJWT({ email: 'firebase.student@example.test', email_verified: true })
      .setProtectedHeader({ alg: 'RS256', kid: firebaseKid })
      .setIssuer(`https://securetoken.google.com/${firebaseProject}`)
      .setAudience('another-project')
      .setSubject('firebase-user-1')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(firebasePrivateKey);
    expect(await verifyFirebaseIdToken(wrongProject, env)).toBeNull();

    const wrongIssuer = await new SignJWT({ email: 'firebase.student@example.test', email_verified: true })
      .setProtectedHeader({ alg: 'RS256', kid: firebaseKid })
      .setIssuer('https://issuer.example.test')
      .setAudience(firebaseProject)
      .setSubject('firebase-user-1')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(firebasePrivateKey);
    expect(await verifyFirebaseIdToken(wrongIssuer, env)).toBeNull();

    const unsigned = `${btoa(JSON.stringify({ alg: 'none' })).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')}.${btoa(JSON.stringify({
      aud: firebaseProject, iss: `https://securetoken.google.com/${firebaseProject}`, sub: 'firebase-user-1', exp: 9999999999, iat: 1,
    })).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')}.`;
    expect(await verifyFirebaseIdToken(unsigned, env)).toBeNull();

    const wrongAlgorithm = await new SignJWT({ email: 'firebase.student@example.test', email_verified: true })
      .setProtectedHeader({ alg: 'HS256', kid: firebaseKid })
      .setIssuer(`https://securetoken.google.com/${firebaseProject}`)
      .setAudience(firebaseProject)
      .setSubject('firebase-user-1')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode('this-test-secret-is-at-least-32-bytes'));
    expect(await verifyFirebaseIdToken(wrongAlgorithm, env)).toBeNull();
  });

  it('provisions Firebase sessions, links legacy users, and makes repeat login idempotent', async () => {
    const token = await firebaseToken();
    expect((await request('/api/v1/modules', { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
    const created = await request('/api/v1/auth/session', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    expect(created.status).toBe(200);
    const createdPayload = await created.json() as { data: { user: { id: string; role: string; name: string }; created: boolean; email_verified: boolean } };
    expect(createdPayload.data.created).toBe(true);
    expect(createdPayload.data.email_verified).toBe(true);
    expect(createdPayload.data.user.role).toBe('USER');
    expect(createdPayload.data.user.name).toBe('Firebase Student');

    const repeated = await request('/api/v1/auth/session', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    expect(await repeated.json()).toMatchObject({ data: { created: false, email_verified: true, user: { id: createdPayload.data.user.id } } });

    const fallbackToken = await firebaseToken({ email: 'fallback-name@example.test', name: '' }, {}, { subject: 'fallback-name-user' });
    const fallback = await request('/api/v1/auth/session', { method: 'POST', headers: { Authorization: `Bearer ${fallbackToken}` } });
    expect(await fallback.json()).toMatchObject({ data: { created: true, user: { name: 'fallback-name' } } });

    const suppliedNameToken = await firebaseToken({ email: 'supplied-name@example.test' }, {}, { subject: 'supplied-name-user' });
    const suppliedName = await request('/api/v1/auth/session', {
      method: 'POST',
      headers: { Authorization: `Bearer ${suppliedNameToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '  Ada Lovelace  ' }),
    });
    expect(await suppliedName.json()).toMatchObject({ data: { created: true, user: { name: 'Ada Lovelace' } } });

    const repeatWithNewName = await request('/api/v1/auth/session', {
      method: 'POST',
      headers: { Authorization: `Bearer ${suppliedNameToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Someone Else' }),
    });
    expect(await repeatWithNewName.json()).toMatchObject({ data: { created: false, user: { name: 'Ada Lovelace' } } });

    const invalidName = await request('/api/v1/auth/session', {
      method: 'POST',
      headers: { Authorization: `Bearer ${suppliedNameToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '   ' }),
    });
    expect(invalidName.status).toBe(422);

    await env.DB.prepare('UPDATE users SET external_subject = NULL WHERE id = ?').bind(userId).run();
    const legacyToken = await firebaseToken({ email: 'student@example.test' }, {}, { subject: 'legacy-firebase-user' });
    const legacy = await request('/api/v1/auth/session', { method: 'POST', headers: { Authorization: `Bearer ${legacyToken}` } });
    expect(await legacy.json()).toMatchObject({ data: { created: false, user: { id: userId, role: 'USER', name: 'Student' } } });
    expect((await env.DB.prepare('SELECT external_subject AS subject FROM users WHERE id = ?').bind(userId).first<{ subject: string }>())?.subject).toBe('legacy-firebase-user');
  });

  it('reports a valid but unverified Firebase email without provisioning an account', async () => {
    const response = await request('/api/v1/auth/session', {
      method: 'POST', headers: { Authorization: `Bearer ${await firebaseToken({ email_verified: false })}` },
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: {
      code: 'EMAIL_NOT_VERIFIED',
      message: 'Verify your email address before creating a session',
      email_verified: false,
    } });
    expect(await env.DB.prepare('SELECT * FROM users WHERE external_subject = ?').bind('firebase-user-1').first()).toBeNull();
  });

  it('rejects conflicting Firebase email links and keeps Firebase roles in D1', async () => {
    const now = Date.now();
    await env.DB.prepare('INSERT INTO users (id, external_subject, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind('99999999-9999-4999-8999-999999999999', 'another-firebase-user', 'firebase.student@example.test', 'Linked', 'USER', now, now).run();
    const collision = await request('/api/v1/auth/session', {
      method: 'POST', headers: { Authorization: `Bearer ${await firebaseToken()}` },
    });
    expect(collision.status).toBe(409);

    const token = await firebaseToken({ email: 'promote@example.test' });
    await request('/api/v1/auth/session', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    const payload = { facultyName: 'Medicine', title: 'Firebase role test', number: '9', academicYear: '2026', semester: 'Fall', priceCents: 0 };
    expect((await request('/api/v1/modules', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    })).status).toBe(403);
    await env.DB.prepare('UPDATE users SET role = ? WHERE external_subject = ?').bind('ADMIN', 'firebase-user-1').run();
    expect((await request('/api/v1/modules', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    })).status).toBe(201);
  });

});

describe('optional student device restriction', () => {
  const deviceA = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const deviceB = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const settingsPath = '/api/v1/admin/settings/device-restriction';
  const call = (path: string, method = 'GET', actor = userId, device?: string) => request(`/api/v1${path}`, {
    method, headers: { ...auth(actor), ...(device === undefined ? {} : { 'X-Device-ID': device }) },
  });
  const toggle = async (enabled: boolean) => {
    const response = await json(settingsPath, 'PATCH', { DEVICE_RESTRICTION_ENABLED: enabled }, superAdminId);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { DEVICE_RESTRICTION_ENABLED: enabled } });
  };
  const code = async (response: Response, status: number, value: string) => {
    expect(response.status).toBe(status);
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({ error: { code: value } });
    expect(body).not.toContain(deviceA);
    expect(body).not.toContain(deviceB);
  };

  it('defaults to off, permits old clients, and restricts setting management to admins', async () => {
    expect(await (await request(settingsPath, { headers: auth(superAdminId) })).json())
      .toEqual({ data: { DEVICE_RESTRICTION_ENABLED: false } });
    for (const actor of [userId]) {
      expect((await request(settingsPath, { headers: auth(actor) })).status).toBe(403);
      expect((await json(settingsPath, 'PATCH', { DEVICE_RESTRICTION_ENABLED: true }, actor)).status).toBe(403);
    }
    for (const device of [undefined, 'invalid', deviceA, deviceB]) {
      expect((await call('/auth/session', 'POST', userId, device)).status).toBe(200);
      expect((await call('/me', 'GET', userId, device)).status).toBe(200);
      expect((await call('/auth/logout', 'POST', userId, device)).status).toBe(204);
    }
    expect(await env.DB.prepare('SELECT device FROM users WHERE id = ?').bind(userId).first()).toEqual({ device: null });
    expect((await request(settingsPath)).status).toBe(401);
    for (const value of ['true', 1, null]) {
      expect((await json(settingsPath, 'PATCH', { DEVICE_RESTRICTION_ENABLED: value }, superAdminId)).status).toBe(422);
    }
    expect((await json(settingsPath, 'PATCH', {}, superAdminId)).status).toBe(422);
  });

  it.each([adminId, superAdminId])('allows privileged account %s to read, enable, and disable the flag without a device header', async (actor) => {
    for (const enabled of [true, false]) {
      const update = await json(settingsPath, 'PATCH', { DEVICE_RESTRICTION_ENABLED: enabled }, actor);
      expect(update.status).toBe(200);
      expect(await update.json()).toEqual({ data: { DEVICE_RESTRICTION_ENABLED: enabled } });
      const read = await request(settingsPath, { headers: auth(actor) });
      expect(read.status).toBe(200);
      expect(await read.json()).toEqual({ data: { DEVICE_RESTRICTION_ENABLED: enabled } });
      expect((await call('/me', 'GET', userId, deviceA)).status).toBe(enabled ? 401 : 200);
    }
  });

  it('defaults a missing flag row to disabled and recreates it when updated', async () => {
    await env.DB.prepare('DELETE FROM app_settings').run();
    expect((await call('/me')).status).toBe(200);
    await toggle(true);
    await code(await call('/me', 'GET', userId, deviceA), 401, 'DEVICE_NOT_REGISTERED');
    await toggle(false);
  });

  it.each([adminId, superAdminId])('allows unlimited devices for privileged account %s even when enabled', async (actor) => {
    await toggle(true);
    // Even a stale pre-exemption device registration must not lock out admins.
    await env.DB.prepare('UPDATE users SET device = ? WHERE id = ?').bind(deviceA, actor).run();
    for (const device of [undefined, 'invalid', deviceA, deviceB]) {
      expect((await call('/auth/session', 'POST', actor, device)).status).toBe(200);
      expect((await call('/me', 'GET', actor, device)).status).toBe(200);
      expect((await call('/auth/logout', 'POST', actor, device)).status).toBe(204);
    }
    expect(await env.DB.prepare('SELECT device FROM users WHERE id = ?').bind(actor).first()).toEqual({ device: deviceA });
    expect((await call('/me', 'DELETE', actor)).status).toBe(202);
    expect((await call('/me', 'DELETE', actor, deviceB)).status).toBe(202);
  });

  it('validates and registers students, rejects other devices, and preserves registration across toggles', async () => {
    await toggle(true);
    for (const device of [undefined, '', 'invalid', '11111111-1111-1111-8111-111111111111']) {
      for (const [path, method] of [['/auth/session', 'POST'], ['/me', 'GET'], ['/me', 'DELETE'], ['/auth/logout', 'POST']]) {
        await code(await call(path!, method, userId, device), 422, 'VALIDATION_ERROR');
      }
    }
    await code(await call('/me', 'GET', userId, deviceA), 401, 'DEVICE_NOT_REGISTERED');
    expect((await call('/auth/session', 'POST', userId, deviceA.toUpperCase())).status).toBe(200);
    expect((await call('/auth/session', 'POST', userId, deviceA)).status).toBe(200);
    expect((await call('/me', 'GET', userId, deviceA)).status).toBe(200);
    await code(await call('/auth/session', 'POST', userId, deviceB), 401, 'DEVICE_MISMATCH');
    await code(await call('/me', 'GET', userId, deviceB), 401, 'DEVICE_MISMATCH');
    await code(await call('/auth/logout', 'POST', userId, deviceB), 401, 'DEVICE_MISMATCH');
    await toggle(false);
    expect((await call('/me', 'GET', userId, deviceB)).status).toBe(200);
    expect((await call('/auth/session', 'POST', userId, deviceB)).status).toBe(200);
    await toggle(true);
    await code(await call('/me', 'GET', userId, deviceB), 401, 'DEVICE_MISMATCH');
    expect((await call('/me', 'GET', userId, deviceA)).status).toBe(200);
  });

  it.each([false, true])('rejects invalid device input before provisioning or linking (legacy: %s)', async (legacy) => {
    await toggle(true);
    const email = 'firebase.student@example.test';
    const subject = 'device-validation-user';
    if (legacy) {
      await env.DB.prepare('UPDATE users SET external_subject = NULL, email = ? WHERE id = ?').bind(email, userId).run();
    }
    const before = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
    const token = await firebaseToken({}, {}, { subject });
    for (const device of [undefined, 'invalid']) {
      const response = await request('/api/v1/auth/session', {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, ...(device === undefined ? {} : { 'X-Device-ID': device }) },
      });
      await code(response, 422, 'VALIDATION_ERROR');
      expect(await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first()).toEqual(before);
      expect(await env.DB.prepare('SELECT id FROM users WHERE external_subject = ?').bind(subject).first()).toBeNull();
    }
    const response = await request('/api/v1/auth/session', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Device-ID': deviceA },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { created: !legacy } });
    expect(await env.DB.prepare('SELECT device FROM users WHERE external_subject = ?').bind(subject).first()).toEqual({ device: deviceA });
  });

  it.each([adminId, superAdminId])('links privileged legacy account %s without a device header', async (actor) => {
    await toggle(true);
    const email = `${actor}@example.test`;
    await env.DB.prepare('UPDATE users SET external_subject = NULL, email = ? WHERE id = ?').bind(email, actor).run();
    const token = await firebaseToken({ email }, {}, { subject: `legacy-${actor}` });
    const response = await request('/api/v1/auth/session', {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { user: { id: actor }, created: false } });
  });

  it('allows only one concurrent first registration for a newly provisioned account', async () => {
    await toggle(true);
    const token = await firebaseToken({}, {}, { subject: 'device-race-user' });
    const responses = await Promise.all([deviceA, deviceB].map((device) => request('/api/v1/auth/session', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Device-ID': device },
    })));
    expect(responses.map((r) => r.status).sort()).toEqual([200, 401]);
    const winner = responses[0]!.status === 200 ? deviceA : deviceB;
    expect(await env.DB.prepare('SELECT device FROM users WHERE external_subject = ?').bind('device-race-user').first()).toEqual({ device: winner });
  });

  it('requires a later Firebase sign-in after logout and reset, and protects a new device from delayed logout', async () => {
    await toggle(true);
    expect((await call('/auth/session', 'POST', userId, deviceA)).status).toBe(200);
    expect((await call('/auth/logout', 'POST', userId, deviceA)).status).toBe(204);
    await code(await call('/auth/session', 'POST', userId, deviceA), 401, 'REAUTHENTICATION_REQUIRED');
    authTokens.set(userId, await firebaseToken({ auth_time: Math.floor(Date.now() / 1000) - 30 }, {}, { subject: 'seed-student' }));
    await code(await call('/auth/session', 'POST', userId, deviceB), 401, 'REAUTHENTICATION_REQUIRED');
    // Represent a later interactive sign-in without depending on wall-clock sleeps.
    await env.DB.prepare('UPDATE users SET device_released_at = ? WHERE id = ?').bind(Date.now() - 60_000, userId).run();
    expect((await call('/auth/session', 'POST', userId, deviceB)).status).toBe(200);
    expect((await call(`/admin/users/${userId}/reset-device`, 'POST', adminId)).status).toBe(204);
    await code(await call('/me', 'GET', userId, deviceB), 401, 'DEVICE_NOT_REGISTERED');
    await code(await call('/auth/session', 'POST', userId, deviceB), 401, 'REAUTHENTICATION_REQUIRED');
    await env.DB.prepare('UPDATE users SET device_released_at = ? WHERE id = ?').bind(Date.now() - 60_000, userId).run();
    expect((await call('/auth/session', 'POST', userId, deviceA)).status).toBe(200);
    await releaseDevice(env, userId, deviceB);
    expect((await call('/me', 'GET', userId, deviceA)).status).toBe(200);
  });

  it('permits resets only by admins and only for students, preserving super-admin-only role changes', async () => {
    await code(await call(`/admin/users/${userId}/reset-device`, 'POST', userId), 403, 'FORBIDDEN');
    for (const actor of [adminId, superAdminId]) {
      expect((await call(`/admin/users/${userId}/reset-device`, 'POST', actor)).status).toBe(204);
      for (const target of [adminId, superAdminId]) {
        await code(await call(`/admin/users/${target}/reset-device`, 'POST', actor), 403, 'FORBIDDEN');
      }
      await code(await call(`/admin/users/${crypto.randomUUID()}/reset-device`, 'POST', actor), 404, 'NOT_FOUND');
    }
    expect((await call('/admin/users', 'GET', adminId)).status).toBe(200);
    expect((await json(`/api/v1/admin/users/${userId}/role`, 'PATCH', { role: 'ADMIN' }, adminId)).status).toBe(403);
  });

  it('clears device state on role changes and enforces registration after demotion', async () => {
    await toggle(true);
    expect((await call('/auth/session', 'POST', userId, deviceA)).status).toBe(200);
    const path = `/api/v1/admin/users/${userId}/role`;
    const promote = await json(path, 'PATCH', { role: 'ADMIN' }, superAdminId);
    expect(promote.status).toBe(200);
    expect(await promote.text()).not.toContain('device');
    expect((await call('/me', 'GET', userId, deviceB)).status).toBe(200);
    expect(await env.DB.prepare('SELECT device FROM users WHERE id = ?').bind(userId).first()).toEqual({ device: null });
    expect((await json(path, 'PATCH', { role: 'USER' }, superAdminId)).status).toBe(200);
    await code(await call('/me', 'GET', userId, deviceB), 401, 'DEVICE_NOT_REGISTERED');
    await code(await call('/auth/session', 'POST', userId, deviceB), 401, 'REAUTHENTICATION_REQUIRED');
    await env.DB.prepare('UPDATE users SET device_released_at = ? WHERE id = ?').bind(Date.now() - 10_000, userId).run();
    expect((await call('/auth/session', 'POST', userId, deviceB)).status).toBe(200);
    expect((await json(path, 'PATCH', { role: 'USER' }, superAdminId)).status).toBe(200);
    expect((await call('/me', 'GET', userId, deviceB)).status).toBe(200);
  });

  it('guards deletion and its retries with the registered device only while enabled', async () => {
    await toggle(true);
    expect((await call('/auth/session', 'POST', userId, deviceA)).status).toBe(200);
    await code(await call('/me', 'DELETE', userId, deviceB), 401, 'DEVICE_MISMATCH');
    expect((await call('/me', 'DELETE', userId, deviceA)).status).toBe(202);
    await code(await call(`/admin/users/${userId}/reset-device`, 'POST', adminId), 409, 'CONFLICT');
    const job = await env.DB.prepare('SELECT device_hash FROM account_deletion_jobs WHERE firebase_uid = ?').bind('seed-student').first<{ device_hash: string }>();
    expect(job?.device_hash).toMatch(/^[a-f0-9]{64}$/);
    await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(userId).run();
    expect((await call('/me', 'DELETE', userId, deviceA)).status).toBe(202);
    await code(await call('/me', 'DELETE', userId, deviceB), 401, 'DEVICE_MISMATCH');
    await toggle(false);
    expect((await call('/me', 'DELETE')).status).toBe(202);
    await toggle(true);
    await code(await call('/me', 'DELETE'), 422, 'VALIDATION_ERROR');
  });

  it('keeps deletion requests accepted while disabled retryable after enabling', async () => {
    expect((await call('/me', 'DELETE')).status).toBe(202);
    await toggle(true);
    expect((await call('/me', 'DELETE')).status).toBe(202);
  });

  it('omits device data in responses and allows browser device headers', async () => {
    await toggle(true);
    for (const response of [await call('/auth/session', 'POST', userId, deviceA),
      await call('/me', 'GET', userId, deviceA), await call('/admin/users', 'GET', superAdminId)]) {
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).not.toContain('device');
      expect(body).not.toContain(deviceA);
    }
    const preflight = await request('/api/v1/me', { method: 'OPTIONS', headers: { Origin: 'https://client.test',
      'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization,x-device-id' } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Headers')?.toLowerCase()).toContain('x-device-id');
  });
});

describe('mobile app version', () => {
  const getPath = '/api/v1/app-version';
  const setPath = '/api/v1/admin/settings/app-version';

  it('serves the configured app version publicly and restricts updates to super admins', async () => {
    const initial = await request(getPath);
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({ data: { version: null } });

    expect((await request(setPath, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: '1.2.0' }) })).status).toBe(401);
    expect((await json(setPath, 'PUT', { version: '1.2.0' }, userId)).status).toBe(403);
    expect((await json(setPath, 'PUT', { version: '1.2.0' }, adminId)).status).toBe(403);

    for (const invalid of [{}, { version: '' }, { version: '   ' }, { version: 'a'.repeat(65) }, { version: 123 }, { version: '1.2.0', extra: true }]) {
      expect((await json(setPath, 'PUT', invalid, superAdminId)).status).toBe(422);
    }

    const first = await json(setPath, 'PUT', { version: '1.2.0' }, superAdminId);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ data: { version: '1.2.0' } });
    expect(await (await request(getPath)).json()).toEqual({ data: { version: '1.2.0' } });

    // Public GET remains accessible even when device restriction is enabled.
    expect((await json('/api/v1/admin/settings/device-restriction', 'PATCH', { DEVICE_RESTRICTION_ENABLED: true }, superAdminId)).status).toBe(200);
    const second = await json(setPath, 'PUT', { version: ' 2.0.0 ' }, superAdminId);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ data: { version: '2.0.0' } });
    expect(await (await request(getPath)).json()).toEqual({ data: { version: '2.0.0' } });
    expect(await (await request('/api/v1/admin/settings/device-restriction', { headers: auth(adminId) })).json())
      .toEqual({ data: { DEVICE_RESTRICTION_ENABLED: true } });
  });

  it('manages app version enforcement settings and requires semantic versions while enabled', async () => {
    const initial = await request(setPath, { headers: auth(adminId) });
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({ data: { version: null, enforced: true } });

    expect((await json(setPath, 'PATCH', { enforced: true }, userId)).status).toBe(403);
    expect((await json(setPath, 'PATCH', { enforced: true }, adminId)).status).toBe(403);
    expect((await json(setPath, 'PATCH', { enforced: 'true' }, superAdminId)).status).toBe(422);

    // Enforcement defaults to true, so non-semantic versions and enabling without a version are rejected.
    expect((await json(setPath, 'PATCH', { enforced: true }, superAdminId)).status).toBe(400);
    expect((await json(setPath, 'PUT', { version: 'v2.0-beta' }, superAdminId)).status).toBe(400);

    // Requests still work while APP_VERSION is unset.
    expect((await request('/api/v1/me', { headers: auth(userId) })).status).toBe(200);

    // Setting a semantic version immediately enforces it by default.
    expect((await json(setPath, 'PUT', { version: '1.5.0' }, superAdminId)).status).toBe(200);
    expect(await (await request(setPath, { headers: auth(adminId) })).json())
      .toEqual({ data: { version: '1.5.0', enforced: true } });
    expect((await request('/api/v1/me', { headers: auth(userId) })).status).toBe(426);
    expect((await request('/api/v1/me', { headers: { ...auth(userId), version: '1.5.0' } })).status).toBe(200);
    expect((await json(setPath, 'PUT', { version: 'invalid' }, superAdminId)).status).toBe(400);

    // Disabling enforcement restores unrestricted access and allows non-semantic strings.
    const disabled = await json(setPath, 'PATCH', { enforced: false }, superAdminId);
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toEqual({ data: { version: '1.5.0', enforced: false } });
    expect((await request('/api/v1/me', { headers: auth(userId) })).status).toBe(200);
    expect((await json(setPath, 'PUT', { version: 'v2.0-beta' }, superAdminId)).status).toBe(200);

    // Cannot re-enable enforcement while APP_VERSION is non-semantic.
    expect((await json(setPath, 'PATCH', { enforced: true }, superAdminId)).status).toBe(400);
    expect((await json(setPath, 'PUT', { version: '1.5.0' }, superAdminId)).status).toBe(200);
    const reenabled = await json(setPath, 'PATCH', { enforced: true }, superAdminId);
    expect(reenabled.status).toBe(200);
    expect(await reenabled.json()).toEqual({ data: { version: '1.5.0', enforced: true } });
  });

  it('blocks outdated or missing version header for USER accounts and compares build numbers', async () => {
    expect((await json(setPath, 'PUT', { version: '2.5.22' }, superAdminId)).status).toBe(200);

    for (const versionHeader of [undefined, '', '2.5', 'v2.5.22', '2.5.21', '1.9.9', '2.5.21+999']) {
      const headers = { ...auth(userId), ...(versionHeader !== undefined ? { version: versionHeader } : {}) };
      const res = await request('/api/v1/me', { headers });
      expect(res.status).toBe(426);
      expect(await res.json()).toEqual({
        error: { code: 'APP_UPDATE_REQUIRED', message: 'Please update the app to the latest version to continue.' },
      });
    }

    for (const allowed of ['2.5.22', '2.5.22+1', '2.5.23', '3.0.0+42']) {
      const res = await request('/api/v1/me', { headers: { ...auth(userId), version: allowed } });
      expect(res.status).toBe(200);
    }

    // Build-number comparison when minimum version specifies +build.
    expect((await json(setPath, 'PUT', { version: '2.5.22+10' }, superAdminId)).status).toBe(200);
    expect((await request('/api/v1/me', { headers: { ...auth(userId), version: '2.5.22' } })).status).toBe(426);
    expect((await request('/api/v1/me', { headers: { ...auth(userId), version: '2.5.22+9' } })).status).toBe(426);
    expect((await request('/api/v1/me', { headers: { ...auth(userId), version: '2.5.22+10' } })).status).toBe(200);
    expect((await request('/api/v1/me', { headers: { ...auth(userId), version: '2.5.22+11' } })).status).toBe(200);
    expect((await request('/api/v1/me', { headers: { ...auth(userId), version: '2.5.23' } })).status).toBe(200);
  });

  it('enforces version header for all roles and /auth/session while keeping escape routes and admin settings open', async () => {
    expect((await json(setPath, 'PUT', { version: '2.5.22' }, superAdminId)).status).toBe(200);
    expect((await json(setPath, 'PATCH', { enforced: true }, superAdminId)).status).toBe(200);

    // Admins and super admins are also enforced on regular routes, but succeed with valid version.
    expect((await request('/api/v1/me', { headers: auth(adminId) })).status).toBe(426);
    expect((await request('/api/v1/me', { headers: auth(superAdminId) })).status).toBe(426);
    expect((await request('/api/v1/me', { headers: { ...auth(adminId), version: '2.5.22' } })).status).toBe(200);
    expect((await request('/api/v1/me', { headers: { ...auth(superAdminId), version: '2.5.22' } })).status).toBe(200);

    // Public endpoints, logout, and admin settings remain accessible without version header.
    expect((await request('/api/v1/health')).status).toBe(200);
    expect((await request(getPath)).status).toBe(200);
    expect((await request('/api/v1/auth/logout', { method: 'POST', headers: auth(userId) })).status).toBe(204);
    expect((await request(setPath, { headers: auth(adminId) })).status).toBe(200);

    // POST /auth/session blocks outdated USER clients before provisioning a new account.
    const freshToken = await firebaseToken({ email: 'new-student@example.test' }, {}, { subject: 'fresh-student-sub' });
    const blockedSession = await request('/api/v1/auth/session', {
      method: 'POST',
      headers: { Authorization: `Bearer ${freshToken}`, version: '2.5.21' },
    });
    expect(blockedSession.status).toBe(426);
    expect(await env.DB.prepare('SELECT id FROM users WHERE external_subject = ?').bind('fresh-student-sub').first()).toBeNull();

    const allowedSession = await request('/api/v1/auth/session', {
      method: 'POST',
      headers: { Authorization: `Bearer ${freshToken}`, version: '2.5.22' },
    });
    expect(allowedSession.status).toBe(200);

    // App version check takes precedence over device restriction when both are enabled.
    expect((await json('/api/v1/admin/settings/device-restriction', 'PATCH', { DEVICE_RESTRICTION_ENABLED: true }, superAdminId)).status).toBe(200);
    expect((await request('/api/v1/me', { headers: auth(userId) })).status).toBe(426);

    // CORS preflight allows version header.
    const preflight = await request('/api/v1/me', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://app.example',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization,version',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Headers')?.toLowerCase()).toContain('version');
  });

  it('maintains exact unfiltered totals for modules and lectures via triggers, including cascade deletes', async () => {
    const getTotals = async () => {
      const [mRes, lRes] = await Promise.all([
        request('/api/v1/modules', { headers: auth(userId) }),
        request('/api/v1/lectures', { headers: auth(userId) }),
      ]);
      expect(mRes.status).toBe(200);
      expect(lRes.status).toBe(200);
      const mBody = await mRes.json() as { meta: { total: number } };
      const lBody = await lRes.json() as { meta: { total: number } };
      return { modules: mBody.meta.total, lectures: lBody.meta.total };
    };

    expect(await getTotals()).toEqual({ modules: 0, lectures: 0 });

    const m1Res = await json('/api/v1/modules', 'POST', {
      title: 'Cardiology', number: '101', facultyName: 'Helwan', academicYear: '2', semester: '1', priceCents: 0,
    });
    const m2Res = await json('/api/v1/modules', 'POST', {
      title: 'Neurology', number: '102', facultyName: 'Helwan', academicYear: '2', semester: '1', priceCents: 0,
    });
    expect(m1Res.status).toBe(201);
    expect(m2Res.status).toBe(201);
    const m1 = (await m1Res.json() as { data: { id: string } }).data.id;
    const m2 = (await m2Res.json() as { data: { id: string } }).data.id;
    expect(await getTotals()).toEqual({ modules: 2, lectures: 0 });

    const createLecture = async (modId: string, title: string) => {
      const res = await json(`/api/v1/modules/${modId}/lectures`, 'POST', {
        title, subject: 'Anatomy', lectureDate: '2026-10-01T10:00:00.000Z',
      });
      expect(res.status).toBe(201);
      return (await res.json() as { data: { id: string } }).data.id;
    };

    const l1 = await createLecture(m1, 'Heart 1');
    await createLecture(m1, 'Heart 2');
    await createLecture(m2, 'Brain 1');
    expect(await getTotals()).toEqual({ modules: 2, lectures: 3 });

    // Direct lecture delete decrements lectures count only.
    expect((await request(`/api/v1/lectures/${l1}`, { method: 'DELETE', headers: auth(adminId) })).status).toBe(204);
    expect(await getTotals()).toEqual({ modules: 2, lectures: 2 });

    // Deleting a module cascades to its remaining lecture and decrements both counts.
    expect((await request(`/api/v1/modules/${m1}`, { method: 'DELETE', headers: auth(adminId) })).status).toBe(204);
    expect(await getTotals()).toEqual({ modules: 1, lectures: 1 });

    expect((await request(`/api/v1/modules/${m2}`, { method: 'DELETE', headers: auth(adminId) })).status).toBe(204);
    expect(await getTotals()).toEqual({ modules: 0, lectures: 0 });
  });
});
