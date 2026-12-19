/**
 * Importação de OFX (extrato bancário ou fatura de cartão) com conciliação.
 *
 * Para cada linha do arquivo, a prévia sugere uma ação:
 *  - "reconcile": existe um lançamento PENDENTE/AGENDADO na mesma conta, mesmo
 *    valor e sentido, com vencimento até 7 dias de distância → dá baixa nele
 *    (status Pago na data do extrato) em vez de criar outro;
 *  - "duplicate": o lançamento já existe (mesmo FITID já importado, ou um pago
 *    de mesmo valor/sentido até 3 dias de distância) → é ignorado;
 *  - "create": lançamento novo, já pago, que entra na fila "Para revisar"
 *    (categoria sugerida pelas regras de auto-categorização).
 * O usuário pode trocar a ação de cada linha antes de confirmar.
 */
import type { Prisma, PrismaClient, TransactionType } from '@prisma/client';
import {
  addDays,
  type OfxCommitBody,
  type OfxLine,
  type OfxPreviewBody,
  type OfxTarget,
} from '@nodepay/shared';
import { Errors } from '../../lib/errors.js';
import { nb, numToBig } from '../../lib/money.js';
import { dbDateToIso, isoToDbDate } from '../../lib/date.js';
import { decodeOfx, parseOfx, type OfxStatement } from '../../lib/ofx.js';
import { isTransferLeg, withTransferLegs } from '../../lib/transfer-legs.js';
import { matchCategoryRule } from '../category-rules/category-rules.service.js';
import { TransactionsService } from './transactions.service.js';

const OUT_TYPES: TransactionType[] = ['EXPENSE', 'INVOICE_PAYMENT', 'LOAN_INSTALLMENT'];
const IN_TYPES: TransactionType[] = ['INCOME', 'LOAN_DISBURSEMENT'];
const RECONCILE_DAYS = 7;
const DUP_DAYS = 3;

type Candidate = {
  id: string;
  type: TransactionType;
  status: string;
  description: string;
  amount: bigint;
  paidAmount: bigint;
  dueDate: Date;
  paidDate: Date | null;
  competenceDate: Date;
  transferGroupId: string | null;
};

