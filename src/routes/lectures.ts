import { and, count, desc, eq, gte, lte, type SQL } from 'drizzle-orm';
import { ApiRouter } from '../openapi';
import { z } from 'zod';
import { db } from '../db/client';
import { flashcards, lectureMaterials, lectures, modules, tableCounts, uploads } from '../db/schema';
import { moduleAccessStatus, moduleFields } from '../lib/access';
import { conflict, forbidden, notFound } from '../lib/errors';
import { pagination, paginationQuery } from '../lib/pagination';
import { lectureIdParam, lecturePatch } from '../lib/validation';
import { deletePrivateObjects } from '../lib/storage';
import { downloadSigner } from '../lib/presigned-uploads';
import { requireAdmin, requireAuth } from '../middleware/auth';
import type { AppBindings } from '../types';

const listFilters = paginationQuery.extend({
  moduleId: z.string().uuid().optional(),
  subject: z.string().min(1).optional(),
  academicYear: z.string().min(1).optional(),
  semester: z.string().min(1).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

export const lectureRoutes = new ApiRouter<AppBindings>('/lectures');
lectureRoutes.use('*', requireAuth);

async function materialResponse(sign: ReturnType<typeof downloadSigner>, material: typeof lectureMaterials.$inferSelect) {
  const { objectKey, ...publicMaterial } = material;
  return {
    ...publicMaterial,
    downloadUrl: await sign(objectKey, {
      contentType: material.contentType,
      filename: material.originalFilename,
    }),
  };
}

lectureRoutes.get('/', async (c) => {
  const query = listFilters.parse(c.req.query());
  const p = pagination(query);
  const filters: SQL[] = [];
  if (query.moduleId) filters.push(eq(lectures.moduleId, query.moduleId));
  if (query.subject) filters.push(eq(lectures.subject, query.subject));
  if (query.academicYear) filters.push(eq(modules.academicYear, query.academicYear));
  if (query.semester) filters.push(eq(modules.semester, query.semester));
  if (query.from) filters.push(gte(lectures.lectureDate, query.from));
  if (query.to) filters.push(lte(lectures.lectureDate, query.to));
  const where = filters.length ? and(...filters) : undefined;
  const database = db(c.env.DB);
  const itemsQuery = database.select({ lecture: lectures, module: moduleFields(c.get('user')) }).from(lectures)
    .innerJoin(modules, eq(lectures.moduleId, modules.id))
    .where(where).orderBy(desc(lectures.lectureDate)).limit(p.limit).offset(p.offset);
  const totalQuery = !where
    ? database.select({ total: tableCounts.rowCount }).from(tableCounts).where(eq(tableCounts.tableName, 'lectures'))
    // The non-null module foreign key guarantees one joined row per lecture.
    : (query.academicYear || query.semester
      ? database.select({ total: count() }).from(lectures).innerJoin(modules, eq(lectures.moduleId, modules.id))
      : database.select({ total: count() }).from(lectures)).where(where);
  const [items, totalRow] = await Promise.all([itemsQuery, totalQuery.get()]);
  return c.json({ data: items.map(({ lecture, module }) => {
    const canWatch = module.access_status === 'approved' || module.access_status === 'full_access';
    return { ...lecture, videoUrl: canWatch ? lecture.videoUrl : null, videoLocked: !canWatch, academicYear: module.academicYear, semester: module.semester, module };
  }), meta: { ...p, total: totalRow?.total ?? 0 } });
});

lectureRoutes.get('/:lectureId', async (c) => {
  const { lectureId } = lectureIdParam.parse(c.req.param());
  const row = await db(c.env.DB).select({ lecture: lectures, module: moduleFields(c.get('user')) }).from(lectures)
    .innerJoin(modules, eq(lectures.moduleId, modules.id)).where(eq(lectures.id, lectureId)).get();
  if (!row) throw notFound('Lecture not found');
  const { module } = row;
  const canWatch = module.access_status === 'approved' || module.access_status === 'full_access';
  return c.json({ data: { ...row.lecture, videoUrl: canWatch ? row.lecture.videoUrl : null, videoLocked: !canWatch, module } });
});

lectureRoutes.patch('/:lectureId', requireAdmin, async (c) => {
  const { lectureId } = lectureIdParam.parse(c.req.param());
  const input = lecturePatch.parse(await c.req.json());
  const database = db(c.env.DB);
  const existing = await database.query.lectures.findFirst({ where: eq(lectures.id, lectureId) });
  if (!existing) throw notFound('Lecture not found');
  const updatedAt = new Date();
  await database.update(lectures).set({ ...input, updatedAt }).where(eq(lectures.id, lectureId));
  const moduleRow = await database.query.modules.findFirst({ where: eq(modules.id, existing.moduleId) });
  if (!moduleRow) throw notFound('Module not found');
  const module = { ...moduleRow, access_status: 'full_access' };
  return c.json({ data: { ...existing, ...input, updatedAt, module } });
});

lectureRoutes.delete('/:lectureId', requireAdmin, async (c) => {
  const { lectureId } = lectureIdParam.parse(c.req.param());
  const database = db(c.env.DB);
  const [materialRows, cardRows] = await Promise.all([
    database.select({ objectKey: lectureMaterials.objectKey }).from(lectureMaterials).where(eq(lectureMaterials.lectureId, lectureId)),
    database.select({ frontImageKey: flashcards.frontImageKey, backImageKey: flashcards.backImageKey }).from(flashcards).where(eq(flashcards.lectureId, lectureId)),
  ]);
  const result = await database.delete(lectures).where(eq(lectures.id, lectureId)).returning({ id: lectures.id });
  if (!result[0]) throw notFound('Lecture not found');
  await deletePrivateObjects(c.env.STORAGE, [
    ...materialRows.map((material) => material.objectKey),
    ...cardRows.flatMap((card) => [card.frontImageKey, card.backImageKey]),
  ]);
  return c.body(null, 204);
});

lectureRoutes.get('/:lectureId/materials', async (c) => {
  const { lectureId } = lectureIdParam.parse(c.req.param());
  const rows = await db(c.env.DB).select({ id: lectures.id, material: lectureMaterials })
    .from(lectures).leftJoin(lectureMaterials, eq(lectureMaterials.lectureId, lectures.id))
    .where(eq(lectures.id, lectureId));
  if (!rows.length) throw notFound('Lecture not found');
  const sign = downloadSigner(c.env);
  return c.json({ data: await Promise.all(rows.flatMap(({ material }) => material ? [materialResponse(sign, material)] : [])) });
});

lectureRoutes.post('/:lectureId/materials', requireAdmin, async (c) => {
  const { lectureId } = lectureIdParam.parse(c.req.param());
  const { uploadKey } = z.object({ uploadKey: z.string().min(1).max(500) }).parse(await c.req.json());
  const database = db(c.env.DB);
  if (!await database.query.lectures.findFirst({ where: eq(lectures.id, lectureId) })) throw notFound('Lecture not found');
  const upload = await database.query.uploads.findFirst({ where: eq(uploads.objectKey, uploadKey) });
  if (!upload || upload.purpose !== 'lecture-material' || upload.lectureId !== lectureId || !upload.completedAt) {
    throw notFound('Completed material upload not found');
  }
  if (upload.uploaderId !== c.get('user').id) throw forbidden('Upload does not belong to the authenticated user');
  if (upload.attachedAt) throw conflict('Upload has already been attached');
  const now = new Date();
  const item = {
    id: crypto.randomUUID(), lectureId, objectKey: upload.objectKey,
    originalFilename: upload.filename, contentType: upload.contentType, sizeBytes: upload.sizeBytes,
    createdAt: now, updatedAt: now,
  };
  try {
    await database.insert(lectureMaterials).values(item);
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) throw conflict('Upload has already been attached');
    throw error;
  }
  await database.update(uploads).set({ attachedAt: now }).where(eq(uploads.objectKey, upload.objectKey));
  return c.json({ data: await materialResponse(downloadSigner(c.env), item) }, 201);
});

lectureRoutes.get('/:lectureId/video', async (c) => {
  const { lectureId } = lectureIdParam.parse(c.req.param());
  const lecture = await db(c.env.DB).select({
    videoUrl: lectures.videoUrl, access: moduleAccessStatus(c.get('user')),
  }).from(lectures).innerJoin(modules, eq(lectures.moduleId, modules.id)).where(eq(lectures.id, lectureId)).get();
  if (!lecture) throw notFound('Lecture not found');
  if (lecture.access !== 'approved' && lecture.access !== 'full_access') {
    throw forbidden('This module video requires accepted module access');
  }
  return c.json({ data: { videoUrl: lecture.videoUrl } });
});

lectureRoutes.get('/:lectureId/materials/:materialId/download', async (c) => {
  const { lectureId } = lectureIdParam.parse(c.req.param());
  const materialId = z.string().uuid().parse(c.req.param('materialId'));
  const material = await db(c.env.DB).query.lectureMaterials.findFirst({
    where: and(eq(lectureMaterials.id, materialId), eq(lectureMaterials.lectureId, lectureId)),
  });
  if (!material) throw notFound('Material not found');
  return c.redirect(await downloadSigner(c.env)(material.objectKey, {
    contentType: material.contentType,
    filename: material.originalFilename,
  }), 302);
});

lectureRoutes.patch('/:lectureId/materials/:materialId', requireAdmin, async (c) => {
  const { lectureId } = lectureIdParam.parse(c.req.param());
  const materialId = z.string().uuid().parse(c.req.param('materialId'));
  const { originalFilename } = z.object({ originalFilename: z.string().trim().min(1).max(255) }).parse(await c.req.json());
  const database = db(c.env.DB);
  const material = await database.query.lectureMaterials.findFirst({
    where: and(eq(lectureMaterials.id, materialId), eq(lectureMaterials.lectureId, lectureId)),
  });
  if (!material) throw notFound('Material not found');
  const updatedAt = new Date();
  await database.update(lectureMaterials).set({ originalFilename, updatedAt }).where(eq(lectureMaterials.id, materialId));
  return c.json({ data: await materialResponse(downloadSigner(c.env), { ...material, originalFilename, updatedAt }) });
});

lectureRoutes.delete('/:lectureId/materials/:materialId', requireAdmin, async (c) => {
  const { lectureId } = lectureIdParam.parse(c.req.param());
  const materialId = z.string().uuid().parse(c.req.param('materialId'));
  const database = db(c.env.DB);
  const material = await database.query.lectureMaterials.findFirst({
    where: and(eq(lectureMaterials.id, materialId), eq(lectureMaterials.lectureId, lectureId)),
  });
  if (!material) throw notFound('Material not found');
  await database.delete(lectureMaterials).where(eq(lectureMaterials.id, materialId));
  await c.env.STORAGE.delete(material.objectKey);
  return c.body(null, 204);
});
