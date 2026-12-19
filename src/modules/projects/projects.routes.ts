import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  createProjectBodySchema,
  listProjectsQuerySchema,
  projectSchema,
  updateProjectBodySchema,
} from '@nodepay/shared';
import { ProjectsService } from './projects.service.js';
import { ownerFilter, targetOwnerId } from '../../lib/scope.js';

/** Rotas de **projetos** (centros de custo): CRUD + totais do mês. */
export async function projectRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  app.addHook('preHandler', app.authenticate);
  const svc = () => new ProjectsService(app.db());

  app.get(
    '/',
    { schema: { tags: ['projects'], querystring: listProjectsQuerySchema, response: { 200: z.array(projectSchema) } } },
    (req) => svc().list(ownerFilter(req, req.query.userId), req.query),
  );

  app.get(
    '/:id',
    { schema: { tags: ['projects'], params: z.object({ id: z.string() }), response: { 200: projectSchema } } },
    (req) => svc().get(ownerFilter(req), req.params.id),
  );

  app.post(
    '/',
    {
      schema: {
        tags: ['projects'],
        querystring: z.object({ userId: z.string().optional() }),
        body: createProjectBodySchema,
        response: { 201: projectSchema },
      },
    },
    async (req, reply) =>
      reply.code(201).send(await svc().create(targetOwnerId(req, req.query.userId), req.body)),
  );

  app.patch(
    '/:id',
    {
      schema: {
        tags: ['projects'],
        params: z.object({ id: z.string() }),
        body: updateProjectBodySchema,
        response: { 200: projectSchema },
      },
    },
    (req) => svc().update(ownerFilter(req), req.params.id, req.body),
  );

  app.delete(
    '/:id',
    { schema: { tags: ['projects'], params: z.object({ id: z.string() }) } },
    (req) => svc().remove(ownerFilter(req), req.params.id),
  );
}
