import {timingSafeEqual} from 'node:crypto';

/**
 * Timing-safe bearer token comparison to prevent timing-based token guessing attacks.
 */
export function tokenMatches(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
