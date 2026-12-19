import type { PrismaClient, TransactionType, TransferFlow } from '@prisma/client';
import { addDays, addMonths, endOfMonth, type IsoDate, type NetWorthGranularity, startOfMonth, todaySP } from '@nodepay/shared';
import { nb } from '../../lib/money.js';
import { dbDateToIso, isoToDbDate } from '../../lib/date.js';
import { computeBalances } from '../accounts/balance.js';
import { prepaidByInvoice } from '../invoices/invoice.helpers.js';
import { ageOfMoney, monthlyForecast, type ForecastItem } from './insights.js';

const OUT: TransactionType[] = ['EXPENSE', 'INVOICE_PAYMENT', 'LOAN_INSTALLMENT'];
const IN: TransactionType[] = ['INCOME', 'LOAN_DISBURSEMENT'];
const PENDING = ['PENDING', 'SCHEDULED', 'PARTIAL'];

/**
 * Classifica um lançamento em receita/despesa/nenhum pros TOTAIS do painel
 * (diferente de `computeBalances`, que sempre mexe no saldo — aqui é só
 * contagem). TRANSFER só entra se `transferFlow` tiver sido marcado — por
 * padrão é neutro (nem receita, nem despesa).
 */
function flowOf(type: TransactionType, transferFlow: TransferFlow | null): 'in' | 'out' | null {
  if (IN.includes(type)) return 'in';
  if (OUT.includes(type)) return 'out';
  if (type === 'TRANSFER') return transferFlow === 'INCOME' ? 'in' : transferFlow === 'EXPENSE' ? 'out' : null;
  return null;
}

/** (atual − anterior) / |anterior|; null quando anterior = 0. */
function pct(cur: number, prev: number): number | null {
  if (prev === 0) return null;
  return (cur - prev) / Math.abs(prev);
}

export class DashboardService {
  constructor(private readonly db: PrismaClient) {}

