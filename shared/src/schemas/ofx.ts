import { z } from 'zod';
import { isoDateSchema } from './common.js';

/**
 * Importação de extrato bancário / fatura de cartão em OFX, com conciliação:
 * cada linha do arquivo vira "criar" (lançamento novo, vai para "Para revisar"),
 * "conciliar" (dá baixa num lançamento pendente que já existia) ou
 * "já lançado" (o arquivo traz algo que você já registrou — é ignorado).
 */
export const OFX_MAX_BYTES = 3_000_000;

export const ofxTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('account'), accountId: z.string().min(1) }),
  z.object({ kind: z.literal('card'), creditCardId: z.string().min(1) }),
]);
export type OfxTarget = z.infer<typeof ofxTargetSchema>;

export const ofxPreviewBodySchema = z.object({
  /** conteúdo do arquivo .ofx em base64 */
  file: z.string().min(1).max(Math.ceil((OFX_MAX_BYTES * 4) / 3) + 8),
  target: ofxTargetSchema,
});
export type OfxPreviewBody = z.infer<typeof ofxPreviewBodySchema>;

export const OFX_ACTIONS = ['create', 'reconcile', 'duplicate'] as const;
export type OfxAction = (typeof OFX_ACTIONS)[number];

export const ofxMatchSchema = z.object({
  id: z.string(),
  description: z.string(),
  date: isoDateSchema,
  amount: z.number().int(),
  status: z.string(),
});

export const ofxLineSchema = z.object({
  idx: z.number().int(),
  fitId: z.string().nullable(),
  date: isoDateSchema,
  /** centavos, com sinal: negativo = saída, positivo = entrada */
  amount: z.number().int(),
  description: z.string(),
  /** sugestão do sistema */
  action: z.enum(OFX_ACTIONS),
  /** lançamento existente casado (conciliar) ou repetido (já lançado) */
  match: ofxMatchSchema.nullable(),
  /** categoria sugerida pelas regras de auto-categorização */
  categoryId: z.string().nullable(),
  /** linhas que não dá para importar (ex.: pagamento da própria fatura) — motivo */
  note: z.string().nullable(),
});
export type OfxLine = z.infer<typeof ofxLineSchema>;

export const ofxPreviewResponseSchema = z.object({
  fileKind: z.enum(['bank', 'card']),
  /** banco/conta informados no arquivo (só para conferência) */
  bankId: z.string().nullable(),
  acctId: z.string().nullable(),
  from: isoDateSchema.nullable(),
  to: isoDateSchema.nullable(),
  lines: z.array(ofxLineSchema),
  counts: z.object({
    create: z.number().int(),
    reconcile: z.number().int(),
    duplicate: z.number().int(),
  }),
});
export type OfxPreviewResponse = z.infer<typeof ofxPreviewResponseSchema>;

export const ofxCommitBodySchema = ofxPreviewBodySchema.extend({
  /** o que fazer com cada linha (pelo `idx` da prévia); linhas ausentes são ignoradas */
  decisions: z
    .array(
      z.object({
        idx: z.number().int().nonnegative(),
        action: z.enum(['create', 'reconcile', 'skip']),
        /** obrigatório em "reconcile" */
        matchId: z.string().optional(),
        categoryId: z.string().optional(),
      }),
    )
    .max(2000),
});
export type OfxCommitBody = z.infer<typeof ofxCommitBodySchema>;

export const ofxCommitResponseSchema = z.object({
  created: z.number().int(),
  reconciled: z.number().int(),
  skipped: z.number().int(),
});
export type OfxCommitResponse = z.infer<typeof ofxCommitResponseSchema>;

/* ---- fila "Para revisar" ---- */
export const reviewBodySchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string(),
        /** string vazia = sem categoria; ausente = mantém */
        categoryId: z.string().optional(),
        projectId: z.string().optional(),
      }),
    )
    .min(1)
    .max(500),
});
export type ReviewBody = z.infer<typeof reviewBodySchema>;
export const reviewResponseSchema = z.object({ reviewed: z.number().int() });
export const reviewCountResponseSchema = z.object({ count: z.number().int() });
