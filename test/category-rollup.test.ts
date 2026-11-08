import { describe, expect, it } from 'vitest';
import { rollupByCategory, subcategoryRows, type CategoryLeafRow } from '@nodepay/shared';

const row = (o: Partial<CategoryLeafRow> & { total: number; name: string }): CategoryLeafRow => ({
  categoryId: o.name, color: null, parentId: null, parentName: null, ...o,
});

const rows: CategoryLeafRow[] = [
  row({ categoryId: 'aluguel', name: 'Aluguel', parentId: 'moradia', parentName: 'Moradia', total: 95_400, color: '#111111' }),
  row({ categoryId: 'luz', name: 'Luz', parentId: 'moradia', parentName: 'Moradia', total: 15_600 }),
  row({ categoryId: 'moradia', name: 'Moradia', total: 4_000, color: '#222222' }), // lançado direto na categoria
  row({ categoryId: 'mercado', name: 'Mercado', total: 30_000 }),
  row({ categoryId: null, name: 'Sem categoria', total: 5_000 }),
];

describe('totais por categoria e por subcategoria', () => {
  it('soma as subcategorias na categoria-pai e guarda o detalhe de cada uma', () => {
    const groups = rollupByCategory(rows);
    expect(groups.map((g) => [g.name, g.total])).toEqual([
      ['Moradia', 115_000],
      ['Mercado', 30_000],
      ['Sem categoria', 5_000],
    ]);
    const moradia = groups[0]!;
    expect(moradia.color).toBe('#222222');
    expect(moradia.children.map((c) => [c.name, c.direct])).toEqual([['Aluguel', false], ['Luz', false], ['Moradia', true]]);
    expect(moradia.children.reduce((s, c) => s + c.total, 0)).toBe(moradia.total);
  });

  it('as frações fecham em 100% nos grupos', () => {
    const groups = rollupByCategory(rows);
    expect(groups.reduce((s, g) => s + g.share, 0)).toBeCloseTo(1);
    expect(groups[0]!.children.reduce((s, c) => s + c.share, 0)).toBeCloseTo(1);
  });

  it('visão por subcategoria mostra "Pai › Sub" e mantém o total', () => {
    const subs = subcategoryRows(rows);
    expect(subs.map((s) => s.label)).toEqual(['Moradia › Aluguel', 'Mercado', 'Moradia › Luz', 'Sem categoria', 'Moradia']);
    expect(subs.reduce((s, r) => s + r.total, 0)).toBe(rows.reduce((s, r) => s + r.total, 0));
  });

  it('o total geral é o mesmo nas duas visões e ignora linhas zeradas', () => {
    const withZero = [...rows, row({ name: 'Vazia', total: 0 })];
    expect(rollupByCategory(withZero).reduce((s, g) => s + g.total, 0)).toBe(subcategoryRows(withZero).reduce((s, r) => s + r.total, 0));
    expect(rollupByCategory(withZero).some((g) => g.name === 'Vazia')).toBe(false);
  });
});
