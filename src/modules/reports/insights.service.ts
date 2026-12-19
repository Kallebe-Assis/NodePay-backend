/**
 * DRE gerencial e retrospectiva (mês/ano) — leitura do banco + montagem.
 * Os cálculos puros ficam em dre.ts.
 */
import type { Prisma, PrismaClient, TransactionType } from '@prisma/client';
import { endOfMonth, formatBRL, type DreQuery, type IsoDate, type Retrospective } from '@nodepay/shared';
import { nb } from '../../lib/money.js';
import { dbDateToIso, isoToDbDate } from '../../lib/date.js';
import { buildDre, INVOICES_ROW, monthRange, type DreEntry } from './dre.js';

const SPEND: TransactionType[] = ['EXPENSE', 'CARD_EXPENSE', 'LOAN_INSTALLMENT'];

const monthStart = (m: string) => isoToDbDate(`${m}-01` as IsoDate);
const monthEnd = (m: string) => isoToDbDate(endOfMonth(`${m}-01` as IsoDate));

function prevMonth(m: string): string {
  let [y, mo] = m.split('-').map(Number) as [number, number];
  mo--;
  if (mo === 0) {
    mo = 12;
    y--;
  }
  return `${y}-${String(mo).padStart(2, '0')}`;
}

/** Linhas que contam no DRE pela base escolhida. */
async function loadEntries(
  db: PrismaClient,
  userId: string,
  basis: 'competence' | 'cash',
  fromMonth: string,
  toMonth: string,
  projectId?: string,
): Promise<DreEntry[]> {
  const range = { gte: monthStart(fromMonth), lte: monthEnd(toMonth) };
  const proj: Prisma.TransactionWhereInput =
    projectId === 'none' ? { projectId: null } : projectId ? { projectId } : {};
  if (basis === 'competence') {
    const rows = await db.transaction.findMany({
      where: {
        userId,
        status: { not: 'CANCELED' },
        includeInTotals: true,
        competenceDate: range,
        type: { in: ['INCOME', ...SPEND] },
        ...proj,
      },
      select: { type: true, amount: true, competenceDate: true, categoryId: true, projectId: true },
    });
    return rows.map((r) => ({
      month: dbDateToIso(r.competenceDate).slice(0, 7),
      kind: r.type === 'INCOME' ? 'income' : 'expense',
      categoryId: r.categoryId,
      projectId: r.projectId,
      value: nb(r.amount),
    }));
  }
  const rows = await db.transaction.findMany({
    where: {
      userId,
      status: { in: ['PAID', 'PARTIAL'] },
      includeInTotals: true,
      paidDate: range,
      type: { in: ['INCOME', 'EXPENSE', 'LOAN_INSTALLMENT', 'INVOICE_PAYMENT'] },
      ...proj,
    },
    select: { type: true, amount: true, paidAmount: true, status: true, paidDate: true, categoryId: true, projectId: true },
  });
  return rows.map((r) => ({
    month: dbDateToIso(r.paidDate as Date).slice(0, 7),
    kind: r.type === 'INCOME' ? 'income' : 'expense',
    categoryId: r.type === 'INVOICE_PAYMENT' ? INVOICES_ROW : r.categoryId,
    projectId: r.projectId,
    value: r.status === 'PARTIAL' ? nb(r.paidAmount) : nb(r.amount),
  }));
}

export async function buildDreReport(db: PrismaClient, userId: string, q: DreQuery) {
  const [from, to] = q.from <= q.to ? [q.from, q.to] : [q.to, q.from];
  const months = monthRange(from, to);
  const [entries, categories, projects] = await Promise.all([
    loadEntries(db, userId, q.basis, from, to, q.projectId || undefined),
    db.category.findMany({ where: { userId }, select: { id: true, name: true, color: true, parentId: true } }),
    q.projectId ? Promise.resolve(null) : db.project.findMany({ where: { userId }, select: { id: true, name: true, color: true } }),
  ]);
  return buildDre(q.basis, months, entries, categories, projects);
}

/* ------------------------------------------------------------------------ */

