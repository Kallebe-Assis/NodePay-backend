import { z } from 'zod';

/* ========================================================================
 * DRE gerencial — receitas, despesas e resultado por categoria, mês a mês.
 *  - competence: pela data do lançamento (compras no cartão contam na data da
 *    compra; pagamento de fatura NÃO entra, para não contar 2x)
 *  - cash: pelo que efetivamente entrou/saiu da conta (data de pagamento;
 *    compras no cartão entram quando a fatura é paga)
 * ====================================================================== */
export const DRE_BASES = ['competence', 'cash'] as const;
export type DreBasis = (typeof DRE_BASES)[number];

export const dreQuerySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}$/, 'Formato esperado: YYYY-MM'),
  to: z.string().regex(/^\d{4}-\d{2}$/, 'Formato esperado: YYYY-MM'),
  basis: z.enum(DRE_BASES).default('competence'),
  /** id do projeto, "none" = sem projeto, vazio = todos */
  projectId: z.string().optional(),
  userId: z.string().optional(),
});
export type DreQuery = z.infer<typeof dreQuerySchema>;

export interface DreRow {
  /** id da categoria; null = "Sem categoria"; "__invoices" = pagamento de faturas (caixa) */
  id: string | null;
  name: string;
  color: string | null;
  values: number[];
  total: number;
  children: DreRow[];
}
export const dreRowSchema: z.ZodType<DreRow> = z.lazy(() =>
  z.object({
    id: z.string().nullable(),
    name: z.string(),
    color: z.string().nullable(),
    values: z.array(z.number().int()),
    total: z.number().int(),
    children: z.array(dreRowSchema),
  }),
);

export const dreSectionSchema = z.object({
  rows: z.array(dreRowSchema),
  totals: z.array(z.number().int()),
  total: z.number().int(),
});
export type DreSection = z.infer<typeof dreSectionSchema>;

export const dreResponseSchema = z.object({
  basis: z.enum(DRE_BASES),
  months: z.array(z.string()),
  income: dreSectionSchema,
  expense: dreSectionSchema,
  /** receitas − despesas por mês */
  result: z.array(z.number().int()),
  resultTotal: z.number().int(),
  /** resultado ÷ receitas (null quando não houve receita) */
  margin: z.array(z.number().nullable()),
  marginTotal: z.number().nullable(),
  /** resultado por projeto no período (só quando não filtrado por projeto) */
  byProject: z.array(
    z.object({
      projectId: z.string().nullable(),
      name: z.string(),
      color: z.string().nullable(),
      income: z.number().int(),
      expense: z.number().int(),
      result: z.number().int(),
    }),
  ),
});
export type DreResponse = z.infer<typeof dreResponseSchema>;

/* ========================================================================
 * Retrospectiva do mês ou do ano.
 * ====================================================================== */
export const reviewQuerySchema = z.object({
  /** "AAAA-MM" (mês) ou "AAAA" (ano) */
  period: z.string().regex(/^\d{4}(-\d{2})?$/, 'Use AAAA-MM ou AAAA'),
  userId: z.string().optional(),
});
export type ReviewQuery = z.infer<typeof reviewQuerySchema>;

export const retrospectiveSchema = z.object({
  period: z.string(),
  kind: z.enum(['month', 'year']),
  /** período anterior usado na comparação (mês ou ano anterior) */
  previousPeriod: z.string(),
  income: z.number().int(),
  expense: z.number().int(),
  net: z.number().int(),
  /** (receitas − despesas) ÷ receitas; null sem receita */
  savingsRate: z.number().nullable(),
  previous: z.object({ income: z.number().int(), expense: z.number().int(), net: z.number().int() }),
  transactionCount: z.number().int(),
  topExpenses: z.array(
    z.object({ description: z.string(), amount: z.number().int(), date: z.string(), category: z.string().nullable() }),
  ),
  topCategories: z.array(z.object({ name: z.string(), color: z.string().nullable(), total: z.number().int(), share: z.number() })),
  /** categoria de despesa que mais cresceu vs o período anterior */
  biggestIncrease: z
    .object({ name: z.string(), current: z.number().int(), previous: z.number().int(), delta: z.number().int() })
    .nullable(),
  /** categoria de despesa que mais caiu vs o período anterior */
  biggestDecrease: z
    .object({ name: z.string(), current: z.number().int(), previous: z.number().int(), delta: z.number().int() })
    .nullable(),
  /** recorrências fixas (assinaturas, contas) criadas no período */
  newRecurrences: z.array(z.object({ description: z.string(), amount: z.number().int(), direction: z.string() })),
  /** dia com mais gasto */
  busiestDay: z.object({ date: z.string(), total: z.number().int() }).nullable(),
  /** no ano: resultado de cada mês */
  monthly: z.array(z.object({ month: z.string(), income: z.number().int(), expense: z.number().int() })),
  projects: z.array(z.object({ name: z.string(), income: z.number().int(), expense: z.number().int() })),
});
export type Retrospective = z.infer<typeof retrospectiveSchema>;
