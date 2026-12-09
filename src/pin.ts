// PIN lock: hashing, validation and lockout. Pure functions apart from WebCrypto.
//
// This only hides the card's interface: the data still reaches the browser through Home Assistant,
// so it keeps away someone who picks up an unlocked device, not someone with the HA session in a console.

export const PIN_LENGTH = 6;
/** wrong PINs allowed before the first lockout */
export const MAX_TRIES = 5;
const FIRST_LOCKOUT = 30_000;
const MAX_LOCKOUT = 15 * 60_000;
const ITERATIONS = 210_000;

export interface PinRecord {
  v: 1;
  /** base64 */
  salt: string;
  /** base64 PBKDF2-SHA-256 of the PIN */
  hash: string;
  iter: number;
  /** consecutive wrong PINs */
  fails?: number;
  /** epoch ms until which no PIN is accepted */
  until?: number;
}

export const isPinFormat = (pin: string) => new RegExp(`^\\d{${PIN_LENGTH}}$`).test(pin);

/** same digit repeated, or a run up or down (123456, 987654): the first things anyone tries */
export function isWeakPin(pin: string): boolean {
  const d = [...pin].map(Number);
  const steps = new Set(d.slice(1).map((x, i) => x - d[i]));
  return steps.size === 1 && [0, 1, -1].includes([...steps][0]);
}

import { pbkdf2Sha256 } from './pbkdf2';

const toB64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b)));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)) as Uint8Array<ArrayBuffer>;

async function derive(pin: string, salt: Uint8Array<ArrayBuffer>, iter: number): Promise<string> {
  // WebCrypto only exists in secure contexts (https or localhost); HA is often opened over plain http
  if (!globalThis.crypto?.subtle) return toB64(pbkdf2Sha256(new TextEncoder().encode(pin), salt, iter));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256);
  return toB64(bits);
}

export async function createRecord(pin: string, iter = ITERATIONS): Promise<PinRecord> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { v: 1, salt: toB64(salt), hash: await derive(pin, salt, iter), iter };
}

export async function checkPin(rec: PinRecord, pin: string): Promise<boolean> {
  const hash = await derive(pin, fromB64(rec.salt), rec.iter);
  // compare every character so the time taken does not depend on where they differ
  let diff = hash.length ^ rec.hash.length;
  for (let i = 0; i < Math.max(hash.length, rec.hash.length); i++) diff |= hash.charCodeAt(i) ^ rec.hash.charCodeAt(i);
  return diff === 0;
}

/** how long to refuse PINs after `fails` consecutive wrong ones: 30 s at 5, doubling each time, up to 15 min */
export function lockoutAfter(fails: number): number {
  if (fails < MAX_TRIES) return 0;
  return Math.min(MAX_LOCKOUT, FIRST_LOCKOUT * 2 ** (fails - MAX_TRIES));
}

export function withFailure(rec: PinRecord, now: number): PinRecord {
  const fails = (rec.fails ?? 0) + 1;
  const wait = lockoutAfter(fails);
  return { ...rec, fails, until: wait ? now + wait : undefined };
}

export function withSuccess(rec: PinRecord): PinRecord {
  const { fails: _f, until: _u, ...clean } = rec;
  return clean;
}

/** a stored value is usable only if it has the expected shape */
export function asRecord(v: unknown): PinRecord | undefined {
  const r = v as PinRecord | null | undefined;
  return r && r.v === 1 && typeof r.salt === 'string' && typeof r.hash === 'string' && r.iter > 0 ? r : undefined;
}
