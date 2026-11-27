import { createHmac, timingSafeEqual } from 'node:crypto';
import { LANGUAGES, type Language } from './config.js';

export interface Claims {
  mid: number;
  cid: number;
  lang: Language;
  exp: number;
}

function decode(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('auth failed');
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.toString('base64url') !== value) throw new Error('auth failed');
  return decoded;
}

export function verifyToken(token: string, secret: string, now = Date.now() / 1000): Claims {
  /* 본문과 서명 두 부분으로 나뉜 토큰만 허용 */
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error('auth failed');
  const [payload, signature] = parts as [string, string];

  /* 본문을 해석하기 전에 서명을 고정 시간 비교로 검증 */
  const received = decode(signature);
  const expected = createHmac('sha256', secret).update(payload).digest();
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    throw new Error('auth failed');
  }

  /* 서명된 본문도 객체 형태의 UTF-8 JSON만 허용 */
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decode(payload)));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('auth failed');
  }

  /* 회원, 대회, 언어와 만료 시각이 모두 유효한 클레임만 반환 */
  const claims = value as Record<string, unknown>;
  if (!Number.isSafeInteger(claims.mid) || (claims.mid as number) <= 0
    || !Number.isSafeInteger(claims.cid) || (claims.cid as number) <= 0
    || !Number.isSafeInteger(claims.exp) || (claims.exp as number) <= now
    || !LANGUAGES.includes(claims.lang as Language)) {
    throw new Error('auth failed');
  }
  return claims as unknown as Claims;
}