interface Bounds {
  kind: 'month' | 'year';
  from: Date;
  to: Date;
  prevFrom: Date;
  prevTo: Date;
  prevLabel: string;
}
function boundsOf(period: string): Bounds {
  if (period.length === 4) {
    const y = Number(period);
    return {
      kind: 'year',
      from: monthStart(`${y}-01`),
      to: monthEnd(`${y}-12`),
      prevFrom: monthStart(`${y - 1}-01`),
      prevTo: monthEnd(`${y - 1}-12`),
      prevLabel: String(y - 1),
    };
  }
  const p = prevMonth(period);
  return { kind: 'month', from: monthStart(period), to: monthEnd(period), prevFrom: monthStart(p), prevTo: monthEnd(p), prevLabel: p };
}

export async function buildRetrospective(db: PrismaClient, userId: string, period: string): Promise<Retrospective> {
  const b = boundsOf(period);
  const base = { userId, status: { not: 'CANCELED' as const }, includeInTotals: true };
  const [rows, prevRows, categories, recurrences, projects] = await Promise.all([
    db.transaction.findMany({
      where: { ...base, competenceDate: { gte: b.from, lte: b.to }, type: { in: ['INCOME', ...SPEND] } },
      select: { type: true, amount: true, description: true, competenceDate: true, categoryId: true, projectId: true },
    }),
    db.transaction.findMany({
      where: { ...base, competenceDate: { gte: b.prevFrom, lte: b.prevTo }, type: { in: ['INCOME', ...SPEND] } },
      select: { type: true, amount: true, categoryId: true },
    }),
    db.category.findMany({ where: { userId }, select: { id: true, name: true, color: true, parentId: true } }),
    db.recurrence.findMany({
      where: { userId, mode: 'FIXED', createdAt: { gte: b.from, lte: new Date(b.to.getTime() + 86_399_000) } },
      select: { description: true, amount: true, direction: true },
      orderBy: { createdAt: 'asc' },
    }),
    db.project.findMany({ where: { userId }, select: { id: true, name: true } }),
  ]);
  const cat = new Map(categories.map((c) => [c.id, c]));
  const rootOf = (id: string | null) => {
    if (!id) return null;
    const c = cat.get(id);
    return c?.parentId ? cat.get(c.parentId) ?? c : c ?? null;
  };
  const isIncome = (t: TransactionType) => t === 'INCOME';

  const income = rows.filter((r) => isIncome(r.type)).reduce((s, r) => s + nb(r.amount), 0);
  const expense = rows.filter((r) => !isIncome(r.type)).reduce((s, r) => s + nb(r.amount), 0);
  const pIncome = prevRows.filter((r) => isIncome(r.type)).reduce((s, r) => s + nb(r.amount), 0);
  const pExpense = prevRows.filter((r) => !isIncome(r.type)).reduce((s, r) => s + nb(r.amount), 0);

  const byRoot = (list: { type: TransactionType; amount: bigint; categoryId: string | null }[]) => {
    const m = new Map<string, { name: string; color: string | null; total: number }>();
    for (const r of list) {
      if (isIncome(r.type)) continue;
      const root = rootOf(r.categoryId);
      const key = root?.id ?? '';
      const cur = m.get(key) ?? { name: root?.name ?? 'Sem categoria', color: root?.color ?? null, total: 0 };
      cur.total += nb(r.amount);
      m.set(key, cur);
    }
    return m;
  };
  const cur = byRoot(rows);
  const prev = byRoot(prevRows);
  const topCategories = [...cur.values()]
    .sort((a, b2) => b2.total - a.total)
    .slice(0, 5)
    .map((c) => ({ ...c, share: expense > 0 ? c.total / expense : 0 }));

  const deltas = [...new Set([...cur.keys(), ...prev.keys()])].map((k) => {
    const c = cur.get(k)?.total ?? 0;
    const p = prev.get(k)?.total ?? 0;
    return { name: cur.get(k)?.name ?? prev.get(k)?.name ?? 'Sem categoria', current: c, previous: p, delta: c - p };
  });
  const inc = deltas.filter((d) => d.delta > 0).sort((a, b2) => b2.delta - a.delta)[0] ?? null;
  const dec = deltas.filter((d) => d.delta < 0).sort((a, b2) => a.delta - b2.delta)[0] ?? null;

  const spend = rows.filter((r) => !isIncome(r.type));
  const topExpenses = [...spend]
    .sort((a, b2) => nb(b2.amount) - nb(a.amount))
    .slice(0, 5)
    .map((r) => ({
      description: r.description,
      amount: nb(r.amount),
      date: dbDateToIso(r.competenceDate),
      category: rootOf(r.categoryId)?.name ?? null,
    }));

  const byDay = new Map<string, number>();
  for (const r of spend) {
    const d = dbDateToIso(r.competenceDate);
    byDay.set(d, (byDay.get(d) ?? 0) + nb(r.amount));
  }
  const busiest = [...byDay.entries()].sort((a, b2) => b2[1] - a[1])[0];

  const monthly: Retrospective['monthly'] = [];
  if (b.kind === 'year') {
    for (const m of monthRange(`${period}-01`, `${period}-12`)) {
      const inM = rows.filter((r) => dbDateToIso(r.competenceDate).startsWith(m));
      monthly.push({
        month: m,
        income: inM.filter((r) => isIncome(r.type)).reduce((s, r) => s + nb(r.amount), 0),
        expense: inM.filter((r) => !isIncome(r.type)).reduce((s, r) => s + nb(r.amount), 0),
      });
    }
  }

  const pname = new Map(projects.map((p) => [p.id, p.name]));
  const projAcc = new Map<string, { name: string; income: number; expense: number }>();
  for (const r of rows) {
    if (!r.projectId) continue;
    const a = projAcc.get(r.projectId) ?? { name: pname.get(r.projectId) ?? 'Projeto', income: 0, expense: 0 };
    if (isIncome(r.type)) a.income += nb(r.amount);
    else a.expense += nb(r.amount);
    projAcc.set(r.projectId, a);
  }

  return {
    period,
    kind: b.kind,
    previousPeriod: b.prevLabel,
    income,
    expense,
    net: income - expense,
    savingsRate: income > 0 ? (income - expense) / income : null,
    previous: { income: pIncome, expense: pExpense, net: pIncome - pExpense },
    transactionCount: rows.length,
    topExpenses,
    topCategories,
    biggestIncrease: inc,
    biggestDecrease: dec,
    newRecurrences: recurrences.map((r) => ({ description: r.description, amount: nb(r.amount), direction: r.direction })),
    busiestDay: busiest ? { date: busiest[0], total: busiest[1] } : null,
    monthly,
    projects: [...projAcc.values()].sort((a, b2) => b2.expense + b2.income - (a.expense + a.income)),
  };
}

