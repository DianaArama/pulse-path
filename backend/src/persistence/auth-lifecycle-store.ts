import type { PrismaClient } from '../generated/prisma/client.js';

export function normalizeEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) throw new Error('Invalid email address');
  return normalized;
}

export class AuthLifecycleStore {
  constructor(private readonly prisma: PrismaClient) {}

  async createAccount(email: string) {
    return this.prisma.account.create({ data: { email: normalizeEmail(email) } });
  }

  async findAccountByEmail(email: string) {
    return this.prisma.account.findUnique({ where: { email: normalizeEmail(email) } });
  }

  async rotateRefreshToken(input: {
    tokenHash: string;
    replacementHash: string;
    replacementId: string;
    now: Date;
    replacementExpiresAt: Date;
  }): Promise<'rotated' | 'reused' | 'invalid'> {
    return this.prisma.$transaction(async (tx) => {
      const token = await tx.refreshToken.findUnique({ where: { tokenHash: input.tokenHash } });
      if (!token || token.expiresAt <= input.now || token.revokedAt) return 'invalid';
      const session = await tx.authSession.findUnique({ where: { id: token.sessionId } });
      if (!session || session.revokedAt || session.idleExpiresAt <= input.now || session.absoluteExpiresAt <= input.now) return 'invalid';
      if (token.usedAt) {
        await tx.refreshToken.updateMany({ where: { familyId: token.familyId, revokedAt: null }, data: { revokedAt: input.now } });
        await tx.authSession.update({ where: { id: token.sessionId }, data: { revokedAt: input.now, revokeReason: 'refresh_reuse' } });
        return 'reused';
      }
      const marked = await tx.refreshToken.updateMany({ where: { id: token.id, usedAt: null, revokedAt: null }, data: { usedAt: input.now } });
      if (marked.count !== 1) return 'invalid';
      await tx.refreshToken.create({ data: { id: input.replacementId, sessionId: token.sessionId, familyId: token.familyId, tokenHash: input.replacementHash, expiresAt: input.replacementExpiresAt } });
      await tx.authSession.update({ where: { id: session.id }, data: { lastActivityAt: input.now, idleExpiresAt: new Date(Math.min(input.now.getTime() + 7 * 86400000, session.absoluteExpiresAt.getTime())) } });
      return 'rotated';
    }, { isolationLevel: 'Serializable' });
  }

  async revokeSession(sessionId: string, now: Date, reason = 'logout'): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.authSession.updateMany({ where: { id: sessionId, revokedAt: null }, data: { revokedAt: now, revokeReason: reason } });
      await tx.refreshToken.updateMany({ where: { sessionId, revokedAt: null }, data: { revokedAt: now } });
    });
  }

  async revokeAllAccountSessions(accountId: string, now: Date, reason: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.authSession.updateMany({ where: { accountId, revokedAt: null }, data: { revokedAt: now, revokeReason: reason } });
      await tx.refreshToken.updateMany({ where: { session: { accountId }, revokedAt: null }, data: { revokedAt: now } });
    });
  }

  async consumeEmailVerificationToken(tokenHash: string, now: Date): Promise<string | null> {
    return this.prisma.$transaction(async (tx) => {
      const token = await tx.emailVerificationToken.findUnique({ where: { tokenHash } });
      if (!token || token.usedAt || token.expiresAt <= now) return null;
      const consumed = await tx.emailVerificationToken.updateMany({ where: { id: token.id, usedAt: null }, data: { usedAt: now } });
      if (consumed.count !== 1) return null;
      await tx.account.update({ where: { id: token.accountId }, data: { emailVerifiedAt: now } });
      return token.accountId;
    }, { isolationLevel: 'Serializable' });
  }

  async consumeRecoveryTokenAndReplaceCredential(input: {
    tokenHash: string;
    passwordHash: string;
    now: Date;
  }): Promise<string | null> {
    return this.prisma.$transaction(async (tx) => {
      const token = await tx.passwordRecoveryToken.findUnique({ where: { tokenHash: input.tokenHash } });
      if (!token || token.usedAt || token.expiresAt <= input.now) return null;
      const consumed = await tx.passwordRecoveryToken.updateMany({ where: { id: token.id, usedAt: null }, data: { usedAt: input.now } });
      if (consumed.count !== 1) return null;
      await tx.credential.upsert({
        where: { accountId: token.accountId },
        create: { accountId: token.accountId, passwordHash: input.passwordHash, passwordChangedAt: input.now },
        update: { passwordHash: input.passwordHash, passwordChangedAt: input.now },
      });
      await tx.authSession.updateMany({ where: { accountId: token.accountId, revokedAt: null }, data: { revokedAt: input.now, revokeReason: 'password_recovery' } });
      await tx.refreshToken.updateMany({ where: { session: { accountId: token.accountId }, revokedAt: null }, data: { revokedAt: input.now } });
      return token.accountId;
    }, { isolationLevel: 'Serializable' });
  }
}
