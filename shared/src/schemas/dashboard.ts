import { z } from 'zod';
import { isoDateSchema } from './common.js';

export const dashboardQuerySchema = z.object({
  month: z
    .string()
    .regex(/^\d{4}-\d{2}$/, 'Formato esperado: YYYY-MM')
    .optional(),
  /** admin: ver o dashboard de um usuário específico */
  userId: z.string().optional(),
});
export type DashboardQuery = z.infer<typeof dashboardQuerySchema>;

export const categoryBreakdownRowSchema = z.object({
  categoryId: z.string().nullable(),
  categoryName: z.string(),
  color: z.string().nullable(),
  /** categoria-pai quando a linha é uma subcategoria (para agrupar por categoria) */
  parentId: z.string().nullable(),
  parentName: z.string().nullable(),
  total: z.number().int(),
  share: z.number(), // 0..1
});

export const cashflowPointSchema = z.object({
  date: isoDateSchema,
  income: z.number().int(),
  expense: z.number().int(),
  net: z.number().int(),
  projectedBalance: z.number().int(),
});

export const creditSummarySchema = z.object({
  limitTotal: z.number().int(),
  openInvoicesTotal: z.number().int(),
  available: z.number().int(),
  usageRatio: z.number(), // 0..1
  nextDueDate: z.string().nullable(),
  nextDueAmount: z.number().int(),
});

/** Variação vs. mês anterior (mesmos critérios de PAGO no mês). */
export const monthDeltaSchema = z.object({
  income: z.number().int(),
  expense: z.number().int(),
  /** fração de variação (atual-anterior)/|anterior|; null quando anterior = 0 */
  incomePct: z.number().nullable(),
  expensePct: z.number().nullable(),
});

/** Indicadores de saúde financeira do mês (só apresentação, sem query extra). */
export const financialHealthSchema = z.object({
  /** poupança do mês / receita do mês (0..1, pode ser negativo) */
  savingsRate: z.number(),
  /** % da renda comprometida com fixos + parcelas + empréstimos */
  commitmentRatio: z.number(),
  /** meses de reserva = saldo atual / gasto médio mensal; null se gasto = 0 */
  runwayMonths: z.number().nullable(),
  /**
   * "idade do dinheiro": em média, há quantos dias o dinheiro gasto entrou na
   * conta (FIFO, últimas 10 saídas). null quando ainda não há histórico.
   */
  ageOfMoneyDays: z.number().int().nullable(),
});

export const NET_WORTH_GRANULARITIES = ['week', 'month', 'year'] as const;
export type NetWorthGranularity = (typeof NET_WORTH_GRANULARITIES)[number];

export const netWorthPointSchema = z.object({
  month: z.string(), // YYYY-MM do fim do período
  /** último dia do período (YYYY-MM-DD): domingo na semana, fim do mês ou 31/12 no ano */
  date: z.string(),
  total: z.number().int(), // saldo consolidado ao fim do período
});
export const netWorthResponseSchema = z.object({
  granularity: z.enum(NET_WORTH_GRANULARITIES),
  points: z.array(netWorthPointSchema),
});
export type NetWorthResponse = z.infer<typeof netWorthResponseSchema>;

export const netWorthQuerySchema = z.object({
  /** semana / mês / ano (padrão: mês) */
  granularity: z.enum(NET_WORTH_GRANULARITIES).default('month'),
  /** quantos períodos mostrar; sem valor: 12 semanas, 12 meses ou 5 anos */
  count: z.coerce.number().int().min(2).max(104).optional(),
  /** legado: quantidade de meses (vale só para granularity=month e sem `count`) */
  months: z.coerce.number().int().min(2).max(36).default(12),
  userId: z.string().optional(),
});

export const dashboardSummarySchema = z.object({
  month: z.string(),
  /** somam apenas lançamentos LIQUIDADOS (status = PAID) no mês */
  totalIncome: z.number().int(),
  totalExpense: z.number().int(),
  net: z.number().int(),
  prevMonth: monthDeltaSchema,
  health: financialHealthSchema,
  /** pendentes/agendados do mês (não entram no total nem no net) */
  pendingIncome: z.number().int(),
  pendingExpense: z.number().int(),
  /** compras no cartão do mês — à parte de `totalExpense` (evita duplicar com o pagamento da fatura) */
  cardExpense: z.number().int(),
  currentBalance: z.number().int(),
  projectedEndOfMonthBalance: z.number().int(),
  upcomingBills: z.number().int(),
  openInvoicesTotal: z.number().int(),
  loanOutstanding: z.number().int(),
  /** % da renda do mês já comprometida com fixos + parcelas + empréstimos. */
  incomeCommitmentRatio: z.number(),
  categoryBreakdown: z.array(categoryBreakdownRowSchema),
  incomeCategoryBreakdown: z.array(categoryBreakdownRowSchema),
  credit: creditSummarySchema,
  cashflow: z.array(cashflowPointSchema),
});
export type DashboardSummary = z.infer<typeof dashboardSummarySchema>;

/* ---- Projeção mensal (simulador "e se…") ---- */
export const forecastQuerySchema = z.object({
  months: z.coerce.number().int().min(3).max(24).default(12),
  userId: z.string().optional(),
});
export type ForecastQuery = z.infer<typeof forecastQuerySchema>;

export const forecastPointSchema = z.object({
  month: z.string(), // AAAA-MM
  income: z.number().int(),
  expense: z.number().int(),
  balance: z.number().int(),
});
export const forecastResponseSchema = z.object({
  /** saldo atual (contas que somam no dashboard) */
  start: z.number().int(),
  points: z.array(forecastPointSchema),
});
export type ForecastResponse = z.infer<typeof forecastResponseSchema>;
