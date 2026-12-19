import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  bulkPayBodySchema,
  bulkPayResponseSchema,
  cardImportCommitBodySchema,
  cardImportCommitResponseSchema,
  cardImportPreviewResponseSchema,
  createTransactionBodySchema,
  importCommitResponseSchema,
  importPreviewBodySchema,
  importPreviewResponseSchema,
  listTransactionsQuerySchema,
  exportTransactionsQuerySchema,
  markPaidBodySchema,
  ofxCommitBodySchema,
  ofxCommitResponseSchema,
  ofxPreviewBodySchema,
  ofxPreviewResponseSchema,
  reviewBodySchema,
  reviewCountResponseSchema,
  reviewResponseSchema,
  transactionListTotalsSchema,
  transactionSchema,
  updateTransactionBodySchema,
} from '@nodepay/shared';
import { TransactionsService } from './transactions.service.js';
import { buildImportTemplate, commitImport, previewImport } from './import.service.js';
import { buildCardImportTemplate, commitCardImport, previewCardImport } from './card-import.service.js';
import { commitOfx, markReviewed, previewOfx, reviewCount } from './ofx.service.js';
import { ownerFilter, targetOwnerId } from '../../lib/scope.js';

const createResultSchema = z.object({
  created: z.number().int(),
  recurrenceId: z.string().optional(),
  installmentGroupId: z.string().optional(),
  transactions: z.array(transactionSchema),
});

/** Rotas de **lançamentos**: criar (conta/cartão/transferência), listar, editar,
 *  marcar pago/não pago e excluir. */
