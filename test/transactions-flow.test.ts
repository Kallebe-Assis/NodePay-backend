import type { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { TransactionsService } from '../src/modules/transactions/transactions.service.js';

/** Banco falso que só devolve o `where` com que a listagem foi chamada. */
function listedWhere(flow?: 'cash' | 'expense' | 'income' | 'card' | 'all') {
  let where: any;
  const db = {
    transaction: {
      findMany: async (args: any) => {
        where = args.where;
        return [];
      },
      count: async () => 0,
      groupBy: async () => [],
    },
  } as unknown as PrismaClient;
  return new TransactionsService(db)
    .list({ userId: 'u1' }, { page: 1, pageSize: 50, ...(flow ? { flow } : {}) } as any)
    .then(() => where);
}

describe('filtro rápido de lançamentos (flow)', () => {
  it('Despesas não inclui compra no cartão (ela só vira despesa quando a fatura é paga)', async () => {
    const w = await listedWhere('expense');
    expect(w.type.in).toEqual(['EXPENSE', 'INVOICE_PAYMENT', 'LOAN_INSTALLMENT']);
    expect(w.type.in).not.toContain('CARD_EXPENSE');
  });

  it('Receitas traz só entradas', async () => {
    expect((await listedWhere('income')).type.in).toEqual(['INCOME', 'LOAN_DISBURSEMENT']);
  });

  it('Cartão traz só compras no cartão', async () => {
    expect((await listedWhere('card')).type).toBe('CARD_EXPENSE');
  });

  it('Despesas e receitas = tudo que mexe na conta, sem cartão e sem transferência', async () => {
    const types: string[] = (await listedWhere('cash')).type.in;
    expect(types.sort()).toEqual(['EXPENSE', 'INCOME', 'INVOICE_PAYMENT', 'LOAN_DISBURSEMENT', 'LOAN_INSTALLMENT'].sort());
    expect(types).not.toContain('CARD_EXPENSE');
    expect(types).not.toContain('TRANSFER');
  });

  it('Todos (ou sem filtro) mostra tudo, menos transferências', async () => {
    expect((await listedWhere('all')).type).toEqual({ not: 'TRANSFER' });
    expect((await listedWhere()).type).toEqual({ not: 'TRANSFER' });
  });

  it('nenhuma compra no cartão aparece em duas abas ao mesmo tempo', async () => {
    const [cash, expense, income] = await Promise.all([listedWhere('cash'), listedWhere('expense'), listedWhere('income')]);
    for (const w of [cash, expense, income]) expect(w.type.in).not.toContain('CARD_EXPENSE');
  });
});