const dayDiff = (a: string, b: string) =>
  Math.abs((Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / 86_400_000);

function readStatement(file: string): OfxStatement {
  let buf: Buffer;
  try {
    buf = Buffer.from(file, 'base64');
  } catch {
    throw Errors.badRequest('Arquivo inválido.');
  }
  try {
    return parseOfx(decodeOfx(buf));
  } catch (e) {
    throw Errors.badRequest(e instanceof Error ? e.message : 'Não foi possível ler o OFX.');
  }
}

async function assertTarget(db: PrismaClient, ownerId: string, target: OfxTarget) {
  if (target.kind === 'account') {
    const acc = await db.account.findFirst({ where: { id: target.accountId, userId: ownerId }, select: { id: true } });
    if (!acc) throw Errors.badRequest('Conta inválida');
  } else {
    const card = await db.creditCard.findFirst({ where: { id: target.creditCardId, userId: ownerId }, select: { id: true } });
    if (!card) throw Errors.badRequest('Cartão inválido');
  }
}

/** Monta a prévia: ação sugerida + lançamento casado para cada linha do arquivo. */
async function analyze(db: PrismaClient, ownerId: string, st: OfxStatement, target: OfxTarget) {
  const txs = st.transactions;
  if (txs.length === 0) return [] as OfxLine[];
  const dates = txs.map((t) => t.date).sort();
  const from = isoToDbDate(addDays(dates[0]!, -RECONCILE_DAYS - 3));
  const to = isoToDbDate(addDays(dates[dates.length - 1]!, RECONCILE_DAYS + 3));
  const fitIds = txs.map((t) => t.fitId).filter((f): f is string => !!f);

  const where: Prisma.TransactionWhereInput =
    target.kind === 'account'
      ? { userId: ownerId, accountId: target.accountId }
      : { userId: ownerId, creditCardId: target.creditCardId };

  const [byFit, nearby] = await withTransferLegs(() =>
    Promise.all([
      fitIds.length
        ? db.transaction.findMany({ where: { ...where, externalId: { in: fitIds } }, select: { id: true, externalId: true, description: true, amount: true, status: true, competenceDate: true } })
        : Promise.resolve([]),
      db.transaction.findMany({
        where: {
          ...where,
          status: { not: 'CANCELED' },
          OR: [{ dueDate: { gte: from, lte: to } }, { paidDate: { gte: from, lte: to } }, { competenceDate: { gte: from, lte: to } }],
        },
        select: {
          id: true, type: true, status: true, description: true, amount: true, paidAmount: true,
          dueDate: true, paidDate: true, competenceDate: true, transferGroupId: true,
        },
      }),
    ]),
  );
  const fitMap = new Map(byFit.map((r) => [r.externalId!, r]));
  const used = new Set<string>();
  const lines: OfxLine[] = [];

  for (const [idx, t] of txs.entries()) {
    const base = { idx, fitId: t.fitId, date: t.date, amount: t.amount, description: t.description };
    const abs = Math.abs(t.amount);

    // cartão: valores positivos são pagamento da fatura / estorno — não viram compra
    if (target.kind === 'card' && t.amount > 0) {
      lines.push({ ...base, action: 'duplicate', match: null, categoryId: null, note: 'Pagamento da fatura ou estorno — não é importado' });
      continue;
    }

    const already = t.fitId ? fitMap.get(t.fitId) : undefined;
    if (already) {
      used.add(already.id);
      lines.push({
        ...base, action: 'duplicate', categoryId: null, note: 'Já importado antes (mesmo identificador do banco)',
        match: { id: already.id, description: already.description, date: dbDateToIso(already.competenceDate), amount: nb(already.amount), status: already.status },
      });
      continue;
    }

    const outflow = target.kind === 'card' ? true : t.amount < 0;
    const sameDir = (c: Candidate) =>
      target.kind === 'card' ? c.type === 'CARD_EXPENSE' : outflow ? OUT_TYPES.includes(c.type) : IN_TYPES.includes(c.type);
    const pick = (cands: Candidate[], dateOf: (c: Candidate) => string, maxDays: number) =>
      cands
        .filter((c) => !used.has(c.id) && sameDir(c) && dayDiff(dateOf(c), t.date) <= maxDays)
        .sort((a, b) => dayDiff(dateOf(a), t.date) - dayDiff(dateOf(b), t.date))[0];

    // 1) já lançado e pago (inclui as pernas de transferência e compras no cartão)
    const paidish = nearby.filter((c) =>
      target.kind === 'card'
        ? nb(c.amount) === abs
        : c.status === 'PAID' && nb(c.amount) === abs,
    );
    const dup = pick(paidish, (c) => dbDateToIso(target.kind === 'card' ? c.competenceDate : (c.paidDate ?? c.dueDate)), DUP_DAYS);
    if (dup) {
      used.add(dup.id);
      lines.push({
        ...base, action: 'duplicate', categoryId: null, note: 'Parece já lançado',
        match: { id: dup.id, description: dup.description, date: dbDateToIso(dup.paidDate ?? dup.competenceDate), amount: nb(dup.amount), status: dup.status },
      });
      continue;
    }

    // 2) pendente/agendado do mesmo valor → conciliar (só extrato de conta)
    if (target.kind === 'account') {
      const open = nearby.filter(
        (c) =>
          ['PENDING', 'SCHEDULED', 'PARTIAL'].includes(c.status) &&
          !isTransferLeg(c) &&
          (c.type === 'EXPENSE' || c.type === 'INCOME') &&
          nb(c.amount) - nb(c.paidAmount) === abs,
      );
      const rec = pick(open, (c) => dbDateToIso(c.dueDate), RECONCILE_DAYS);
      if (rec) {
        used.add(rec.id);
        lines.push({
          ...base, action: 'reconcile', categoryId: null, note: null,
          match: { id: rec.id, description: rec.description, date: dbDateToIso(rec.dueDate), amount: nb(rec.amount), status: rec.status },
        });
        continue;
      }
    }

    // 3) novo
    const rule = await matchCategoryRule(db, ownerId, t.description);
    lines.push({ ...base, action: 'create', match: null, categoryId: rule?.categoryId ?? null, note: null });
  }
  return lines;
}

export async function previewOfx(db: PrismaClient, ownerId: string, body: OfxPreviewBody) {
  await assertTarget(db, ownerId, body.target);
  const st = readStatement(body.file);
  if (body.target.kind === 'account' && st.kind === 'card') {
    throw Errors.badRequest('Este OFX é de fatura de cartão — escolha um cartão como destino.');
  }
  if (body.target.kind === 'card' && st.kind === 'bank') {
    throw Errors.badRequest('Este OFX é de extrato de conta — escolha uma conta como destino.');
  }
  if (st.transactions.length === 0) throw Errors.badRequest('Nenhuma transação encontrada no arquivo.');
  const lines = await analyze(db, ownerId, st, body.target);
  const counts = { create: 0, reconcile: 0, duplicate: 0 };
  for (const l of lines) counts[l.action]++;
  return { fileKind: st.kind, bankId: st.bankId, acctId: st.acctId, from: st.from, to: st.to, lines, counts };
}

export async function commitOfx(db: PrismaClient, ownerId: string, body: OfxCommitBody) {
  await assertTarget(db, ownerId, body.target);
  const st = readStatement(body.file);
  const target = body.target;
  let created = 0;
  let reconciled = 0;
  let skipped = 0;

  const ownedCategories = new Set(
    (await db.category.findMany({ where: { userId: ownerId }, select: { id: true } })).map((c) => c.id),
  );
  const svc = new TransactionsService(db);

  for (const d of body.decisions) {
    const t = st.transactions[d.idx];
    if (!t || d.action === 'skip') {
      skipped++;
      continue;
    }
    // idempotente: o mesmo FITID nunca entra 2x
    if (t.fitId) {
      const exists = await withTransferLegs(() =>
        db.transaction.findFirst({
          where: {
            userId: ownerId,
            externalId: t.fitId,
            ...(target.kind === 'account' ? { accountId: target.accountId } : { creditCardId: target.creditCardId }),
          },
          select: { id: true },
        }),
      );
      if (exists) {
        skipped++;
        continue;
      }
    }
    const abs = Math.abs(t.amount);
    const categoryId = d.categoryId && ownedCategories.has(d.categoryId) ? d.categoryId : null;

    if (d.action === 'reconcile') {
      if (target.kind !== 'account' || !d.matchId) throw Errors.badRequest('Conciliação inválida.');
      const row = await db.transaction.findFirst({
        where: {
          id: d.matchId,
          userId: ownerId,
          accountId: target.accountId,
          status: { in: ['PENDING', 'SCHEDULED', 'PARTIAL'] },
          type: { in: ['EXPENSE', 'INCOME'] },
        },
      });
      if (!row) {
        skipped++;
        continue;
      }
      await db.transaction.update({
        where: { id: row.id },
        data: {
          status: 'PAID',
          paidDate: isoToDbDate(t.date),
          paidAmount: row.amount,
          externalId: t.fitId,
        },
      });
      reconciled++;
      continue;
    }

    // create
    if (target.kind === 'account') {
      const date = isoToDbDate(t.date);
      await db.transaction.create({
        data: {
          userId: ownerId,
          type: t.amount < 0 ? 'EXPENSE' : 'INCOME',
          status: 'PAID',
          amount: numToBig(abs),
          paidAmount: numToBig(abs),
          description: t.description,
          competenceDate: date,
          dueDate: date,
          paidDate: date,
          accountId: target.accountId,
          categoryId,
          externalId: t.fitId,
          needsReview: true,
        },
      });
    } else {
      if (t.amount > 0) {
        skipped++;
        continue;
      }
      const res = await svc.create(ownerId, {
        kind: 'card',
        amount: abs,
        description: t.description,
        purchaseDate: t.date,
        creditCardId: target.creditCardId,
        categoryId: categoryId ?? undefined,
        installments: 1,
        recurrence: { mode: 'none' },
        includeInTotals: true,
      });
      const ids = 'transactions' in res ? res.transactions.map((x) => x.id) : [];
      if (ids.length) {
        await db.transaction.updateMany({ where: { id: { in: ids } }, data: { externalId: t.fitId, needsReview: true } });
      }
    }
    created++;
  }
  return { created, reconciled, skipped };
}

/** Quantos lançamentos esperam conferência. */
export async function reviewCount(db: PrismaClient, ownerId: string) {
  const count = await db.transaction.count({ where: { userId: ownerId, needsReview: true, status: { not: 'CANCELED' } } });
  return { count };
}

/** Confirma itens da fila "Para revisar" (opcionalmente trocando categoria/projeto). */
export async function markReviewed(
  db: PrismaClient,
  ownerId: string,
  items: { id: string; categoryId?: string; projectId?: string }[],
) {
  const [cats, projects] = await Promise.all([
    db.category.findMany({ where: { userId: ownerId }, select: { id: true } }),
    db.project.findMany({ where: { userId: ownerId }, select: { id: true } }),
  ]);
  const catSet = new Set(cats.map((c) => c.id));
  const projSet = new Set(projects.map((p) => p.id));
  let reviewed = 0;
  for (const it of items) {
    if (it.categoryId && !catSet.has(it.categoryId)) throw Errors.badRequest('Categoria inválida');
    if (it.projectId && !projSet.has(it.projectId)) throw Errors.badRequest('Projeto inválido');
    const r = await db.transaction.updateMany({
      where: { id: it.id, userId: ownerId },
      data: {
        needsReview: false,
        ...(it.categoryId !== undefined ? { categoryId: it.categoryId || null } : {}),
        ...(it.projectId !== undefined ? { projectId: it.projectId || null } : {}),
      },
    });
    reviewed += r.count;
  }
  return { reviewed };
}
