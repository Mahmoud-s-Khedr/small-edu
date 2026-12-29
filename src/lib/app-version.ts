import { ApiError } from './errors';

export const APP_VERSION_PATTERN = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?:\+(\d{1,9}))?$/;

export type ParsedAppVersion = {
  major: number;
  minor: number;
  patch: number;
  build: number | null;
};

export function parseAppVersion(raw: string | null | undefined): ParsedAppVersion | null {
  if (!raw) return null;
  const match = APP_VERSION_PATTERN.exec(raw.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    build: match[4] !== undefined ? Number(match[4]) : null,
  };
}

/**
 * Compares a presented client version against a required minimum version.
 * Returns < 0 if presented < minimum, 0 if equal, > 0 if presented > minimum.
 * If minimum omits a +build number, any +build on the same major.minor.patch satisfies it.
 * If minimum specifies a +build number, a missing +build on presented is treated as older.
 */
export function compareAppVersions(presented: ParsedAppVersion, minimum: ParsedAppVersion): number {
  if (presented.major !== minimum.major) return presented.major - minimum.major;
  if (presented.minor !== minimum.minor) return presented.minor - minimum.minor;
  if (presented.patch !== minimum.patch) return presented.patch - minimum.patch;
  if (minimum.build === null) return 0;
  if (presented.build === null) return -1;
  return presented.build - minimum.build;
}

export function checkAppVersion(minVersion: string, presented: string | undefined): void {
  const minimum = parseAppVersion(minVersion);
  if (!minimum) return;
  const client = parseAppVersion(presented);
  if (!client || compareAppVersions(client, minimum) < 0) {
    throw new ApiError(426, 'APP_UPDATE_REQUIRED', 'Please update the app to the latest version to continue.');
  }
}
