import { z } from 'zod';
import { isoDateSchema } from './common.js';

/**
 * Modo casa/família: uma "casa" reúne pessoas (cada uma com seu login) que
 * escolhem quais das PRÓPRIAS contas compartilhar. Todos os membros veem as
 * contas compartilhadas e os lançamentos delas; ninguém edita o que é do outro.
 */
export const createHouseholdBodySchema = z.object({
  name: z.string().trim().min(1, 'Dê um nome para a casa').max(60),
});
export const inviteMemberBodySchema = z.object({
  email: z.string().trim().email('E-mail inválido').max(250),
});
export const shareAccountBodySchema = z.object({
  accountId: z.string().min(1),
  shared: z.boolean(),
});

export const householdMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  status: z.enum(['PENDING', 'ACTIVE']),
  isOwner: z.boolean(),
});

export const householdSchema = z.object({
  id: z.string(),
  name: z.string(),
  isOwner: z.boolean(),
  /** meu vínculo: ACTIVE = participo; PENDING = convite aguardando resposta */
  myStatus: z.enum(['PENDING', 'ACTIVE']),
  invitedBy: z.string().nullable(),
  members: z.array(householdMemberSchema),
  /** minhas contas que estão compartilhadas com esta casa */
  mySharedAccountIds: z.array(z.string()),
});
export type Household = z.infer<typeof householdSchema>;

export const householdSummaryQuerySchema = z.object({
  month: z
    .string()
    .regex(/^\d{4}-\d{2}$/)
    .optional(),
});

export const householdSummarySchema = z.object({
  month: z.string(),
  accounts: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      bankId: z.string().nullable(),
      color: z.string().nullable(),
      ownerId: z.string(),
      ownerName: z.string(),
      currentBalance: z.number().int(),
      projectedBalance: z.number().int(),
    }),
  ),
  totalBalance: z.number().int(),
  projectedBalance: z.number().int(),
  /** receitas/despesas pagas no mês nas contas da casa (transferências fora) */
  income: z.number().int(),
  expense: z.number().int(),
  pendingExpense: z.number().int(),
  byMember: z.array(
    z.object({ userId: z.string(), name: z.string(), income: z.number().int(), expense: z.number().int() }),
  ),
  byCategory: z.array(z.object({ name: z.string(), color: z.string().nullable(), total: z.number().int() })),
  transactions: z.array(
    z.object({
      id: z.string(),
      date: isoDateSchema,
      description: z.string(),
      amount: z.number().int(),
      direction: z.enum(['in', 'out']),
      status: z.string(),
      isTransfer: z.boolean(),
      ownerName: z.string(),
      accountName: z.string(),
      categoryName: z.string().nullable(),
    }),
  ),
});
export type HouseholdSummary = z.infer<typeof householdSummarySchema>;
