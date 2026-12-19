/**
 * DRE gerencial (cálculo puro): agrupa receitas e despesas por categoria (com
 * subcategorias dentro da categoria-pai) e por mês.
 */
import type { DreResponse, DreRow, DreSection } from '@nodepay/shared';

export interface DreEntry {
  month: string; // AAAA-MM
  kind: 'income' | 'expense';
  categoryId: string | null;
  projectId: string | null;
  value: number; // centavos, positivo
}
export interface DreCategory {
  id: string;
  name: string;
  color: string | null;
  parentId: string | null;
}
export interface DreProject {
  id: string;
  name: string;
  color: string | null;
}

export const INVOICES_ROW = '__invoices';

/** Lista de meses AAAA-MM de `from` até `to` (inclusive). */
export function monthRange(from: string, to: string): string[] {
  const out: string[] = [];
  let [y, m] = from.split('-').map(Number) as [number, number];
  const [ty, tm] = to.split('-').map(Number) as [number, number];
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    if (++m > 12) {
      m = 1;
      y++;
    }
    if (out.length > 120) break;
  }
  return out;
}

function section(
  entries: DreEntry[],
  months: string[],
  cats: Map<string, DreCategory>,
): DreSection {
  const idx = new Map(months.map((m, i) => [m, i]));
  const leaf = new Map<string, number[]>(); // chave: categoryId | '' (sem)
  for (const e of entries) {
    const i = idx.get(e.month);
    if (i == null) continue;
    const key = e.categoryId ?? '';
    const arr = leaf.get(key) ?? months.map(() => 0);
    arr[i]! += e.value;
    leaf.set(key, arr);
  }
  const sum = (a: number[]) => a.reduce((s, v) => s + v, 0);
  // agrupa sub → pai
  const parents = new Map<string, DreRow>();
  const rootOf = (id: string): DreCategory | undefined => {
    const c = cats.get(id);
    return c?.parentId ? cats.get(c.parentId) ?? c : c;
  };
  for (const [key, values] of leaf) {
    if (key === '' || key === INVOICES_ROW) {
      const name = key === '' ? 'Sem categoria' : 'Pagamento de faturas do cartão';
      parents.set(key, { id: key || null, name, color: null, values, total: sum(values), children: [] });
      continue;
    }
    const c = cats.get(key);
    const root = rootOf(key);
    if (!c || !root) {
      const row = parents.get('') ?? { id: null, name: 'Sem categoria', color: null, values: months.map(() => 0), total: 0, children: [] };
      row.values = row.values.map((v, i) => v + values[i]!);
      row.total = sum(row.values);
      parents.set('', row);
      continue;
    }
    const p = parents.get(root.id) ?? { id: root.id, name: root.name, color: root.color, values: months.map(() => 0), total: 0, children: [] };
    p.values = p.values.map((v, i) => v + values[i]!);
    p.total = sum(p.values);
    if (c.parentId) {
      p.children.push({ id: c.id, name: c.name, color: c.color ?? root.color, values, total: sum(values), children: [] });
    } else if (values.some((v) => v !== 0)) {
      // lançado direto na categoria-pai (sem sub): vira uma linha "(direto)" só se houver subs
      p.children.push({ id: c.id, name: `${c.name} (direto)`, color: c.color, values, total: sum(values), children: [] });
    }
    parents.set(root.id, p);
  }
  const rows = [...parents.values()]
    .map((r) => ({
      ...r,
      // "(direto)" sozinho não precisa aparecer como filho
      children:
        r.children.length === 1 && r.children[0]!.name.endsWith('(direto)')
          ? []
          : r.children.sort((a, b) => b.total - a.total),
    }))
    .sort((a, b) => b.total - a.total);
  const totals = months.map((_, i) => rows.reduce((s, r) => s + r.values[i]!, 0));
  return { rows, totals, total: sum(totals) };
}

export function buildDre(
  basis: 'competence' | 'cash',
  months: string[],
  entries: DreEntry[],
  categories: DreCategory[],
  projects: DreProject[] | null,
): DreResponse {
  const cats = new Map(categories.map((c) => [c.id, c]));
  const income = section(entries.filter((e) => e.kind === 'income'), months, cats);
  const expense = section(entries.filter((e) => e.kind === 'expense'), months, cats);
  const result = months.map((_, i) => income.totals[i]! - expense.totals[i]!);
  const resultTotal = income.total - expense.total;

  const byProject: DreResponse['byProject'] = [];
  if (projects) {
    const acc = new Map<string | null, { income: number; expense: number }>();
    for (const e of entries) {
      const a = acc.get(e.projectId) ?? { income: 0, expense: 0 };
      a[e.kind] += e.value;
      acc.set(e.projectId, a);
    }
    const pmap = new Map(projects.map((p) => [p.id, p]));
    for (const [pid, v] of acc) {
      const p = pid ? pmap.get(pid) : undefined;
      byProject.push({
        projectId: pid,
        name: p?.name ?? 'Sem projeto',
        color: p?.color ?? null,
        income: v.income,
        expense: v.expense,
        result: v.income - v.expense,
      });
    }
    byProject.sort((a, b) => (a.projectId === null ? 1 : b.projectId === null ? -1 : b.expense + b.income - (a.expense + a.income)));
  }

  return {
    basis,
    months,
    income,
    expense,
    result,
    resultTotal,
    margin: months.map((_, i) => (income.totals[i]! > 0 ? result[i]! / income.totals[i]! : null)),
    marginTotal: income.total > 0 ? resultTotal / income.total : null,
    byProject,
  };
}

/** CSV (; e vírgula decimal, como o Excel BR espera) do DRE. */
export function dreToCsv(d: DreResponse): string {
  const money = (c: number) => (c / 100).toFixed(2).replace('.', ',');
  const head = ['Linha', ...d.months, 'Total'];
  const lines: string[][] = [head];
  const push = (label: string, values: number[], total: number) => lines.push([label, ...values.map(money), money(total)]);
  push('RECEITAS', d.income.totals, d.income.total);
  for (const r of d.income.rows) {
    push(`  ${r.name}`, r.values, r.total);
    for (const c of r.children) push(`    ${c.name}`, c.values, c.total);
  }
  push('(-) DESPESAS', d.expense.totals, d.expense.total);
  for (const r of d.expense.rows) {
    push(`  ${r.name}`, r.values, r.total);
    for (const c of r.children) push(`    ${c.name}`, c.values, c.total);
  }
  push('(=) RESULTADO', d.result, d.resultTotal);
  lines.push(['Margem', ...d.margin.map((m) => (m == null ? '' : `${(m * 100).toFixed(1).replace('.', ',')}%`)), d.marginTotal == null ? '' : `${(d.marginTotal * 100).toFixed(1).replace('.', ',')}%`]);
  return '\uFEFF' + lines.map((l) => l.map((c) => (/[;"\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(';')).join('\r\n');
}