const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
export function periodLabel(period: string): string {
  if (period.length === 4) return period;
  const [y, m] = period.split('-');
  return `${MONTHS[Number(m) - 1]} de ${y}`;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Texto (HTML do Telegram) da retrospectiva. */
export function retrospectiveText(r: Retrospective): string {
  const pct = (v: number | null) => (v == null ? '—' : `${Math.round(v * 100)}%`);
  const lines = [
    `📊 <b>Retrospectiva — ${esc(periodLabel(r.period))}</b>`,
    '',
    `Receitas: <b>${formatBRL(r.income)}</b>`,
    `Despesas: <b>${formatBRL(r.expense)}</b>`,
    `Resultado: <b>${formatBRL(r.net)}</b> (poupou ${pct(r.savingsRate)})`,
    `vs. ${esc(periodLabel(r.previousPeriod))}: resultado ${formatBRL(r.previous.net)}`,
  ];
  if (r.topCategories.length) {
    lines.push('', '<b>Onde mais gastou</b>');
    for (const c of r.topCategories.slice(0, 3)) lines.push(`• ${esc(c.name)}: ${formatBRL(c.total)} (${pct(c.share)})`);
  }
  if (r.biggestIncrease) {
    lines.push('', `📈 Mais cresceu: <b>${esc(r.biggestIncrease.name)}</b> (+${formatBRL(r.biggestIncrease.delta)})`);
  }
  if (r.biggestDecrease) {
    lines.push(`📉 Mais caiu: <b>${esc(r.biggestDecrease.name)}</b> (${formatBRL(r.biggestDecrease.delta)})`);
  }
  if (r.topExpenses.length) {
    lines.push('', '<b>Maiores gastos</b>');
    for (const e of r.topExpenses.slice(0, 3)) lines.push(`• ${esc(e.description)}: ${formatBRL(e.amount)}`);
  }
  if (r.newRecurrences.length) {
    lines.push('', `🔁 ${r.newRecurrences.length} recorrência(s) nova(s): ${r.newRecurrences.slice(0, 3).map((n) => esc(n.description)).join(', ')}`);
  }
  return lines.join('\n');
}
