export const DEVICE_RESTRICTION_ENABLED = 'DEVICE_RESTRICTION_ENABLED';
export const APP_VERSION = 'APP_VERSION';

export async function deviceRestrictionEnabled(env: Env): Promise<boolean> {
  const setting = await env.DB.prepare('SELECT enabled FROM app_settings WHERE key = ?')
    .bind(DEVICE_RESTRICTION_ENABLED).first<{ enabled: number }>();
  return setting?.enabled === 1;
}

export async function getAppVersion(env: Env): Promise<string | null> {
  const setting = await env.DB.prepare('SELECT value FROM app_settings WHERE key = ?')
    .bind(APP_VERSION).first<{ value: string | null }>();
  return setting?.value ?? null;
}
