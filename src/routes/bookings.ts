import { and, desc, eq, gte, lte, type SQL } from 'drizzle-orm';
import { ApiRouter } from '../openapi';
import { z } from 'zod';
import { db } from '../db/client';
import { bookingRequests, modules, users } from '../db/schema';
import { conflict, notFound, unauthorized } from '../lib/errors';
import { pagination } from '../lib/pagination';
import { adminBookingFilters, bookingDateBoundary, bookingFilters } from '../lib/booking-filters';
import { bookingIdParam } from '../lib/validation';
import { requireAdmin, requireAuth } from '../middleware/auth';
import { downloadSigner } from '../lib/presigned-uploads';
import { moduleFields } from '../lib/access';
import type { AppBindings, AuthUser } from '../types';

const createBooking = z.object({ moduleId: z.string().uuid(), receiptKey: z.string().min(1).max(500) });
const receiptKeyInput = z.object({ receiptKey: z.string().min(1).max(500) });
const statusBody = z.object({ status: z.enum(['ACCEPTED', 'REJECTED']) });
function bookingConditions(query: { status?: 'PENDING' | 'ACCEPTED' | 'REJECTED'; from?: string; to?: string }): SQL[] {
  const filters: SQL[] = [];
  if (query.status) filters.push(eq(bookingRequests.status, query.status));
  if (query.from) filters.push(gte(bookingRequests.createdAt, bookingDateBoundary(query.from)));
  if (query.to) filters.push(lte(bookingRequests.createdAt, bookingDateBoundary(query.to, true)));
  return filters;
}

export const bookingRoutes = new ApiRouter<AppBindings>('/bookings');
bookingRoutes.use('*', requireAuth);

function bookingQuery(env: Env, actor: AuthUser) {
  return db(env.DB).select({
    booking: bookingRequests,
    user: { id: users.id, name: users.name, email: users.email, role: users.role },
    module: moduleFields(actor),
  }).from(bookingRequests)
    .leftJoin(users, eq(bookingRequests.userId, users.id))
    .innerJoin(modules, eq(bookingRequests.moduleId, modules.id));
}

async function bookingResponses(env: Env, rows: Awaited<ReturnType<typeof bookingQuery>>, includeReceipt = false) {
  const sign = downloadSigner(env);
  return Promise.all(rows.map(async ({ booking, user, module }) => {
    const { receiptKey, ...publicBooking } = booking;
    return {
      ...publicBooking, user: user ?? { id: null, name: 'Deleted user', email: null, role: null }, module,
      ...(includeReceipt ? { receiptDownloadUrl: await sign(receiptKey, {
        contentType: booking.receiptContentType, filename: booking.receiptFilename,
      }) } : {}),
    };
  }));
}

bookingRoutes.post('/', async (c) => {
  const { moduleId, receiptKey } = createBooking.parse(await c.req.json());
  const user = c.get('user');
  const database = db(c.env.DB);
  if (!await database.query.modules.findFirst({ where: eq(modules.id, moduleId) })) throw notFound('Module not found');
  if (!receiptKey.startsWith(`payment-receipts/${user.id}/`)) throw conflict('Receipt does not belong to the authenticated user');
  const receipt = await c.env.STORAGE.head(receiptKey);
  if (!receipt) throw notFound('Receipt upload not found');
  const now = new Date();
  const item = {
    id: crypto.randomUUID(), userId: user.id, moduleId, receiptKey,
    receiptFilename: receiptKey.split('/').at(-1)?.replace(/^[^-]+-/, '') ?? 'receipt',
    receiptContentType: receipt.httpMetadata?.contentType ?? 'application/octet-stream',
    receiptSizeBytes: receipt.size, status: 'PENDING' as const, createdAt: now, updatedAt: now,
  };
  try {
    const inserted = await c.env.DB.prepare(`INSERT INTO booking_requests
      (id, user_id, payer_name, payer_email, module_id, receipt_key, receipt_filename, receipt_content_type, receipt_size_bytes, status, created_at, updated_at)
      SELECT ?, id, name, email, ?, ?, ?, ?, ?, ?, ?, ? FROM users
      WHERE id = ? AND deletion_requested_at IS NULL`)
      .bind(item.id, moduleId, receiptKey, item.receiptFilename, item.receiptContentType,
        item.receiptSizeBytes, item.status, now.getTime(), now.getTime(), user.id).run();
    if (!inserted.meta.changes) throw unauthorized('This account is being deleted');
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) throw conflict('An active booking already exists for this module');
    throw error;
  }
  const [response] = await bookingResponses(c.env, await bookingQuery(c.env, user).where(eq(bookingRequests.id, item.id)));
  return c.json({ data: response }, 201);
});

