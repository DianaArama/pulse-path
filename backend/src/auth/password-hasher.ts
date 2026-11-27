import { hash, verify } from '@node-rs/argon2';

const ARGON2ID_OPTIONS = {
  algorithm: 2,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
};

export function validatePassword(password: string): void {
  if (password.length < 12 || password.length > 20 || /\s/.test(password)) {
    throw new Error('Password must be 12 to 20 characters and contain no whitespace');
  }
}

export async function hashPassword(password: string): Promise<string> {
  validatePassword(password);
  return hash(password, ARGON2ID_OPTIONS);
}

export async function verifyPassword(password: string, encodedHash: string): Promise<boolean> {
  return verify(encodedHash, password);
}
