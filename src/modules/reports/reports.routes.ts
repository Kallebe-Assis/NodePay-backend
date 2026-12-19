import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import {
  chartsQuerySchema,
  chartsResponseSchema,
  deliverReportBodySchema,
  deliverReportResponseSchema,
  dreQuerySchema,
  dreResponseSchema,
  generateReportQuerySchema,
  retrospectiveSchema,
  reviewQuerySchema,
} from '@nodepay/shared';
import { z } from 'zod';
import { buildDreReport, buildRetrospective, periodLabel, retrospectiveText } from './insights.service.js';
import { dreToCsv } from './dre.js';
import { ReportsService } from './reports.service.js';
import { ChartsService } from './charts.service.js';
import { sendMessage } from '../telegram/telegram.service.js';
import { ownerFilter, targetOwnerId } from '../../lib/scope.js';

/**
 * Rotas do domínio **relatórios**: dados para os gráficos, download de arquivo
 * (CSV/PDF) e envio do arquivo pelo bot do Telegram.
 */
export async function reportRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  // Toda rota de relatório exige usuário autenticado.
  app.addHook('preHandler', app.authenticate);

  // ---- GET /charts — séries prontas para os gráficos da aba "Gráficos" ----
  app.get(
    '/charts',
    {
      schema: {
        tags: ['reports'],
        querystring: chartsQuerySchema,
        response: { 200: chartsResponseSchema },
      },
    },
    (req) =>
      new ChartsService(app.db()).build(
        ownerFilter(req, req.query.userId),
        req.query.from,
        req.query.to,
        {
          accountIds: req.query.accountIds,
          creditCardIds: req.query.creditCardIds,
          flows: req.query.flows,
        },
      ),
  );

  // ---- GET /generate — gera o relatório e devolve o arquivo para download ----
  app.get(
    '/generate',
    { schema: { tags: ['reports'], querystring: generateReportQuerySchema } },
    async (req, reply) => {
      const ownerId = targetOwnerId(req, req.query.userId);
      const report = await new ReportsService(app.db()).generate(ownerId, req.query);

      reply
        .header('Content-Type', report.contentType)
        .header('Content-Disposition', `attachment; filename="${report.filename}"`)
        .send(report.body);
    },
  );

  // ---- POST /telegram — envia o relatório como MENSAGEM de texto pelo bot ----
  // Diferente do /generate (que baixa arquivo), aqui vai um resumo em texto no
  // chat. Erro de entrega (chat não vinculado, token ausente, etc.) sobe como
  // 400 para o usuário ver o motivo.
  app.post(
    '/telegram',
    {
      schema: {
        tags: ['reports'],
        body: deliverReportBodySchema,
        response: { 200: deliverReportResponseSchema },
      },
    },
    async (req) => {
      const ownerId = targetOwnerId(req, req.body.userId);
      const { text, label } = await new ReportsService(app.db()).generateText(ownerId, req.body);
      await sendMessage(app.db(), ownerId, text);
      return { delivered: true as const, filename: label };
    },
  );

  // ---- DRE gerencial (competência ou caixa), opcionalmente por projeto ----
  app.get(
    '/dre',
    { schema: { tags: ['reports'], querystring: dreQuerySchema, response: { 200: dreResponseSchema } } },
    (req) => buildDreReport(app.db(), targetOwnerId(req, req.query.userId), req.query),
  );
  app.get('/dre/export', { schema: { tags: ['reports'], querystring: dreQuerySchema } }, async (req, reply) => {
    const d = await buildDreReport(app.db(), targetOwnerId(req, req.query.userId), req.query);
    reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="dre-${req.query.from}-a-${req.query.to}.csv"`)
      .send(dreToCsv(d));
  });

  // ---- Retrospectiva do mês (AAAA-MM) ou do ano (AAAA) ----
  app.get(
    '/review',
    { schema: { tags: ['reports'], querystring: reviewQuerySchema, response: { 200: retrospectiveSchema } } },
    (req) => buildRetrospective(app.db(), targetOwnerId(req, req.query.userId), req.query.period),
  );
  app.post(
    '/review/telegram',
    {
      schema: {
        tags: ['reports'],
        body: reviewQuerySchema,
        response: { 200: z.object({ delivered: z.literal(true), label: z.string() }) },
      },
    },
    async (req) => {
      const ownerId = targetOwnerId(req, req.body.userId);
      const r = await buildRetrospective(app.db(), ownerId, req.body.period);
      await sendMessage(app.db(), ownerId, retrospectiveText(r));
      return { delivered: true as const, label: periodLabel(r.period) };
    },
  );
}
