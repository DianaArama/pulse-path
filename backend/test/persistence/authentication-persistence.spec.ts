import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { hashPassword, validatePassword, verifyPassword } from '../../src/auth/password-hasher.js';
import { AuthLifecycleStore, normalizeEmail } from '../../src/persistence/auth-lifecycle-store.js';
import { PrismaClient } from '../../src/generated/prisma/client.js';

describe('PP0018 authentication persistence contract', () => {
  it('defines account email, credential, and lifecycle Prisma models', async () => {
    const schema = await readFile(resolve(process.cwd(), 'backend/prisma/schema.prisma'), 'utf8');
    expect(schema).toMatch(/email\s+String/i);
    expect(schema).toMatch(/model\s+Credential\b/i);
    expect(schema).toMatch(/model\s+AuthSession\b/i);
    expect(schema).toMatch(/model\s+RefreshToken\b/i);
    expect(schema).toMatch(/model\s+EmailVerificationToken\b/i);
    expect(schema).toMatch(/model\s+PasswordRecoveryToken\b/i);
  });

  it('adds a migration defining unique identity and hashed lifecycle token columns', async () => {
    const migration = resolve(process.cwd(), 'backend/prisma/migrations/20261118120000_authentication_persistence/migration.sql');
    const sql = await readFile(migration, 'utf8');
    expect(sql).toMatch(/CREATE UNIQUE INDEX.*email/i);
    expect(sql).toMatch(/token_hash/i);
    expect(sql).toMatch(/ON DELETE CASCADE/i);
  });

  const testDatabaseUrl = process.env.PULSEPATH_TEST_DATABASE_URL;
  const isolatedPool = (): Pool => {
    if (!testDatabaseUrl || new URL(testDatabaseUrl).pathname !== '/pulsepath_test') {
      throw new Error('PULSEPATH_TEST_DATABASE_URL must point to the isolated pulsepath_test database');
    }
    return new Pool({ connectionString: testDatabaseUrl });
  };

  it.skipIf(!testDatabaseUrl)('migrates an isolated database to the authentication schema', async () => {
    const pool = isolatedPool();
    try {
      await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
      const initial = await readFile(resolve(process.cwd(), 'backend/prisma/migrations/20261106180000_initial_profile_persistence/migration.sql'), 'utf8');
      const auth = await readFile(resolve(process.cwd(), 'backend/prisma/migrations/20261118120000_authentication_persistence/migration.sql'), 'utf8');
      await pool.query(initial);
      await pool.query(auth);
      const tables = await pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema='public'");
      expect(tables.rows.map((row) => row.table_name)).toEqual(expect.arrayContaining(['accounts','credentials','auth_sessions','refresh_tokens','email_verification_tokens','password_recovery_tokens']));
    } finally { await pool.end(); }
  });

  it.skipIf(!testDatabaseUrl)('upgrades existing PP0009 accounts and backfills unique legacy emails', async () => {
    const pool = isolatedPool();
    try {
      await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
      const initial = await readFile(resolve(process.cwd(), 'backend/prisma/migrations/20261106180000_initial_profile_persistence/migration.sql'), 'utf8');
      const auth = await readFile(resolve(process.cwd(), 'backend/prisma/migrations/20261118120000_authentication_persistence/migration.sql'), 'utf8');
      await pool.query(initial);
      const id = 'abcabcab-abca-4bca-8bca-abcabcabcabc';
      await pool.query('INSERT INTO accounts(id,created_at,updated_at) VALUES($1,now(),now())', [id]);
      await pool.query(auth);
      const row = await pool.query('SELECT email FROM accounts WHERE id=$1', [id]);
      expect(row.rows[0].email).toBe(`legacy-${id}@invalid.local`);
      await pool.query('DELETE FROM accounts WHERE id=$1', [id]);
    } finally { await pool.end(); }
  });

  it('normalizes email consistently', () => {
    expect(normalizeEmail('  Example.User@Example.Invalid ')).toBe('example.user@example.invalid');
    expect(() => normalizeEmail('not-an-email')).toThrow();
  });

  it.skipIf(!testDatabaseUrl)('persists synthetic account and lifecycle state across connections', async () => {
    const pool = isolatedPool();
    try {
      const account = await pool.query<{ id: string }>(
        `INSERT INTO accounts (id, email, email_verified_at, created_at, updated_at) VALUES (gen_random_uuid(), $1, NULL, now(), now()) RETURNING id`,
        ['pp0018-synthetic@example.invalid'],
      );
      const id = account.rows[0].id;
      const reopened = isolatedPool();
      try {
        const result = await reopened.query('SELECT email, email_verified_at FROM accounts WHERE id = $1', [id]);
        expect(result.rows[0]).toEqual({ email: 'pp0018-synthetic@example.invalid', email_verified_at: null });
      } finally {
        await reopened.end();
        await pool.query('DELETE FROM accounts WHERE id = $1', [id]);
      }
    } finally {
      await pool.end();
    }
  });

  it.skipIf(!testDatabaseUrl)('persists account state across an application process restart', async () => {
    const pool = isolatedPool();
    const email = 'pp0018-process-restart@example.invalid';
    let accountId: string | undefined;
    try {
      const inserted = await pool.query<{ id: string }>(
        'INSERT INTO accounts (id, email, email_verified_at, created_at, updated_at) VALUES (gen_random_uuid(), $1, NULL, now(), now()) RETURNING id',
        [email],
      );
      accountId = inserted.rows[0].id;

      const child = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `import { Pool } from 'pg';
            const pool = new Pool({ connectionString: process.env.PULSEPATH_TEST_DATABASE_URL });
            try {
              const result = await pool.query('SELECT email FROM accounts WHERE id = $1', [process.env.PP0018_ACCOUNT_ID]);
              if (result.rows[0]?.email) process.stdout.write(result.rows[0].email);
              else process.exitCode = 2;
            } finally { await pool.end(); }`,
        ],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
          env: {
            ...process.env,
            PULSEPATH_TEST_DATABASE_URL: testDatabaseUrl,
            PP0018_ACCOUNT_ID: accountId,
          },
          timeout: 15_000,
        },
      );

      expect(child.error).toBeUndefined();
      expect(child.status).toBe(0);
      expect(child.stderr).toBe('');
      expect(child.stdout).toBe(email);
    } finally {
      if (accountId) await pool.query('DELETE FROM accounts WHERE id = $1', [accountId]);
      await pool.end();
    }
  });

  it.skipIf(!testDatabaseUrl)('enforces unique normalized email and token hashes', async () => {
    const pool = isolatedPool();
    try {
      const first = await pool.query(`INSERT INTO accounts (id,email,email_verified_at,created_at,updated_at) VALUES (gen_random_uuid(),'dupe@example.invalid',NULL,now(),now()) RETURNING id`);
      await expect(pool.query(`INSERT INTO accounts (id,email,email_verified_at,created_at,updated_at) VALUES (gen_random_uuid(),'dupe@example.invalid',NULL,now(),now())`)).rejects.toMatchObject({ code: '23505' });
      await pool.query('INSERT INTO email_verification_tokens(id,account_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,$2,now()+interval \'1 day\')', [first.rows[0].id,'a'.repeat(64)]);
      await expect(pool.query('INSERT INTO email_verification_tokens(id,account_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,$2,now()+interval \'1 day\')', [first.rows[0].id,'a'.repeat(64)])).rejects.toMatchObject({ code: '23505' });
      const session = await pool.query('INSERT INTO auth_sessions(id,account_id,idle_expires_at,absolute_expires_at) VALUES(gen_random_uuid(),$1,now()+interval \'1 day\',now()+interval \'30 days\') RETURNING id', [first.rows[0].id]);
      await pool.query('INSERT INTO refresh_tokens(id,session_id,family_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,gen_random_uuid(),$2,now()+interval \'1 day\')', [session.rows[0].id,'b'.repeat(64)]);
      await expect(pool.query('INSERT INTO refresh_tokens(id,session_id,family_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,gen_random_uuid(),$2,now()+interval \'1 day\')', [session.rows[0].id,'b'.repeat(64)])).rejects.toMatchObject({ code: '23505' });
      await pool.query('INSERT INTO password_recovery_tokens(id,account_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,$2,now()+interval \'1 day\')', [first.rows[0].id,'c'.repeat(64)]);
      await expect(pool.query('INSERT INTO password_recovery_tokens(id,account_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,$2,now()+interval \'1 day\')', [first.rows[0].id,'c'.repeat(64)])).rejects.toMatchObject({ code: '23505' });
      await pool.query('DELETE FROM accounts WHERE id=$1', [first.rows[0].id]);
    } finally { await pool.end(); }
  });

  it.skipIf(!testDatabaseUrl)('logout revokes session and refresh tokens atomically', async () => {
    const pool = isolatedPool();
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: testDatabaseUrl! }) });
    const accountId='10101010-1010-4010-8010-101010101010'; const sessionId='20202020-2020-4020-8020-202020202020';
    try {
      await pool.query('INSERT INTO accounts(id,email,created_at,updated_at) VALUES($1,$2,now(),now())',[accountId,'logout@example.invalid']);
      await pool.query('INSERT INTO auth_sessions(id,account_id,idle_expires_at,absolute_expires_at) VALUES($1,$2,now()+interval \'1 day\',now()+interval \'30 days\')',[sessionId,accountId]);
      await pool.query('INSERT INTO refresh_tokens(id,session_id,family_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,gen_random_uuid(),$2,now()+interval \'1 day\')',[sessionId,'c'.repeat(64)]);
      await new AuthLifecycleStore(prisma).revokeSession(sessionId,new Date());
      const state=await pool.query('SELECT s.revoked_at,r.revoked_at token_revoked FROM auth_sessions s JOIN refresh_tokens r ON r.session_id=s.id WHERE s.id=$1',[sessionId]);
      expect(state.rows[0].revoked_at).toBeTruthy(); expect(state.rows[0].token_revoked).toBeTruthy();
    } finally { await pool.query('DELETE FROM accounts WHERE id=$1',[accountId]); await prisma.$disconnect(); await pool.end(); }
  });

  it.skipIf(!testDatabaseUrl)('rotates refresh tokens atomically and revokes the session on reuse', async () => {
    const pool = isolatedPool();
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: testDatabaseUrl! }) });
    const accountId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const sessionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const familyId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const originalTokenId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const nextTokenId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const now = new Date();
    try {
      await pool.query(`INSERT INTO accounts(id,email,created_at,updated_at) VALUES($1,'rotation@example.invalid',now(),now())`, [accountId]);
      await pool.query(`INSERT INTO auth_sessions(id,account_id,idle_expires_at,absolute_expires_at) VALUES($1,$2,now()+interval '1 day',now()+interval '30 days')`, [sessionId, accountId]);
      await pool.query(`INSERT INTO refresh_tokens(id,session_id,family_id,token_hash,expires_at) VALUES($1,$2,$3,$4,$5)`, [originalTokenId,sessionId,familyId,'a'.repeat(64),new Date(now.getTime()+86400000)]);
      const store = new AuthLifecycleStore(prisma);
      const first = await store.rotateRefreshToken({ tokenHash:'a'.repeat(64), replacementHash:'b'.repeat(64), replacementId:nextTokenId, now, replacementExpiresAt:new Date(now.getTime()+86400000) });
      expect(first).toBe('rotated');
      const updatedSession = await pool.query('SELECT last_activity_at,idle_expires_at,absolute_expires_at FROM auth_sessions WHERE id=$1',[sessionId]);
      expect(updatedSession.rows[0].last_activity_at.getTime()).toBeGreaterThan(0);
      expect(updatedSession.rows[0].idle_expires_at.getTime()).toBeGreaterThan(now.getTime()+6*86400000);
      expect(updatedSession.rows[0].idle_expires_at.getTime()).toBeLessThanOrEqual(updatedSession.rows[0].absolute_expires_at.getTime());
      const replay = await store.rotateRefreshToken({ tokenHash:'a'.repeat(64), replacementHash:'f'.repeat(64), replacementId:'ffffffff-ffff-4fff-8fff-ffffffffffff', now, replacementExpiresAt:new Date(now.getTime()+86400000) });
      expect(replay).toBe('reused');
      const status = await pool.query('SELECT revoked_at FROM auth_sessions WHERE id=$1', [sessionId]);
      expect(status.rows[0].revoked_at).toBeTruthy();
    } finally {
      await pool.query('DELETE FROM accounts WHERE id=$1', [accountId]);
      await prisma.$disconnect();
      await pool.end();
    }
  });

  it.skipIf(!testDatabaseUrl)('rejects expired sessions and lifecycle tokens', async () => {
    const pool=isolatedPool(); const prisma=new PrismaClient({adapter:new PrismaPg({connectionString:testDatabaseUrl!})});
    const accountId='56565656-5656-4565-8565-565656565656'; const sessionId='67676767-6767-4676-8676-676767676767';
    const clock=await pool.query<{now:Date}>('SELECT now()'); const now=new Date(clock.rows[0].now.getTime()+3*60*60*1000);
    try {
      await pool.query('INSERT INTO accounts(id,email,created_at,updated_at) VALUES($1,$2,now(),now())',[accountId,'expired@example.invalid']);
      await pool.query('INSERT INTO auth_sessions(id,account_id,idle_expires_at,absolute_expires_at) VALUES($1,$2,now()-interval \'1 second\',now()+interval \'1 day\')',[sessionId,accountId]);
      await pool.query('INSERT INTO refresh_tokens(id,session_id,family_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,gen_random_uuid(),$2,$3)',[sessionId,'9'.repeat(64),new Date(now.getTime()+3600000)]);
      await pool.query('INSERT INTO email_verification_tokens(id,account_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,$2,now()-interval \'1 second\')',[accountId,'8'.repeat(64)]);
      await pool.query('INSERT INTO password_recovery_tokens(id,account_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,$2,now()-interval \'1 second\')',[accountId,'7'.repeat(64)]);
      const store=new AuthLifecycleStore(prisma);
      await expect(store.rotateRefreshToken({tokenHash:'9'.repeat(64),replacementHash:'6'.repeat(64),replacementId:'78787878-7878-4787-8787-787878787878',now,replacementExpiresAt:new Date(now.getTime()+3600000)})).resolves.toBe('invalid');
      await expect(store.consumeEmailVerificationToken('8'.repeat(64),now)).resolves.toBeNull();
      await expect(store.consumeRecoveryTokenAndReplaceCredential({tokenHash:'7'.repeat(64),passwordHash:'$argon2id$synthetic',now})).resolves.toBeNull();
    } finally { await pool.query('DELETE FROM accounts WHERE id=$1',[accountId]); await prisma.$disconnect(); await pool.end(); }
  });

  it.skipIf(!testDatabaseUrl)('rejects expired refresh tokens and absolute-expired sessions', async () => {
    const pool=isolatedPool(); const prisma=new PrismaClient({adapter:new PrismaPg({connectionString:testDatabaseUrl!})});
    const accountId='90909090-9090-4090-8090-909090909090'; const sessionId='91919191-9191-4191-8191-919191919191';
    try {
      await pool.query('INSERT INTO accounts(id,email,created_at,updated_at) VALUES($1,$2,now(),now())',[accountId,'absolute-expired@example.invalid']);
      await pool.query('INSERT INTO auth_sessions(id,account_id,idle_expires_at,absolute_expires_at) VALUES($1,$2,now()+interval \'1 day\',now()-interval \'1 second\')',[sessionId,accountId]);
      await pool.query('INSERT INTO refresh_tokens(id,session_id,family_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,gen_random_uuid(),$2,$3)',[sessionId,'5'.repeat(64),new Date('2000-01-01T00:00:00Z')]);
      const store=new AuthLifecycleStore(prisma); const nowDb=new Date('2026-01-01T00:00:00Z');
      await expect(store.rotateRefreshToken({tokenHash:'5'.repeat(64),replacementHash:'4'.repeat(64),replacementId:'92929292-9292-4292-8292-929292929292',now:nowDb,replacementExpiresAt:new Date(nowDb.getTime()+3600000)})).resolves.toBe('invalid');
    } finally { await pool.query('DELETE FROM accounts WHERE id=$1',[accountId]); await prisma.$disconnect(); await pool.end(); }
  });

  it.skipIf(!testDatabaseUrl)('rejects an expired refresh token when its session is active', async () => {
    const pool=isolatedPool(); const prisma=new PrismaClient({adapter:new PrismaPg({connectionString:testDatabaseUrl!})});
    const accountId='93939393-9393-4393-8393-939393939393'; const sessionId='94949494-9494-4494-8494-949494949494';
    try {
      await pool.query('INSERT INTO accounts(id,email,created_at,updated_at) VALUES($1,$2,now(),now())',[accountId,'expired-refresh-only@example.invalid']);
      await pool.query('INSERT INTO auth_sessions(id,account_id,idle_expires_at,absolute_expires_at) VALUES($1,$2,now()+interval \'7 days\',now()+interval \'30 days\')',[sessionId,accountId]);
      await pool.query('INSERT INTO refresh_tokens(id,session_id,family_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,gen_random_uuid(),$2,timestamptz \'2000-01-01 00:00:00+00\')',[sessionId,'3'.repeat(64)]);
      const store=new AuthLifecycleStore(prisma); const now=new Date('2026-01-01T00:00:00Z');
      await expect(store.rotateRefreshToken({tokenHash:'3'.repeat(64),replacementHash:'2'.repeat(64),replacementId:'95959595-9595-4595-8595-959595959595',now,replacementExpiresAt:new Date('2026-02-01T00:00:00Z')})).resolves.toBe('invalid');
    } finally { await pool.query('DELETE FROM accounts WHERE id=$1',[accountId]); await prisma.$disconnect(); await pool.end(); }
  });

  it.skipIf(!testDatabaseUrl)('rejects an absolute-expired session when its refresh token is active', async () => {
    const pool=isolatedPool(); const prisma=new PrismaClient({adapter:new PrismaPg({connectionString:testDatabaseUrl!})});
    const accountId='96969696-9696-4696-8696-969696969696'; const sessionId='97979797-9797-4797-8797-979797979797';
    try {
      await pool.query('INSERT INTO accounts(id,email,created_at,updated_at) VALUES($1,$2,now(),now())',[accountId,'expired-absolute-only@example.invalid']);
      await pool.query('INSERT INTO auth_sessions(id,account_id,idle_expires_at,absolute_expires_at) VALUES($1,$2,now()+interval \'7 days\',timestamptz \'2000-01-01 00:00:00+00\')',[sessionId,accountId]);
      await pool.query('INSERT INTO refresh_tokens(id,session_id,family_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,gen_random_uuid(),$2,now()+interval \'1 day\')',[sessionId,'1'.repeat(64)]);
      const store=new AuthLifecycleStore(prisma); const now=new Date('2026-01-01T00:00:00Z');
      await expect(store.rotateRefreshToken({tokenHash:'1'.repeat(64),replacementHash:'0'.repeat(64),replacementId:'98989898-9898-4898-8898-989898989898',now,replacementExpiresAt:new Date('2026-02-01T00:00:00Z')})).resolves.toBe('invalid');
    } finally { await pool.query('DELETE FROM accounts WHERE id=$1',[accountId]); await prisma.$disconnect(); await pool.end(); }
  });

  it.skipIf(!testDatabaseUrl)('consumes verification and recovery tokens once and revokes sessions on recovery', async () => {
    const pool = isolatedPool();
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: testDatabaseUrl! }) });
    const accountId = '12121212-1212-4212-8212-121212121212';
    const sessionId = '34343434-3434-4434-8434-343434343434';
    const now = new Date();
    try {
      await pool.query(`INSERT INTO accounts(id,email,created_at,updated_at) VALUES($1,'consume@example.invalid',now(),now())`, [accountId]);
      await pool.query(`INSERT INTO email_verification_tokens(id,account_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,$2,$3)`, [accountId,'1'.repeat(64),new Date(now.getTime()+3600000)]);
      await pool.query(`INSERT INTO password_recovery_tokens(id,account_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,$2,$3)`, [accountId,'2'.repeat(64),new Date(now.getTime()+3600000)]);
      await pool.query(`INSERT INTO auth_sessions(id,account_id,idle_expires_at,absolute_expires_at) VALUES($1,$2,$3,$3)`, [sessionId,accountId,new Date(now.getTime()+86400000)]);
      const store = new AuthLifecycleStore(prisma);
      expect(await store.consumeEmailVerificationToken('1'.repeat(64), now)).toBe(accountId);
      expect(await store.consumeEmailVerificationToken('1'.repeat(64), now)).toBeNull();
      expect(await store.consumeRecoveryTokenAndReplaceCredential({ tokenHash:'2'.repeat(64), passwordHash:'$argon2id$synthetic', now })).toBe(accountId);
      expect(await store.consumeRecoveryTokenAndReplaceCredential({ tokenHash:'2'.repeat(64), passwordHash:'$argon2id$synthetic', now })).toBeNull();
      const state = await pool.query('SELECT revoked_at, revoke_reason FROM auth_sessions WHERE id=$1', [sessionId]);
      expect(state.rows[0].revoked_at).toBeTruthy();
      expect(state.rows[0].revoke_reason).toBe('password_recovery');
    } finally {
      await pool.query('DELETE FROM accounts WHERE id=$1', [accountId]);
      await prisma.$disconnect();
      await pool.end();
    }
  });

  it.skipIf(!testDatabaseUrl)('cascades account deletion across owned data while preserving other accounts', async () => {
    const pool = isolatedPool();
    const first = 'abababab-abab-4bab-8bab-abababababab';
    const second = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd';
    const profileId = 'dededede-dede-4ede-8ede-dededededede';
    try {
      await pool.query(`INSERT INTO accounts(id,email,created_at,updated_at) VALUES($1,'delete-a@example.invalid',now(),now()),($2,'delete-b@example.invalid',now(),now())`, [first,second]);
      await pool.query(`INSERT INTO profiles(id,account_id,name,age_years,activity_level,primary_goal,stress_level,created_at,updated_at) VALUES($1,$2,'Synthetic',30,'Active','Health','Low',now(),now())`, [profileId,first]);
      await pool.query(`INSERT INTO movement_daily_records(id,profile_id,record_date,active_minutes) VALUES(gen_random_uuid(),$1,current_date,30)`, [profileId]);
      await pool.query(`INSERT INTO credentials(account_id,password_hash,updated_at) VALUES($1,'$argon2id$synthetic',now())`, [first]);
      await pool.query(`INSERT INTO auth_sessions(id,account_id,idle_expires_at,absolute_expires_at) VALUES(gen_random_uuid(),$1,now()+interval '1 day',now()+interval '30 days')`, [first]);
      const session = await pool.query('SELECT id FROM auth_sessions WHERE account_id=$1', [first]);
      await pool.query(`INSERT INTO refresh_tokens(id,session_id,family_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,gen_random_uuid(),$2,now()+interval '1 day')`, [session.rows[0].id,'d'.repeat(64)]);
      await pool.query(`INSERT INTO email_verification_tokens(id,account_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,$2,now()+interval '1 day')`, [first,'e'.repeat(64)]);
      await pool.query(`INSERT INTO password_recovery_tokens(id,account_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,$2,now()+interval '1 day')`, [first,'f'.repeat(64)]);
      await pool.query(`INSERT INTO profile_metrics(profile_id,height_cm,weight_kg,target_weight_kg,resting_heart_rate_bpm,updated_at) VALUES($1,170,70,68,60,now())`, [profileId]);
      await pool.query(`INSERT INTO profile_goals(profile_id,daily_movement_minutes,calorie_target_kcal,protein_target_grams,sleep_target_minutes,stress_goal,updated_at) VALUES($1,30,2000,100,480,'low',now())`, [profileId]);
      await pool.query(`INSERT INTO stress_check_ins(id,profile_id,record_date,stress_level,energy_level,sleep_quality) VALUES(gen_random_uuid(),$1,current_date,'Low','High','Good')`, [profileId]);
      await pool.query('DELETE FROM accounts WHERE id=$1', [first]);
      const remaining = await pool.query('SELECT email FROM accounts');
      expect(remaining.rows).toEqual([{ email: 'delete-b@example.invalid' }]);
      const owned = await pool.query(`SELECT
        (SELECT count(*) FROM profiles WHERE account_id=$1) +
        (SELECT count(*) FROM profile_metrics WHERE profile_id=$2) +
        (SELECT count(*) FROM profile_goals WHERE profile_id=$2) +
        (SELECT count(*) FROM movement_daily_records WHERE profile_id=$2) +
        (SELECT count(*) FROM stress_check_ins WHERE profile_id=$2) +
        (SELECT count(*) FROM credentials WHERE account_id=$1) +
        (SELECT count(*) FROM auth_sessions WHERE account_id=$1) +
        (SELECT count(*) FROM refresh_tokens WHERE session_id IN (SELECT id FROM auth_sessions WHERE account_id=$1)) +
        (SELECT count(*) FROM email_verification_tokens WHERE account_id=$1) +
        (SELECT count(*) FROM password_recovery_tokens WHERE account_id=$1) AS count`, [first, profileId]);
      expect(Number(owned.rows[0].count)).toBe(0);
    } finally {
      await pool.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[first,second]]);
      await pool.end();
    }
  });

  it('documents no raw-password or raw-token columns in the schema', async () => {
    const schema = await readFile(resolve(process.cwd(), 'backend/prisma/schema.prisma'), 'utf8');
    expect(schema).not.toMatch(/\b(password|refresh_token|verification_token|recovery_token)\s+String\b/i);
    expect(schema).toMatch(/passwordHash|password_hash/i);
  });

  it('enforces the approved password length and whitespace policy', () => {
    expect(() => validatePassword('short')).toThrow();
    expect(() => validatePassword('valid password 1')).toThrow();
    expect(() => validatePassword('thispasswordiswaytoolong')).toThrow();
    expect(() => validatePassword('ValidPassword1')).not.toThrow();
  });

  it('hashes passwords with Argon2id and verifies without storing plaintext', async () => {
    const password = 'ValidPassword1';
    const passwordHash = await hashPassword(password);
    expect(passwordHash).toMatch(/^\$argon2id\$/);
    expect(passwordHash).not.toContain(password);
    await expect(verifyPassword(password, passwordHash)).resolves.toBe(true);
    await expect(verifyPassword('DifferentPassword1', passwordHash)).resolves.toBe(false);
  });
});
