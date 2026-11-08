import type { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { CategoryToolsService, normName } from '../src/modules/categories/categories.tools.js';

/** Banco falso, com estado, só com o que as ferramentas de categoria usam. */
function setup() {
  const cats: any[] = [
    { id: 'c-mor', userId: 'u1', name: 'Moradia', kind: 'EXPENSE', parentId: null },
    { id: 'c-alu', userId: 'u1', name: 'Aluguel', kind: 'EXPENSE', parentId: 'c-mor' },
    { id: 'c-luz', userId: 'u1', name: 'Luz', kind: 'EXPENSE', parentId: 'c-mor' },
    { id: 'c-ali', userId: 'u1', name: 'Alimentação', kind: 'EXPENSE', parentId: null },
    { id: 'c-sal', userId: 'u1', name: 'Salário', kind: 'INCOME', parentId: null },
    { id: 'c-out', userId: 'u2', name: 'Outro usuário', kind: 'EXPENSE', parentId: null },
  ];
  const txs: any[] = [
    { id: 't1', userId: 'u1', type: 'EXPENSE', categoryId: 'c-alu' },
    { id: 't2', userId: 'u1', type: 'EXPENSE', categoryId: 'c-luz' },
    { id: 't3', userId: 'u1', type: 'CARD_EXPENSE', categoryId: 'c-mor' },
    { id: 't4', userId: 'u1', type: 'EXPENSE', categoryId: null },
    { id: 't5', userId: 'u1', type: 'INCOME', categoryId: null },
    { id: 't6', userId: 'u1', type: 'INCOME', categoryId: 'c-sal' },
  ];
  const recs: any[] = [{ id: 'r1', userId: 'u1', categoryId: 'c-alu' }];
  const rules: any[] = [{ id: 'k1', userId: 'u1', categoryId: 'c-luz' }];
  const loans: any[] = [];
  const budgets: any[] = [{ id: 'b1', userId: 'u1', categoryId: 'c-alu' }];
  const goals: any[] = [];

  const inList = (v: any, x: any) => (v === null ? x === null : v?.in ? v.in.includes(x) : v?.not !== undefined ? x !== v.not : v === undefined || v === x);
  const match = (r: any, w: any = {}) =>
    Object.entries(w).every(([k, v]) => inList(v as any, r[k]));
  const table = (rows: any[]) => ({
    count: async ({ where }: any = {}) => rows.filter((r) => match(r, where)).length,
    updateMany: async ({ where, data }: any) => {
      const hit = rows.filter((r) => match(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    },
  });
  const db: any = {
    category: {
      findFirst: async ({ where }: any) => cats.find((c) => match(c, where)) ?? null,
      findMany: async ({ where }: any) => cats.filter((c) => match(c, where)),
      count: async ({ where }: any) => cats.filter((c) => match(c, where)).length,
      create: async ({ data }: any) => {
        const row = { id: `new${cats.length}`, parentId: null, ...data };
        cats.push(row);
        return row;
      },
      deleteMany: async ({ where }: any) => {
        const hit = cats.filter((c) => match(c, where));
        for (const c of hit) cats.splice(cats.indexOf(c), 1);
        // FK SetNull / Cascade como no banco
        for (const t of txs) if (hit.some((c) => c.id === t.categoryId)) t.categoryId = null;
        for (const c of cats) if (hit.some((h) => h.id === c.parentId)) c.parentId = null;
        for (const arr of [rules, budgets]) for (let i = arr.length - 1; i >= 0; i--) if (hit.some((h) => h.id === arr[i].categoryId)) arr.splice(i, 1);
        return { count: hit.length };
      },
    },
    transaction: table(txs),
    recurrence: table(recs),
    categoryRule: table(rules),
    loan: table(loans),
    budget: table(budgets),
    goal: table(goals),
    $transaction: async (fn: any) => fn(db),
  };
  return { svc: new CategoryToolsService(db as PrismaClient), cats, txs, recs, rules, budgets };
}

const reassign = { includeSubcategories: false, deleteSource: false, dryRun: false };

describe('transferir lançamentos de uma categoria para outra', () => {
  it('move lançamentos, recorrências e regras da origem para o destino', async () => {
    const { svc, txs, recs, rules } = setup();
    const res = await svc.reassign('u1', { ...reassign, fromCategoryId: 'c-alu', toCategoryId: 'c-ali' });
    expect(res).toMatchObject({ transactions: 1, recurrences: 1, rules: 0, sourceDeleted: false });
    expect(txs.find((t) => t.id === 't1').categoryId).toBe('c-ali');
    expect(recs[0].categoryId).toBe('c-ali');
    expect(rules[0].categoryId).toBe('c-luz'); // regra era de outra categoria
  });

  it('dryRun só conta, sem mexer em nada', async () => {
    const { svc, txs } = setup();
    const res = await svc.reassign('u1', { ...reassign, dryRun: true, fromCategoryId: 'c-alu', toCategoryId: 'c-ali' });
    expect(res).toMatchObject({ dryRun: true, transactions: 1 });
    expect(txs.find((t) => t.id === 't1').categoryId).toBe('c-alu');
  });

  it('inclui as subcategorias quando pedido', async () => {
    const { svc, txs } = setup();
    const res = await svc.reassign('u1', { ...reassign, includeSubcategories: true, fromCategoryId: 'c-mor', toCategoryId: 'c-ali' });
    expect(res.transactions).toBe(3); // Moradia (t3) + Aluguel (t1) + Luz (t2)
    expect(txs.filter((t) => t.categoryId === 'c-ali')).toHaveLength(3);
  });

  it('apagar a origem leva as subcategorias juntas e avisa dos orçamentos perdidos', async () => {
    const { svc, cats, budgets } = setup();
    const dry = await svc.reassign('u1', { ...reassign, dryRun: true, includeSubcategories: true, deleteSource: true, fromCategoryId: 'c-mor', toCategoryId: 'c-ali' });
    expect(dry.budgetsLost).toBe(1);
    const res = await svc.reassign('u1', { ...reassign, includeSubcategories: true, deleteSource: true, fromCategoryId: 'c-mor', toCategoryId: 'c-ali' });
    expect(res).toMatchObject({ sourceDeleted: true, categoriesDeleted: 3 });
    expect(cats.map((c) => c.id)).not.toContain('c-mor');
    expect(budgets).toHaveLength(0);
  });

  it('recusa apagar a origem que tem subcategorias sem incluí-las', async () => {
    const { svc } = setup();
    await expect(svc.reassign('u1', { ...reassign, deleteSource: true, fromCategoryId: 'c-mor', toCategoryId: 'c-ali' })).rejects.toThrow(/subcategorias/);
  });

  it('exige o mesmo tipo e recusa categoria de outro usuário', async () => {
    const { svc } = setup();
    await expect(svc.reassign('u1', { ...reassign, fromCategoryId: 'c-alu', toCategoryId: 'c-sal' })).rejects.toThrow(/mesmo tipo/);
    await expect(svc.reassign('u1', { ...reassign, fromCategoryId: 'c-alu', toCategoryId: 'c-out' })).rejects.toThrow(/destino inválida/);
    await expect(svc.reassign('u1', { ...reassign, fromCategoryId: 'c-alu', toCategoryId: 'c-alu' })).rejects.toThrow(/mesma/);
  });

  it('"sem categoria" como origem só pega lançamentos do tipo do destino', async () => {
    const { svc, txs } = setup();
    const res = await svc.reassign('u1', { ...reassign, fromCategoryId: null, toCategoryId: 'c-ali' });
    expect(res.transactions).toBe(1); // t4 (despesa); a receita sem categoria (t5) não entra numa categoria de despesa
    expect(txs.find((t) => t.id === 't4').categoryId).toBe('c-ali');
    expect(txs.find((t) => t.id === 't5').categoryId).toBeNull();
  });
});

describe('criar categorias em massa', () => {
  it('cria categorias e subcategorias, pulando as que já existem (sem acento/caixa)', async () => {
    const { svc, cats } = setup();
    const res = await svc.bulkCreate('u1', {
      dryRun: false,
      items: [
        { name: 'Saúde', kind: 'EXPENSE', children: [{ name: 'Farmácia' }, { name: 'Consultas' }] },
        { name: 'ALIMENTACAO', kind: 'EXPENSE', children: [{ name: 'Mercado' }, { name: 'Luz' }] }, // já existe sem acento; "Luz" já existe
        { name: 'Freelas', kind: 'INCOME', children: [] },
      ],
    });
    expect(res).toMatchObject({ createdCategories: 2, createdSubcategories: 3 });
    expect(res.skipped.map((s) => s.name).sort()).toEqual(['ALIMENTACAO', 'Luz']);
    const saude = cats.find((c) => c.name === 'Saúde');
    expect(cats.find((c) => c.name === 'Farmácia').parentId).toBe(saude.id);
    // subcategoria nova entra na categoria que já existia
    expect(cats.find((c) => c.name === 'Mercado').parentId).toBe('c-ali');
    expect(cats.every((c) => c.name !== 'Luz' || c.id === 'c-luz')).toBe(true);
  });

  it('dryRun não cria nada', async () => {
    const { svc, cats } = setup();
    const before = cats.length;
    const res = await svc.bulkCreate('u1', { dryRun: true, items: [{ name: 'Lazer', kind: 'EXPENSE', children: [{ name: 'Cinema' }] }] });
    expect(res).toMatchObject({ dryRun: true, createdCategories: 1, createdSubcategories: 1 });
    expect(cats).toHaveLength(before);
  });

  it('ignora repetições dentro da própria lista', async () => {
    const { svc } = setup();
    const res = await svc.bulkCreate('u1', {
      dryRun: true,
      items: [
        { name: 'Lazer', kind: 'EXPENSE', children: [{ name: 'Cinema' }, { name: 'cinema' }] },
        { name: 'lazer', kind: 'EXPENSE', children: [] },
      ],
    });
    expect(res.createdCategories).toBe(1);
    expect(res.createdSubcategories).toBe(1);
    expect(res.skipped).toHaveLength(2);
  });
});

describe('zerar categorias', () => {
  it('mostra o impacto no dryRun e só apaga com a frase certa', async () => {
    const { svc, cats, txs } = setup();
    const dry = await svc.reset('u1', { dryRun: true, confirm: '' });
    expect(dry).toMatchObject({ categories: 5, transactions: 4, budgets: 1, rules: 1, recurrences: 1 });
    expect(cats).toHaveLength(6);

    await expect(svc.reset('u1', { dryRun: false, confirm: 'sim' })).rejects.toThrow(/ZERAR CATEGORIAS/);
    expect(cats).toHaveLength(6);

    await svc.reset('u1', { dryRun: false, confirm: 'zerar categorias' });
    expect(cats.map((c) => c.id)).toEqual(['c-out']); // só as do outro usuário sobram
    expect(txs.every((t) => t.categoryId === null)).toBe(true);
  });
});

describe('normName', () => {
  it('ignora acento, caixa e espaços', () => {
    expect(normName('  Alimentação  ')).toBe('alimentacao');
    expect(normName('CAFÉ  da   manhã')).toBe('cafe da manha');
  });
});
