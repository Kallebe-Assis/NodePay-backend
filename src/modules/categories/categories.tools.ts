import type { Prisma, PrismaClient } from '@prisma/client';
import {
  RESET_CATEGORIES_CONFIRM,
  type BulkCreateCategoriesBody,
  type BulkCreateCategoriesResult,
  type ReassignCategoryBody,
  type ReassignCategoryResult,
  type ResetCategoriesBody,
  type ResetCategoriesResult,
} from '@nodepay/shared';
import { Errors } from '../../lib/errors.js';

/** Tipos de lançamento que combinam com cada tipo de categoria (transferência nunca tem categoria "de verdade"). */
export const TYPES_BY_KIND = {
  EXPENSE: ['EXPENSE', 'CARD_EXPENSE', 'INVOICE_PAYMENT', 'LOAN_INSTALLMENT'],
  INCOME: ['INCOME', 'LOAN_DISBURSEMENT'],
} as const;

/** minúsculas, sem acento, espaços colapsados — para comparar nomes de categoria. */
export function normName(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Paleta usada quando o criador em massa não recebe cor. */
const PALETTE = [
  '#22d3ee', '#34d399', '#f59e0b', '#f87171', '#a78bfa', '#60a5fa', '#f472b6', '#fb923c',
  '#2dd4bf', '#facc15', '#c084fc', '#4ade80', '#38bdf8', '#e879f9', '#f97316', '#94a3b8',
];

type Tx = Prisma.TransactionClient;

/**
 * Ferramentas em massa de categorias — transferir lançamentos de uma categoria
 * para outra, criar várias de uma vez e zerar tudo. Tudo roda numa transação:
 * ou muda tudo, ou nada.
 */
export class CategoryToolsService {
  constructor(private readonly db: PrismaClient) {}

  // ---------------------------------------------------------------------------
  // Transferir lançamentos
  // ---------------------------------------------------------------------------
  async reassign(ownerId: string, body: ReassignCategoryBody): Promise<ReassignCategoryResult> {
    if (body.fromCategoryId === body.toCategoryId) {
      throw Errors.badRequest('A categoria de origem e a de destino são a mesma.');
    }

    const to = await this.db.category.findFirst({ where: { id: body.toCategoryId, userId: ownerId } });
    if (!to) throw Errors.badRequest('Categoria de destino inválida.');

    // ids de origem: a categoria (+ filhas, se pedido)
    let sourceIds: string[] = [];
    let from: { id: string; kind: 'INCOME' | 'EXPENSE'; parentId: string | null } | null = null;
    if (body.fromCategoryId) {
      from = await this.db.category.findFirst({
        where: { id: body.fromCategoryId, userId: ownerId },
        select: { id: true, kind: true, parentId: true },
      });
      if (!from) throw Errors.badRequest('Categoria de origem inválida.');
      if (from.kind !== to.kind) {
        throw Errors.badRequest('Origem e destino precisam ser do mesmo tipo (despesa com despesa, receita com receita).');
      }
      sourceIds = [from.id];
      if (body.includeSubcategories) {
        const children = await this.db.category.findMany({
          where: { parentId: from.id, userId: ownerId },
          select: { id: true },
        });
        sourceIds.push(...children.map((c) => c.id));
        if (sourceIds.includes(to.id)) {
          throw Errors.badRequest('O destino é uma subcategoria da origem — desmarque "incluir subcategorias" ou escolha outro destino.');
        }
      }
      if (body.deleteSource && !body.includeSubcategories) {
        const kids = await this.db.category.count({ where: { parentId: from.id } });
        if (kids > 0) {
          throw Errors.badRequest('A origem tem subcategorias. Marque "incluir subcategorias" para movê-las e apagar tudo junto.');
        }
      }
    } else if (body.deleteSource) {
      throw Errors.badRequest('Não há categoria de origem para apagar.');
    }

    const txWhere: Prisma.TransactionWhereInput = body.fromCategoryId
      ? { userId: ownerId, categoryId: { in: sourceIds } }
      : { userId: ownerId, categoryId: null, type: { in: [...TYPES_BY_KIND[to.kind]] } };

    const [transactions, recurrences, rules, loans, budgetsLost] = await Promise.all([
      this.db.transaction.count({ where: txWhere }),
      body.fromCategoryId ? this.db.recurrence.count({ where: { userId: ownerId, categoryId: { in: sourceIds } } }) : 0,
      body.fromCategoryId ? this.db.categoryRule.count({ where: { userId: ownerId, categoryId: { in: sourceIds } } }) : 0,
      body.fromCategoryId ? this.db.loan.count({ where: { userId: ownerId, categoryId: { in: sourceIds } } }) : 0,
      body.deleteSource && body.fromCategoryId
        ? this.db.budget.count({ where: { userId: ownerId, categoryId: { in: sourceIds } } })
        : 0,
    ]);

    const result: ReassignCategoryResult = {
      dryRun: body.dryRun,
      transactions,
      recurrences,
      rules,
      loans,
      budgetsLost,
      sourceDeleted: false,
      categoriesDeleted: 0,
    };
    if (body.dryRun) return result;

    await this.db.$transaction(
      async (tx: Tx) => {
        await tx.transaction.updateMany({ where: txWhere, data: { categoryId: to.id } });
        if (body.fromCategoryId) {
          const owned = { userId: ownerId, categoryId: { in: sourceIds } };
          await tx.recurrence.updateMany({ where: owned, data: { categoryId: to.id } });
          await tx.categoryRule.updateMany({ where: owned, data: { categoryId: to.id } });
          await tx.loan.updateMany({ where: owned, data: { categoryId: to.id } });
        }
        if (body.deleteSource && body.fromCategoryId) {
          // filhas primeiro (se incluídas), depois a categoria
          const del = await tx.category.deleteMany({ where: { id: { in: sourceIds }, userId: ownerId } });
          result.sourceDeleted = true;
          result.categoriesDeleted = del.count;
        }
      },
      { timeout: 120_000, maxWait: 20_000 },
    );
    return result;
  }

  // ---------------------------------------------------------------------------
  // Criar em massa
  // ---------------------------------------------------------------------------
  async bulkCreate(ownerId: string, body: BulkCreateCategoriesBody): Promise<BulkCreateCategoriesResult> {
    const existing = await this.db.category.findMany({
      where: { userId: ownerId },
      select: { id: true, name: true, kind: true, parentId: true },
    });
    // nomes são únicos por (usuário, tipo) — compara normalizado (sem acento/caixa)
    const byKindName = new Map<string, (typeof existing)[number]>();
    for (const c of existing) byKindName.set(`${c.kind}|${normName(c.name)}`, c);

    const skipped: BulkCreateCategoriesResult['skipped'] = [];
    type Planned = { name: string; kind: 'INCOME' | 'EXPENSE'; color?: string; icon?: string; parentKey: string | null; parentId: string | null };
    const planned: Planned[] = [];
    const seenInRequest = new Set<string>();
    let colorIdx = existing.length;

    for (const item of body.items) {
      const topKey = `${item.kind}|${normName(item.name)}`;
      let parentId: string | null = null;
      const found = byKindName.get(topKey);
      if (found) {
        if (found.parentId) {
          skipped.push({ name: item.name, parent: null, kind: item.kind, reason: 'já existe como subcategoria' });
          continue; // não dá pra usar uma subcategoria como pai
        }
        parentId = found.id;
        skipped.push({ name: item.name, parent: null, kind: item.kind, reason: 'categoria já existe (as subcategorias novas entram nela)' });
      } else if (seenInRequest.has(topKey)) {
        skipped.push({ name: item.name, parent: null, kind: item.kind, reason: 'repetida na lista' });
        continue;
      } else {
        seenInRequest.add(topKey);
        planned.push({
          name: item.name,
          kind: item.kind,
          color: item.color ?? PALETTE[colorIdx++ % PALETTE.length],
          icon: item.icon,
          parentKey: null,
          parentId: null,
        });
      }

      for (const child of item.children) {
        const childKey = `${item.kind}|${normName(child.name)}`;
        if (byKindName.has(childKey) || seenInRequest.has(childKey)) {
          skipped.push({
            name: child.name,
            parent: item.name,
            kind: item.kind,
            reason: seenInRequest.has(childKey) ? 'repetida na lista' : 'já existe',
          });
          continue;
        }
        seenInRequest.add(childKey);
        planned.push({
          name: child.name,
          kind: item.kind,
          color: child.color ?? PALETTE[colorIdx++ % PALETTE.length],
          icon: child.icon,
          parentKey: topKey,
          parentId,
        });
      }
    }

    const createdCategories = planned.filter((p) => p.parentKey === null).length;
    const createdSubcategories = planned.length - createdCategories;
    const result: BulkCreateCategoriesResult = { dryRun: body.dryRun, createdCategories, createdSubcategories, skipped };
    if (body.dryRun || planned.length === 0) return result;

    await this.db.$transaction(
      async (tx: Tx) => {
        const createdIds = new Map<string, string>(); // topKey -> id das categorias novas
        for (const p of planned.filter((x) => x.parentKey === null)) {
          const row = await tx.category.create({
            data: { userId: ownerId, name: p.name, kind: p.kind, color: p.color, icon: p.icon },
            select: { id: true },
          });
          createdIds.set(`${p.kind}|${normName(p.name)}`, row.id);
        }
        for (const p of planned.filter((x) => x.parentKey !== null)) {
          const parentId = p.parentId ?? createdIds.get(p.parentKey!) ?? null;
          await tx.category.create({
            data: { userId: ownerId, name: p.name, kind: p.kind, color: p.color, icon: p.icon, parentId },
          });
        }
      },
      { timeout: 120_000, maxWait: 20_000 },
    );
    return result;
  }

  // ---------------------------------------------------------------------------
  // Zerar categorias
  // ---------------------------------------------------------------------------
  async reset(ownerId: string, body: ResetCategoriesBody): Promise<ResetCategoriesResult> {
    const own = { userId: ownerId };
    const withCat = { userId: ownerId, categoryId: { not: null } } as const;
    const [categories, transactions, recurrences, budgets, rules, goals, loans] = await Promise.all([
      this.db.category.count({ where: own }),
      this.db.transaction.count({ where: withCat }),
      this.db.recurrence.count({ where: withCat }),
      this.db.budget.count({ where: own }),
      this.db.categoryRule.count({ where: own }),
      this.db.goal.count({ where: withCat }),
      this.db.loan.count({ where: withCat }),
    ]);
    const result: ResetCategoriesResult = {
      dryRun: body.dryRun,
      categories,
      transactions,
      recurrences,
      budgets,
      rules,
      goals,
      loans,
    };
    if (body.dryRun) return result;

    if (body.confirm.trim().toUpperCase() !== RESET_CATEGORIES_CONFIRM) {
      throw Errors.badRequest(`Para confirmar, digite exatamente: ${RESET_CATEGORIES_CONFIRM}`);
    }
    // lançamentos/recorrências/empréstimos/metas ficam sem categoria (FK SetNull);
    // orçamentos e regras dependem da categoria e vão junto (FK Cascade).
    await this.db.category.deleteMany({ where: own });
    return result;
  }
}
