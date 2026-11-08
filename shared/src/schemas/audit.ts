import { z } from 'zod';

/**
 * Tela de verificação: um "job" roda no servidor (segundos ou minutos, conforme
 * o volume de dados), reporta o progresso e devolve o que encontrou.
 */
export const AUDIT_CHECKS = [
  { key: 'duplicates', label: 'Possíveis lançamentos duplicados' },
  { key: 'negative', label: 'Valores negativos ou zerados' },
  { key: 'categoryNames', label: 'Categorias e subcategorias com o mesmo nome' },
  { key: 'categoryKind', label: 'Lançamentos numa categoria do tipo errado' },
  { key: 'paidNoDate', label: 'Lançamentos pagos sem data de pagamento' },
] as const;
export type AuditCheckKey = (typeof AUDIT_CHECKS)[number]['key'];

export const auditTxSchema = z.object({
  id: z.string(),
  description: z.string(),
  /** centavos (pode vir negativo — é justamente o que a verificação procura) */
  amount: z.number().int(),
  type: z.string(),
  status: z.string(),
  /** competência, YYYY-MM-DD */
  date: z.string(),
  /** conta ou cartão */
  where: z.string().nullable(),
  category: z.string().nullable(),
});
export type AuditTx = z.infer<typeof auditTxSchema>;

export const auditDuplicateGroupSchema = z.object({
  /** alta: mesma data e descrição · media: mesma data, descrição diferente · baixa: datas próximas, mesma descrição */
  confidence: z.enum(['alta', 'media', 'baixa']),
  transactions: z.array(auditTxSchema),
});

export const auditCategoryRefSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(['INCOME', 'EXPENSE']),
  parentId: z.string().nullable(),
  parentName: z.string().nullable(),
  transactionCount: z.number().int(),
});

export const auditCategoryGroupSchema = z.object({
  /** same_parent: mesmo nome sob o mesmo pai · other_parent: mesmo nome sob pais diferentes · as_category: subcategoria com nome de categoria */
  type: z.enum(['same_parent', 'other_parent', 'as_category']),
  name: z.string(),
  categories: z.array(auditCategoryRefSchema),
});

export const auditJobSchema = z.object({
  id: z.string(),
  status: z.enum(['running', 'done', 'failed']),
  /** 0..100 */
  progress: z.number(),
  step: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
  /** quantos lançamentos / categorias foram examinados */
  scanned: z.object({ transactions: z.number().int(), categories: z.number().int() }),
  checks: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      status: z.enum(['pending', 'running', 'done']),
      found: z.number().int(),
    }),
  ),
  results: z
    .object({
      duplicates: z.array(auditDuplicateGroupSchema),
      duplicatesTruncated: z.boolean(),
      negative: z.array(auditTxSchema),
      categoryNames: z.array(auditCategoryGroupSchema),
      categoryKind: z.array(auditTxSchema),
      paidNoDate: z.array(auditTxSchema),
    })
    .nullable(),
});
export type AuditJob = z.infer<typeof auditJobSchema>;