  async summary(userId: string, month?: string) {
    const anchor: IsoDate = (month ? `${month}-01` : todaySP().slice(0, 7) + '-01') as IsoDate;
    const from = startOfMonth(anchor);
    const to = endOfMonth(anchor);
    const today = todaySP();
    const inMonth = { gte: isoToDbDate(from), lte: isoToDbDate(to) };
    const prevFrom = startOfMonth(addMonths(anchor, -1));
    const prevTo = endOfMonth(addMonths(anchor, -1));
    // janela para o "gasto médio mensal" (últimos 90 dias liquidados)
    const runwayFrom = addDays(today, -90);

    const [txns, balances, categories, cards, openInvoices, prevAgg, recentOutflow] =
      await Promise.all([
        this.db.transaction.findMany({
          // A parte LIQUIDADA conta pela data de PAGAMENTO; a parte pendente,
          // pelo vencimento. Então o mês inclui: pagos no mês + em aberto que
          // vencem no mês (inclui PARCIAL pelos dois lados).
          where: {
            userId,
            status: { not: 'CANCELED' },
            OR: [{ paidDate: inMonth }, { paidDate: null, dueDate: inMonth }, { status: 'PARTIAL', dueDate: inMonth }],
          },
          select: {
            type: true,
            amount: true,
            paidAmount: true,
            status: true,
            competenceDate: true,
            dueDate: true,
            paidDate: true,
            categoryId: true,
            recurrenceId: true,
            loanId: true,
            installmentGroupId: true,
            includeInTotals: true,
            transferFlow: true,
          },
        }),
        computeBalances(this.db, { userId }, { dashboardOnly: true }),
        this.db.category.findMany({ where: { userId }, select: { id: true, name: true, color: true, parentId: true } }),
        this.db.creditCard.findMany({
          where: { userId, archived: false },
          select: { creditLimit: true },
        }),
        this.db.invoice.findMany({
          where: { userId, status: { in: ['OPEN', 'CLOSED'] } },
          select: { creditCardId: true, total: true, dueDate: true, status: true },
          orderBy: { dueDate: 'asc' },
        }),
        this.db.transaction.groupBy({
          by: ['type', 'transferFlow'],
          where: {
            userId,
            status: 'PAID',
            includeInTotals: true,
            paidDate: { gte: isoToDbDate(prevFrom), lte: isoToDbDate(prevTo) },
            OR: [{ type: { in: [...IN, ...OUT] } }, { type: 'TRANSFER', transferFlow: { not: null } }],
          },
          _sum: { amount: true },
        }),
        this.db.transaction.aggregate({
          where: {
            userId,
            status: 'PAID',
            includeInTotals: true,
            OR: [{ type: { in: OUT } }, { type: 'TRANSFER', transferFlow: 'EXPENSE' }],
            paidDate: { gte: isoToDbDate(runwayFrom), lte: isoToDbDate(today) },
          },
          _sum: { amount: true },
        }),
      ]);

    let prevIncome = 0;
    let prevExpense = 0;
    for (const g of prevAgg) {
      const flow = flowOf(g.type, g.transferFlow);
      if (flow === 'in') prevIncome += nb(g._sum.amount);
      if (flow === 'out') prevExpense += nb(g._sum.amount);
    }

    const catName = new Map(categories.map((c) => [c.id, c]));

    let totalIncome = 0; // liquidado no mês (pela data de pagamento)
    let totalExpense = 0; // liquidado no mês (pela data de pagamento) — despesa COMUM, sem compras de cartão
    let pendingIncome = 0;
    let pendingExpense = 0;
    let committed = 0;
    // Compras no cartão (type=CARD_EXPENSE) ficam de fora de totalExpense —
    // são mostradas à parte pra não duplicar quando a fatura for paga (aí sim
    // vira INVOICE_PAYMENT e conta como despesa comum).
    let cardExpense = 0;
    const byExpenseCat = new Map<string | null, number>();
    const byIncomeCat = new Map<string | null, number>();

    for (const t of txns) {
      const full = nb(t.amount);
      const paidPart = t.status === 'PAID' ? full : t.status === 'PARTIAL' ? nb(t.paidAmount) : 0;
      const pendingPart = Math.max(full - paidPart, 0);
      const paidInMonth = !!t.paidDate && dbDateToIso(t.paidDate) >= from && dbDateToIso(t.paidDate) <= to;
      const dueInMonth = dbDateToIso(t.dueDate) >= from && dbDateToIso(t.dueDate) <= to;
      const realized = paidInMonth ? paidPart : 0;
      const open = dueInMonth && PENDING.includes(t.status) ? pendingPart : 0;

      if (t.type === 'CARD_EXPENSE') {
        if (t.includeInTotals) cardExpense += realized + open;
        continue;
      }
      if (!t.includeInTotals) continue;

      const flow = flowOf(t.type, t.transferFlow);
      if (flow === 'in') {
        totalIncome += realized;
        pendingIncome += open;
        if (realized + open > 0) {
          byIncomeCat.set(t.categoryId, (byIncomeCat.get(t.categoryId) ?? 0) + realized + open);
        }
      }
      if (flow === 'out') {
        totalExpense += realized;
        pendingExpense += open;
        if (realized + open > 0) {
          byExpenseCat.set(t.categoryId, (byExpenseCat.get(t.categoryId) ?? 0) + realized + open);
        }
        if ((t.recurrenceId || t.loanId || t.installmentGroupId) && open > 0) committed += open;
      }
    }

    const totalCurrent = [...balances.values()].reduce((s, b) => s + b.currentBalance, 0);

    // ---- projeção do saldo dia a dia ----
    // Cada lançamento vira 1 ou 2 "movimentos": a parte liquidada na data de
    // pagamento (ou no vencimento, se ainda não pagou) e a parte pendente no
    // vencimento. Assim PARCIAL entra certo dos dois lados.
    type Mov = { date: string; income: number; expense: number; realized: boolean };
    const movements: Mov[] = [];
    for (const t of txns) {
      const isIn = IN.includes(t.type);
      const isOut = OUT.includes(t.type);
      if (!isIn && !isOut) continue;
      const full = nb(t.amount);
      const paidPart = t.status === 'PAID' ? full : t.status === 'PARTIAL' ? nb(t.paidAmount) : 0;
      const pendingPart = Math.max(full - paidPart, 0);
      const dueIso = dbDateToIso(t.dueDate);
      const paidIso = t.paidDate ? dbDateToIso(t.paidDate) : null;
      const push = (date: string, amt: number, realized: boolean) => {
        if (amt <= 0) return;
        movements.push({
          date,
          income: isIn ? amt : 0,
          expense: isOut ? amt : 0,
          realized,
        });
      };
      if (paidPart > 0) push(paidIso && paidIso <= today ? paidIso : dueIso, paidPart, !!paidIso && paidIso <= today);
      if (pendingPart > 0) push(dueIso, pendingPart, false);
    }
    const signed = (m: Mov) => m.income - m.expense;

    const dailyDelta = new Map<string, number>();
    for (const m of movements) {
      dailyDelta.set(m.date, (dailyDelta.get(m.date) ?? 0) + signed(m));
    }

    // `totalCurrent` já contém os movimentos do mês liquidados até hoje. Para a
    // linha começar do saldo do INÍCIO do mês (e não somar duas vezes), tiramos
    // esses movimentos e o loop os recoloca no dia certo.
    const realizedInMonthNet = movements
      .filter((m) => m.realized && m.date >= from && m.date <= to)
      .reduce((s, m) => s + signed(m), 0);

    const cashflow = [];
    let running = totalCurrent - realizedInMonthNet;
    for (let d: IsoDate = from; d <= to; d = addDays(d, 1)) {
      const delta = dailyDelta.get(d) ?? 0;
      running += delta;
      const dayMov = movements.filter((m) => m.date === d);
      cashflow.push({
        date: d,
        income: dayMov.reduce((s, m) => s + m.income, 0),
        expense: dayMov.reduce((s, m) => s + m.expense, 0),
        net: delta,
        projectedBalance: running,
      });
    }

    const upcomingBills = txns
      .filter((t) => OUT.includes(t.type) && PENDING.includes(t.status) && dbDateToIso(t.dueDate) >= today)
      .reduce((s, t) => s + Math.max(nb(t.amount) - nb(t.paidAmount), 0), 0);

    const loanOutstanding = txns
      .filter((t) => t.type === 'LOAN_INSTALLMENT' && t.status !== 'PAID')
      .reduce((s, t) => s + Math.max(nb(t.amount) - nb(t.paidAmount), 0), 0);

    const parentNameOf = (id: string | null) => {
      const parentId = id ? catName.get(id)?.parentId : null;
      return parentId ? (catName.get(parentId)?.name ?? null) : null;
    };
    const breakdown = (m: Map<string | null, number>) => {
      const total = [...m.values()].reduce((s, v) => s + v, 0) || 1;
      return [...m.entries()]
        .map(([categoryId, val]) => ({
          categoryId,
          categoryName: categoryId
            ? (catName.get(categoryId)?.name ?? 'Sem categoria')
            : 'Sem categoria',
          color: categoryId ? (catName.get(categoryId)?.color ?? null) : null,
          parentId: categoryId ? (catName.get(categoryId)?.parentId ?? null) : null,
          parentName: parentNameOf(categoryId),
          total: val,
          share: val / total,
        }))
        .sort((a, b) => b.total - a.total);
    };

    // ---- cartões ----
    const limitTotal = cards.reduce((s, c) => s + nb(c.creditLimit), 0);
    const openInvoicesTotal = openInvoices.reduce((s, i) => s + nb(i.total), 0);
    // "Próxima fatura" = soma da próxima fatura de CADA cartão (a 1ª que ainda
    // vence hoje ou depois; se todas já venceram, a mais antiga em aberto).
    // A data mostrada é a mais próxima entre elas.
    const nextByCard = new Map<string, (typeof openInvoices)[number]>();
    for (const i of openInvoices) {
      const cur = nextByCard.get(i.creditCardId);
      const iUpcoming = dbDateToIso(i.dueDate) >= today;
      const curUpcoming = cur ? dbDateToIso(cur.dueDate) >= today : false;
      if (!cur || (iUpcoming && !curUpcoming)) nextByCard.set(i.creditCardId, i);
      // openInvoices já vem ordenado por vencimento: o 1º "upcoming" de cada cartão vence primeiro
    }
    const nextInvoices = [...nextByCard.values()];
    const nextDueAmountTotal = nextInvoices.reduce((s, i) => s + nb(i.total), 0);
    const nextDueDateMin = nextInvoices.map((i) => dbDateToIso(i.dueDate)).sort()[0] ?? null;

    // ---- saúde financeira ----
    const commitmentRatio = totalIncome > 0 ? committed / totalIncome : 0;
    const avgMonthlyExpense = nb(recentOutflow._sum.amount) / 3;
    const health = {
      savingsRate: totalIncome > 0 ? (totalIncome - totalExpense) / totalIncome : 0,
      commitmentRatio,
      runwayMonths: avgMonthlyExpense > 0 ? totalCurrent / avgMonthlyExpense : null,
      ageOfMoneyDays: await this.ageOfMoneyDays(userId),
    };

    return {
      month: anchor.slice(0, 7),
      totalIncome,
      totalExpense,
      net: totalIncome - totalExpense,
      prevMonth: {
        income: prevIncome,
        expense: prevExpense,
        incomePct: pct(totalIncome, prevIncome),
        expensePct: pct(totalExpense, prevExpense),
      },
      health,
      pendingIncome,
      pendingExpense,
      /** compras no cartão do mês (à parte de totalExpense — evita duplicar com o pagamento da fatura) */
      cardExpense,
      currentBalance: totalCurrent,
      projectedEndOfMonthBalance: running,
      upcomingBills,
      openInvoicesTotal,
      loanOutstanding,
      incomeCommitmentRatio: totalIncome > 0 ? committed / totalIncome : 0,
      categoryBreakdown: breakdown(byExpenseCat),
      incomeCategoryBreakdown: breakdown(byIncomeCat),
      credit: {
        limitTotal,
        openInvoicesTotal,
        available: Math.max(limitTotal - openInvoicesTotal, 0),
        usageRatio: limitTotal > 0 ? openInvoicesTotal / limitTotal : 0,
        nextDueDate: nextDueDateMin,
        nextDueAmount: nextDueAmountTotal,
      },
      cashflow,
    };
  }

