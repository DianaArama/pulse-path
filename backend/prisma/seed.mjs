import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../dist/src/generated/prisma/client.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/pulsepath_test') {
  throw new Error('Refusing to seed: DATABASE_URL must target the isolated pulsepath_test database');
}

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
const accounts = [
  { email: 'alex.morgan@example.invalid', id: '11111111-1111-4111-8111-111111111111', profile: { name: 'Alex Morgan', ageYears: 32, activityLevel: 'Moderately active', primaryGoal: 'Build strength', stressLevel: 'Low' }, metrics: { heightCm: 178, weightKg: 76.4, targetWeightKg: 74, restingHeartRateBpm: 58 }, goals: { dailyMovementMinutes: 40, calorieTargetKcal: 2300, proteinTargetGrams: 140, sleepTargetMinutes: 460, stressGoal: 'Keep evening stress low' } },
  { email: 'jamie.chen@example.invalid', id: '22222222-2222-4222-8222-222222222222', profile: { name: 'Jamie Chen', ageYears: 28, activityLevel: 'Lightly active', primaryGoal: 'Improve recovery', stressLevel: 'Moderate' }, metrics: { heightCm: 165, weightKg: 61.2, targetWeightKg: 60, restingHeartRateBpm: 64 }, goals: { dailyMovementMinutes: 30, calorieTargetKcal: 1950, proteinTargetGrams: 105, sleepTargetMinutes: 480, stressGoal: 'Build a consistent wind-down routine' } },
];

try {
  for (const seed of accounts) {
    const account = await prisma.account.upsert({ where: { email: seed.email }, update: { emailVerifiedAt: new Date('2026-01-01T00:00:00Z') }, create: { email: seed.email, emailVerifiedAt: new Date('2026-01-01T00:00:00Z') } });
    const profile = await prisma.profile.upsert({ where: { id: seed.id }, update: seed.profile, create: { id: seed.id, accountId: account.id, ...seed.profile } });
    await prisma.profileMetrics.upsert({ where: { profileId: profile.id }, update: seed.metrics, create: { profileId: profile.id, ...seed.metrics } });
    await prisma.profileGoal.upsert({ where: { profileId: profile.id }, update: seed.goals, create: { profileId: profile.id, ...seed.goals } });
    for (let offset = 0; offset < 7; offset += 1) {
      const recordDate = new Date(Date.UTC(2026, 10, 11 + offset));
      const stress = { stressLevel: offset < 3 ? 'Low' : 'Moderate', energyLevel: offset % 2 ? 'Medium' : 'High', sleepQuality: offset < 5 ? 'Good' : 'Fair' };
      await prisma.movementDailyRecord.upsert({ where: { profileId_recordDate: { profileId: profile.id, recordDate } }, update: { activeMinutes: 25 + offset * 5 }, create: { profileId: profile.id, recordDate, activeMinutes: 25 + offset * 5 } });
      await prisma.stressCheckIn.upsert({ where: { profileId_recordDate: { profileId: profile.id, recordDate } }, update: stress, create: { profileId: profile.id, recordDate, ...stress } });
    }
  }
  console.log(`Seeded ${accounts.length} synthetic accounts and profiles in pulsepath_test`);
} finally {
  await prisma.$disconnect();
}
