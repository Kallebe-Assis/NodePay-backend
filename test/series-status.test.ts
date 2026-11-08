import type { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { TransactionsService } from '../src/modules/transactions/transactions.service.js';

/** Série fixa de 4 meses (aluguel): a 1ª já paga, as demais em aberto. */
function setup(status: 'SCHEDULED' | 'PENDING') {
  const mk = (id: string, month: number, st: string) => ({
    id, userId: 'u1', recurrenceId: 'r1', type: 'EXPENSE', status: st, amount: 95_400n, paidAmount: 0n, paidDate: null as Date | null,
    description: 'Aluguel', competenceDate: new Date(Date.UTC(2026, month, 10)), dueDate: new Date(Date.UTC(2026, month, 10)),
    categoryId: null, accountId: 'a1', placeId: null, tags: [], notes: null, includeInTotals: true, createdAt: new Date(), updatedAt: new Date(),
    installmentGroupId: null, invoiceId: null, creditCardId: null,
  });
  const rows: any[] = [mk('t9', 8, 'PAID'), mk('t10', 9, status), mk('t11', 10, status), mk('t12', 11, status)];
  const match = (r: any, w: any): boolean =>
    (w.id === undefined || (typeof w.id === 'string' ? r.id === w.id : w.id.not === undefined || r.id !== w.id.not)) &&
    (w.recurrenceId === undefined || r.recurrenceId === w.recurrenceId) &&
    (w.status === undefined || (w.status.in ? w.status.in.includes(r.status) : w.status.not ? r.status !== w.status.not : r.status === w.status)) &&
    (w.competenceDate === undefined || r.competenceDate >= w.competenceDate.gte);
  const db = {
    transaction: {
      findFirst: async ({ where }: any) => rows.find((r) => match(r, where)) ?? null,
      findUniqueOrThrow: async ({ where }: any) => rows.find((r) => r.id === where.id),
      update: async ({ where, data }: any) => {
        const r = rows.find((x) => x.id === where.id)!;
        for (const [k, v] of Object.entries(data)) if (v !== undefined) (r as any)[k] = v;
        return r;
      },
      updateMany: async ({ where, data }: any) => {
        const hit = rows.filter((r) => match(r, where));
        hit.forEach((r) => Object.assign(r, Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined))));
        return { count: hit.length };
      },
    },
    recurrence: {
      findUnique: async () => ({ id: 'r1', mode: 'FIXED' }),
      update: async () => ({}),
    },
  } as unknown as PrismaClient;
  return { svc: new TransactionsService(db), rows };
}

const statuses = (rows: any[]) => rows.map((r) => r.status);

describe('trocar status de lançamento de uma série (fixa)', () => {
  it('"Só esta": muda apenas a ocorrência escolhida', async () => {
    const { svc, rows } = setup('SCHEDULED');
    await svc.update({ userId: 'u1' }, 't10', { status: 'PENDING', scope: 'one' } as any);
    expect(statuses(rows)).toEqual(['PAID', 'PENDING', 'SCHEDULED', 'SCHEDULED']);
  });

  it('"Esta e as próximas": agendado → pendente vale daqui para frente (antes era ignorado em silêncio)', async () => {
    const { svc, rows } = setup('SCHEDULED');
    await svc.update({ userId: 'u1' }, 't11', { status: 'PENDING', scope: 'forward' } as any);
    expect(statuses(rows)).toEqual(['PAID', 'SCHEDULED', 'PENDING', 'PENDING']);
  });

  it('"Toda a série": pendente → agendado em todas as abertas, sem tocar na paga', async () => {
    const { svc, rows } = setup('PENDING');
    await svc.update({ userId: 'u1' }, 't10', { status: 'SCHEDULED', scope: 'all' } as any);
    expect(statuses(rows)).toEqual(['PAID', 'SCHEDULED', 'SCHEDULED', 'SCHEDULED']);
  });

  it('marcar como pago numa edição de série vale só para a ocorrência editada', async () => {
    const { svc, rows } = setup('PENDING');
    await svc.update({ userId: 'u1' }, 't10', { status: 'PAID', paidDate: '2026-10-09', paidAmount: 95_400, scope: 'all' } as any);
    expect(statuses(rows)).toEqual(['PAID', 'PAID', 'PENDING', 'PENDING']);
    expect(rows[1].paidDate).toEqual(new Date(Date.UTC(2026, 9, 9)));
  });
});
