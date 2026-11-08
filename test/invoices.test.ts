import type { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { InvoicesService } from '../src/modules/invoices/invoices.service.js';

/** Banco falso com estado: uma fatura de R$ 1.000,00 do cartão k1 (fecha 06/11, vence 12/11), com 2 compras. */
function setup(opts: { total?: number } = {}) {
  const closing = new Date(Date.UTC(2026, 10, 6));
  const state = {
    invoices: [
      {
        id: 'inv1', userId: 'u1', creditCardId: 'k1', status: 'OPEN', total: 0n, paidTransactionId: null as string | null,
        referenceMonth: new Date(Date.UTC(2026, 10, 1)), periodStart: new Date(Date.UTC(2026, 9, 7)), periodEnd: closing, closingDate: closing,
        dueDate: new Date(Date.UTC(2026, 10, 12)),
      },
    ],
    accounts: [{ id: 'a1', userId: 'u1' }],
    txs: [
      { id: 'c1', type: 'CARD_EXPENSE', status: 'PENDING', invoiceId: 'inv1', amount: BigInt(opts.total ?? 100_000) - 30_000n, paidAmount: 0n, paidDate: null as Date | null },
      { id: 'c2', type: 'CARD_EXPENSE', status: 'PENDING', invoiceId: 'inv1', amount: 30_000n, paidAmount: 0n, paidDate: null as Date | null },
    ] as any[],
    seq: 0,
  };
  const inv = (id: string) => state.invoices.find((i) => i.id === id);
  const sameDay = (a: Date, b: Date) => a.getTime() === b.getTime();

  const tx: any = {
    invoice: {
      findFirst: async ({ where }: any) => state.invoices.find((i) => i.id === where.id && (!where.userId || i.userId === where.userId)) ?? null,
      findMany: async () => state.invoices,
      findUniqueOrThrow: async ({ where }: any) => inv(where.id)!,
      update: async ({ where, data }: any) => Object.assign(inv(where.id)!, data),
    },
    account: {
      findFirst: async ({ where }: any) => state.accounts.find((a) => a.id === where.id && a.userId === where.userId) ?? null,
    },
    transaction: {
      aggregate: async ({ where }: any) => ({
        _sum: { amount: state.txs.filter((t) => t.invoiceId === where.invoiceId && t.status !== 'CANCELED').reduce((s, t) => s + t.amount, 0n) },
      }),
      groupBy: async ({ where }: any) => {
        const ids: string[] = where.invoiceId.in;
        return ids.map((id) => ({ invoiceId: id, _sum: { amount: state.txs.filter((t) => t.invoiceId === id && t.status !== 'CANCELED').reduce((s, t) => s + t.amount, 0n) } }));
      },
      findMany: async ({ where }: any) => {
        if (where.type === 'INVOICE_PAYMENT') {
          const dates: Date[] = where.competenceDate.in;
          return state.txs.filter(
            (t) => t.type === 'INVOICE_PAYMENT' && t.status !== 'CANCELED' && where.creditCardId.in.includes(t.creditCardId) && dates.some((d) => sameDay(d, t.competenceDate)),
          );
        }
        return state.txs.filter((t) => t.invoiceId === where.invoiceId && t.status !== 'CANCELED');
      },
      create: async ({ data }: any) => {
        const row = { id: `p${++state.seq}`, invoiceId: null, ...data };
        state.txs.push(row);
        return row;
      },
      update: async ({ where, data }: any) => Object.assign(state.txs.find((t) => t.id === where.id)!, data),
      updateMany: async ({ where, data }: any) => {
        const rows = state.txs.filter((t) => t.invoiceId === where.invoiceId && t.status === where.status);
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
      delete: async ({ where }: any) => {
        const i = state.txs.findIndex((t) => t.id === where.id);
        if (i < 0) throw new Error('não existe');
        return state.txs.splice(i, 1)[0];
      },
    },
  };
  // o total materializado começa certo
  inv('inv1')!.total = state.txs.reduce((s, t) => s + t.amount, 0n);
  const db = { ...tx, $transaction: async (fn: (t: unknown) => unknown) => fn(tx) } as unknown as PrismaClient;
  const payments = () => state.txs.filter((t) => t.type === 'INVOICE_PAYMENT');
  return { svc: new InvoicesService(db), state, payments, inv };
}

const body = { accountId: 'a1', paidDate: '2026-11-07' };

describe('antecipação parcial da fatura', () => {
  it('registra a antecipação como despesa liquidada e mantém a fatura em aberto com o que falta', async () => {
    const { svc, payments } = setup();
    const res = await svc.prepay({ userId: 'u1' }, 'inv1', { ...body, amount: 30_000 });

    expect(res).toMatchObject({ status: 'OPEN', total: 100_000, prepaid: 30_000, remaining: 70_000, paidTransactionId: null });
    const [p] = payments();
    expect(p).toMatchObject({
      type: 'INVOICE_PAYMENT', status: 'PAID', accountId: 'a1', creditCardId: 'k1', amount: 30_000n, includeInTotals: true,
      description: 'Antecipação de fatura',
    });
    expect(p.competenceDate).toEqual(new Date(Date.UTC(2026, 10, 6))); // = fechamento: é o que liga o pagamento à fatura
  });

  it('antecipações acumulam e a lista traz o antecipado e o que falta', async () => {
    const { svc } = setup();
    await svc.prepay({ userId: 'u1' }, 'inv1', { ...body, amount: 30_000 });
    const second = await svc.prepay({ userId: 'u1' }, 'inv1', { ...body, amount: 20_000 });
    expect(second).toMatchObject({ prepaid: 50_000, remaining: 50_000 });
    const [listed] = await svc.list({ userId: 'u1' }, { creditCardId: 'k1' });
    expect(listed).toMatchObject({ total: 100_000, prepaid: 50_000, remaining: 50_000 });
  });

  it('recusa antecipar tudo (ou mais) pelo caminho parcial, citando quanto falta', async () => {
    const { svc, payments } = setup();
    await expect(svc.prepay({ userId: 'u1' }, 'inv1', { ...body, amount: 100_000 })).rejects.toThrow(/Falta pagar.*Pagar fatura/);
    await svc.prepay({ userId: 'u1' }, 'inv1', { ...body, amount: 90_000 });
    await expect(svc.prepay({ userId: 'u1' }, 'inv1', { ...body, amount: 10_000 })).rejects.toThrow(/Falta pagar/);
    expect(payments()).toHaveLength(1);
  });

  it('só enxerga conta e fatura do próprio dono', async () => {
    const { svc } = setup();
    await expect(svc.prepay({ userId: 'outro' }, 'inv1', { ...body, amount: 1_000 })).rejects.toThrow(/Fatura não encontrado|não encontrad/i);
    await expect(svc.prepay({ userId: 'u1' }, 'inv1', { ...body, accountId: 'de-outra-pessoa', amount: 1_000 })).rejects.toThrow(/Conta inválida/);
  });
});

describe('pagar a fatura depois de antecipar', () => {
  it('sem valor, quita só o que falta: a conta paga o total uma única vez', async () => {
    const { svc, payments, state } = setup();
    await svc.prepay({ userId: 'u1' }, 'inv1', { ...body, amount: 30_000 });
    const res = await svc.pay({ userId: 'u1' }, 'inv1', body);

    expect(res).toMatchObject({ status: 'PAID', remaining: 0, total: 100_000 });
    const sent = payments().reduce((s, p) => s + p.amount, 0n);
    expect(sent).toBe(100_000n); // 30 antecipados + 70 finais = a fatura, sem pagar duas vezes
    expect(payments().find((p) => p.description === 'Pagamento fatura')!.amount).toBe(70_000n);
    expect(res.paidTransactionId).toBe(payments().find((p) => p.description === 'Pagamento fatura')!.id);
    expect(state.txs.filter((t) => t.type === 'CARD_EXPENSE').every((t) => t.status === 'PAID')).toBe(true);
  });

  it('valor menor que o que falta vira antecipação (a fatura não é marcada como paga); maior é erro', async () => {
    const { svc, payments } = setup();
    const partial = await svc.pay({ userId: 'u1' }, 'inv1', { ...body, amount: 10_000 });
    expect(partial).toMatchObject({ status: 'OPEN', prepaid: 10_000, remaining: 90_000 });
    await expect(svc.pay({ userId: 'u1' }, 'inv1', { ...body, amount: 95_000 })).rejects.toThrow(/maior que o que falta pagar/);
    expect(payments()).toHaveLength(1);
  });

  it('fatura totalmente antecipada: só marca como paga, sem novo lançamento, e reabrir restaura as compras', async () => {
    const { svc, payments, state } = setup();
    // 100% antecipado direto no banco (a tela não deixa antecipar tudo, mas o total pode cair depois)
    state.txs.push({ id: 'pre', type: 'INVOICE_PAYMENT', status: 'PAID', accountId: 'a1', creditCardId: 'k1', competenceDate: new Date(Date.UTC(2026, 10, 6)), amount: 100_000n });
    const paid = await svc.pay({ userId: 'u1' }, 'inv1', body);
    expect(paid).toMatchObject({ status: 'PAID', paidTransactionId: null, remaining: 0 });
    expect(payments()).toHaveLength(1); // nenhum lançamento novo

    const reopened = await svc.reopen({ userId: 'u1' }, 'inv1');
    expect(reopened).toMatchObject({ status: 'OPEN', prepaid: 100_000, remaining: 0 });
    expect(state.txs.filter((t) => t.type === 'CARD_EXPENSE').every((t) => t.status === 'PENDING')).toBe(true);
    expect(payments()).toHaveLength(1); // a antecipação continua valendo
  });

  it('reabrir uma fatura paga apaga só o pagamento final, não as antecipações', async () => {
    const { svc, payments } = setup();
    await svc.prepay({ userId: 'u1' }, 'inv1', { ...body, amount: 30_000 });
    await svc.pay({ userId: 'u1' }, 'inv1', body);
    expect(payments()).toHaveLength(2);

    const reopened = await svc.reopen({ userId: 'u1' }, 'inv1');
    expect(reopened).toMatchObject({ status: 'OPEN', prepaid: 30_000, remaining: 70_000 });
    expect(payments().map((p) => p.description)).toEqual(['Antecipação de fatura']);
  });

  it('pagamento de OUTRA fatura (outro fechamento) do mesmo cartão não conta como antecipação', async () => {
    const { svc, state } = setup();
    state.txs.push({ id: 'old', type: 'INVOICE_PAYMENT', status: 'PAID', accountId: 'a1', creditCardId: 'k1', competenceDate: new Date(Date.UTC(2026, 9, 6)), amount: 50_000n });
    const [listed] = await svc.list({ userId: 'u1' }, { creditCardId: 'k1' });
    expect(listed).toMatchObject({ prepaid: 0, remaining: 100_000 });
  });
});