bookingRoutes.delete('/receipt', async (c) => {
  const { receiptKey } = receiptKeyInput.parse(await c.req.json());
  const user = c.get('user');
  if (!receiptKey.startsWith(`payment-receipts/${user.id}/`)) throw conflict('Receipt does not belong to the authenticated user');
  throw conflict('Payment receipts are retained and cannot be deleted');
});

bookingRoutes.get('/', async (c) => {
  const user = c.get('user');
  const query = bookingFilters.parse(c.req.query());
  const items = await bookingQuery(c.env, user)
    .where(and(eq(bookingRequests.userId, user.id), ...bookingConditions(query)))
    .orderBy(desc(bookingRequests.createdAt));
  return c.json({ data: await bookingResponses(c.env, items) });
});

export const adminBookingRoutes = new ApiRouter<AppBindings>('/admin/bookings');
adminBookingRoutes.use('*', requireAuth, requireAdmin);
adminBookingRoutes.get('/', async (c) => {
  const query = adminBookingFilters.parse(c.req.query());
  const p = pagination(query);
  const database = db(c.env.DB);
  const page = database.select().from(bookingRequests)
    .where(and(...bookingConditions(query)))
    .orderBy(desc(bookingRequests.createdAt))
    .limit(p.limit).offset(p.offset)
    .as('booking_page');
  const items = await database.select({
    booking: {
      id: page.id,
      userId: page.userId,
      payerName: page.payerName,
      payerEmail: page.payerEmail,
      moduleId: page.moduleId,
      receiptKey: page.receiptKey,
      receiptFilename: page.receiptFilename,
      receiptContentType: page.receiptContentType,
      receiptSizeBytes: page.receiptSizeBytes,
      status: page.status,
      createdAt: page.createdAt,
      updatedAt: page.updatedAt,
    },
    user: { id: users.id, name: users.name, email: users.email, role: users.role },
    module: moduleFields(c.get('user')),
  }).from(page)
    .leftJoin(users, eq(page.userId, users.id))
    .innerJoin(modules, eq(page.moduleId, modules.id))
    .orderBy(desc(page.createdAt));
  return c.json({
    data: await bookingResponses(c.env, items, true),
    meta: p,
  });
});

adminBookingRoutes.get('/:bookingId/receipt', async (c) => {
  const { bookingId } = bookingIdParam.parse(c.req.param());
  const booking = await db(c.env.DB).query.bookingRequests.findFirst({ where: eq(bookingRequests.id, bookingId) });
  if (!booking) throw notFound('Booking request not found');
  return c.redirect(await downloadSigner(c.env)(booking.receiptKey, {
    contentType: booking.receiptContentType,
    filename: booking.receiptFilename,
  }), 302);
});

adminBookingRoutes.patch('/:bookingId', async (c) => {
  const { bookingId } = bookingIdParam.parse(c.req.param());
  const { status } = statusBody.parse(await c.req.json());
  const database = db(c.env.DB);
  const updatedAt = new Date();
  // Changing the payment decision and granting access are one business
  // operation. D1 batch() is an atomic transaction, so a failed access insert
  // cannot leave an accepted booking without its entitlement.
  const [decision] = await c.env.DB.batch([
    c.env.DB.prepare('UPDATE booking_requests SET status = ?, updated_at = ? WHERE id = ? AND status = \'PENDING\'')
      .bind(status, updatedAt.getTime(), bookingId),
    c.env.DB.prepare(`INSERT INTO module_access (user_id, module_id, granted_at)
      SELECT user_id, module_id, ? FROM booking_requests
      WHERE id = ? AND status = 'ACCEPTED' AND ? = 'ACCEPTED'
        AND user_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM users WHERE users.id = booking_requests.user_id AND deletion_requested_at IS NULL)
      ON CONFLICT(user_id, module_id) DO NOTHING`)
      .bind(updatedAt.getTime(), bookingId, status),
  ]);
  if (!decision?.meta.changes) {
    const existing = await database.query.bookingRequests.findFirst({ where: eq(bookingRequests.id, bookingId) });
    if (!existing) throw notFound('Booking request not found');
    throw conflict('Only pending booking requests can be decided');
  }
  const [response] = await bookingResponses(c.env, await bookingQuery(c.env, c.get('user')).where(eq(bookingRequests.id, bookingId)));
  if (!response) throw notFound('Booking request not found');
  return c.json({ data: response });
});
