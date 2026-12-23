import { asc, ne } from 'drizzle-orm';
import { db } from '../db/client';
import { modules } from '../db/schema';

const FACULTIES_CACHE_NAME = 'medly-catalog';
const FACULTIES_CACHE_KEY = 'https://medly-cache.internal/v1/faculties';
const FACULTIES_TTL_SECONDS = 60;

export async function getCachedFaculties(d1: D1Database): Promise<string[]> {
  const cache = await caches.open(FACULTIES_CACHE_NAME);
  const cached = await cache.match(FACULTIES_CACHE_KEY);
  if (cached) {
    return cached.json<string[]>();
  }

  // Older modules remain unassigned until an admin supplies their faculty name.
  const rows = await db(d1)
    .selectDistinct({ facultyName: modules.facultyName })
    .from(modules)
    .where(ne(modules.facultyName, ''))
    .orderBy(asc(modules.facultyName));

  const faculties = rows.map(({ facultyName }) => facultyName);
  await cache.put(
    FACULTIES_CACHE_KEY,
    new Response(JSON.stringify(faculties), {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': `public, max-age=${FACULTIES_TTL_SECONDS}`,
      },
    }),
  );
  return faculties;
}

export async function invalidateFacultiesCache(): Promise<void> {
  const cache = await caches.open(FACULTIES_CACHE_NAME);
  await cache.delete(FACULTIES_CACHE_KEY);
}
