import ExcelJS from 'exceljs';
import { Prisma } from '@prisma/client';
import type { PrismaClient, TransactionType } from '@prisma/client';
import {
  addDays,
  addMonths,
  type AccountEntryBody,
  type CardEntryBody,
  type CreateTransactionBody,
  distribute,
  type IsoDate,
  INFLOW_TYPES,
  invoicesForInstallments,
  type ListTransactionsQuery,
  type MarkPaidBody,
  type RecurrenceFrequency,
  type TransferBody,
  todaySP,
  type UpdateTransactionBody,
} from '@nodepay/shared';
import { Errors } from '../../lib/errors.js';
import { nb, numToBig } from '../../lib/money.js';
import { dbDateToIso, isoToDbDate } from '../../lib/date.js';
import { ensureInvoice, recalcInvoiceTotal } from '../invoices/invoice.helpers.js';
import { buildTransferLegs, isTransferLeg, legsOf, withTransferLegs, type TransferParent } from '../../lib/transfer-legs.js';

/** Quantas ocorrências materializamos de saída (sem `occurrences` explícito) por frequência. */
const FIXED_HORIZON_MONTHS = 12; // mensal/anual: ~12 ocorrências à frente
const FIXED_HORIZON_WEEKS = 52; // semanal: ~52 ocorrências (1 ano) à frente

/** Campos mínimos de uma parcela (cartão ou avulsa) para remanejar datas. */
type InstallmentRow = {
  id: string;
  userId: string;
  installmentGroupId: string | null;
  installmentNumber: number | null;
  creditCardId: string | null;
};

export class TransactionsService {
  constructor(private readonly db: PrismaClient) {}

  // ---------------------------------------------------------------------------
  // CREATE (roteia pelo tipo de tela)
  // ---------------------------------------------------------------------------
  async create(userId: string, body: CreateTransactionBody) {
    switch (body.kind) {
      case 'account':
        return this.createAccountEntry(userId, body);
      case 'card':
        return this.createCardEntry(userId, body);
      case 'transfer':
        return this.createTransfer(userId, body);
    }
  }

  /** Tela 1 — despesa/receita em conta, com recorrência opcional. */
  private async createAccountEntry(userId: string, body: AccountEntryBody) {
    await this.assertAccount(userId, body.accountId);
    await this.assertCategory(userId, body.categoryId);
    await this.assertPlace(userId, body.placeId);
    await this.assertProject(userId, body.projectId);

    const type = body.direction === 'expense' ? 'EXPENSE' : 'INCOME';
    const today = todaySP();
    const remind = {
      remindTelegram: body.remindTelegram ?? false,
      remindDaysBefore: body.remindDaysBefore ?? 1,
    };
    const extras = {
      notes: body.notes || null,
      tags: body.tags ?? [],
      placeId: body.placeId || null,
      projectId: body.projectId || null,
      includeInTotals: body.includeInTotals,
      payeeName: body.payeeName || null,
      paymentMethod: body.paymentMethod || null,
      boletoLine: body.boletoLine || null,
      pixCopyPaste: body.pixCopyPaste || null,
    };

    // Tríade de datas: competência (`date`), vencimento (`dueDate` — prazo
    // limite, opcional) e pagamento (`paymentDate` — efetiva se paga, prevista
    // se pendente). Sem informar, vencimento cai no pagamento e pagamento cai
    // na própria competência — preserva o comportamento de antes da Tríade.
    const paymentIso = body.paymentDate ?? body.date;
    const dueIso = body.dueDate ?? paymentIso;

    return this.db.$transaction(async (tx) => {
      // ---- lançamento único ----
      if (body.recurrence.mode === 'none') {
        const row = await tx.transaction.create({
          data: {
            userId,
            type,
            amount: numToBig(body.amount),
            paidAmount: numToBig(body.paid ? body.amount : 0),
            description: body.description,
            competenceDate: isoToDbDate(body.date),
            dueDate: isoToDbDate(dueIso),
            paidDate: body.paid ? isoToDbDate(paymentIso) : null,
            status: statusFor(body.paid, dueIso, today),
            accountId: body.accountId,
            categoryId: body.categoryId || null,
            ...remind,
            ...extras,
          },
        });
        return { created: 1, transactions: [this.present(row)] };
      }

      // ---- parcelado (avulso, não é cartão) ----
      if (body.recurrence.mode === 'INSTALLMENT') {
        const n = body.recurrence.installments;
        // parcela inicial: pra registrar uma dívida que já tinha parcelas
        // pagas ANTES de existir no NodePay — só cria a partir dela.
        const start = Math.min(body.recurrence.startInstallment ?? 1, n);
        const parts = distribute(body.amount, n);
        const rec = await tx.recurrence.create({
          data: {
            userId,
            mode: 'INSTALLMENT',
            frequency: 'MONTHLY',
            interval: 1,
            occurrences: n,
            startDate: isoToDbDate(body.date),
            endDate: isoToDbDate(addMonths(body.date, n - 1)),
            type,
            direction: body.direction,
            amount: numToBig(body.amount),
            description: body.description,
            accountId: body.accountId,
            categoryId: body.categoryId,
            materializedUntil: isoToDbDate(addMonths(body.date, n - 1)),
          },
        });
        const groupId = rec.id;
        const rows = [];
        for (let i = start - 1; i < n; i++) {
          const date = addMonths(body.date, i);
          const paidThis = body.paid && i === start - 1;
          const occDueIso = paidThis ? paymentIso : date;
          rows.push(
            await tx.transaction.create({
              data: {
                userId,
                type,
                amount: numToBig(parts[i]!),
                paidAmount: numToBig(paidThis ? parts[i]! : 0),
                description: `${body.description} (${i + 1}/${n})`,
                competenceDate: isoToDbDate(date),
                dueDate: isoToDbDate(occDueIso),
                paidDate: paidThis ? isoToDbDate(paymentIso) : null,
                status: statusFor(paidThis, occDueIso, today),
                accountId: body.accountId,
                categoryId: body.categoryId || null,
                recurrenceId: rec.id,
                installmentGroupId: groupId,
                installmentNumber: i + 1,
                installmentTotal: n,
                ...remind,
                ...extras,
              },
            }),
          );
        }
        return { created: rows.length, recurrenceId: rec.id, transactions: rows.map((r) => this.present(r)) };
      }

      // ---- fixo (semanal/mensal/anual — com ou sem quantidade definida) ----
      const freq = body.recurrence.frequency;
      const step = (d: IsoDate) => stepByFrequency(d, freq);
      const requestedCount = body.recurrence.occurrences;
      // sem quantidade pedida: materializa o horizonte de sempre (o job diário
      // estende quando o tempo passa); com quantidade: gera só essas e trava
      // (endDate) pra o job não continuar depois.
      const count = requestedCount ?? (freq === 'WEEKLY' ? FIXED_HORIZON_WEEKS : FIXED_HORIZON_MONTHS) + 1;

      const dates: IsoDate[] = [];
      let cursor = body.date;
      for (let i = 0; i < count; i++) {
        dates.push(cursor);
        cursor = step(cursor);
      }
      const lastDate = dates[dates.length - 1]!;

      const rec = await tx.recurrence.create({
        data: {
          userId,
          mode: 'FIXED',
          frequency: freq,
          interval: 1,
          dayOfMonth: freq === 'MONTHLY' ? Number(body.date.slice(8, 10)) : null,
          startDate: isoToDbDate(body.date),
          endDate: requestedCount ? isoToDbDate(lastDate) : null,
          occurrences: requestedCount ?? null,
          type,
          direction: body.direction,
          amount: numToBig(body.amount),
          description: body.description,
          accountId: body.accountId,
          categoryId: body.categoryId,
          materializedUntil: isoToDbDate(lastDate),
        },
      });
      const rows = [];
      for (let i = 0; i < dates.length; i++) {
        const date = dates[i]!;
        const paidThis = body.paid && i === 0;
        rows.push(
          await tx.transaction.create({
            data: {
              userId,
              type,
              amount: numToBig(body.amount),
              paidAmount: numToBig(paidThis ? body.amount : 0),
              description: body.description,
              competenceDate: isoToDbDate(date),
              dueDate: isoToDbDate(paidThis ? paymentIso : date),
              paidDate: paidThis ? isoToDbDate(paymentIso) : null,
              // Recorrência FIXA nasce sempre PENDENTE (nunca AGENDADO): o
              // usuário confirma cada pagamento informando data e valor.
              status: paidThis ? 'PAID' : 'PENDING',
              accountId: body.accountId,
              categoryId: body.categoryId || null,
              recurrenceId: rec.id,
              ...remind,
              ...extras,
            },
          }),
        );
      }
      return { created: rows.length, recurrenceId: rec.id, transactions: rows.map((r) => this.present(r)) };
    });
  }

