import { z } from 'zod';

/**
 * Projeto / centro de custo: agrupa lançamentos de qualquer categoria
 * (ex.: "Casa", "Origem Digital", "Viagem 2027") para relatórios e DRE.
 */
export const createProjectBodySchema = z.object({
  name: z.string().trim().min(1, 'Informe o nome').max(60),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  archived: z.boolean().optional(),
});
export type CreateProjectBody = z.infer<typeof createProjectBodySchema>;

export const updateProjectBodySchema = createProjectBodySchema.partial();
export type UpdateProjectBody = z.infer<typeof updateProjectBodySchema>;

export const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string().nullable(),
  archived: z.boolean(),
  createdAt: z.string(),
  transactionCount: z.number().int(),
  /** totais do mês pedido (`?month=`, padrão: mês corrente) — só lançamentos não cancelados */
  monthIncome: z.number().int(),
  monthExpense: z.number().int(),
});
export type Project = z.infer<typeof projectSchema>;

export const listProjectsQuerySchema = z.object({
  month: z
    .string()
    .regex(/^\d{4}-\d{2}$/)
    .optional(),
  includeArchived: z.coerce.boolean().optional(),
  userId: z.string().optional(),
});
export type ListProjectsQuery = z.infer<typeof listProjectsQuerySchema>;
