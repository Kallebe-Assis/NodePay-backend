import type { PrismaClient, TransactionType } from '@prisma/client';
import type { CreateProjectBody, ListProjectsQuery, UpdateProjectBody } from '@nodepay/shared';
import { endOfMonth, startOfMonth, todaySP, type IsoDate } from '@nodepay/shared';
import { Errors } from '../../lib/errors.js';
import { nb } from '../../lib/money.js';
import { isoToDbDate } from '../../lib/date.js';

type Scope = { userId?: string };

/** Entradas e saídas que contam no resultado de um projeto (competência). */
const INCOME_TYPES: TransactionType[] = ['INCOME'];
const EXPENSE_TYPES: TransactionType[] = ['EXPENSE', 'CARD_EXPENSE', 'LOAN_INSTALLMENT'];

/** Projetos / centros de custo: CRUD + receitas e despesas do mês. */
export class ProjectsService {
  constructor(private readonly db: PrismaClient) {}

  async list(scope: Scope, q: ListProjectsQuery) {
    const rows = await this.db.project.findMany({
      where: {
        ...(scope.userId ? { userId: scope.userId } : {}),
        ...(q.includeArchived ? {} : { archived: false }),
      },
      orderBy: [{ archived: 'asc' }, { name: 'asc' }],
      include: { _count: { select: { transactions: true } } },
    });
    if (rows.length === 0) return [];

    const anchor = `${q.month ?? todaySP().slice(0, 7)}-01` as IsoDate;
    const sums = await this.db.transaction.groupBy({
      by: ['projectId', 'type'],
      where: {
        projectId: { in: rows.map((r) => r.id) },
        status: { not: 'CANCELED' },
        includeInTotals: true,
        competenceDate: {
          gte: isoToDbDate(startOfMonth(anchor)),
          lte: isoToDbDate(endOfMonth(anchor)),
        },
      },
      _sum: { amount: true },
    });
    const inc = new Map<string, number>();
    const exp = new Map<string, number>();
    for (const r of sums) {
      if (!r.projectId) continue;
      const v = nb(r._sum.amount);
      if (INCOME_TYPES.includes(r.type)) inc.set(r.projectId, (inc.get(r.projectId) ?? 0) + v);
      else if (EXPENSE_TYPES.includes(r.type)) exp.set(r.projectId, (exp.get(r.projectId) ?? 0) + v);
    }
    return rows.map((p) => this.present(p, inc.get(p.id) ?? 0, exp.get(p.id) ?? 0));
  }

  async get(scope: Scope, id: string) {
    const p = await this.db.project.findFirst({
      where: { id, ...(scope.userId ? { userId: scope.userId } : {}) },
      include: { _count: { select: { transactions: true } } },
    });
    if (!p) throw Errors.notFound('Projeto');
    return this.present(p, 0, 0);
  }

  async create(ownerId: string, body: CreateProjectBody) {
    const dup = await this.db.project.findFirst({
      where: { userId: ownerId, name: { equals: body.name, mode: 'insensitive' } },
      select: { id: true },
    });
    if (dup) throw Errors.conflict('Já existe um projeto com esse nome');
    const p = await this.db.project.create({
      data: { userId: ownerId, name: body.name, color: body.color ?? null, archived: body.archived ?? false },
      include: { _count: { select: { transactions: true } } },
    });
    return this.present(p, 0, 0);
  }

  async update(scope: Scope, id: string, body: UpdateProjectBody) {
    await this.get(scope, id);
    const p = await this.db.project.update({
      where: { id },
      data: { name: body.name, color: body.color, archived: body.archived },
      include: { _count: { select: { transactions: true } } },
    });
    return this.present(p, 0, 0);
  }

  /** Exclui o projeto; os lançamentos ficam sem projeto (FK SetNull). */
  async remove(scope: Scope, id: string) {
    await this.get(scope, id);
    await this.db.project.delete({ where: { id } });
    return { deleted: 1 };
  }

  private present(
    p: { id: string; name: string; color: string | null; archived: boolean; createdAt: Date; _count: { transactions: number } },
    monthIncome: number,
    monthExpense: number,
  ) {
    return {
      id: p.id,
      name: p.name,
      color: p.color,
      archived: p.archived,
      createdAt: p.createdAt.toISOString(),
      transactionCount: p._count.transactions,
      monthIncome,
      monthExpense,
    };
  }
}
