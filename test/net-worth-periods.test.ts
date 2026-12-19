import { describe, expect, it } from 'vitest';
import { periodEnds } from '../src/modules/dashboard/dashboard.service.js';

describe('períodos do gráfico de patrimônio', () => {
  it('semanas terminam no domingo; a atual vai até o próximo domingo', () => {
    // 22/11/2026 é domingo
    expect(periodEnds('2026-11-22', 'week', 3)).toEqual(['2026-11-08', '2026-11-15', '2026-11-22']);
    // quarta-feira 25/11/2026 → a semana atual termina em 29/11
    expect(periodEnds('2026-11-25', 'week', 2)).toEqual(['2026-11-22', '2026-11-29']);
  });

  it('meses terminam no último dia do mês', () => {
    expect(periodEnds('2026-03-10', 'month', 3)).toEqual(['2026-01-31', '2026-02-28', '2026-03-31']);
  });

  it('anos terminam em 31/12, em ordem crescente', () => {
    expect(periodEnds('2026-11-22', 'year', 3)).toEqual(['2024-12-31', '2025-12-31', '2026-12-31']);
  });
});
