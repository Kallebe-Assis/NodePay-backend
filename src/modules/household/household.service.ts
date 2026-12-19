import type { PrismaClient, TransactionType } from '@prisma/client';
import { endOfMonth, todaySP, type IsoDate } from '@nodepay/shared';
import { Errors } from '../../lib/errors.js';
import { nb } from '../../lib/money.js';
import { dbDateToIso, isoToDbDate } from '../../lib/date.js';
import { writeAudit } from '../../lib/audit.js';
import { computeBalances } from '../accounts/balance.js';
import { isTransferLeg, withTransferLegs } from '../../lib/transfer-legs.js';

const IN: TransactionType[] = ['INCOME', 'LOAN_DISBURSEMENT'];
const OUT: TransactionType[] = ['EXPENSE', 'INVOICE_PAYMENT', 'LOAN_INSTALLMENT'];

/**
 * Modo casa/família. Regras:
 *  - cada usuário participa de no máximo UMA casa ativa;
 *  - convite só para usuário ativo já cadastrado; precisa ser aceito;
 *  - cada membro compartilha as próprias contas (Account.householdId);
 *  - quem sai (ou é removido) tem as contas descompartilhadas na hora.
 */
export class HouseholdService {
  constructor(private readonly db: PrismaClient) {}

  /** Minhas casas: a ativa + convites pendentes. */
  async list(userId: string) {
    const links = await this.db.householdMember.findMany({
      where: { userId },
      include: {
        household: {
          include: {
            members: { include: { user: { select: { id: true, name: true, email: true } } }, orderBy: { createdAt: 'asc' } },
            accounts: { where: { userId }, select: { id: true } },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    const inviterIds = links.map((l) => l.invitedById).filter((v): v is string => !!v);
    const inviters = new Map(
      (await this.db.user.findMany({ where: { id: { in: inviterIds } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]),
    );
    return links.map((l) => ({
      id: l.household.id,
      name: l.household.name,
      isOwner: l.household.ownerId === userId,
      myStatus: l.status as 'PENDING' | 'ACTIVE',
      invitedBy: l.invitedById ? inviters.get(l.invitedById) ?? null : null,
      // convidado pendente não vê os outros membros ainda
      members:
        l.status === 'ACTIVE'
          ? l.household.members.map((m) => ({
              userId: m.userId,
              name: m.user.name,
              email: m.user.email,
              status: m.status as 'PENDING' | 'ACTIVE',
              isOwner: m.userId === l.household.ownerId,
            }))
          : [],
      mySharedAccountIds: l.household.accounts.map((a) => a.id),
    }));
  }

  private async activeHouseholdOf(userId: string) {
    return this.db.householdMember.findFirst({ where: { userId, status: 'ACTIVE' }, select: { householdId: true } });
  }

  private async requireActiveMember(userId: string, householdId: string) {
    const m = await this.db.householdMember.findUnique({
      where: { householdId_userId: { householdId, userId } },
      include: { household: { select: { ownerId: true } } },
    });
    if (!m || m.status !== 'ACTIVE') throw Errors.notFound('Casa');
    return m;
  }

  async create(userId: string, name: string) {
    if (await this.activeHouseholdOf(userId)) throw Errors.conflict('Você já participa de uma casa. Saia dela antes de criar outra.');
    await this.db.household.create({
      data: { name, ownerId: userId, members: { create: { userId, status: 'ACTIVE', acceptedAt: new Date() } } },
    });
    return this.list(userId);
  }

  async rename(userId: string, householdId: string, name: string) {
    const m = await this.requireActiveMember(userId, householdId);
    if (m.household.ownerId !== userId) throw Errors.forbidden('Só quem criou a casa pode renomeá-la');
    await this.db.household.update({ where: { id: householdId }, data: { name } });
    return this.list(userId);
  }

  async invite(userId: string, householdId: string, email: string) {
    await this.requireActiveMember(userId, householdId);
    const target = await this.db.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' }, status: 'ACTIVE' },
      select: { id: true },
    });
    if (!target) throw Errors.badRequest('Não encontrei um usuário ativo do NodePay com esse e-mail.');
    if (target.id === userId) throw Errors.badRequest('Você já está nesta casa.');
    const existing = await this.db.householdMember.findUnique({
      where: { householdId_userId: { householdId, userId: target.id } },
    });
    if (existing) throw Errors.conflict(existing.status === 'ACTIVE' ? 'Essa pessoa já participa da casa.' : 'Convite já enviado.');
    await this.db.householdMember.create({ data: { householdId, userId: target.id, status: 'PENDING', invitedById: userId } });
    await writeAudit(this.db, { actorId: userId, entity: 'household', entityId: householdId, action: 'invite', diff: { userId: target.id } });
    return this.list(userId);
  }

  async accept(userId: string, householdId: string) {
    const m = await this.db.householdMember.findUnique({ where: { householdId_userId: { householdId, userId } } });
    if (!m || m.status !== 'PENDING') throw Errors.notFound('Convite');
    if (await this.activeHouseholdOf(userId)) throw Errors.conflict('Você já participa de uma casa. Saia dela antes de aceitar outra.');
    await this.db.householdMember.update({ where: { id: m.id }, data: { status: 'ACTIVE', acceptedAt: new Date() } });
    return this.list(userId);
  }

  /** Recusar convite ou sair da casa. Se o dono sair, a casa acaba. */
  async leave(userId: string, householdId: string) {
    const m = await this.db.householdMember.findUnique({
      where: { householdId_userId: { householdId, userId } },
      include: { household: { select: { ownerId: true } } },
    });
    if (!m) throw Errors.notFound('Casa');
    if (m.household.ownerId === userId) {
      await this.db.household.delete({ where: { id: householdId } }); // contas: householdId → null (SetNull)
    } else {
      await this.db.$transaction([
        this.db.account.updateMany({ where: { userId, householdId }, data: { householdId: null } }),
        this.db.householdMember.delete({ where: { id: m.id } }),
      ]);
    }
    return this.list(userId);
  }

  async removeMember(userId: string, householdId: string, memberId: string) {
    const m = await this.requireActiveMember(userId, householdId);
    if (m.household.ownerId !== userId) throw Errors.forbidden('Só quem criou a casa pode remover membros');
    if (memberId === userId) throw Errors.badRequest('Para sair, use "Sair da casa".');
    await this.db.$transaction([
      this.db.account.updateMany({ where: { userId: memberId, householdId }, data: { householdId: null } }),
      this.db.householdMember.deleteMany({ where: { householdId, userId: memberId } }),
    ]);
    return this.list(userId);
  }

  async shareAccount(userId: string, householdId: string, accountId: string, shared: boolean) {
    await this.requireActiveMember(userId, householdId);
    const acc = await this.db.account.findFirst({ where: { id: accountId, userId }, select: { id: true } });
    if (!acc) throw Errors.badRequest('Conta inválida');
    await this.db.account.update({ where: { id: accountId }, data: { householdId: shared ? householdId : null } });
    return this.list(userId);
  }

  /** Visão da casa no mês: contas compartilhadas, totais, por membro e lançamentos. */
  async summary(userId: string, householdId: string, month?: string) {
    await this.requireActiveMember(userId, householdId);
    const anchor = `${month ?? todaySP().slice(0, 7)}-01` as IsoDate;
    const from = isoToDbDate(anchor);
    const to = isoToDbDate(endOfMonth(anchor));

    const [members, accounts] = await Promise.all([
      this.db.householdMember.findMany({
        where: { householdId, status: 'ACTIVE' },
        include: { user: { select: { id: true, name: true } } },
      }),
      this.db.account.findMany({
        where: { householdId, archived: false },
        select: { id: true, name: true, bankId: true, color: true, userId: true },
        orderBy: { name: 'asc' },
      }),
    ]);
    const activeIds = new Set(members.map((m) => m.userId));
    // só contas de quem ainda está ativo na casa
    const accs = accounts.filter((a) => activeIds.has(a.userId));
    const nameOf = new Map(members.map((m) => [m.userId, m.user.name]));
    const accName = new Map(accs.map((a) => [a.id, a.name]));
    const ids = accs.map((a) => a.id);

    const balances = new Map<string, { currentBalance: number; projectedBalance: number }>();
    for (const ownerId of new Set(accs.map((a) => a.userId))) {
      const b = await computeBalances(this.db, { userId: ownerId });
      for (const [k, v] of b) balances.set(k, v);
    }

    const rows = ids.length
      ? await withTransferLegs(() =>
          this.db.transaction.findMany({
            where: {
              accountId: { in: ids },
              status: { not: 'CANCELED' },
              type: { in: [...IN, ...OUT] },
              OR: [{ paidDate: { gte: from, lte: to } }, { paidDate: null, dueDate: { gte: from, lte: to } }],
            },
            select: {
              id: true, type: true, status: true, amount: true, paidAmount: true, description: true,
              paidDate: true, dueDate: true, accountId: true, userId: true, transferGroupId: true,
              includeInTotals: true,
              category: { select: { name: true, color: true, parent: { select: { name: true, color: true } } } },
            },
            orderBy: [{ dueDate: 'desc' }],
          }),
        )
      : [];

    let income = 0;
    let expense = 0;
    let pendingExpense = 0;
    const perMember = new Map<string, { income: number; expense: number }>();
    const perCat = new Map<string, { name: string; color: string | null; total: number }>();
    for (const r of rows) {
      if (isTransferLeg(r) || !r.includeInTotals) continue;
      const isIn = IN.includes(r.type);
      const paid = r.status === 'PAID' ? nb(r.amount) : r.status === 'PARTIAL' ? nb(r.paidAmount) : 0;
      const open = nb(r.amount) - paid;
      const pm = perMember.get(r.userId) ?? { income: 0, expense: 0 };
      if (isIn) {
        income += paid;
        pm.income += paid;
      } else {
        expense += paid;
        pm.expense += paid;
        pendingExpense += open;
        const root = r.category?.parent ?? r.category;
        const key = root?.name ?? 'Sem categoria';
        const c = perCat.get(key) ?? { name: key, color: root?.color ?? null, total: 0 };
        c.total += nb(r.amount);
        perCat.set(key, c);
      }
      perMember.set(r.userId, pm);
    }

    const accountRows = accs.map((a) => ({
      id: a.id,
      name: a.name,
      bankId: a.bankId,
      color: a.color,
      ownerId: a.userId,
      ownerName: nameOf.get(a.userId) ?? '—',
      currentBalance: balances.get(a.id)?.currentBalance ?? 0,
      projectedBalance: balances.get(a.id)?.projectedBalance ?? 0,
    }));

    return {
      month: anchor.slice(0, 7),
      accounts: accountRows,
      totalBalance: accountRows.reduce((s, a) => s + a.currentBalance, 0),
      projectedBalance: accountRows.reduce((s, a) => s + a.projectedBalance, 0),
      income,
      expense,
      pendingExpense,
      byMember: members.map((m) => ({
        userId: m.userId,
        name: m.user.name,
        income: perMember.get(m.userId)?.income ?? 0,
        expense: perMember.get(m.userId)?.expense ?? 0,
      })),
      byCategory: [...perCat.values()].sort((a, b) => b.total - a.total),
      transactions: rows.slice(0, 300).map((r) => ({
        id: r.id,
        date: dbDateToIso(r.paidDate ?? r.dueDate),
        description: r.description,
        amount: nb(r.amount),
        direction: IN.includes(r.type) ? ('in' as const) : ('out' as const),
        status: r.status,
        isTransfer: isTransferLeg(r),
        ownerName: nameOf.get(r.userId) ?? '—',
        accountName: accName.get(r.accountId ?? '') ?? '—',
        categoryName: r.category ? (r.category.parent ? `${r.category.parent.name} › ${r.category.name}` : r.category.name) : null,
      })),
    };
  }
}
