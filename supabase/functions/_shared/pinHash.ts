import { argon2Verify, argon2id } from 'npm:hash-wasm@4.12.0';

const PIN_PATTERN = /^\d{4}$/;

// Tuned for Supabase Edge Function CPU (2s) and memory (~256 MB) limits.
const ARGON2_PARAMS = {
  parallelism: 1,
  iterations: 3,
  memorySize: 16384, // 16 MiB
  hashLength: 32,
} as const;

export function isValidPinFormat(value: unknown): value is string {
  return typeof value === 'string' && PIN_PATTERN.test(value);
}

export async function hashPin(pin: string): Promise<string> {
  if (!isValidPinFormat(pin)) {
    throw new Error('PIN must be exactly 4 numeric digits.');
  }

  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);

  return argon2id({
    password: pin,
    salt,
    parallelism: ARGON2_PARAMS.parallelism,
    iterations: ARGON2_PARAMS.iterations,
    memorySize: ARGON2_PARAMS.memorySize,
    hashLength: ARGON2_PARAMS.hashLength,
    outputType: 'encoded',
  });
}

export async function verifyPin(pin: string, encodedHash: string): Promise<boolean> {
  if (!isValidPinFormat(pin) || typeof encodedHash !== 'string') {
    return false;
  }

  if (!encodedHash.startsWith('$argon2id$')) {
    return false;
  }

  try {
    return await argon2Verify({
      password: pin,
      hash: encodedHash,
    });
  } catch {
    return false;
  }
}
