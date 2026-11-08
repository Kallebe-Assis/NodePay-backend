import { z } from 'zod';
import { CategoryKind } from '../constants.js';

export const categoryKindSchema = z.nativeEnum(CategoryKind);

export const createCategoryBodySchema = z.object({
  name: z.string().min(1).max(60),
  kind: categoryKindSchema,
  parentId: z.string().nullable().optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  icon: z.string().max(40).optional(),
});
export type CreateCategoryBody = z.infer<typeof createCategoryBodySchema>;

export const updateCategoryBodySchema = createCategoryBodySchema.partial();
export type UpdateCategoryBody = z.infer<typeof updateCategoryBodySchema>;

export const categorySchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: categoryKindSchema,
  parentId: z.string().nullable(),
  color: z.string().nullable(),
  icon: z.string().nullable(),
  createdAt: z.string(),
  childCount: z.number().int().optional(),
  transactionCount: z.number().int().optional(),
});
export type Category = z.infer<typeof categorySchema>;

/** Subcategoria = categoria com parentId. Alias semântico para o front. */
export type Subcategory = Category & { parentId: string };

// ---------------------------------------------------------------------------
// Ferramentas em massa: transferir lançamentos, criar em massa, zerar
// ---------------------------------------------------------------------------

/**
 * "Transferência de categorias": muda TODOS os lançamentos (e recorrências,
 * regras de auto-categorização e empréstimos) da categoria X para a Y.
 * `fromCategoryId: null` = os lançamentos que estão sem categoria.
 */
export const reassignCategoryBodySchema = z.object({
  fromCategoryId: z.string().nullable(),
  toCategoryId: z.string(),
  /** também move o que está nas subcategorias da origem */
  includeSubcategories: z.boolean().default(false),
  /** apaga a categoria de origem (e suas subcategorias, se incluídas) depois de mover */
  deleteSource: z.boolean().default(false),
  /** só conta o que seria movido, sem alterar nada */
  dryRun: z.boolean().default(false),
});
export type ReassignCategoryBody = z.infer<typeof reassignCategoryBodySchema>;

export const reassignCategoryResultSchema = z.object({
  dryRun: z.boolean(),
  transactions: z.number().int(),
  recurrences: z.number().int(),
  rules: z.number().int(),
  loans: z.number().int(),
  /** orçamentos da origem que serão perdidos se a origem for apagada */
  budgetsLost: z.number().int(),
  sourceDeleted: z.boolean(),
  categoriesDeleted: z.number().int(),
});
export type ReassignCategoryResult = z.infer<typeof reassignCategoryResultSchema>;

/** Criador em massa: categorias com suas subcategorias (1 nível). */
export const bulkCategoryItemSchema = z.object({
  name: z.string().trim().min(1).max(60),
  kind: categoryKindSchema,
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  icon: z.string().max(40).optional(),
  children: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(60),
        color: z
          .string()
          .regex(/^#[0-9a-fA-F]{6}$/)
          .optional(),
        icon: z.string().max(40).optional(),
      }),
    )
    .max(100)
    .default([]),
});
export type BulkCategoryItem = z.infer<typeof bulkCategoryItemSchema>;

export const bulkCreateCategoriesBodySchema = z.object({
  items: z.array(bulkCategoryItemSchema).min(1).max(200),
  /** só simula (o que seria criado / ignorado) */
  dryRun: z.boolean().default(false),
});
export type BulkCreateCategoriesBody = z.infer<typeof bulkCreateCategoriesBodySchema>;

export const bulkCreateCategoriesResultSchema = z.object({
  dryRun: z.boolean(),
  createdCategories: z.number().int(),
  createdSubcategories: z.number().int(),
  /** já existiam (ou conflitam) e foram pulados, com o motivo */
  skipped: z.array(z.object({ name: z.string(), parent: z.string().nullable(), kind: categoryKindSchema, reason: z.string() })),
});
export type BulkCreateCategoriesResult = z.infer<typeof bulkCreateCategoriesResultSchema>;

/** "Zerar categorias": apaga TODAS as categorias do usuário (exige a frase de confirmação). */
export const RESET_CATEGORIES_CONFIRM = 'ZERAR CATEGORIAS';
export const resetCategoriesBodySchema = z.object({
  confirm: z.string(),
  dryRun: z.boolean().default(false),
});
export type ResetCategoriesBody = z.infer<typeof resetCategoriesBodySchema>;

export const resetCategoriesResultSchema = z.object({
  dryRun: z.boolean(),
  categories: z.number().int(),
  /** lançamentos que ficarão SEM categoria */
  transactions: z.number().int(),
  recurrences: z.number().int(),
  /** apagados junto (dependem da categoria) */
  budgets: z.number().int(),
  rules: z.number().int(),
  goals: z.number().int(),
  loans: z.number().int(),
});
export type ResetCategoriesResult = z.infer<typeof resetCategoriesResultSchema>;
