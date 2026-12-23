import { z } from 'zod';
import { ApiRouter } from '../openapi';
import { APP_VERSION, DEVICE_RESTRICTION_ENABLED, deviceRestrictionEnabled, getAppVersion } from '../lib/settings';
import { appVersionInput } from '../lib/validation';
import { requireAuth, requireAdmin, requireSuperAdmin } from '../middleware/auth';
import type { AppBindings } from '../types';

export const appVersionRoutes = new ApiRouter<AppBindings>('/app-version');

appVersionRoutes.get('/', async (c) =>
  c.json({ data: { version: await getAppVersion(c.env) } }));

export const adminSettingsRoutes = new ApiRouter<AppBindings>('/admin/settings');
adminSettingsRoutes.use('*', requireAuth, requireAdmin);

adminSettingsRoutes.get('/device-restriction', async (c) =>
  c.json({ data: { DEVICE_RESTRICTION_ENABLED: await deviceRestrictionEnabled(c.env) } }));

adminSettingsRoutes.patch('/device-restriction', async (c) => {
  const { DEVICE_RESTRICTION_ENABLED: enabled } = z.object({ DEVICE_RESTRICTION_ENABLED: z.boolean() }).strict().parse(await c.req.json());
  await c.env.DB.prepare(`INSERT INTO app_settings (key, enabled, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`)
    .bind(DEVICE_RESTRICTION_ENABLED, enabled ? 1 : 0, Date.now()).run();
  console.info(JSON.stringify({ action: 'device_restriction_updated', actorId: c.get('user').id, enabled }));
  return c.json({ data: { DEVICE_RESTRICTION_ENABLED: enabled } });
});

adminSettingsRoutes.put('/app-version', requireSuperAdmin, async (c) => {
  const { version } = appVersionInput.parse(await c.req.json());
  await c.env.DB.prepare(`INSERT INTO app_settings (key, enabled, value, updated_at) VALUES (?, 0, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .bind(APP_VERSION, version, Date.now()).run();
  console.info(JSON.stringify({ action: 'app_version_updated', actorId: c.get('user').id, version }));
  return c.json({ data: { version } });
});
