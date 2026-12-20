import { getTableColumns, sql } from 'drizzle-orm';
import { modules } from '../db/schema';
import type { AuthUser } from '../types';

export type ModuleAccessStatus = 'default' | 'full_access' | 'pending' | 'approved';

// Correlate to the module in the current row. The explicit active-status
// predicate lets SQLite use bookings_one_active_per_user_module.
export function moduleAccessStatus(user: AuthUser) {
  if (user.role === 'ADMIN' || user.role === 'SUPER_ADMIN') return sql<ModuleAccessStatus>`'full_access'`;
  return sql<ModuleAccessStatus>`CASE
    WHEN modules.price_cents = 0 OR EXISTS (
      SELECT 1 FROM module_access WHERE user_id = ${user.id} AND module_id = modules.id
    ) THEN 'approved'
    WHEN EXISTS (
      SELECT 1 FROM booking_requests
      WHERE user_id = ${user.id} AND module_id = modules.id
        AND status IN ('PENDING', 'ACCEPTED') AND status = 'PENDING'
    ) THEN 'pending'
    ELSE 'default' END`;
}

export function moduleFields(user: AuthUser) {
  return { ...getTableColumns(modules), access_status: moduleAccessStatus(user).as('access_status') };
}
