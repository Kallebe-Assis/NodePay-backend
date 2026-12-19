/**
 * Pernas de uma transferência.
 *
 * Uma transferência continua sendo UM registro `type = TRANSFER` (é ele que move o saldo e que o
 * usuário edita). Além dele, o sistema cria 2 lançamentos "sombra" — uma DESPESA na conta de origem
 * e uma RECEITA na conta de destino — com o mesmo `transferGroupId`. Eles existem só para aparecer
 * na tela de Lançamentos e no extrato da conta; quem edita/exclui/paga é a transferência.
 *
 * Para que as sombras NÃO entrem por engano em saldo, relatórios, orçamento, metas, alertas etc., todo
 * acesso de LEITURA à tabela `transactions` as esconde por padrão (extensão do Prisma abaixo). Só a
 * listagem/exportação de Lançamentos liga a visibilidade com [withTransferLegs].
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Prisma, PrismaClient } from '@prisma/client';

/** Tipos que uma perna pode ter (a perna de origem é EXPENSE, a de destino é INCOME). */
export const LEG_TYPES = ['EXPENSE', 'INCOME'] as const;

/** Filtro Prisma que casa com as pernas. */
export const IS_LEG: Prisma.TransactionWhereInput = {
  transferGroupId: { not: null },
  type: { in: [...LEG_TYPES] },
};

const NOT_LEG: Prisma.TransactionWhereInput = { NOT: IS_LEG };

/** Pernas de UMA transferência (cuidado: não espalhe `IS_LEG` junto com `transferGroupId` — as chaves se sobrepõem). */
export function legsOf(userId: string, transferGroupId: string): Prisma.TransactionWhereInput {
  return { userId, transferGroupId, type: { in: [...LEG_TYPES] } };
}

const visibility = new AsyncLocalStorage<{ show: boolean }>();

/** Executa `fn` com as pernas visíveis nas leituras (listagem, exportação, checagem de edição). */
export function withTransferLegs<T>(fn: () => PromiseLike<T>): Promise<T> {
  // O `await` tem que acontecer DENTRO do contexto: consultas do Prisma são "preguiçosas" e só rodam
  // quando alguém espera por elas — se devolvêssemos a promessa crua, ela executaria fora daqui.
  return visibility.run({ show: true }, async () => await fn());
}

export function isTransferLeg(row: { transferGroupId?: string | null; type: string }): boolean {
  return !!row.transferGroupId && (row.type === 'EXPENSE' || row.type === 'INCOME');
}

const HIDDEN_OPS = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'findUnique',
  'findUniqueOrThrow',
  'count',
  'aggregate',
  'groupBy',
]);

/** Extensão que esconde as pernas de toda leitura de `transaction`, salvo dentro de [withTransferLegs]. */
export function hideTransferLegs(client: PrismaClient): PrismaClient {
  const extended = client.$extends({
    name: 'hide-transfer-legs',
    query: {
      transaction: {
        async $allOperations({ operation, args, query }) {
          if (!HIDDEN_OPS.has(operation) || visibility.getStore()?.show) return query(args);
          const a = args as { where?: Prisma.TransactionWhereInput };
          a.where = a.where ? { AND: [a.where, NOT_LEG] } : NOT_LEG;
          return query(a);
        },
      },
    },
  });
  // O cliente estendido é usado como `PrismaClient` no resto do código.
  return extended as unknown as PrismaClient;
}

/** Dados mínimos da transferência (registro TRANSFER) que importam para gerar as pernas. */
export interface TransferParent {
  userId: string;
  amount: bigint;
  paidAmount?: bigint | null;
  description: string;
  notes?: string | null;
  competenceDate: Date;
  dueDate: Date;
  paidDate: Date | null;
  status: string;
  accountId: string | null;
  transferToAccountId: string | null;
  transferGroupId: string | null;
  categoryId: string | null;
  transferFlow: 'INCOME' | 'EXPENSE' | null;
  includeInTotals: boolean;
}

/**
 * Cria os dados das 2 pernas. Transferência neutra (sem `transferFlow`): as duas ficam FORA dos totais
 * ("considerar nos totais" desmarcado). Se a transferência conta como despesa (ou receita), só a perna
 * correspondente entra nos totais.
 */
export function buildTransferLegs(p: TransferParent): Prisma.TransactionCreateManyInput[] {
  const base = {
    userId: p.userId,
    amount: p.amount,
    paidAmount: p.paidAmount ?? 0n,
    description: p.description,
    notes: p.notes ?? null,
    competenceDate: p.competenceDate,
    dueDate: p.dueDate,
    paidDate: p.paidDate,
    status: p.status as Prisma.TransactionCreateManyInput['status'],
    categoryId: p.categoryId,
    transferGroupId: p.transferGroupId,
  };
  return [
    {
      ...base,
      type: 'EXPENSE',
      accountId: p.accountId,
      includeInTotals: p.includeInTotals && p.transferFlow === 'EXPENSE',
    },
    {
      ...base,
      type: 'INCOME',
      accountId: p.transferToAccountId,
      includeInTotals: p.includeInTotals && p.transferFlow === 'INCOME',
    },
  ];
}