export async function transactionRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  app.addHook('preHandler', app.authenticate);
  const svc = () => new TransactionsService(app.db());

  app.get(
    '/',
    {
      schema: {
        tags: ['transactions'],
        querystring: listTransactionsQuerySchema,
        response: {
          200: z.object({
            data: z.array(transactionSchema),
            page: z.number().int(),
            pageSize: z.number().int(),
            total: z.number().int(),
            totals: transactionListTotalsSchema,
          }),
        },
      },
    },
    (req) => svc().list(ownerFilter(req, req.query.userId), req.query),
  );

  app.get(
    '/:id',
    { schema: { tags: ['transactions'], params: z.object({ id: z.string() }), response: { 200: transactionSchema } } },
    (req) => svc().get(ownerFilter(req), req.params.id),
  );

  app.post(
    '/',
    {
      schema: {
        tags: ['transactions'],
        querystring: z.object({ userId: z.string().optional() }),
        body: createTransactionBodySchema,
        response: { 201: createResultSchema },
      },
    },
    async (req, reply) =>
      reply.code(201).send(await svc().create(targetOwnerId(req, req.query.userId), req.body)),
  );

  app.patch(
    '/:id',
    {
      schema: {
        tags: ['transactions'],
        params: z.object({ id: z.string() }),
        body: updateTransactionBodySchema,
        response: { 200: transactionSchema },
      },
    },
    (req) => svc().update(ownerFilter(req), req.params.id, req.body),
  );

  app.post(
    '/:id/pay',
    {
      schema: {
        tags: ['transactions'],
        params: z.object({ id: z.string() }),
        body: markPaidBodySchema,
        response: { 200: transactionSchema },
      },
    },
    (req) => svc().markPaid(ownerFilter(req), req.params.id, req.body),
  );

  app.post(
    '/:id/unpay',
    { schema: { tags: ['transactions'], params: z.object({ id: z.string() }), response: { 200: transactionSchema } } },
    (req) => svc().markUnpaid(ownerFilter(req), req.params.id),
  );

  app.post(
    '/:id/skip',
    { schema: { tags: ['transactions'], params: z.object({ id: z.string() }), response: { 200: transactionSchema } } },
    (req) => svc().skip(ownerFilter(req), req.params.id),
  );

  app.post(
    '/bulk-pay',
    { schema: { tags: ['transactions'], body: bulkPayBodySchema, response: { 200: bulkPayResponseSchema } } },
    (req) => svc().bulkPay(ownerFilter(req), req.body.ids, req.body.paidDate),
  );

  // Exporta os lançamentos que casam com os MESMOS filtros da listagem (CSV, TXT, JSON ou XLSX).
  app.get(
    '/export',
    { schema: { tags: ['transactions'], querystring: exportTransactionsQuerySchema } },
    async (req, reply) => {
      const { format, ...filters } = req.query;
      const file = await svc().exportFile(ownerFilter(req, req.query.userId), filters, format);
      reply
        .header('Content-Type', file.contentType)
        .header('Content-Disposition', `attachment; filename="${file.filename}"`)
        .send(file.body);
    },
  );

  app.delete(
    '/:id',
    {
      schema: {
        tags: ['transactions'],
        params: z.object({ id: z.string() }),
        querystring: z.object({ scope: z.enum(['one', 'group']).default('one') }),
      },
    },
    (req) => svc().remove(ownerFilter(req), req.params.id, req.query.scope),
  );

  // ---- Importação em massa por planilha XLSX (limite 250) ----
  // O modelo já sai com as contas/categorias/fornecedores do usuário como menus suspensos.
  app.get('/import/template', { schema: { tags: ['transactions'] } }, async (req, reply) => {
    const xlsx = await buildImportTemplate(app.db(), targetOwnerId(req));
    reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', 'attachment; filename="modelo-lancamentos.xlsx"')
      .send(xlsx);
  });

  app.post(
    '/import/preview',
    {
      schema: {
        tags: ['transactions'],
        body: importPreviewBodySchema,
        response: { 200: importPreviewResponseSchema },
      },
    },
    (req) => previewImport(app.db(), targetOwnerId(req), req.body.xlsx),
  );

  app.post(
    '/import/commit',
    {
      schema: {
        tags: ['transactions'],
        body: importPreviewBodySchema,
        response: { 200: importCommitResponseSchema },
      },
    },
    (req) => commitImport(app.db(), targetOwnerId(req), req.body.xlsx),
  );

  // ---- Importação em massa de FATURA DE CARTÃO por planilha XLSX ----
  app.get('/import/card/template', { schema: { tags: ['transactions'] } }, async (req, reply) => {
    const xlsx = await buildCardImportTemplate(app.db(), targetOwnerId(req));
    reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', 'attachment; filename="modelo-fatura-cartao.xlsx"')
      .send(xlsx);
  });

  app.post(
    '/import/card/preview',
    {
      schema: {
        tags: ['transactions'],
        body: importPreviewBodySchema,
        response: { 200: cardImportPreviewResponseSchema },
      },
    },
    (req) => previewCardImport(app.db(), targetOwnerId(req), req.body.xlsx),
  );

  app.post(
    '/import/card/commit',
    {
      schema: {
        tags: ['transactions'],
        body: cardImportCommitBodySchema,
        response: { 200: cardImportCommitResponseSchema },
      },
    },
    (req) => commitCardImport(app.db(), targetOwnerId(req), req.body.xlsx, { lines: req.body.lines }),
  );

  // ---- Importação de OFX (extrato da conta ou fatura do cartão) com conciliação ----
  // arquivos OFX podem passar de 1 MB (limite padrão do Fastify)
  const ofxLimit = { bodyLimit: 6 * 1024 * 1024 };
  app.post(
    '/import/ofx/preview',
    { ...ofxLimit, schema: { tags: ['transactions'], body: ofxPreviewBodySchema, response: { 200: ofxPreviewResponseSchema } } },
    (req) => previewOfx(app.db(), targetOwnerId(req), req.body),
  );
  app.post(
    '/import/ofx/commit',
    { ...ofxLimit, schema: { tags: ['transactions'], body: ofxCommitBodySchema, response: { 200: ofxCommitResponseSchema } } },
    (req) => commitOfx(app.db(), targetOwnerId(req), req.body),
  );

  // ---- Fila "Para revisar" (lançamentos importados ainda não conferidos) ----
  app.get(
    '/review/count',
    { schema: { tags: ['transactions'], response: { 200: reviewCountResponseSchema } } },
    (req) => reviewCount(app.db(), targetOwnerId(req)),
  );
  app.post(
    '/review',
    { schema: { tags: ['transactions'], body: reviewBodySchema, response: { 200: reviewResponseSchema } } },
    (req) => markReviewed(app.db(), targetOwnerId(req), req.body.items),
  );
}
