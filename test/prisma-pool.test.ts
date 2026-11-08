import { describe, expect, it } from 'vitest';
import { withPoolDefaults } from '../src/lib/prisma.js';

const BASE = 'postgresql://user:pass@aws-0-us-west-2.pooler.supabase.com:5432/postgres';

describe('limite do pool de conexões do Prisma', () => {
  it('acrescenta connection_limit e pool_timeout quando a URL não traz', () => {
    expect(withPoolDefaults(BASE, 5)).toBe(`${BASE}?connection_limit=5&pool_timeout=30`);
  });

  it('respeita uma URL que já tem parâmetros', () => {
    expect(withPoolDefaults(`${BASE}?schema=public`, 5)).toBe(`${BASE}?schema=public&connection_limit=5&pool_timeout=30`);
  });

  it('um connection_limit explícito na URL sempre prevalece', () => {
    expect(withPoolDefaults(`${BASE}?connection_limit=3`, 5)).toBe(`${BASE}?connection_limit=3&pool_timeout=30`);
    expect(withPoolDefaults(`${BASE}?pgbouncer=true&connection_limit=2&pool_timeout=10`, 5)).toBe(
      `${BASE}?pgbouncer=true&connection_limit=2&pool_timeout=10`,
    );
  });
});
