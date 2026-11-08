import type { Prisma, PrismaClient } from '@prisma/client';
import { formatBRL, type PayInvoiceBody, type PrepayInvoiceBody } from '@nodepay/shared';
import { Errors } from '../../lib/errors.js';
import { nb, numToBig } from '../../lib/money.js';
import { dbDateToIso, isoToDbDate } from '../../lib/date.js';
import { prepaidByInvoice, recalcInvoiceTotal, verifiedInvoiceTotals } from './invoice.helpers.js';

type Db = PrismaClient | Prisma.TransactionClient;

export class InvoicesService {
  constructor(private readonly db: PrismaClient) {}

  async list(
    scope: { userId?: string },
    filter: { creditCardId?: string; status?: string },
  ) {
    const rows = await this.db.invoice.findMany({
      where: {
        ...(scope.userId ? { userId: scope.userId } : {}),
        ...(filter.creditCardId ? { creditCardId: filter.creditCardId } : {}),
        ...(filter.status ? { status: filter.status as any } : {}),
      },
      orderBy: [{ referenceMonth: 'desc' }],
    });
    // Confere o total de cada uma contra a soma real dos lançamentos (e
    // corrige sozinho se algum ficou desatualizado) antes de responder.
    const [real, prepaid] = await Promise.all([
      verifiedInvoiceTotals(this.db, rows.map((r) => r.id)),
      prepaidByInvoice(this.db, rows),
    ]);
    return rows.map((r) => this.present(r, real.get(r.id), prepaid.get(r.id) ?? 0));
  }

  async get(scope: { userId?: string }, id: string) {
    const inv = await this.db.invoice.findFirst({
      where: { id, ...(scope.userId ? { userId: scope.userId } : {}) },
      include: {
        items: { orderBy: [{ competenceDate: 'asc' }, { createdAt: 'asc' }] },
      },
    });
    if (!inv) throw Errors.notFound('Fatura');
    const [real, prepaid] = await Promise.all([
      verifiedInvoiceTotals(this.db, [inv.id]),
      prepaidByInvoice(this.db, [inv]),
    ]);
    return {
      ...this.present(inv, real.get(inv.id), prepaid.get(inv.id) ?? 0),
      items: inv.items.map((t) => ({
        id: t.id,
        description: t.description,
        amount: nb(t.amount),
        competenceDate: dbDateToIso(t.competenceDate),
        categoryId: t.categoryId,
        installmentNumber: t.installmentNumber,
        installmentTotal: t.installmentTotal,
      })),
    };
  }

  /** Fecha a fatura (normalmente feito por job na data de fechamento). */
  async close(scope: { userId?: string }, id: string) {
    const inv = await this.db.invoice.findFirst({
      where: { id, ...(scope.userId ? { userId: scope.userId } : {}) },
    });
    if (!inv) throw Errors.notFound('Fatura');
    if (inv.status !== 'OPEN') throw Errors.badRequest('Fatura não está aberta');
    await recalcInvoiceTotal(this.db, id);
    const updated = await this.db.invoice.update({ where: { id }, data: { status: 'CLOSED' } });
    return this.presentFresh(this.db, updated);
  }

  /**
   * Reabre uma fatura FECHADA ou PAGA — volta para OPEN. Reabrir uma fatura
   * PAGA desfaz o pagamento final (apaga o lançamento INVOICE_PAYMENT gerado);
   * os pagamentos parciais (antecipações) continuam valendo. O frontend
   * confirma isso com o usuário antes de chamar esta rota.
   */
  async reopen(scope: { userId?: string }, id: string) {
    const inv = await this.db.invoice.findFirst({
      where: { id, ...(scope.userId ? { userId: scope.userId } : {}) },
    });
    if (!inv) throw Errors.notFound('Fatura');
    if (inv.status === 'OPEN') throw Errors.badRequest('Fatura já está aberta.');

    return this.db.$transaction(async (tx) => {
      if (inv.status === 'PAID') {
        if (inv.paidTransactionId) {
          await tx.transaction.delete({ where: { id: inv.paidTransactionId } }).catch(() => undefined);
        }
        // Desfaz o pagamento: as compras dessa fatura que tinham virado PAID
        // (junto com a fatura) voltam a ficar pendentes.
        await tx.transaction.updateMany({
          where: { invoiceId: id, status: 'PAID' },
          data: { status: 'PENDING', paidDate: null, paidAmount: numToBig(0) },
        });
      }
      await tx.invoice.update({ where: { id }, data: { status: 'OPEN', paidTransactionId: null } });
      await recalcInvoiceTotal(tx, id);
      const fresh = await tx.invoice.findUniqueOrThrow({ where: { id } });
      return this.presentFresh(tx, fresh);
    });
  }

  /**
   * Antecipa PARTE da fatura: gera um lançamento INVOICE_PAYMENT (despesa
   * liquidada) na conta escolhida, mas a fatura continua em aberto com o que
   * falta. O vínculo com a fatura é o cartão + a data de fechamento (a mesma
   * regra do pagamento final), então apagar o lançamento desfaz a antecipação.
   */
  async prepay(scope: { userId?: string }, id: string, body: PrepayInvoiceBody) {
    return this.db.$transaction(async (tx) => {
      const { inv, remaining } = await this.loadForPayment(tx, scope, id, body.accountId);
      if (remaining <= 0) {
        throw Errors.badRequest('Esta fatura já está totalmente antecipada. Use "Pagar fatura" para quitá-la.');
      }
      if (body.amount >= remaining) {
        throw Errors.badRequest(
          `Falta pagar ${formatBRL(remaining)}. Para pagar tudo use "Pagar fatura"; a antecipação precisa ser menor que isso.`,
        );
      }
      await this.recordPayment(tx, inv, body, body.amount, 'Antecipação de fatura');
      return this.presentFresh(tx, await tx.invoice.findUniqueOrThrow({ where: { id } }));
    });
  }

