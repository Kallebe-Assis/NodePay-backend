/**
 * Totais por categoria E por subcategoria a partir das linhas "folha" que o
 * dashboard e os gráficos devolvem (cada linha é a categoria que o lançamento
 * recebeu — uma subcategoria ou uma categoria sem subcategoria).
 *
 *  - Visão **subcategorias**: as linhas como vieram (com o nome do pai no rótulo).
 *  - Visão **categorias**: soma as subcategorias na categoria-pai, mantendo o
 *    detalhe de cada subcategoria dentro do grupo.
 */
export interface CategoryLeafRow {
  categoryId: string | null;
  name: string;
  color: string | null;
  parentId: string | null;
  parentName: string | null;
  total: number;
}

export interface RollupChild {
  id: string | null;
  name: string;
  color: string | null;
  total: number;
  /** fração do grupo (0..1) */
  share: number;
  /** true = gasto lançado direto na categoria, sem subcategoria */
  direct: boolean;
}

export interface RollupGroup {
  key: string;
  id: string | null;
  name: string;
  color: string | null;
  total: number;
  /** fração do total geral (0..1) */
  share: number;
  children: RollupChild[];
}

export interface SubcategoryRow {
  key: string;
  id: string | null;
  /** "Pai › Sub" quando é subcategoria */
  label: string;
  name: string;
  parentName: string | null;
  color: string | null;
  total: number;
  share: number;
}

const grand = (rows: CategoryLeafRow[]) => rows.reduce((s, r) => s + r.total, 0) || 1;

export function rollupByCategory(rows: CategoryLeafRow[]): RollupGroup[] {
  const total = grand(rows);
  const groups = new Map<string, RollupGroup>();
  for (const r of rows) {
    if (r.total <= 0) continue;
    const isSub = !!r.parentId;
    const rootId = isSub ? r.parentId : r.categoryId;
    const key = rootId ?? 'none';
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        id: rootId,
        name: isSub ? (r.parentName ?? r.name) : r.name,
        color: isSub ? null : r.color,
        total: 0,
        share: 0,
        children: [],
      };
      groups.set(key, g);
    }
    g.total += r.total;
    // cor do grupo: a da própria categoria (se há lançamento direto nela); senão a da 1ª subcategoria
    if (!isSub) g.color = r.color ?? g.color;
    else g.color ??= r.color;
    g.children.push({ id: r.categoryId, name: r.name, color: r.color, total: r.total, share: 0, direct: !isSub });
  }
  return [...groups.values()]
    .map((g) => ({
      ...g,
      share: g.total / total,
      children: g.children
        .map((c) => ({ ...c, share: c.total / g.total }))
        .sort((a, b) => b.total - a.total),
    }))
    .sort((a, b) => b.total - a.total);
}

export function subcategoryRows(rows: CategoryLeafRow[]): SubcategoryRow[] {
  const total = grand(rows);
  return rows
    .filter((r) => r.total > 0)
    .map((r) => ({
      key: r.categoryId ?? 'none',
      id: r.categoryId,
      label: r.parentId && r.parentName ? `${r.parentName} › ${r.name}` : r.name,
      name: r.name,
      parentName: r.parentId ? r.parentName : null,
      color: r.color,
      total: r.total,
      share: r.total / total,
    }))
    .sort((a, b) => b.total - a.total);
}
