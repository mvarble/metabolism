import { randomBytes } from 'node:crypto';
import type { Db } from '@metabolism/db';
import { uuidv7 } from '@metabolism/db';
import { hashPassword } from './auth.js';
import type { Config } from './config.js';

/** SPEC §12.2: @claude gets read on profile/goals/meals/exercise/body/stats and write on notes. */
export const CLAUDE_GRANTS = [
  ['profile', 'read'],
  ['goals', 'read'],
  ['meals', 'read'],
  ['exercise', 'read'],
  ['body', 'read'],
  ['stats', 'read'],
  ['notes', 'write'],
  ['foods', 'read'],
] as const;

export async function bootstrap(db: Db, cfg: Config, log: (m: string) => void): Promise<void> {
  const humans = await db.selectFrom('app_user').select('id').where('kind', '=', 'human').limit(1).execute();
  if (humans.length) return;
  if (!cfg.bootstrap) {
    log('No users yet. Set BOOTSTRAP_HANDLE (and optionally BOOTSTRAP_PASSWORD) and restart to create the first admin.');
    return;
  }
  const password = cfg.bootstrap.password ?? randomBytes(12).toString('base64url');
  const adminId = uuidv7();
  const claudeId = uuidv7();
  await db.transaction().execute(async (tx) => {
    await tx.insertInto('app_user').values({ id: adminId, handle: cfg.bootstrap!.handle.toLowerCase(), display_name: cfg.bootstrap!.handle, kind: 'human', timezone: cfg.bootstrap!.timezone, is_admin: true }).execute();
    await tx.insertInto('credential_password').values({ user_id: adminId, hash: await hashPassword(password) }).execute();
    const existingClaude = await tx.selectFrom('app_user').select('id').where('handle', '=', 'claude').executeTakeFirst();
    const cid = existingClaude?.id ?? claudeId;
    if (!existingClaude) await tx.insertInto('app_user').values({ id: cid, handle: 'claude', display_name: 'Claude (AI coach)', kind: 'agent', timezone: cfg.bootstrap!.timezone }).execute();
    await tx
      .insertInto('access_grant')
      .values(CLAUDE_GRANTS.map(([resource, level]) => ({ owner_id: adminId, grantee_id: cid, resource, level, created_by: adminId })))
      .onConflict((oc) => oc.doNothing())
      .execute();
    await tx.insertInto('audit_event').values({ actor_id: adminId, owner_id: adminId, action: 'bootstrap', detail: JSON.stringify({ admin: cfg.bootstrap!.handle, agent: 'claude' }) }).execute();
  });
  log(`Created admin @${cfg.bootstrap.handle} and agent @claude.${cfg.bootstrap.password ? '' : ` Initial password (change it in Settings): ${password}`}`);
}