  /** Tela 2 — compra no cartão de crédito, parcelada em N faturas. */
  private async createCardEntry(userId: string, body: CardEntryBody) {
    const card = await this.db.creditCard.findFirst({
      where: { id: body.creditCardId, userId },
    });
    if (!card) throw Errors.notFound('Cartão');
    await this.assertCategory(userId, body.categoryId);
    await this.assertPlace(userId, body.placeId);
    await this.assertProject(userId, body.projectId);
    const extras = {
      notes: body.notes || null,
      tags: body.tags ?? [],
      placeId: body.placeId || null,
      projectId: body.projectId || null,
      includeInTotals: body.includeInTotals,
    };

    const cycle = { closingDay: card.closingDay, dueDay: card.dueDay };

    // ---- compra recorrente (fixa mensal/semanal) ----
    if (body.recurrence.mode === 'FIXED') {
      if (body.installments > 1) {
        throw Errors.badRequest('Compra recorrente não combina com parcelamento.');
      }
      return this.createCardFixedSeries(userId, card, body, body.recurrence, extras);
    }

    const placements = invoicesForInstallments(body.purchaseDate, body.installments, cycle);
    // `amount` pode ser o TOTAL da compra (padrão) ou o valor de CADA parcela.
    const total = body.amountIsPerInstallment ? body.amount * body.installments : body.amount;
    const parts = distribute(total, body.installments);
    const groupId = `card_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    // parcela inicial: pra registrar uma compra parcelada que já vinha de
    // antes do NodePay — só lança as faturas a partir dela.
    const start = Math.min(body.startInstallment ?? 1, body.installments);

    return this.db.$transaction(async (tx) => {
      const rows = [];
      for (let i = start - 1; i < body.installments; i++) {
        const placement = placements[i]!;
        const invoice = await ensureInvoice(tx, {
          userId,
          creditCardId: card.id,
          referenceMonth: placement.referenceMonth,
          cycle,
        });
        const row = await tx.transaction.create({
          data: {
            userId,
            type: 'CARD_EXPENSE',
            amount: numToBig(parts[i]!),
            description:
              body.installments > 1
                ? `${body.description} (${i + 1}/${body.installments})`
                : body.description,
            // Pro usuário, a compra "conta" no dia em que foi feita (parcela N
            // = N-1 meses depois). Em qual fatura cai (e o vencimento real)
            // vem do ciclo de fechamento do cartão — `invoiceId`/`dueDate`.
            competenceDate: isoToDbDate(addMonths(body.purchaseDate, i)),
            dueDate: invoice.dueDate,
            paidDate: null,
            status: 'PENDING',
            creditCardId: card.id,
            invoiceId: invoice.id,
            categoryId: body.categoryId || null,
            installmentGroupId: groupId,
            installmentNumber: i + 1,
            installmentTotal: body.installments,
            ...extras,
          },
        });
        rows.push(row);
        await recalcInvoiceTotal(tx, invoice.id);
      }
      return { created: rows.length, installmentGroupId: groupId, transactions: rows.map((r) => this.present(r)) };
    });
  }

  /**
   * Compra recorrente no cartão: 1 lançamento por ocorrência (mensal ou
   * semanal), cada um vinculado à fatura do ciclo da data dele. O job diário
   * (`materializeFixedRecurrences`) continua a série quando não há quantidade.
   */
  private async createCardFixedSeries(
    userId: string,
    card: { id: string; closingDay: number; dueDay: number },
    body: CardEntryBody,
    rec: { frequency: 'MONTHLY' | 'WEEKLY'; occurrences?: number },
    extras: Record<string, unknown>,
  ) {
    const cycle = { closingDay: card.closingDay, dueDay: card.dueDay };
    const freq = rec.frequency;
    const count = rec.occurrences ?? (freq === 'WEEKLY' ? FIXED_HORIZON_WEEKS : FIXED_HORIZON_MONTHS) + 1;
    const dates: IsoDate[] = [];
    let cursor = body.purchaseDate;
    for (let i = 0; i < count; i++) {
      dates.push(cursor);
      cursor = stepByFrequency(cursor, freq);
    }
    const lastDate = dates[dates.length - 1]!;

    return this.db.$transaction(
      async (tx) => {
        const recurrence = await tx.recurrence.create({
          data: {
            userId,
            mode: 'FIXED',
            frequency: freq,
            interval: 1,
            dayOfMonth: freq === 'MONTHLY' ? Number(body.purchaseDate.slice(8, 10)) : null,
            startDate: isoToDbDate(body.purchaseDate),
            endDate: rec.occurrences ? isoToDbDate(lastDate) : null,
            occurrences: rec.occurrences ?? null,
            type: 'CARD_EXPENSE',
            direction: 'expense',
            amount: numToBig(body.amount),
            description: body.description,
            creditCardId: card.id,
            categoryId: body.categoryId,
            materializedUntil: isoToDbDate(lastDate),
          },
        });
        const invoices = new Map<string, { id: string; dueDate: Date }>();
        const rows = [];
        for (const date of dates) {
          const placement = invoicesForInstallments(date, 1, cycle)[0]!;
          let invoice = invoices.get(placement.referenceMonth);
          if (!invoice) {
            invoice = await ensureInvoice(tx, {
              userId,
              creditCardId: card.id,
              referenceMonth: placement.referenceMonth,
              cycle,
            });
            invoices.set(placement.referenceMonth, invoice);
          }
          rows.push(
            await tx.transaction.create({
              data: {
                userId,
                type: 'CARD_EXPENSE',
                amount: numToBig(body.amount),
                description: body.description,
                competenceDate: isoToDbDate(date),
                dueDate: invoice.dueDate,
                paidDate: null,
                status: 'PENDING',
                creditCardId: card.id,
                invoiceId: invoice.id,
                categoryId: body.categoryId || null,
                recurrenceId: recurrence.id,
                ...extras,
              },
            }),
          );
        }
        for (const inv of invoices.values()) await recalcInvoiceTotal(tx, inv.id);
        return { created: rows.length, recurrenceId: recurrence.id, transactions: rows.map((r) => this.present(r)) };
      },
      { timeout: 60_000, maxWait: 20_000 },
    );
  }

  /**
   * Depois de mexer nas datas de lançamentos do cartão, religa cada um à
   * fatura certa da nova competência (e ao vencimento dela) e recalcula os
   * totais das faturas envolvidas.
   */
  private async relinkCardRows(
    rows: { id: string; creditCardId: string | null; competenceDate: Date; invoiceId: string | null }[],
  ) {
    const cards = new Map<string, { closingDay: number; dueDay: number; userId: string }>();
    const touched = new Set<string>();
    for (const r of rows) {
      if (!r.creditCardId) continue;
      let card = cards.get(r.creditCardId);
      if (!card) {
        const c = await this.db.creditCard.findUnique({ where: { id: r.creditCardId } });
        if (!c) continue;
        card = { closingDay: c.closingDay, dueDay: c.dueDay, userId: c.userId };
        cards.set(r.creditCardId, card);
      }
      const cycle = { closingDay: card.closingDay, dueDay: card.dueDay };
      const placement = invoicesForInstallments(dbDateToIso(r.competenceDate), 1, cycle)[0]!;
      const invoice = await ensureInvoice(this.db, {
        userId: card.userId,
        creditCardId: r.creditCardId,
        referenceMonth: placement.referenceMonth,
        cycle,
      });
      await this.db.transaction.update({
        where: { id: r.id },
        data: { invoiceId: invoice.id, dueDate: invoice.dueDate },
      });
      if (r.invoiceId) touched.add(r.invoiceId);
      touched.add(invoice.id);
    }
    for (const id of touched) await recalcInvoiceTotal(this.db, id);
  }

  /** Transferência entre contas (1 registro, 2 pontas). */
  private async createTransfer(userId: string, body: TransferBody) {
    if (body.fromAccountId === body.toAccountId) {
      throw Errors.badRequest('Conta de origem e destino devem ser diferentes');
    }
    await this.assertAccount(userId, body.fromAccountId);
    await this.assertAccount(userId, body.toAccountId);
    await this.assertCategory(userId, body.categoryId);
    const today = todaySP();
    const row = await this.db.$transaction(async (tx) => {
      const parent = await tx.transaction.create({
      data: {
        userId,
        type: 'TRANSFER',
        amount: numToBig(body.amount),
        description: body.description,
        competenceDate: isoToDbDate(body.date),
        dueDate: isoToDbDate(body.date),
        paidDate: body.paid ? isoToDbDate(body.date) : null,
        status: statusFor(body.paid, body.date, today),
        accountId: body.fromAccountId,
        transferToAccountId: body.toAccountId,
        transferGroupId: `tr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        categoryId: body.categoryId || null,
        transferFlow: body.transferFlow || null,
        includeInTotals: body.includeInTotals,
      },
      });
      // despesa na conta de origem + receita na conta de destino (só aparecem em Lançamentos/extrato)
      await tx.transaction.createMany({ data: buildTransferLegs(parent as unknown as TransferParent) });
      return parent;
    });
    return { created: 1, transactions: [this.present(row)] };
  }

  /** Recria as 2 pernas a partir da transferência (depois de editar, pagar, cancelar...). */
  private async syncTransferLegs(parent: { type: string; userId: string; transferGroupId: string | null }) {
    if (parent.type !== 'TRANSFER' || !parent.transferGroupId) return;
    const fresh = await withTransferLegs(() =>
      this.db.transaction.findFirst({ where: { userId: parent.userId, transferGroupId: parent.transferGroupId, type: 'TRANSFER' } }),
    );
    if (!fresh) return;
    await this.db.$transaction([
      this.db.transaction.deleteMany({ where: legsOf(fresh.userId, fresh.transferGroupId!) }),
      this.db.transaction.createMany({ data: buildTransferLegs(fresh as unknown as TransferParent) }),
    ]);
  }

  /**
   * Lê um lançamento para alterá-lo. As pernas de transferência são lançamentos de leitura: quem muda
   * ou apaga é a transferência — aqui devolvemos um erro claro em vez de "não encontrado".
   */
  private async findForChange(scope: { userId?: string }, id: string) {
    const row = await withTransferLegs(() =>
      this.db.transaction.findFirst({ where: { id, ...(scope.userId ? { userId: scope.userId } : {}) } }),
    );
    if (!row) throw Errors.notFound('Lançamento');
    if (isTransferLeg(row)) {
      throw Errors.badRequest('Este lançamento foi gerado por uma transferência. Edite ou exclua pela tela de Transferências.');
    }
    return row;
  }

  // ---------------------------------------------------------------------------
  // READ
  // ---------------------------------------------------------------------------
  /** Monta o `where` de listagem a partir dos filtros (reusado no export CSV). */
  private listWhere(
    scope: { userId?: string },
    q: Omit<ListTransactionsQuery, 'page' | 'pageSize'>,
  ): Prisma.TransactionWhereInput {
    // Despesa/receita = o que mexe no saldo da CONTA. Compra no cartão não é
    // despesa de conta (só vira despesa quando a fatura é paga — INVOICE_PAYMENT),
    // então tem aba própria e não aparece em "Despesas" nem em "Despesas e receitas".
    const EXPENSE_FLOW: TransactionType[] = ['EXPENSE', 'INVOICE_PAYMENT', 'LOAN_INSTALLMENT'];
    const INCOME_FLOW: TransactionType[] = ['INCOME', 'LOAN_DISBURSEMENT'];

    // categoria: subcategoria específica > categoria-pai (inclui filhas)
    let categoryFilter: Prisma.TransactionWhereInput = {};
    if (q.subcategoryId) {
      categoryFilter = { categoryId: q.subcategoryId };
    } else if (q.categoryId) {
      categoryFilter = {
        OR: [{ categoryId: q.categoryId }, { category: { parentId: q.categoryId } }],
      };
    }

    // vários status de uma vez ("PENDING,PARTIAL"); valores inválidos são ignorados
    const VALID_STATUS = ['PENDING', 'SCHEDULED', 'PARTIAL', 'PAID', 'CANCELED'] as const;
    const statusList = (q.statuses ?? '')
      .split(',')
      .map((v) => v.trim())
      .filter((v): v is (typeof VALID_STATUS)[number] => (VALID_STATUS as readonly string[]).includes(v));

    // Busca por conta, descrição, local de compra, categoria ou subcategoria.
    // Combinada com `categoryFilter` via `AND` (não `...spread`) porque as duas
    // usam `OR` — espalhar os dois faria a segunda chave `OR` sobrescrever a
    // primeira, silenciosamente descartando o filtro de categoria.
    const searchFilter: Prisma.TransactionWhereInput = q.search
      ? {
          OR: [
            { description: { contains: q.search, mode: 'insensitive' } },
            { account: { name: { contains: q.search, mode: 'insensitive' } } },
            { place: { name: { contains: q.search, mode: 'insensitive' } } },
            { category: { name: { contains: q.search, mode: 'insensitive' } } },
            { category: { parent: { name: { contains: q.search, mode: 'insensitive' } } } },
          ],
        }
      : {};
    const andFilters = [categoryFilter, searchFilter].filter((f) => Object.keys(f).length > 0);

    return {
      ...(scope.userId ? { userId: scope.userId } : {}),
      ...(q.accountId ? { accountId: q.accountId } : {}),
      ...(q.creditCardId ? { creditCardId: q.creditCardId } : {}),
      ...(q.placeId ? { placeId: q.placeId } : {}),
      ...(q.projectId ? { projectId: q.projectId === 'none' ? null : q.projectId } : {}),
      ...(q.needsReview ? { needsReview: q.needsReview === 'true' } : {}),
      ...(q.tag ? { tags: { has: q.tag } } : {}),
      ...(andFilters.length ? { AND: andFilters } : {}),
      ...(q.type
        ? { type: q.type }
        : q.flow === 'expense'
          ? { type: { in: EXPENSE_FLOW } }
          : q.flow === 'income'
            ? { type: { in: INCOME_FLOW } }
            : q.flow === 'cash'
              ? { type: { in: [...EXPENSE_FLOW, ...INCOME_FLOW] } }
              : q.flow === 'card'
                ? { type: 'CARD_EXPENSE' }
                : // livro-razão comum não mostra transferências (elas têm tela própria);
                  // o saldo das contas já é ajustado por computeBalances.
                  { type: { not: 'TRANSFER' } }),
      ...(statusList.length ? { status: { in: statusList } } : q.status ? { status: q.status } : {}),
      ...(q.minAmount != null || q.maxAmount != null
        ? {
            amount: {
              ...(q.minAmount != null ? { gte: BigInt(q.minAmount) } : {}),
              ...(q.maxAmount != null ? { lte: BigInt(q.maxAmount) } : {}),
            },
          }
        : {}),
      ...(q.from || q.to
        ? {
            competenceDate: {
              ...(q.from ? { gte: isoToDbDate(q.from) } : {}),
              ...(q.to ? { lte: isoToDbDate(q.to) } : {}),
            },
          }
        : {}),
    };
  }

  /** Traduz `sortBy`/`sortDir` no `orderBy` do Prisma (com desempate estável). */
  private listOrderBy(q: ListTransactionsQuery): Prisma.TransactionOrderByWithRelationInput[] {
    const dir: Prisma.SortOrder = q.sortDir ?? 'desc';
    const primary: Prisma.TransactionOrderByWithRelationInput =
      q.sortBy === 'amount'
        ? { amount: dir }
        : q.sortBy === 'description'
          ? { description: dir }
          : q.sortBy === 'status'
            ? { status: dir }
            : q.sortBy === 'dueDate'
              ? { dueDate: dir }
              : q.sortBy === 'paidDate'
                ? { paidDate: dir }
                : q.sortBy === 'competenceDate'
                  ? { competenceDate: dir }
                  : q.sortBy === 'account'
                    ? { account: { name: dir } }
                    : q.sortBy === 'category'
                      ? { category: { name: dir } }
                      : { createdAt: dir };
    return [primary, { createdAt: dir }, { id: 'desc' }];
  }

  async list(scope: { userId?: string }, q: ListTransactionsQuery) {
    return withTransferLegs(() => this.listInner(scope, q));
  }

  private async listInner(scope: { userId?: string }, q: ListTransactionsQuery) {
    const where = this.listWhere(scope, q);
    const [rows, total, grouped] = await Promise.all([
      this.db.transaction.findMany({
        where,
        orderBy: this.listOrderBy(q),
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.db.transaction.count({ where }),
      // Totais do conjunto FILTRADO inteiro (não só a página) — rodapé da tela.
      // Agrupa por tipo × status para tirar num só query: somas por sentido
      // (receita/despesa) e por status (pago/pendente/agendado).
      this.db.transaction.groupBy({
        by: ['type', 'status'],
        // lançamentos marcados "fora dos totais" (ex.: pernas de transferência neutra) aparecem na lista mas não somam
        where: { AND: [where, { includeInTotals: true }] },
        _sum: { amount: true, paidAmount: true },
        _count: { _all: true },
      }),
    ]);

    let income = 0;
    let expense = 0;
    let incomeCount = 0;
    let expenseCount = 0;
    let paid = 0;
    let pending = 0;
    let scheduled = 0;
    for (const g of grouped) {
      const sum = nb(g._sum.amount);
      const paidPortion = nb(g._sum.paidAmount);
      const sign = INFLOW_TYPES.includes(g.type) ? 1 : -1;

      if (sign === 1) {
        income += sum;
        incomeCount += g._count._all;
      } else {
        expense += sum;
        expenseCount += g._count._all;
      }

      // resultado líquido por status (receita soma, despesa subtrai)
      if (g.status === 'PAID') {
        paid += sign * sum;
      } else if (g.status === 'PARTIAL') {
        paid += sign * paidPortion;
        pending += sign * (sum - paidPortion);
      } else if (g.status === 'SCHEDULED') {
        scheduled += sign * sum;
      } else if (g.status === 'PENDING') {
        pending += sign * sum;
      }
      // CANCELED não entra em nenhum bucket de status
    }

    return {
      data: rows.map((r) => this.present(r)),
      page: q.page,
      pageSize: q.pageSize,
      total,
      totals: {
        count: total,
        incomeCount,
        expenseCount,
        income,
        expense,
        net: income - expense,
        paid,
        pending,
        scheduled,
      },
    };
  }

  /** Exporta os lançamentos que casam com os filtros como CSV (pt-BR, ';'). */
  /** Linhas normalizadas da exportação (mesmos filtros da listagem). */
  private async exportRows(scope: { userId?: string }, q: Omit<ListTransactionsQuery, 'page' | 'pageSize'>) {
    const rows = await withTransferLegs(() =>
      this.db.transaction.findMany({
        where: this.listWhere(scope, q),
        orderBy: [{ competenceDate: 'desc' }, { createdAt: 'desc' }],
        take: 5000,
        include: {
          account: { select: { name: true } },
          category: { select: { name: true } },
          creditCard: { select: { name: true } },
        },
      }),
    );
    const STATUS: Record<string, string> = {
      PENDING: 'Pendente',
      SCHEDULED: 'Agendado',
      PARTIAL: 'Parcial',
      PAID: 'Pago',
      CANCELED: 'Cancelado',
    };
    return rows.map((r) => {
      const cents = INFLOW_TYPES.includes(r.type) ? nb(r.amount) : -nb(r.amount);
      return {
        data: dbDateToIso(r.competenceDate),
        tipo: r.type as string,
        descricao: r.description,
        cents,
        conta: r.account?.name ?? '',
        cartao: r.creditCard?.name ?? '',
        categoria: r.category?.name ?? '',
        parcela: r.installmentTotal ? `${r.installmentNumber}/${r.installmentTotal}` : '',
        status: STATUS[r.status] ?? r.status,
        pago_em: r.paidDate ? dbDateToIso(r.paidDate) : '',
      };
    });
  }

  async exportFile(
    scope: { userId?: string },
    q: Omit<ListTransactionsQuery, 'page' | 'pageSize'>,
    format: 'csv' | 'txt' | 'json' | 'xlsx',
  ): Promise<{ body: string | Buffer; contentType: string; filename: string }> {
    const rows = await this.exportRows(scope, q);
    const header = ['data', 'tipo', 'descricao', 'valor', 'conta', 'cartao', 'categoria', 'parcela', 'status', 'pago_em'];
    const brl = (cents: number) => (cents / 100).toFixed(2).replace('.', ',');
    const cells = (r: (typeof rows)[number]) => [
      r.data, r.tipo, r.descricao, brl(r.cents), r.conta, r.cartao, r.categoria, r.parcela, r.status, r.pago_em,
    ];

    if (format === 'json') {
      const body = JSON.stringify(
        rows.map(({ cents, ...r }) => ({
          data: r.data,
          tipo: r.tipo,
          descricao: r.descricao,
          valor: cents / 100,
          valorCentavos: cents,
          conta: r.conta || null,
          cartao: r.cartao || null,
          categoria: r.categoria || null,
          parcela: r.parcela || null,
          status: r.status,
          pagoEm: r.pago_em || null,
        })),
        null,
        2,
      );
      return { body, contentType: 'application/json; charset=utf-8', filename: 'lancamentos.json' };
    }

    if (format === 'txt') {
      // texto separado por TAB, uma linha por lançamento — cola direto em editor/planilha
      const clean = (v: string) => v.replace(/[\t\r\n]+/g, ' ');
      const body = [header, ...rows.map(cells)].map((l) => l.map(clean).join('\t')).join('\r\n') + '\r\n';
      return { body: `﻿${body}`, contentType: 'text/plain; charset=utf-8', filename: 'lancamentos.txt' };
    }

    if (format === 'xlsx') {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Lançamentos', { views: [{ state: 'frozen', ySplit: 1 }] });
      ws.columns = [
        { header: 'Data', key: 'data', width: 12 },
        { header: 'Tipo', key: 'tipo', width: 18 },
        { header: 'Descrição', key: 'descricao', width: 38 },
        { header: 'Valor', key: 'valor', width: 14, style: { numFmt: '#,##0.00;[Red]-#,##0.00' } },
        { header: 'Conta', key: 'conta', width: 20 },
        { header: 'Cartão', key: 'cartao', width: 20 },
        { header: 'Categoria', key: 'categoria', width: 22 },
        { header: 'Parcela', key: 'parcela', width: 9 },
        { header: 'Status', key: 'status', width: 12 },
        { header: 'Pago em', key: 'pago_em', width: 12 },
      ];
      ws.getRow(1).font = { bold: true };
      for (const r of rows) ws.addRow({ ...r, valor: r.cents / 100 });
      ws.autoFilter = { from: 'A1', to: 'J1' };
      const buf = Buffer.from(await wb.xlsx.writeBuffer());
      return {
        body: buf,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        filename: 'lancamentos.xlsx',
      };
    }

    const esc = (v: string) => (/[";\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const lines = rows.map((r) => cells(r).map((c) => esc(String(c))).join(';'));
    return {
      body: `﻿${header.join(';')}\r\n${lines.join('\r\n')}\r\n`,
      contentType: 'text/csv; charset=utf-8',
      filename: 'lancamentos.csv',
    };
  }

  async get(scope: { userId?: string }, id: string) {
    const row = await withTransferLegs(() =>
      this.db.transaction.findFirst({ where: { id, ...(scope.userId ? { userId: scope.userId } : {}) } }),
    );
    if (!row) throw Errors.notFound('Lançamento');
    return this.present(row);
  }

  // ---------------------------------------------------------------------------
  // UPDATE / STATUS / DELETE
  // ---------------------------------------------------------------------------
  async update(scope: { userId?: string }, id: string, body: UpdateTransactionBody) {
    const result = await this.updateCore(scope, id, body);
    if (body.seriesOccurrences !== undefined) {
      const cur = await this.db.transaction.findFirst({
        where: { id, ...(scope.userId ? { userId: scope.userId } : {}) },
        select: { recurrenceId: true },
      });
      if (cur?.recurrenceId) await this.applySeriesLimit(cur.recurrenceId, body.seriesOccurrences);
    }
    return result;
  }

  /**
   * Define quantas ocorrências a série FIXA tem no total: apaga as a mais
   * (menos as já pagas), lança as que faltam, ou (null) tira o limite.
   */
  private async applySeriesLimit(recurrenceId: string, limit: number | null) {
    const rec = await this.db.recurrence.findUnique({ where: { id: recurrenceId } });
    if (!rec || rec.mode !== 'FIXED') return;
    if (limit === null) {
      await this.db.recurrence.update({
        where: { id: rec.id },
        data: { occurrences: null, endDate: null },
      });
      return;
    }
    const items = await this.db.transaction.findMany({
      where: { recurrenceId: rec.id },
      orderBy: { competenceDate: 'asc' },
    });
    const freq = rec.frequency as RecurrenceFrequency;
    let lastDate: IsoDate;

    if (items.length > limit) {
      const extra = items.slice(limit).filter((t) => t.status !== 'PAID');
      const invoiceIds = [...new Set(extra.map((t) => t.invoiceId).filter(Boolean))] as string[];
      await this.db.transaction.deleteMany({ where: { id: { in: extra.map((t) => t.id) } } });
      for (const inv of invoiceIds) await recalcInvoiceTotal(this.db, inv);
      const kept = items.slice(0, limit);
      const paidBeyond = items.slice(limit).filter((t) => t.status === 'PAID');
      lastDate = dbDateToIso((paidBeyond.at(-1) ?? kept[kept.length - 1]!).competenceDate);
    } else {
      const last = items[items.length - 1];
      lastDate = last ? dbDateToIso(last.competenceDate) : dbDateToIso(rec.startDate);
      const created = [];
      for (let i = items.length; i < limit; i++) {
        lastDate = stepByFrequency(lastDate, freq);
        created.push(
          await this.db.transaction.create({
            data: {
              userId: rec.userId,
              type: rec.type,
              amount: rec.amount,
              description: rec.description,
              competenceDate: isoToDbDate(lastDate),
              dueDate: isoToDbDate(lastDate),
              paidDate: null,
              status: 'PENDING',
              accountId: rec.accountId,
              creditCardId: rec.creditCardId,
              categoryId: rec.categoryId,
              recurrenceId: rec.id,
              placeId: last?.placeId ?? null,
              projectId: last?.projectId ?? null,
              tags: last?.tags ?? [],
              notes: last?.notes ?? null,
              includeInTotals: last?.includeInTotals ?? true,
            },
          }),
        );
      }
      if (rec.creditCardId) await this.relinkCardRows(created);
    }

    await this.db.recurrence.update({
      where: { id: rec.id },
      data: {
        occurrences: limit,
        endDate: isoToDbDate(lastDate),
        materializedUntil: isoToDbDate(lastDate),
      },
    });
  }

  private async updateCore(scope: { userId?: string }, id: string, body: UpdateTransactionBody) {
    const current = await this.findForChange(scope, id);

    // ---- edição de série (forward / all) ----
    // Propaga só campos "de template": descrição, categoria, conta e — apenas
    // para séries FIXAS — o valor (em INSTALLMENT o valor por parcela vem de
    // distribute() e não pode ser sobrescrito em bloco). Status/pagamento/
    // observações/etiquetas continuam por ocorrência.
    if (body.scope !== 'one' && current.recurrenceId) {
      await this.assertPlace(current.userId, body.placeId || undefined);
      await this.assertProject(current.userId, body.projectId || undefined);
      await this.assertCategory(current.userId, body.categoryId || undefined);
      if (body.accountId) await this.assertAccount(current.userId, body.accountId);
      const rec = await this.db.recurrence.findUnique({ where: { id: current.recurrenceId } });
      const canAmount = rec?.mode === 'FIXED';
      await this.applySeriesStatus(current, body);

      // Recorrência FIXA + data mudou: remaneja a data de TODAS as ocorrências
      // em escopo (preservando o espaçamento semanal/mensal/anual a partir da
      // nova data desta), em vez de deixar as demais no lugar. Em INSTALLMENT
      // a data continua por ocorrência (o valor de cada parcela já vem de
      // distribute() com base no calendário original).
      if (rec?.mode === 'FIXED' && body.date && dbDateToIso(current.competenceDate) !== body.date) {
        return this.remapFixedSeriesDates(current, rec, body);
      }

      const seriesData = {
        description: body.description,
        categoryId: body.categoryId === '' ? null : body.categoryId,
        accountId: body.accountId,
        placeId: body.placeId === '' ? null : body.placeId,
        projectId: body.projectId === '' ? null : body.projectId,
        ...(canAmount && body.amount != null ? { amount: numToBig(body.amount) } : {}),
      };
      await this.db.transaction.updateMany({
        where: {
          recurrenceId: current.recurrenceId,
          status: { not: 'CANCELED' },
          ...(body.scope === 'forward' ? { competenceDate: { gte: current.competenceDate } } : {}),
        },
        data: seriesData,
      });
      if (rec) {
        await this.db.recurrence.update({
          where: { id: rec.id },
          data: {
            description: body.description ?? undefined,
            categoryId: body.categoryId === '' ? null : (body.categoryId ?? undefined),
            accountId: body.accountId ?? undefined,
            ...(canAmount && body.amount != null ? { amount: numToBig(body.amount) } : {}),
          },
        });
      }
      const fresh = await this.db.transaction.findUniqueOrThrow({ where: { id } });
      return this.present(fresh);
    }

    if (body.categoryId) await this.assertCategory(current.userId, body.categoryId);
    if (body.placeId) await this.assertPlace(current.userId, body.placeId);
    if (body.projectId) await this.assertProject(current.userId, body.projectId);
    // a conta informada precisa ser do mesmo dono do lançamento (qualquer tipo)
    if (body.accountId && current.type !== 'TRANSFER') await this.assertAccount(current.userId, body.accountId);

    // Transferência: "de"/"para" não podem ficar iguais depois da edição.
    if (current.type === 'TRANSFER') {
      if (body.accountId) await this.assertAccount(current.userId, body.accountId);
      if (body.transferToAccountId) await this.assertAccount(current.userId, body.transferToAccountId);
      const nextFrom = body.accountId ?? current.accountId;
      const nextTo = body.transferToAccountId ?? current.transferToAccountId;
      if (nextFrom && nextTo && nextFrom === nextTo) {
        throw Errors.badRequest('Conta de origem e destino devem ser diferentes');
      }
    }

    // Mudar a data de uma parcela (cartão ou avulsa): o front pergunta antes
    // se é só esta ou se remaneja o grupo todo (`body.applyToInstallments`).
    if (body.date && current.installmentGroupId && dbDateToIso(current.competenceDate) !== body.date) {
      if (body.applyToInstallments) {
        return current.type === 'CARD_EXPENSE'
          ? this.remapCardInstallmentDates(current, body)
          : this.remapAvulsoInstallmentDates(current, body);
      }
      if (current.type === 'CARD_EXPENSE') {
        return this.moveSingleCardInstallment(current, body);
      }
      // avulsa + "só esta parcela": segue pro update normal (1 linha) abaixo.
    }
    // Compra de cartão sem parcelamento (ex.: série fixa) mudando de data:
    // religa à fatura certa da nova data.
    if (body.date && current.type === 'CARD_EXPENSE' && dbDateToIso(current.competenceDate) !== body.date) {
      return this.moveSingleCardInstallment(current, body);
    }

    const row = await this.db.transaction.update({
      where: { id },
      data: {
        description: body.description,
        amount: body.amount != null ? numToBig(body.amount) : undefined,
        competenceDate: body.date ? isoToDbDate(body.date) : undefined,
        // `dueDate` explícito manda; senão acompanha a competência quando ela muda.
        dueDate: body.dueDate
          ? isoToDbDate(body.dueDate)
          : body.date
            ? isoToDbDate(body.date)
            : undefined,
        categoryId: body.categoryId === '' ? null : body.categoryId,
        accountId: body.accountId,
        transferToAccountId: body.transferToAccountId,
        status: body.status,
        paidDate:
          body.paidDate === null ? null : body.paidDate ? isoToDbDate(body.paidDate) : undefined,
        paidAmount: body.paidAmount != null ? numToBig(body.paidAmount) : undefined,
        notes: body.notes,
        tags: body.tags,
        placeId: body.placeId === '' ? null : body.placeId,
        projectId: body.projectId === '' ? null : body.projectId,
        // editar = conferir: sai da fila "Para revisar"
        needsReview: false,
        includeInTotals: body.includeInTotals,
        transferFlow: body.transferFlow,
        payeeName: body.payeeName === '' ? null : body.payeeName,
        paymentMethod: body.paymentMethod,
        boletoLine: body.boletoLine === '' ? null : body.boletoLine,
        pixCopyPaste: body.pixCopyPaste === '' ? null : body.pixCopyPaste,
      },
    });
    if (row.invoiceId) await recalcInvoiceTotal(this.db, row.invoiceId);
    await this.syncTransferLegs(row);
    return this.present(row);
  }

  /**
   * Status numa edição de série: a ocorrência editada recebe exatamente o
   * status/pagamento escolhido; as demais do alcance só acompanham a troca
   * entre PENDENTE e AGENDADO (e só as que ainda estão em aberto) — marcar
   * "pago"/"cancelado" continua sendo por ocorrência, nunca em bloco.
   */
  private async applySeriesStatus(
    current: { id: string; status: string; recurrenceId: string | null; competenceDate: Date },
    body: UpdateTransactionBody,
  ) {
    if (body.status === undefined || body.status === current.status) return;
    await this.db.transaction.update({
      where: { id: current.id },
      data: {
        status: body.status,
        paidDate: body.paidDate === null ? null : body.paidDate ? isoToDbDate(body.paidDate) : undefined,
        paidAmount: body.paidAmount != null ? numToBig(body.paidAmount) : undefined,
      },
    });
    if ((body.status === 'PENDING' || body.status === 'SCHEDULED') && current.recurrenceId) {
      await this.db.transaction.updateMany({
        where: {
          recurrenceId: current.recurrenceId,
          id: { not: current.id },
          status: { in: ['PENDING', 'SCHEDULED'] },
          ...(body.scope === 'forward' ? { competenceDate: { gte: current.competenceDate } } : {}),
        },
        data: { status: body.status },
      });
    }
  }

  /** Campos "de conteúdo" que uma edição pode trazer junto com a mudança de data. */
  private otherFieldsFrom(body: UpdateTransactionBody) {
    return {
      description: body.description,
      amount: body.amount != null ? numToBig(body.amount) : undefined,
      categoryId: body.categoryId === '' ? null : body.categoryId,
      placeId: body.placeId === '' ? null : body.placeId,
      projectId: body.projectId === '' ? null : body.projectId,
      notes: body.notes,
      tags: body.tags,
    };
  }

  /**
   * Move só ESTA parcela do cartão para a fatura certa da nova data — as
   * demais parcelas do grupo continuam onde estavam.
   */
  private async moveSingleCardInstallment(
    current: InstallmentRow & { invoiceId: string | null },
    body: UpdateTransactionBody,
  ) {
    const card = await this.db.creditCard.findFirst({
      where: { id: current.creditCardId ?? '', userId: current.userId },
    });
    if (!card) throw Errors.badRequest('Cartão inválido');
    const cycle = { closingDay: card.closingDay, dueDay: card.dueDay };
    const placement = invoicesForInstallments(body.date!, 1, cycle)[0]!;
    const invoice = await ensureInvoice(this.db, {
      userId: current.userId,
      creditCardId: card.id,
      referenceMonth: placement.referenceMonth,
      cycle,
    });

    const row = await this.db.transaction.update({
      where: { id: current.id },
      data: {
        competenceDate: isoToDbDate(body.date!),
        dueDate: invoice.dueDate,
        invoiceId: invoice.id,
        ...this.otherFieldsFrom(body),
      },
    });
    if (current.invoiceId && current.invoiceId !== invoice.id) {
      await recalcInvoiceTotal(this.db, current.invoiceId);
    }
    await recalcInvoiceTotal(this.db, invoice.id);
    return this.present(row);
  }

  /**
   * Recalcula a fatura/vencimento de cada parcela de uma compra parcelada no
   * cartão a partir da nova data. `body.date` é a nova competência da parcela
   * editada; as demais deslizam pela mesma âncora.
   */
  private async remapCardInstallmentDates(current: InstallmentRow, body: UpdateTransactionBody) {
    const card = await this.db.creditCard.findFirst({
      where: { id: current.creditCardId ?? '', userId: current.userId },
    });
    if (!card) throw Errors.badRequest('Cartão inválido');
    const cycle = { closingDay: card.closingDay, dueDay: card.dueDay };

    const items = await this.db.transaction.findMany({
      where: { userId: current.userId, installmentGroupId: current.installmentGroupId! },
      orderBy: { installmentNumber: 'asc' },
    });
    if (items.length === 0) throw Errors.notFound('Parcelas');

    // Âncora = data da 1ª parcela, derivada da nova data da parcela editada.
    const editedIdx = Math.max(0, (current.installmentNumber ?? 1) - 1);
    const anchor = addMonths(body.date!, -editedIdx);
    const placements = invoicesForInstallments(anchor, items.length, cycle);

    const touchedInvoices = new Set<string>(
      items.map((it) => it.invoiceId).filter((v): v is string => !!v),
    );

    const rows = await this.db.$transaction(async (tx) => {
      const out = [];
      for (let i = 0; i < items.length; i++) {
        const it = items[i]!;
        const placement = placements[i]!;
        const invoice = await ensureInvoice(tx, {
          userId: current.userId,
          creditCardId: card.id,
          referenceMonth: placement.referenceMonth,
          cycle,
        });
        touchedInvoices.add(invoice.id);
        out.push(
          await tx.transaction.update({
            where: { id: it.id },
            data: {
              competenceDate: isoToDbDate(addMonths(anchor, i)), // competência = data da compra (parcela i)
              dueDate: invoice.dueDate,
              invoiceId: invoice.id,
              // as outras informações editadas (descrição, valor, categoria…)
              // valem só para a parcela que o usuário estava mesmo editando.
              ...(it.id === current.id ? this.otherFieldsFrom(body) : {}),
            },
          }),
        );
      }
      return out;
    });

    for (const invId of touchedInvoices) await recalcInvoiceTotal(this.db, invId);
    const mine = rows.find((r) => r.id === current.id) ?? rows[0]!;
    return this.present(mine);
  }

  /**
   * Mesma ideia de `remapCardInstallmentDates`, mas para um parcelamento
   * avulso (não-cartão): as parcelas não têm fatura, então só desliza a
   * competência/vencimento de cada uma preservando o espaçamento mensal a
   * partir da nova data da parcela editada. Parcelas já PAGAS não se mexem.
   */
  private async remapAvulsoInstallmentDates(current: InstallmentRow, body: UpdateTransactionBody) {
    const items = await this.db.transaction.findMany({
      where: { userId: current.userId, installmentGroupId: current.installmentGroupId! },
      orderBy: { installmentNumber: 'asc' },
    });
    if (items.length === 0) throw Errors.notFound('Parcelas');

    const editedIdx = Math.max(0, (current.installmentNumber ?? 1) - 1);
    const anchor = addMonths(body.date!, -editedIdx);

    const rows = await this.db.$transaction(async (tx) => {
      const out = [];
      for (let i = 0; i < items.length; i++) {
        const it = items[i]!;
        if (it.status === 'PAID' && it.id !== current.id) {
          out.push(it);
          continue;
        }
        const newDate = isoToDbDate(addMonths(anchor, i));
        out.push(
          await tx.transaction.update({
            where: { id: it.id },
            data: {
              competenceDate: newDate,
              dueDate: newDate,
              ...(it.id === current.id ? this.otherFieldsFrom(body) : {}),
            },
          }),
        );
      }
      return out;
    });

    const mine = rows.find((r) => r.id === current.id) ?? rows[0]!;
    return this.present(mine);
  }

  /**
   * Edição em lote ("esta e as próximas" / "toda a série") de uma recorrência
   * FIXA em que a DATA também mudou: em vez de deixar as demais ocorrências
   * paradas, remaneja a data de todas as ocorrências em escopo preservando o
   * espaçamento da frequência (semanal/mensal/anual) a partir da nova data da
   * ocorrência editada. Ocorrências já PAGAS não têm a data mexida (histórico
   * não se reescreve) — só recebem os demais campos, como no fluxo normal.
   * Ao final, realinha `Recurrence.startDate`/`materializedUntil`/`endDate`
   * com as datas reais que sobraram, pra o job de materialização continuar
   * do lugar certo.
   */
  private async remapFixedSeriesDates(
    current: { id: string; userId: string; recurrenceId: string | null; competenceDate: Date },
    rec: { id: string; frequency: RecurrenceFrequency; interval: number; endDate: Date | null },
    body: UpdateTransactionBody,
  ) {
    const allItems = await this.db.transaction.findMany({
      where: { userId: current.userId, recurrenceId: rec.id, status: { not: 'CANCELED' } },
      orderBy: { competenceDate: 'asc' },
    });
    const editedIdx = allItems.findIndex((it) => it.id === current.id);
    if (editedIdx === -1) throw Errors.notFound('Ocorrência');

    const inScope = body.scope === 'all' ? allItems : allItems.slice(editedIdx);

    const seriesData = {
      description: body.description,
      categoryId: body.categoryId === '' ? null : body.categoryId,
      accountId: body.accountId,
      placeId: body.placeId === '' ? null : body.placeId,
      projectId: body.projectId === '' ? null : body.projectId,
      ...(body.amount != null ? { amount: numToBig(body.amount) } : {}),
    };

    const rows = await this.db.$transaction(async (tx) => {
      const out = [];
      for (const it of inScope) {
        const isEdited = it.id === current.id;
        const offset = allItems.indexOf(it) - editedIdx;
        const skipDate = it.status === 'PAID' && !isEdited;
        const newDate = isoToDbDate(stepByFrequencyN(body.date!, offset, rec.frequency, rec.interval));
        out.push(
          await tx.transaction.update({
            where: { id: it.id },
            data: {
              ...seriesData,
              ...(skipDate
                ? {}
                : {
                    competenceDate: newDate,
                    dueDate: isEdited && body.dueDate ? isoToDbDate(body.dueDate) : newDate,
                  }),
            },
          }),
        );
      }
      return out;
    });

    // série de cartão: cada ocorrência volta pra fatura certa da nova data
    await this.relinkCardRows(rows.filter((r) => r.type === 'CARD_EXPENSE'));

    // realinha a recorrência com as datas reais que restaram (min/max)
    const agg = await this.db.transaction.aggregate({
      where: { recurrenceId: rec.id, status: { not: 'CANCELED' } },
      _min: { competenceDate: true },
      _max: { competenceDate: true },
    });
    if (agg._min.competenceDate && agg._max.competenceDate) {
      await this.db.recurrence.update({
        where: { id: rec.id },
        data: {
          startDate: agg._min.competenceDate,
          materializedUntil: agg._max.competenceDate,
          dayOfMonth:
            rec.frequency === 'MONTHLY' ? Number(dbDateToIso(agg._min.competenceDate).slice(8, 10)) : null,
          ...(rec.endDate ? { endDate: agg._max.competenceDate } : {}),
        },
      });
    }

    const mine = rows.find((r) => r.id === current.id) ?? rows[0]!;
    return this.present(mine);
  }

  /** Pula/cancela uma ocorrência (ex.: "esse mês não teve"). */
  async skip(scope: { userId?: string }, id: string) {
    const current = await this.findForChange(scope, id);
    if (current.status === 'PAID') throw Errors.badRequest('Lançamento já foi pago.');
    const row = await this.db.transaction.update({ where: { id }, data: { status: 'CANCELED' } });
    if (row.invoiceId) await recalcInvoiceTotal(this.db, row.invoiceId);
    await this.syncTransferLegs(row);
    return this.present(row);
  }

  /** Liquida vários lançamentos na mesma data (quita por completo). */
  async bulkPay(scope: { userId?: string }, ids: string[], paidDate: string) {
    const rows = await this.db.transaction.findMany({
      where: {
        id: { in: ids },
        ...(scope.userId ? { userId: scope.userId } : {}),
        status: { in: ['PENDING', 'SCHEDULED', 'PARTIAL'] },
      },
      select: { id: true, invoiceId: true },
    });
    if (rows.length === 0) return { paid: 0 };
    const paidIds = rows.map((r) => r.id);
    await this.db.transaction.updateMany({
      where: { id: { in: paidIds } },
      data: { status: 'PAID', paidDate: isoToDbDate(paidDate) },
    });
    // quita: paidAmount passa a valer o total (não dá pra referenciar coluna no updateMany)
    await this.db.$executeRaw`UPDATE "transactions" SET "paidAmount" = "amount" WHERE "id" IN (${Prisma.join(paidIds)})`;
    const invoiceIds = [...new Set(rows.map((r) => r.invoiceId).filter((v): v is string => !!v))];
    for (const invId of invoiceIds) await recalcInvoiceTotal(this.db, invId);
    const transfers = await this.db.transaction.findMany({
      where: { id: { in: paidIds }, type: 'TRANSFER' },
      select: { type: true, userId: true, transferGroupId: true },
    });
    for (const t of transfers) await this.syncTransferLegs(t);
    return { paid: rows.length };
  }

  /**
   * Liquida um lançamento. Sem `body.amount` (ou com valor >= saldo devedor)
   * quita de vez (status PAID). Com valor menor, registra pagamento PARCIAL:
   * soma em `paidAmount` e mantém o status PARTIAL até quitar.
   */
  async markPaid(scope: { userId?: string }, id: string, body: MarkPaidBody) {
    const current = await this.findForChange(scope, id);
    if (current.status === 'PAID') throw Errors.badRequest('Lançamento já está quitado.');

    const total = nb(current.amount);
    const already = nb(current.paidAmount);
    const owed = Math.max(total - already, 0);
    const pay = body.amount != null ? body.amount : owed;
    if (pay <= 0) throw Errors.badRequest('Informe um valor de pagamento maior que zero.');

    const newPaid = Math.min(already + pay, total);
    const quitado = body.amount == null || newPaid >= total;

    const row = await this.db.transaction.update({
      where: { id },
      data: {
        status: quitado ? 'PAID' : 'PARTIAL',
        paidAmount: numToBig(quitado ? total : newPaid),
        paidDate: isoToDbDate(body.paidDate),
        accountId: body.accountId ?? current.accountId,
      },
    });
    if (row.invoiceId) await recalcInvoiceTotal(this.db, row.invoiceId);
    await this.syncTransferLegs(row);
    return this.present(row);
  }

  async markUnpaid(scope: { userId?: string }, id: string) {
    const current = await this.findForChange(scope, id);
    const today = todaySP();
    // Recorrência FIXA volta sempre para PENDENTE (nunca AGENDADO).
    let fixed = false;
    if (current.recurrenceId) {
      const rec = await this.db.recurrence.findUnique({
        where: { id: current.recurrenceId },
        select: { mode: true },
      });
      fixed = rec?.mode === 'FIXED';
    }
    const row = await this.db.transaction.update({
      where: { id },
      data: {
        status:
          !fixed && dbDateToIso(current.dueDate) > today ? 'SCHEDULED' : 'PENDING',
        paidDate: null,
        paidAmount: numToBig(0),
      },
    });
    if (row.invoiceId) await recalcInvoiceTotal(this.db, row.invoiceId);
    await this.syncTransferLegs(row);
    return this.present(row);
  }

  async remove(
    ownerScope: { userId?: string },
    id: string,
    scope: 'one' | 'group' = 'one',
  ) {
    const current = await this.findForChange(ownerScope, id);
    const ownerId = current.userId;

    if (scope === 'group' && current.installmentGroupId) {
      const affected = await this.db.transaction.findMany({
        where: { userId: ownerId, installmentGroupId: current.installmentGroupId },
        select: { id: true, invoiceId: true },
      });
      await this.db.transaction.deleteMany({
        where: { userId: ownerId, installmentGroupId: current.installmentGroupId },
      });
      const invoiceIds = [...new Set(affected.map((a) => a.invoiceId).filter(Boolean))] as string[];
      for (const inv of invoiceIds) await recalcInvoiceTotal(this.db, inv);
      return { deleted: affected.length };
    }

    // scope 'group' numa recorrência FIXA/parcelada avulsa: apaga a série toda
    // (todas as ocorrências) e a própria regra de recorrência.
    if (scope === 'group' && current.recurrenceId) {
      const affected = await this.db.transaction.findMany({
        where: { userId: ownerId, recurrenceId: current.recurrenceId },
        select: { id: true, invoiceId: true },
      });
      await this.db.transaction.deleteMany({
        where: { userId: ownerId, recurrenceId: current.recurrenceId },
      });
      await this.db.recurrence
        .delete({ where: { id: current.recurrenceId } })
        .catch(() => undefined);
      const invoiceIds = [...new Set(affected.map((a) => a.invoiceId).filter(Boolean))] as string[];
      for (const inv of invoiceIds) await recalcInvoiceTotal(this.db, inv);
      return { deleted: affected.length };
    }

    // Se for pagamento de fatura, acha a fatura ANTES de excluir: o FK de
    // Invoice.paidTransactionId é `onDelete: SetNull`, então assim que a
    // transação for excluída o banco já zera essa referência sozinho — uma
    // busca por `paidTransactionId: id` DEPOIS do delete nunca acharia nada.
    const relatedInvoice =
      current.type === 'INVOICE_PAYMENT'
        ? await this.db.invoice.findFirst({ where: { paidTransactionId: id } })
        : null;

    if (current.type === 'TRANSFER' && current.transferGroupId) {
      // apaga junto as 2 pernas (despesa/receita) geradas por esta transferência
      await this.db.transaction.deleteMany({ where: legsOf(ownerId, current.transferGroupId) });
    }
    await this.db.transaction.delete({ where: { id } });
    if (current.invoiceId) await recalcInvoiceTotal(this.db, current.invoiceId);

    // Excluir o pagamento de uma fatura desfaz o pagamento: ela volta a ficar
    // em aberto (o frontend avisa/confirma isso antes de chamar o delete).
    if (relatedInvoice) {
      await this.db.invoice.update({
        where: { id: relatedInvoice.id },
        data: { status: 'OPEN', paidTransactionId: null },
      });
      await recalcInvoiceTotal(this.db, relatedInvoice.id);
    }

    return { deleted: 1 };
  }

  // ---------------------------------------------------------------------------
  private async assertAccount(userId: string, accountId: string) {
    const ok = await this.db.account.findFirst({ where: { id: accountId, userId }, select: { id: true } });
    if (!ok) throw Errors.badRequest('Conta inválida');
  }
  /** Categoria agora é opcional — só valida quando informada. */
  private async assertCategory(userId: string, categoryId?: string | null) {
    if (!categoryId) return;
    const ok = await this.db.category.findFirst({ where: { id: categoryId, userId }, select: { id: true } });
    if (!ok) throw Errors.badRequest('Categoria inválida');
  }
  private async assertProject(userId: string, projectId?: string | null) {
    if (!projectId) return;
    const ok = await this.db.project.findFirst({ where: { id: projectId, userId }, select: { id: true } });
    if (!ok) throw Errors.badRequest('Projeto inválido');
  }
  private async assertPlace(userId: string, placeId?: string | null) {
    if (!placeId) return;
    const ok = await this.db.place.findFirst({ where: { id: placeId, userId }, select: { id: true } });
    if (!ok) throw Errors.badRequest('Local de compra inválido');
  }

  private present(r: any) {
    return {
      id: r.id,
      type: r.type,
      status: r.status,
      amount: nb(r.amount),
      paidAmount: nb(r.paidAmount ?? 0),
      description: r.description,
      notes: r.notes ?? null,
      tags: r.tags ?? [],
      placeId: r.placeId ?? null,
      projectId: r.projectId ?? null,
      needsReview: r.needsReview ?? false,
      competenceDate: dbDateToIso(r.competenceDate),
      dueDate: dbDateToIso(r.dueDate),
      paidDate: r.paidDate ? dbDateToIso(r.paidDate) : null,
      accountId: r.accountId,
      creditCardId: r.creditCardId,
      invoiceId: r.invoiceId,
      categoryId: r.categoryId,
      recurrenceId: r.recurrenceId,
      installmentGroupId: r.installmentGroupId,
      installmentNumber: r.installmentNumber,
      installmentTotal: r.installmentTotal,
      loanId: r.loanId,
      transferGroupId: r.transferGroupId,
      transferToAccountId: r.transferToAccountId,
      transferFlow: r.transferFlow ?? null,
      includeInTotals: r.includeInTotals ?? true,
      payeeName: r.payeeName ?? null,
      paymentMethod: r.paymentMethod ?? null,
      boletoLine: r.boletoLine ?? null,
      pixCopyPaste: r.pixCopyPaste ?? null,
      remindTelegram: r.remindTelegram ?? false,
      remindDaysBefore: r.remindDaysBefore ?? 1,
      createdAt: r.createdAt.toISOString(),
    };
  }
}

function statusFor(paid: boolean, date: string, today: string): 'PAID' | 'SCHEDULED' | 'PENDING' {
  if (paid) return 'PAID';
  return date > today ? 'SCHEDULED' : 'PENDING';
}

/** Avança `d` um período de `frequency` (mesma regra do job `recurrences:materialize`). */
function stepByFrequency(d: IsoDate, frequency: RecurrenceFrequency): IsoDate {
  if (frequency === 'WEEKLY') return addDays(d, 7);
  if (frequency === 'YEARLY') return addMonths(d, 12);
  return addMonths(d, 1);
}

/** Avança (ou volta, se `n` for negativo) `d` em `n` períodos de `frequency`. */
function stepByFrequencyN(
  d: IsoDate,
  n: number,
  frequency: RecurrenceFrequency,
  interval = 1,
): IsoDate {
  if (n === 0) return d;
  const unit = frequency === 'WEEKLY' ? 7 * interval : frequency === 'YEARLY' ? 12 * interval : interval;
  return frequency === 'WEEKLY' ? addDays(d, unit * n) : addMonths(d, unit * n);
}
