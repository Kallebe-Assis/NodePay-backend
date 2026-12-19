import { describe, expect, it } from 'vitest';
import { ageOfMoney, monthlyForecast } from '../src/modules/dashboard/insights.js';
import { buildDre, monthRange } from '../src/modules/reports/dre.js';

describe('idade do dinheiro', () => {
  it('FIFO: saída consome a entrada mais antiga', () => {
    // entra 1000 no dia 1, 1000 no dia 11; gasta 500 no dia 21 → dinheiro do dia 1 (20 dias)
    const age = ageOfMoney([], [
      { date: '2026-12-01', value: 1000 },
      { date: '2026-12-11', value: 1000 },
      { date: '2026-12-21', value: -500 },
    ]);
    expect(age).toBe(20);
  });

  it('pondera quando a saída usa duas entradas', () => {
    // 500 do dia 1 (30 dias) + 500 do dia 21 (10 dias) → 20
    const age = ageOfMoney([{ date: '2026-12-01', value: 500 }], [
      { date: '2026-12-21', value: 1000 },
      { date: '2026-12-31', value: -1000 },
    ]);
    expect(age).toBe(20);
  });

  it('sem saídas cobertas → null', () => {
    expect(ageOfMoney([], [{ date: '2026-12-01', value: -100 }])).toBeNull();
    expect(ageOfMoney([], [])).toBeNull();
  });

  it('média das últimas N saídas', () => {
    const flows = [{ date: '2026-01-01', value: 100000 }];
    for (let d = 2; d <= 21; d++) flows.push({ date: `2026-01-${String(d).padStart(2, '0')}`, value: -10 });
    // últimas 10 saídas: dias 12..21 → idades 11..20 → média 15,5 → 16
    expect(ageOfMoney([], flows, 10)).toBe(16);
  });
});

describe('projeção mensal', () => {
  it('acumula mês a mês e joga atrasados no 1º mês', () => {
    const pts = monthlyForecast(1000, '2026-12', 3, [
      { date: '2026-11-20', value: -100 }, // atrasado
      { date: '2026-12-10', value: 500 },
      { date: '2027-01-05', value: -300 },
      { date: '2027-05-01', value: -999 }, // fora do horizonte
    ]);
    expect(pts).toEqual([
      { month: '2026-12', income: 500, expense: 100, balance: 1400 },
      { month: '2027-01', income: 0, expense: 300, balance: 1100 },
      { month: '2027-02', income: 0, expense: 0, balance: 1100 },
    ]);
  });
});

describe('DRE', () => {
  it('meses do intervalo, inclusive, virando o ano', () => {
    expect(monthRange('2026-11', '2027-02')).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
  });

  it('agrupa subcategoria na categoria-pai e calcula resultado e margem', () => {
    const cats = [
      { id: 'casa', name: 'Moradia', color: '#111111', parentId: null },
      { id: 'luz', name: 'Energia', color: null, parentId: 'casa' },
      { id: 'agua', name: 'Água', color: null, parentId: 'casa' },
      { id: 'sal', name: 'Salário', color: null, parentId: null },
    ];
    const d = buildDre(
      'competence',
      ['2026-11', '2026-12'],
      [
        { month: '2026-11', kind: 'income', categoryId: 'sal', projectId: null, value: 1000 },
        { month: '2026-12', kind: 'income', categoryId: 'sal', projectId: 'p1', value: 1000 },
        { month: '2026-11', kind: 'expense', categoryId: 'luz', projectId: null, value: 200 },
        { month: '2026-12', kind: 'expense', categoryId: 'agua', projectId: 'p1', value: 100 },
        { month: '2026-12', kind: 'expense', categoryId: null, projectId: null, value: 50 },
      ],
      cats,
      [{ id: 'p1', name: 'Casa', color: null }],
    );
    expect(d.income.totals).toEqual([1000, 1000]);
    expect(d.expense.totals).toEqual([200, 150]);
    expect(d.result).toEqual([800, 850]);
    expect(d.resultTotal).toBe(1650);
    expect(d.margin).toEqual([0.8, 0.85]);
    const moradia = d.expense.rows.find((r) => r.id === 'casa')!;
    expect(moradia.values).toEqual([200, 100]);
    expect(moradia.children.map((c) => c.name).sort()).toEqual(['Energia', 'Água'].sort());
    expect(d.expense.rows.find((r) => r.id === null)!.name).toBe('Sem categoria');
    const p1 = d.byProject.find((p) => p.projectId === 'p1')!;
    expect(p1).toMatchObject({ income: 1000, expense: 100, result: 900 });
  });
});
