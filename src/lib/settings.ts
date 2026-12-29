export const DEVICE_RESTRICTION_ENABLED = 'DEVICE_RESTRICTION_ENABLED';
export const APP_VERSION = 'APP_VERSION';

export async function deviceRestrictionEnabled(env: Env): Promise<boolean> {
  const setting = await env.DB.prepare('SELECT enabled FROM app_settings WHERE key = ?')
    .bind(DEVICE_RESTRICTION_ENABLED).first<{ enabled: number }>();
  return setting?.enabled === 1;
}

export type AppVersionSetting = {
  version: string | null;
  enforced: boolean;
};

export async function getAppVersionSetting(env: Env): Promise<AppVersionSetting> {
  const setting = await env.DB.prepare('SELECT value, enabled FROM app_settings WHERE key = ?')
    .bind(APP_VERSION).first<{ value: string | null; enabled: number }>();
  return {
    version: setting?.value ?? null,
    enforced: setting ? setting.enabled === 1 : true,
  };
}

export async function getAppVersion(env: Env): Promise<string | null> {
  return (await getAppVersionSetting(env)).version;
}