  /**
   * Paga a fatura. Sem `amount` quita o que FALTA (total menos o já antecipado)
   * e marca a fatura como paga; com `amount` menor que o que falta registra um
   * pagamento parcial (a fatura segue em aberto); maior que o que falta é erro.
   */
  async pay(scope: { userId?: string }, id: string, body: PayInvoiceBody) {
    return this.db.$transaction(async (tx) => {
      const { inv, remaining, prepaid } = await this.loadForPayment(tx, scope, id, body.accountId);

      if (body.amount != null && body.amount > remaining) {
        throw Errors.badRequest(
          remaining > 0
            ? `O valor é maior que o que falta pagar (${formatBRL(remaining)}).`
            : 'Esta fatura já está totalmente antecipada. Deixe o valor em branco para quitá-la.',
        );
      }
      if (body.amount != null && body.amount < remaining) {
        await this.recordPayment(tx, inv, body, body.amount, 'Antecipação de fatura');
        return this.presentFresh(tx, await tx.invoice.findUniqueOrThrow({ where: { id } }));
      }

      const amount = body.amount ?? remaining;
      if (amount <= 0 && prepaid <= 0) throw Errors.badRequest('Fatura sem valor a pagar');

      // totalmente antecipada: só marca como paga, sem novo lançamento
      const paymentId = amount > 0 ? (await this.recordPayment(tx, inv, body, amount, 'Pagamento fatura')).id : null;

      const updated = await tx.invoice.update({
        where: { id },
        data: { status: 'PAID', paidTransactionId: paymentId },
      });

      // Pagar a fatura quita cada compra dela — sem isso, as parcelas
      // continuavam "Pendente" pra sempre mesmo com a fatura já paga.
      const items = await tx.transaction.findMany({
        where: { invoiceId: id, status: { not: 'CANCELED' } },
        select: { id: true, amount: true },
      });
      await Promise.all(
        items.map((it) =>
          tx.transaction.update({
            where: { id: it.id },
            data: { status: 'PAID', paidDate: isoToDbDate(body.paidDate), paidAmount: it.amount },
          }),
        ),
      );

      return this.presentFresh(tx, updated);
    });
  }

  /** Confere fatura e conta, atualiza o total e calcula quanto falta pagar. */
  private async loadForPayment(tx: Db, scope: { userId?: string }, id: string, accountId: string) {
    const inv = await tx.invoice.findFirst({
      where: { id, ...(scope.userId ? { userId: scope.userId } : {}) },
    });
    if (!inv) throw Errors.notFound('Fatura');
    if (inv.status === 'PAID') throw Errors.badRequest('Fatura já paga');

    const account = await tx.account.findFirst({ where: { id: accountId, userId: inv.userId }, select: { id: true } });
    if (!account) throw Errors.badRequest('Conta inválida');

    await recalcInvoiceTotal(tx, id);
    const fresh = await tx.invoice.findUniqueOrThrow({ where: { id } });
    const prepaid = (await prepaidByInvoice(tx, [fresh])).get(id) ?? 0;
    return { inv: fresh, prepaid, remaining: Math.max(nb(fresh.total) - prepaid, 0) };
  }

  /** Cria o lançamento INVOICE_PAYMENT (despesa já liquidada) ligado à fatura pelo cartão + fechamento. */
  private async recordPayment(
    tx: Db,
    inv: { userId: string; creditCardId: string; closingDate: Date; dueDate: Date },
    body: { accountId: string; paidDate: string; includeInTotals?: boolean },
    amount: number,
    description: string,
  ) {
    return tx.transaction.create({
      data: {
        userId: inv.userId,
        type: 'INVOICE_PAYMENT',
        amount: numToBig(amount),
        paidAmount: numToBig(amount),
        description,
        competenceDate: inv.closingDate,
        dueDate: inv.dueDate,
        paidDate: isoToDbDate(body.paidDate),
        status: 'PAID',
        accountId: body.accountId,
        creditCardId: inv.creditCardId,
        includeInTotals: body.includeInTotals ?? true,
      },
    });
  }

  /** Apresenta uma fatura recém-lida, buscando o que já foi antecipado nela. */
  private async presentFresh(db: Db, inv: any) {
    const prepaid = (await prepaidByInvoice(db, [inv])).get(inv.id) ?? 0;
    return this.present(inv, undefined, prepaid);
  }

  private present(i: any, verifiedTotal: number | undefined, prepaid: number) {
    const total = verifiedTotal ?? nb(i.total);
    return {
      id: i.id,
      creditCardId: i.creditCardId,
      referenceMonth: dbDateToIso(i.referenceMonth),
      periodStart: dbDateToIso(i.periodStart),
      periodEnd: dbDateToIso(i.periodEnd),
      closingDate: dbDateToIso(i.closingDate),
      dueDate: dbDateToIso(i.dueDate),
      status: i.status,
      total,
      /** soma das antecipações (pagamentos parciais) já feitas nesta fatura */
      prepaid,
      /** quanto ainda falta pagar (0 numa fatura paga) */
      remaining: i.status === 'PAID' ? 0 : Math.max(total - prepaid, 0),
      paidTransactionId: i.paidTransactionId,
    };
  }
}
