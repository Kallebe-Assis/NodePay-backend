import Fastify from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import sensible from '@fastify/sensible';
import rateLimit from '@fastify/rate-limit';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';

import { env, isProd } from './config/env.js';
import type { AppInstance } from './types/app.js';
import prismaPlugin from './plugins/prisma.js';
import authPlugin from './plugins/auth.js';
import errorHandler from './plugins/error-handler.js';
import swaggerPlugin from './plugins/swagger.js';

import { healthRoutes } from './modules/health/health.routes.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { userRoutes } from './modules/users/users.routes.js';
import { accountRoutes } from './modules/accounts/accounts.routes.js';
import { categoryRoutes } from './modules/categories/categories.routes.js';
import { auditRoutes } from './modules/audit/audit.routes.js';
import { transactionRoutes } from './modules/transactions/transactions.routes.js';
import { creditCardRoutes } from './modules/credit-cards/credit-cards.routes.js';
import { invoiceRoutes } from './modules/invoices/invoices.routes.js';
import { loanRoutes } from './modules/loans/loans.routes.js';
import { dashboardRoutes } from './modules/dashboard/dashboard.routes.js';
import { reportRoutes } from './modules/reports/reports.routes.js';
import { settingsRoutes } from './modules/settings/settings.routes.js';
import { notificationRoutes } from './modules/notifications/notifications.routes.js';
import { goalRoutes } from './modules/goals/goals.routes.js';
import { calendarRoutes } from './modules/calendar/calendar.routes.js';
import { cronRoutes } from './modules/jobs/cron.routes.js';
import { budgetRoutes } from './modules/budgets/budgets.routes.js';
import { categoryRuleRoutes } from './modules/category-rules/category-rules.routes.js';
import { placeRoutes } from './modules/places/places.routes.js';
import { projectRoutes } from './modules/projects/projects.routes.js';
import { householdRoutes } from './modules/household/household.routes.js';
import { recurrenceRoutes } from './modules/recurrences/recurrences.routes.js';
import { searchRoutes } from './modules/search/search.routes.js';
import { changelogRoutes } from './modules/changelog/changelog.routes.js';

export async function buildApp(): Promise<AppInstance> {
  const app = Fastify({
    logger: isProd
      ? { level: 'info' }
      : {
          level: 'debug',
          transport: { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } },
        },
    trustProxy: true,
    ajv: { customOptions: { coerceTypes: false } },
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // ---- plataforma ----
  await app.register(sensible);
  await app.register(helmet, { contentSecurityPolicy: isProd ? undefined : false });

  // CORS: WEB_ORIGIN é uma lista separada por vírgula. Cada item pode ser:
  //  - uma origem exata (barra final é ignorada)
  //  - um curinga, ex.: https://*.vercel.app  (cobre os deploys de preview)
  //  - "*" para liberar qualquer origem
  const corsOrigins = parseCorsOrigins(env.WEB_ORIGIN);
  // Sem `credentials: true`: a auth é por header Authorization (Bearer), não por
  // cookie. Habilitar credenciais junto de origens curinga seria folga sem uso.
  await app.register(cors, { origin: corsOrigins });
  app.log.info(
    { corsOrigins: corsOrigins === true ? '*' : corsOrigins.map(String) },
    'CORS configurado',
  );

  await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });
  await app.register(errorHandler);
  await app.register(prismaPlugin);
  await app.register(authPlugin);
  await app.register(swaggerPlugin);

  // ---- rotas ----
  await app.register(healthRoutes); // /health, /ready (probes de infra)
  await app.register(
    async (api) => {
      await api.register(healthRoutes); // /api/v1/health, /api/v1/ready (para o app)
      await api.register(authRoutes, { prefix: '/auth' });
      await api.register(userRoutes, { prefix: '/users' });
      await api.register(accountRoutes, { prefix: '/accounts' });
      await api.register(categoryRoutes, { prefix: '/categories' });
      await api.register(transactionRoutes, { prefix: '/transactions' });
      await api.register(creditCardRoutes, { prefix: '/credit-cards' });
      await api.register(invoiceRoutes, { prefix: '/invoices' });
      await api.register(loanRoutes, { prefix: '/loans' });
      await api.register(dashboardRoutes, { prefix: '/dashboard' });
      await api.register(goalRoutes, { prefix: '/goals' });
      await api.register(budgetRoutes, { prefix: '/budgets' });
      await api.register(categoryRuleRoutes, { prefix: '/category-rules' });
      await api.register(placeRoutes, { prefix: '/places' });
      await api.register(projectRoutes, { prefix: '/projects' });
      await api.register(householdRoutes, { prefix: '/household' });
      await api.register(recurrenceRoutes, { prefix: '/recurrences' });
      await api.register(calendarRoutes, { prefix: '/calendar' });
      await api.register(searchRoutes, { prefix: '/search' });
      await api.register(reportRoutes, { prefix: '/reports' });
      await api.register(settingsRoutes, { prefix: '/settings' });
      await api.register(notificationRoutes, { prefix: '/notifications' });
      await api.register(changelogRoutes, { prefix: '/changelog' });
      await api.register(auditRoutes, { prefix: '/audit' });
      await api.register(cronRoutes, { prefix: '/internal' });
    },
    { prefix: '/api/v1' },
  );

  return app;
}

/** Escapa os metacaracteres de regex de um trecho literal. */
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Converte a lista `WEB_ORIGIN` em algo que o `@fastify/cors` entende.
 * `*` -> libera tudo; item com `*` -> vira RegExp; senão, string exata
 * (sem a barra final).
 */
function parseCorsOrigins(raw: string): true | (string | RegExp)[] {
  const entries = raw
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  if (entries.includes('*')) return true;

  return entries.map((e) =>
    e.includes('*')
      ? new RegExp('^' + e.split('*').map(escapeRegex).join('.*') + '$')
      : e,
  );
}
