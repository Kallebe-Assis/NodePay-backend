import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { auditJobSchema } from '@nodepay/shared';
import { getAudit, startAudit } from './audit.service.js';
import { targetOwnerId } from '../../lib/scope.js';

/**
 * Tela de verificação: `POST /audit/runs` começa (devolve o job com o progresso
 * em 0) e `GET /audit/runs/:id` mostra o andamento e, no fim, o que foi achado.
 */
export async function auditRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  app.addHook('preHandler', app.authenticate);

  app.post(
    '/runs',
    {
      schema: {
        tags: ['audit'],
        querystring: z.object({ userId: z.string().optional() }),
        response: { 202: auditJobSchema },
      },
    },
    async (req, reply) => reply.code(202).send(startAudit(app.db(), targetOwnerId(req, req.query.userId))),
  );

  app.get(
    '/runs/:id',
    {
      schema: {
        tags: ['audit'],
        params: z.object({ id: z.string() }),
        response: { 200: auditJobSchema },
      },
    },
    (req) => getAudit(req.params.id, req.userRole === 'ADMIN' ? undefined : req.userId),
  );
}
