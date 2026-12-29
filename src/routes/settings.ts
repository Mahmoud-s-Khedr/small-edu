import { z } from 'zod';
import { ApiRouter } from '../openapi';
import { parseAppVersion } from '../lib/app-version';
import { badRequest } from '../lib/errors';
import { APP_VERSION, DEVICE_RESTRICTION_ENABLED, deviceRestrictionEnabled, getAppVersion, getAppVersionSetting } from '../lib/settings';
import { appVersionEnforcementInput, appVersionInput } from '../lib/validation';
import { requireAuthAllowOutdatedApp, requireAdmin, requireSuperAdmin } from '../middleware/auth';
import type { AppBindings } from '../types';

export const appVersionRoutes = new ApiRouter<AppBindings>('/app-version');

appVersionRoutes.get('/', async (c) =>
  c.json({ data: { version: await getAppVersion(c.env) } }));

export const adminSettingsRoutes = new ApiRouter<AppBindings>('/admin/settings');
adminSettingsRoutes.use('*', requireAuthAllowOutdatedApp, requireAdmin);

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

adminSettingsRoutes.get('/app-version', async (c) =>
  c.json({ data: await getAppVersionSetting(c.env) }));

adminSettingsRoutes.put('/app-version', requireSuperAdmin, async (c) => {
  const { version } = appVersionInput.parse(await c.req.json());
  const current = await getAppVersionSetting(c.env);
  if (current.enforced && !parseAppVersion(version)) {
    throw badRequest('Version must be semantic (e.g. 1.2.0 or 1.2.0+5) while app version enforcement is enabled');
  }
  await c.env.DB.prepare(`INSERT INTO app_settings (key, enabled, value, updated_at) VALUES (?, 1, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .bind(APP_VERSION, version, Date.now()).run();
  console.info(JSON.stringify({ action: 'app_version_updated', actorId: c.get('user').id, version }));
  return c.json({ data: { version } });
});

adminSettingsRoutes.patch('/app-version', requireSuperAdmin, async (c) => {
  const { enforced } = appVersionEnforcementInput.parse(await c.req.json());
  const current = await getAppVersionSetting(c.env);
  if (enforced && !parseAppVersion(current.version)) {
    throw badRequest('Set a valid semantic app version (e.g. 1.2.0) before enabling version enforcement');
  }
  await c.env.DB.prepare(`INSERT INTO app_settings (key, enabled, value, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`)
    .bind(APP_VERSION, enforced ? 1 : 0, current.version, Date.now()).run();
  console.info(JSON.stringify({ action: 'app_version_enforcement_updated', actorId: c.get('user').id, enforced, version: current.version }));
  return c.json({ data: { version: current.version, enforced } });
});
