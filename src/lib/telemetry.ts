import { z } from 'zod';

const timing = z.object({
  loadId: z.uuidv4().describe('Random UUID per screen navigation, never a device or user ID'),
  screen: z.enum(['startup', 'catalog', 'modules', 'lectures', 'lecture', 'materials', 'video', 'flashcards', 'quiz', 'bookings', 'profile']),
  durationMs: z.number().int().min(0).max(600_000),
  outcome: z.enum(['ok', 'error', 'timeout', 'cancelled', 'offline']),
  occurredAt: z.iso.datetime({ precision: 3 }).optional(),
}).strict();

export const telemetryBatch = z.object({
  platform: z.enum(['android', 'ios']),
  appVersion: z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}(?:\+\d{1,9})?$/),
  network: z.enum(['wifi', 'cellular', 'offline', 'other', 'unknown']),
  events: z.array(z.discriminatedUnion('kind', [
    timing.extend({
      kind: z.literal('screen'),
      requestCount: z.number().int().min(0).max(1000).optional(),
      cache: z.enum(['cold', 'warm', 'unknown']).optional(),
    }),
    timing.extend({
      kind: z.literal('request'),
      operation: z.enum(['faculties', 'years', 'semesters', 'subjects', 'modules', 'module', 'module_lectures',
        'lectures', 'lecture', 'materials', 'download', 'video', 'flashcards', 'progress', 'mcqs', 'bookings', 'me']),
      status: z.number().int().min(100).max(599).optional(),
      bytes: z.number().int().min(0).max(2_147_483_647).optional(),
      attempt: z.number().int().min(1).max(100).optional(),
      rayId: z.string().regex(/^[a-f0-9]{16}(?:-[A-Z]{3})?$/).optional(),
    }),
  ])).min(1).max(20),
}).strict();

export type TelemetryBatch = z.infer<typeof telemetryBatch>;
