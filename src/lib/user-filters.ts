import { z } from '@hono/zod-openapi';
import { paginationQuery } from './pagination';

export const ARABIC_SEARCH_REPLACEMENTS: ReadonlyArray<readonly [string, string]> = [
  ['أ', 'ا'],
  ['إ', 'ا'],
  ['آ', 'ا'],
  ['ٱ', 'ا'],
  ['ى', 'ي'],
  ['ة', 'ه'],
  ['ـ', ''],
  ['\u064b', ''],
  ['\u064c', ''],
  ['\u064d', ''],
  ['\u064e', ''],
  ['\u064f', ''],
  ['\u0650', ''],
  ['\u0651', ''],
  ['\u0652', ''],
  ['\u0670', ''],
];

export function normalizeSearchText(value: string): string {
  let result = value.toLowerCase();
  for (const [from, to] of ARABIC_SEARCH_REPLACEMENTS) {
    result = result.replaceAll(from, to);
  }
  return result;
}

export const adminUserFilters = paginationQuery.extend({
  search: z.string().trim().max(200).optional()
    .describe('Case-insensitive, Arabic-normalized multi-word search across user name or email (all space-separated terms must match)'),
  role: z.enum(['USER', 'ADMIN', 'SUPER_ADMIN']).optional().describe('Filter users by role'),
});