  /**
   * Idade do dinheiro com base no histórico liquidado do último ano (contas do
   * dashboard). Saldo inicial das contas entra como dinheiro do dia da criação.
   */
  private async ageOfMoneyDays(userId: string): Promise<number | null> {
    const since = isoToDbDate(addDays(todaySP(), -365));
    const accounts = await this.db.account.findMany({
      where: { userId, includeInDashboard: true },
      select: { id: true, openingBalance: true, createdAt: true },
    });
    if (accounts.length === 0) return null;
    const ids = accounts.map((a) => a.id);
    const rows = await this.db.transaction.findMany({
      where: {
        userId,
        status: { in: ['PAID', 'PARTIAL'] },
        paidDate: { gte: since, lte: isoToDbDate(todaySP()) },
        type: { in: [...IN, ...OUT] },
        accountId: { in: ids },
      },
      orderBy: { paidDate: 'asc' },
      select: { type: true, amount: true, paidAmount: true, status: true, paidDate: true },
    });
    // dinheiro que já estava nas contas um ano atrás conta como "antigo"
    const opening = accounts.map((a) => ({
      date: dbDateToIso(a.createdAt < since ? since : a.createdAt),
      value: nb(a.openingBalance),
    }));
    const flows = rows.map((r) => {
      const v = r.status === 'PARTIAL' ? nb(r.paidAmount) : nb(r.amount);
      return { date: dbDateToIso(r.paidDate as Date), value: IN.includes(r.type) ? v : -v };
    });
    return ageOfMoney(opening, flows);
  }

