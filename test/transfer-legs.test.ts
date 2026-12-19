import { describe, expect, it } from 'vitest';
import { buildTransferLegs, isTransferLeg, legsOf, type TransferParent } from '../src/lib/transfer-legs.js';

const parent = (over: Partial<TransferParent> = {}): TransferParent => ({
  userId: 'u1',
  amount: 5000n,
  paidAmount: 0n,
  description: 'Reserva',
  notes: null,
  competenceDate: new Date('2026-11-10'),
  dueDate: new Date('2026-11-10'),
  paidDate: new Date('2026-11-10'),
  status: 'PAID',
  accountId: 'A',
  transferToAccountId: 'B',
  transferGroupId: 'tr_1',
  categoryId: null,
  transferFlow: null,
  includeInTotals: true,
  ...over,
});

describe('pernas de transferência', () => {
  it('gera despesa na origem e receita no destino, com o mesmo grupo', () => {
    const [out, inn] = buildTransferLegs(parent());
    expect(out).toMatchObject({ type: 'EXPENSE', accountId: 'A', amount: 5000n, transferGroupId: 'tr_1', description: 'Reserva' });
    expect(inn).toMatchObject({ type: 'INCOME', accountId: 'B', amount: 5000n, transferGroupId: 'tr_1' });
  });

  it('transferência neutra: as duas pernas ficam fora dos totais', () => {
    const legs = buildTransferLegs(parent({ transferFlow: null }));
    expect(legs.map((l) => l.includeInTotals)).toEqual([false, false]);
  });

  it('conta como despesa: só a perna de despesa entra nos totais; como receita: só a de receita', () => {
    expect(buildTransferLegs(parent({ transferFlow: 'EXPENSE' })).map((l) => l.includeInTotals)).toEqual([true, false]);
    expect(buildTransferLegs(parent({ transferFlow: 'INCOME' })).map((l) => l.includeInTotals)).toEqual([false, true]);
  });

  it('respeita "considerar nos totais" desmarcado na própria transferência', () => {
    expect(buildTransferLegs(parent({ transferFlow: 'EXPENSE', includeInTotals: false })).map((l) => l.includeInTotals)).toEqual([false, false]);
  });

  it('copia status, data de pagamento e categoria', () => {
    const legs = buildTransferLegs(parent({ status: 'PENDING', paidDate: null, categoryId: 'cat' }));
    for (const l of legs) expect(l).toMatchObject({ status: 'PENDING', paidDate: null, categoryId: 'cat' });
  });

  it('isTransferLeg só vale para despesa/receita com grupo de transferência', () => {
    expect(isTransferLeg({ type: 'EXPENSE', transferGroupId: 'tr_1' })).toBe(true);
    expect(isTransferLeg({ type: 'INCOME', transferGroupId: 'tr_1' })).toBe(true);
    expect(isTransferLeg({ type: 'TRANSFER', transferGroupId: 'tr_1' })).toBe(false);
    expect(isTransferLeg({ type: 'EXPENSE', transferGroupId: null })).toBe(false);
  });

  it('legsOf mantém o filtro do grupo (não é sobrescrito por um "not null" genérico)', () => {
    expect(legsOf('u1', 'tr_1')).toEqual({ userId: 'u1', transferGroupId: 'tr_1', type: { in: ['EXPENSE', 'INCOME'] } });
  });
});
