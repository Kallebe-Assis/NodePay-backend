import { z } from 'zod';
import { IMPORT_MAX_ROWS, importIssueSchema, importPreviewBodySchema } from './transaction.js';

/**
 * Importação em massa de compras de FATURA DE CARTÃO por planilha XLSX.
 * Espelha a tela "Cartão" do novo lançamento: cartão, data da compra, valor
 * (total da compra OU de cada parcela), número de parcelas, a partir de qual
 * parcela lançar, recorrência e fatura esperada. Limite de linhas = IMPORT_MAX_ROWS.
 */

/** Colunas do modelo (nesta ordem). Obrigatórias: cartao, data_compra, descricao, valor. */
export const CARD_IMPORT_COLUMNS = [
  'cartao',
  'data_compra',
  'descricao',
  'valor',
  'valor_tipo',
  'parcelas',
  'parcela_atual',
  'fatura',
  'categoria',
  'local',
  'recorrencia',
  'ocorrencias',
  'etiquetas',
  'observacoes',
] as const;

/** Uma parcela que será lançada, já com a fatura onde cai. */
export const cardImportPlanItemSchema = z.object({
  number: z.number().int(),
  total: z.number().int(),
  amount: z.number().int(), // centavos
  /** data de competência da parcela (compra + N-1 meses) */
  competenceDate: z.string(),
  /** mês de referência da fatura onde a parcela cai (AAAA-MM) */
  invoiceMonth: z.string(),
  /** fechamento dessa fatura */
  closingDate: z.string(),
  /** vencimento dessa fatura */
  dueDate: z.string(),
});
export type CardImportPlanItem = z.infer<typeof cardImportPlanItemSchema>;

export const cardImportRowSchema = z.object({
  /** número da linha na planilha (a 1ª linha de dados é a 2) */
  line: z.number().int(),
  ok: z.boolean(),
  /** resumo dos problemas em uma frase (vazio quando `ok`) */
  error: z.string().nullable(),
  /** problemas que impedem a importação */
  issues: z.array(importIssueSchema),
  /** avisos que NÃO impedem (possível duplicidade, fatura já paga…) */
  warnings: z.array(importIssueSchema),
  cardName: z.string(),
  purchaseDate: z.string(),
  description: z.string(),
  /** quantidade de parcelas (1 = à vista) */
  installments: z.number().int(),
  /** a partir de qual parcela será lançado (as anteriores já vieram em faturas passadas) */
  currentInstallment: z.number().int(),
  /** como o `valor` da planilha deve ser lido */
  amountMode: z.enum(['total', 'each']),
  /** valor exatamente como digitado (centavos) */
  inputAmount: z.number().int(),
  /** valor total da compra (centavos); numa compra recorrente, o valor de cada ocorrência */
  totalAmount: z.number().int(),
  /** mês da fatura que o usuário disse esperar (AAAA-MM) */
  expectedInvoice: z.string().nullable(),
  categoryName: z.string().nullable(),
  placeName: z.string().nullable(),
  recurrence: z.enum(['none', 'MONTHLY', 'WEEKLY']),
  occurrences: z.number().int().nullable(),
  tags: z.array(z.string()),
  notes: z.string().nullable(),
  /** parcelas que serão lançadas (vazio quando a linha é inválida demais para calcular) */
  plan: z.array(cardImportPlanItemSchema),
});
export type CardImportRow = z.infer<typeof cardImportRowSchema>;

/** Quanto cada fatura vai receber com esta importação — para conferir com a fatura real. */
export const cardImportInvoiceSummarySchema = z.object({
  cardName: z.string(),
  referenceMonth: z.string(), // AAAA-MM
  dueDate: z.string(),
  closingDate: z.string(),
  /** soma do que a importação coloca nesta fatura (centavos) */
  amount: z.number().int(),
  /** quantas parcelas/lançamentos */
  count: z.number().int(),
  /** a fatura já existe? com qual situação e total */
  existingStatus: z.enum(['OPEN', 'CLOSED', 'PAID']).nullable(),
  existingTotal: z.number().int().nullable(),
});
export type CardImportInvoiceSummary = z.infer<typeof cardImportInvoiceSummarySchema>;

export const cardImportPreviewResponseSchema = z.object({
  rows: z.array(cardImportRowSchema),
  total: z.number().int(),
  valid: z.number().int(),
  invalid: z.number().int(),
  /** linhas válidas que têm ao menos um aviso */
  warned: z.number().int(),
  invoices: z.array(cardImportInvoiceSummarySchema),
});
export type CardImportPreviewResponse = z.infer<typeof cardImportPreviewResponseSchema>;

/**
 * Corpo de `POST /transactions/import/card/commit`: a planilha e, opcionalmente,
 * as linhas (número da linha no Excel) que o usuário marcou para importar.
 * Sem `lines` importa a planilha inteira (e exige que toda ela esteja válida).
 */
export const cardImportCommitBodySchema = importPreviewBodySchema.extend({
  lines: z.array(z.number().int().min(2)).min(1).max(IMPORT_MAX_ROWS).optional(),
});
export type CardImportCommitBody = z.infer<typeof cardImportCommitBodySchema>;

export const cardImportCommitResponseSchema = z.object({
  /** compras (linhas da planilha) importadas */
  purchases: z.number().int(),
  /** lançamentos criados (uma compra parcelada gera vários) */
  created: z.number().int(),
});
export type CardImportCommitResponse = z.infer<typeof cardImportCommitResponseSchema>;