  /**
   * Projeção do saldo mês a mês para o simulador: saldo atual (contas do
   * dashboard) + lançamentos em aberto/agendados + faturas de cartão a vencer.
   * Recorrências fixas já estão materializadas ~12 meses à frente.
   */
  async forecast(userId: string, months: number) {
    const today = todaySP();
    const horizon = endOfMonth(addMonths((today.slice(0, 7) + '-01') as IsoDate, months - 1));
    const [balances, accounts, open, invoices] = await Promise.all([
      computeBalances(this.db, { userId }, { dashboardOnly: true }),
      this.db.account.findMany({ where: { userId, includeInDashboard: true }, select: { id: true } }),
      this.db.transaction.findMany({
        where: {
          userId,
          status: { in: ['PENDING', 'SCHEDULED', 'PARTIAL'] },
          type: { in: [...IN, ...OUT] },
          dueDate: { lte: isoToDbDate(horizon) },
          includeInTotals: true,
        },
        select: { type: true, amount: true, paidAmount: true, dueDate: true, accountId: true },
      }),
      this.db.invoice.findMany({
        where: { userId, status: { not: 'PAID' }, dueDate: { lte: isoToDbDate(horizon) } },
        select: { id: true, creditCardId: true, closingDate: true, paidTransactionId: true, dueDate: true, total: true },
      }),
    ]);
    const dash = new Set(accounts.map((a) => a.id));
    const start = [...balances.values()].reduce((s, b) => s + b.currentBalance, 0);
    const items: ForecastItem[] = [];
    for (const t of open) {
      // lançamento sem conta (raro) entra; com conta fora do dashboard, não
      if (t.accountId && !dash.has(t.accountId)) continue;
      const left = nb(t.amount) - nb(t.paidAmount);
      if (left <= 0) continue;
      items.push({ date: dbDateToIso(t.dueDate), value: IN.includes(t.type) ? left : -left });
    }
    const prepaid = await prepaidByInvoice(this.db, invoices);
    for (const i of invoices) {
      const left = nb(i.total) - (prepaid.get(i.id) ?? 0);
      if (left > 0) items.push({ date: dbDateToIso(i.dueDate), value: -left });
    }
    return { start, points: monthlyForecast(start, today.slice(0, 7), months, items) };
  }

