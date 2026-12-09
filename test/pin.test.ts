import { describe, expect, it } from 'vitest';
import { asRecord, checkPin, createRecord, isPinFormat, isWeakPin, lockoutAfter, MAX_TRIES, withFailure, withSuccess } from '../src/pin';

describe('PIN format', () => {
  it('needs exactly six digits', () => {
    expect(isPinFormat('284913')).toBe(true);
    expect(isPinFormat('28491')).toBe(false);
    expect(isPinFormat('2849130')).toBe(false);
    expect(isPinFormat('28a913')).toBe(false);
  });

  it('rejects repeated digits and runs', () => {
    for (const pin of ['000000', '111111', '123456', '987654', '345678']) expect(isWeakPin(pin)).toBe(true);
    for (const pin of ['284913', '121212', '135791']) expect(isWeakPin(pin)).toBe(false);
  });
});

describe('hashing', () => {
  it('accepts the right PIN only, with a random salt', async () => {
    const rec = await createRecord('284913', 1000);
    expect(rec.hash).not.toContain('284913');
    expect(await checkPin(rec, '284913')).toBe(true);
    expect(await checkPin(rec, '284914')).toBe(false);
    const other = await createRecord('284913', 1000);
    expect(other.salt).not.toBe(rec.salt);
    expect(other.hash).not.toBe(rec.hash);
  });

  it('validates stored values', async () => {
    expect(asRecord(await createRecord('284913', 1000))).toBeDefined();
    expect(asRecord(null)).toBeUndefined();
    expect(asRecord({ v: 1, salt: 'x' })).toBeUndefined();
  });
});

describe('lockout', () => {
  it('starts after the allowed tries and doubles up to 15 minutes', () => {
    expect(lockoutAfter(MAX_TRIES - 1)).toBe(0);
    expect(lockoutAfter(MAX_TRIES)).toBe(30_000);
    expect(lockoutAfter(MAX_TRIES + 1)).toBe(60_000);
    expect(lockoutAfter(MAX_TRIES + 20)).toBe(15 * 60_000);
  });

  it('counts failures and clears them on success', async () => {
    let rec = await createRecord('284913', 1000);
    for (let i = 0; i < MAX_TRIES; i++) rec = withFailure(rec, 1000);
    expect(rec.fails).toBe(MAX_TRIES);
    expect(rec.until).toBe(1000 + 30_000);
    rec = withSuccess(rec);
    expect(rec.fails).toBeUndefined();
    expect(rec.until).toBeUndefined();
  });
});

describe('plain JavaScript PBKDF2', () => {
  it('matches WebCrypto', async () => {
    const { pbkdf2Sha256 } = await import('../src/pbkdf2');
    for (const [pw, salt, iter] of [['284913', 'saltsaltsaltsalt', 1], ['284913', 'abc', 2], ['password', 'salt', 4096]] as const) {
      const enc = new TextEncoder();
      const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
      const ref = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: iter }, key, 256));
      expect(pbkdf2Sha256(enc.encode(pw), enc.encode(salt), iter)).toEqual(ref);
    }
  });

  it('matches the RFC 7914 test vector', async () => {
    const { pbkdf2Sha256 } = await import('../src/pbkdf2');
    const enc = new TextEncoder();
    const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    expect(hex(pbkdf2Sha256(enc.encode('passwd'), enc.encode('salt'), 1))).toBe(
      '55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc',
    );
  });
});
