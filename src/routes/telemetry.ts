import type { Handler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { ApiRouter } from '../openapi';
import { ApiError, badRequest } from '../lib/errors';
import type { TelemetryBatch } from '../lib/telemetry';
import { requireAuth } from '../middleware/auth';
import type { AppBindings } from '../types';

const recordBatch: Handler<AppBindings, string, { out: { json: TelemetryBatch } }> = async (c) => {
  // The strict OpenAPI schema validates the entire batch before the first log.
  const { platform, appVersion, network, events } = c.req.valid('json');
  for (const sample of events) {
    console.info(JSON.stringify({ event: 'mobile_performance', platform, appVersion, network, ...sample }));
  }
  return c.body(null, 204);
};

export const telemetryRoutes = new ApiRouter<AppBindings>('/telemetry');
telemetryRoutes.use('*', requireAuth);
telemetryRoutes.post('/', bodyLimit({
  maxSize: 16 * 1024,
  onError: () => { throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Telemetry exceeds 16 KiB'); },
}), async (c, next) => {
  if (!/^application\/json(?:;|$)/i.test(c.req.header('Content-Type') ?? '')) {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected application/json');
  }
  const { success } = await c.env.TELEMETRY_LIMIT.limit({ key: c.get('user').id });
  if (!success) throw new ApiError(429, 'RATE_LIMITED', 'Too many telemetry batches');
  // Cache the parsed body before OpenAPI validation so malformed JSON gets a 400.
  try {
    await c.req.json();
  } catch {
    throw badRequest('Malformed JSON');
  }
  await next();
}, recordBatch);