  /**
   * Patrimônio consolidado ao fim de cada um dos últimos N períodos (semanas, meses ou anos).
   * Transferências entre contas se cancelam no total, então só somamos
   * entradas/saídas liquidadas até o fim de cada período + saldo de abertura.
   */
  async netWorth(userId: string, opts: { granularity: NetWorthGranularity; count: number }) {
    const ends = periodEnds(todaySP(), opts.granularity, opts.count);
    const [accounts, rows] = await Promise.all([
      this.db.account.findMany({ where: { userId }, select: { openingBalance: true } }),
      this.db.transaction.findMany({
        where: {
          userId,
          status: { not: 'CANCELED' },
          paidDate: { not: null },
          type: { in: [...IN, ...OUT] },
          accountId: { not: null },
        },
        // já vem ordenado pelo banco (índice [userId, paidDate]) — evita
        // reordenar em JS uma lista que só cresce com o histórico do usuário
        orderBy: { paidDate: 'asc' },
        select: { type: true, amount: true, paidAmount: true, status: true, paidDate: true },
      }),
    ]);

    const opening = accounts.reduce((s, a) => s + nb(a.openingBalance), 0);
    const deltas = rows.map((r) => {
      // PARCIAL: só a parte efetivamente liquidada entrou na conta.
      const realized = r.status === 'PARTIAL' ? nb(r.paidAmount) : nb(r.amount);
      return {
        date: dbDateToIso(r.paidDate as Date),
        v: IN.includes(r.type) ? realized : -realized,
      };
    });

    const points: { month: string; date: string; total: number }[] = [];
    let i = 0;
    let running = opening;
    for (const end of ends) {
      while (i < deltas.length && deltas[i]!.date <= end) {
        running += deltas[i]!.v;
        i++;
      }
      points.push({ month: end.slice(0, 7), date: end, total: running });
    }
    return { granularity: opts.granularity, points };
  }
}

export const DEFAULT_COUNT: Record<NetWorthGranularity, number> = { week: 12, month: 12, year: 5 };

/**
 * Último dia de cada período, do mais antigo ao atual. Semana termina no domingo, mês no último dia e ano
 * em 31/12 — o período atual vai até o fim dele (a linha só soma o que já foi liquidado).
 */
export function periodEnds(today: IsoDate, granularity: NetWorthGranularity, count: number): IsoDate[] {
  const out: IsoDate[] = [];
  if (granularity === 'week') {
    const dow = new Date(`${today}T12:00:00Z`).getUTCDay(); // 0 = domingo
    const thisEnd = addDays(today, (7 - dow) % 7);
    for (let k = count - 1; k >= 0; k--) out.push(addDays(thisEnd, -7 * k));
  } else if (granularity === 'year') {
    const year = Number(today.slice(0, 4));
    for (let k = count - 1; k >= 0; k--) out.push(`${year - k}-12-31` as IsoDate);
  } else {
    const thisMonth = (today.slice(0, 7) + '-01') as IsoDate;
    for (let k = count - 1; k >= 0; k--) out.push(endOfMonth(addMonths(thisMonth, -k)));
  }
  return out;
}
