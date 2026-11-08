import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  bulkCreateCategoriesBodySchema,
  bulkCreateCategoriesResultSchema,
  categorySchema,
  createCategoryBodySchema,
  reassignCategoryBodySchema,
  reassignCategoryResultSchema,
  resetCategoriesBodySchema,
  resetCategoriesResultSchema,
  updateCategoryBodySchema,
} from '@nodepay/shared';
import { CategoriesService } from './categories.service.js';
import { CategoryToolsService } from './categories.tools.js';
import { ownerFilter, targetOwnerId } from '../../lib/scope.js';

/** Rotas de **categorias** (e subcategorias via `parentId`): CRUD. */
export async function categoryRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  app.addHook('preHandler', app.authenticate);
  const svc = () => new CategoriesService(app.db());
  const tools = () => new CategoryToolsService(app.db());
  const ownerQuery = z.object({ userId: z.string().optional() });

  // ---- ferramentas em massa (escritas: sempre sobre UM usuário) ----
  app.post(
    '/reassign',
    {
      schema: {
        tags: ['categories'],
        querystring: ownerQuery,
        body: reassignCategoryBodySchema,
        response: { 200: reassignCategoryResultSchema },
      },
    },
    (req) => tools().reassign(targetOwnerId(req, req.query.userId), req.body),
  );

  app.post(
    '/bulk',
    {
      schema: {
        tags: ['categories'],
        querystring: ownerQuery,
        body: bulkCreateCategoriesBodySchema,
        response: { 200: bulkCreateCategoriesResultSchema },
      },
    },
    (req) => tools().bulkCreate(targetOwnerId(req, req.query.userId), req.body),
  );

  app.post(
    '/reset',
    {
      schema: {
        tags: ['categories'],
        querystring: ownerQuery,
        body: resetCategoriesBodySchema,
        response: { 200: resetCategoriesResultSchema },
      },
    },
    (req) => tools().reset(targetOwnerId(req, req.query.userId), req.body),
  );

  app.get(
    '/',
    {
      schema: {
        tags: ['categories'],
        querystring: z.object({
          kind: z.enum(['INCOME', 'EXPENSE']).optional(),
          parentId: z.string().optional(),
          userId: z.string().optional(),
        }),
        response: { 200: z.array(categorySchema) },
      },
    },
    (req) =>
      svc().list(ownerFilter(req, req.query.userId), {
        kind: req.query.kind,
        parentId: req.query.parentId,
      }),
  );

  app.get(
    '/:id',
    { schema: { tags: ['categories'], params: z.object({ id: z.string() }), response: { 200: categorySchema } } },
    (req) => svc().get(ownerFilter(req), req.params.id),
  );

  app.post(
    '/',
    {
      schema: {
        tags: ['categories'],
        querystring: z.object({ userId: z.string().optional() }),
        body: createCategoryBodySchema,
        response: { 201: categorySchema },
      },
    },
    async (req, reply) =>
      reply.code(201).send(await svc().create(targetOwnerId(req, req.query.userId), req.body)),
  );

  app.patch(
    '/:id',
    {
      schema: {
        tags: ['categories'],
        params: z.object({ id: z.string() }),
        body: updateCategoryBodySchema,
        response: { 200: categorySchema },
      },
    },
    (req) => svc().update(ownerFilter(req), req.params.id, req.body),
  );

  app.delete(
    '/:id',
    { schema: { tags: ['categories'], params: z.object({ id: z.string() }) } },
    (req) => svc().remove(ownerFilter(req), req.params.id),
  );
}
