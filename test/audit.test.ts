import type { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { getAudit, startAudit } from '../src/modules/audit/audit.service.js';

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
let n = 0;
const tx = (o: any) => ({
  id: `t${String(++n).padStart(4, '0')}`, userId: 'u1', description: 'Marmita', amount: 2700n, paidAmount: 0n, type: 'EXPENSE', status: 'PAID',
  competenceDate: d('2026-10-05'), paidDate: d('2026-10-05'), accountId: 'a1', creditCardId: null, categoryId: null,
  installmentGroupId: null, recurrenceId: null, ...o,
});

/** Banco falso: devolve os dados em lotes por cursor, como o Prisma. */
function fakeDb(txs: any[], cats: any[]) {
  return {
    category: { findMany: async () => cats },
    account: { findMany: async () => [{ id: 'a1', name: 'Inter' }] },
    creditCard: { findMany: async () => [] },
    transaction: {
      count: async () => txs.length,
      findMany: async ({ cursor, skip, take }: any) => {
        const sorted = [...txs].sort((a, b) => a.id.localeCompare(b.id));
        const start = cursor ? sorted.findIndex((t) => t.id === cursor.id) + (skip ?? 0) : 0;
        return sorted.slice(start, start + take);
      },
    },
  } as unknown as PrismaClient;
}

async function runAudit(txs: any[], cats: any[] = []) {
  const job = startAudit(fakeDb(txs, cats), `u-${++n}`);
  for (let i = 0; i < 200 && getAudit(job.id, undefined).status === 'running'; i++) await new Promise((r) => setTimeout(r, 5));
  const done = getAudit(job.id, undefined);
  expect(done.status).toBe('done');
  return done;
}

const cat = (id: string, name: string, kind: 'EXPENSE' | 'INCOME', parentId: string | null = null, count = 0) => ({ id, name, kind, parentId, _count: { transactions: count } });

describe('verificação — duplicados', () => {
  it('mesma data, valor, conta e descrição = confiança alta; descrição diferente = média', async () => {
    const job = await runAudit([
      tx({ description: 'Marmita', amount: 2700n }),
      tx({ description: 'marmita', amount: 2700n }), // igual, mudando só a caixa
      tx({ description: 'Pix enviado - Leonardo', amount: 7000n }),
      tx({ description: 'Pix enviado: "Cp :18-Leonardo Luiz"', amount: 7000n }),
      tx({ description: 'Coisa única', amount: 999n }),
    ]);
    const groups = job.results!.duplicates;
    expect(groups.map((g) => g.confidence)).toEqual(['alta', 'media']);
    expect(groups[0]!.transactions).toHaveLength(2);
    expect(job.checks.find((c) => c.key === 'duplicates')!.found).toBe(2);
  });

  it('datas próximas só contam se a descrição for igual (baixa); séries de parcelas não são duplicata', async () => {
    const job = await runAudit([
      tx({ description: 'Netflix', amount: 4490n, competenceDate: d('2026-10-05') }),
      tx({ description: 'Netflix', amount: 4490n, competenceDate: d('2026-10-07') }),
      tx({ description: 'Tênis', amount: 20000n, competenceDate: d('2026-10-05'), installmentGroupId: 'g1' }),
      tx({ description: 'Tênis', amount: 20000n, competenceDate: d('2026-10-05'), installmentGroupId: 'g1' }),
      tx({ description: 'Longe', amount: 500n, competenceDate: d('2026-10-01') }),
      tx({ description: 'Longe', amount: 500n, competenceDate: d('2026-10-20') }),
    ]);
    expect(job.results!.duplicates.map((g) => g.confidence)).toEqual(['baixa']);
  });

  it('contas diferentes ou tipos diferentes não são duplicata', async () => {
    const job = await runAudit([
      tx({ amount: 2700n, accountId: 'a1' }),
      tx({ amount: 2700n, accountId: 'a2' }),
      tx({ amount: 2700n, type: 'INCOME' }),
    ]);
    expect(job.results!.duplicates).toHaveLength(0);
  });
});

describe('verificação — valores e tipos', () => {
  it('acha valores negativos/zerados, categoria do tipo errado e pago sem data', async () => {
    const job = await runAudit(
      [
        tx({ description: 'Negativa', amount: -500n }),
        tx({ description: 'Zerada', amount: 0n }),
        tx({ description: 'Despesa em categoria de receita', categoryId: 'c-rec', amount: 1000n }),
        tx({ description: 'Pago sem data', paidDate: null, amount: 1100n }),
        tx({ description: 'Normal', categoryId: 'c-des', amount: 1200n }),
      ],
      [cat('c-rec', 'Salário', 'INCOME'), cat('c-des', 'Mercado', 'EXPENSE')],
    );
    expect(job.results!.negative.map((t) => t.description).sort()).toEqual(['Negativa', 'Zerada']);
    expect(job.results!.categoryKind.map((t) => t.description)).toEqual(['Despesa em categoria de receita']);
    expect(job.results!.paidNoDate.map((t) => t.description)).toEqual(['Pago sem data']);
    expect(job.scanned.transactions).toBe(5);
  });
});

describe('verificação — nomes de categoria', () => {
  it('acha nomes iguais (sem acento/caixa) no mesmo pai, em pais diferentes e subcategoria com nome de categoria', async () => {
    const job = await runAudit([], [
      cat('p1', 'Alimentação', 'EXPENSE'),
      cat('p2', 'Lazer', 'EXPENSE'),
      cat('s1', 'Cafe', 'EXPENSE', 'p1', 3),
      cat('s2', 'Café', 'EXPENSE', 'p1', 1), // mesmo pai
      cat('s3', 'Cinema', 'EXPENSE', 'p1'),
      cat('s4', 'cinema', 'EXPENSE', 'p2'), // pais diferentes
      cat('s5', 'Lazer', 'EXPENSE', 'p1'), // subcategoria com nome de categoria
      cat('p3', 'Mercado', 'EXPENSE'),
    ]);
    const byType = Object.fromEntries(job.results!.categoryNames.map((g) => [g.type, g]));
    expect(byType.same_parent!.categories.map((c) => c.name).sort()).toEqual(['Cafe', 'Café']);
    expect(byType.other_parent!.categories).toHaveLength(2);
    expect(byType.as_category!.categories.map((c) => c.id).sort()).toEqual(['p2', 's5']);
    expect(byType.same_parent!.categories.find((c) => c.name === 'Cafe')!.transactionCount).toBe(3);
  });

  it('um usuário só enxerga a própria verificação', async () => {
    const job = startAudit(fakeDb([], []), 'dono');
    expect(() => getAudit(job.id, 'outro')).toThrow(/não encontrad/i);
  });
});
