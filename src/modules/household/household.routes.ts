import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  createHouseholdBodySchema,
  householdSchema,
  householdSummaryQuerySchema,
  householdSummarySchema,
  inviteMemberBodySchema,
  shareAccountBodySchema,
} from '@nodepay/shared';
import { HouseholdService } from './household.service.js';

/** Rotas do **modo casa/família**. Tudo é do próprio usuário logado (sem ?userId de admin). */
export async function householdRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  app.addHook('preHandler', app.authenticate);
  const svc = () => new HouseholdService(app.db());
  const list = { 200: z.array(householdSchema) };
  const idParam = z.object({ id: z.string() });

  app.get('/', { schema: { tags: ['household'], response: list } }, (req) => svc().list(req.userId));
  app.post('/', { schema: { tags: ['household'], body: createHouseholdBodySchema, response: list } }, (req) =>
    svc().create(req.userId, req.body.name),
  );
  app.patch(
    '/:id',
    { schema: { tags: ['household'], params: idParam, body: createHouseholdBodySchema, response: list } },
    (req) => svc().rename(req.userId, req.params.id, req.body.name),
  );
  app.post(
    '/:id/invite',
    { config: { rateLimit: { max: 20, timeWindow: '10 minutes' } }, schema: { tags: ['household'], params: idParam, body: inviteMemberBodySchema, response: list } },
    (req) => svc().invite(req.userId, req.params.id, req.body.email),
  );
  app.post('/:id/accept', { schema: { tags: ['household'], params: idParam, response: list } }, (req) =>
    svc().accept(req.userId, req.params.id),
  );
  app.post('/:id/leave', { schema: { tags: ['household'], params: idParam, response: list } }, (req) =>
    svc().leave(req.userId, req.params.id),
  );
  app.delete(
    '/:id/members/:memberId',
    { schema: { tags: ['household'], params: z.object({ id: z.string(), memberId: z.string() }), response: list } },
    (req) => svc().removeMember(req.userId, req.params.id, req.params.memberId),
  );
  app.post(
    '/:id/accounts',
    { schema: { tags: ['household'], params: idParam, body: shareAccountBodySchema, response: list } },
    (req) => svc().shareAccount(req.userId, req.params.id, req.body.accountId, req.body.shared),
  );
  app.get(
    '/:id/summary',
    { schema: { tags: ['household'], params: idParam, querystring: householdSummaryQuerySchema, response: { 200: householdSummarySchema } } },
    (req) => svc().summary(req.userId, req.params.id, req.query.month),
  );
}
