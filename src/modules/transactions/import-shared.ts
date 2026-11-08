/**
 * Peças comuns aos importadores em massa (lançamentos em conta e fatura de
 * cartão): leitura da planilha, normalização de texto e as dicas de correção
 * ("você quis dizer…", "opções disponíveis…").
 */
import ExcelJS from 'exceljs';
import { reaisToCents } from '@nodepay/shared';
import { Errors } from '../../lib/errors.js';

export const HELP_SHEET = 'Instruções';
/** Aba oculta que guarda as opções (contas, cartões, categorias, fornecedores) dos menus suspensos. */
export const LISTS_SHEET = 'Listas';

/** Limite defensivo de linhas lidas — a planilha pode ter milhares de linhas "formatadas" vazias. */
export const MAX_SCAN_ROWS = 1000;

export type CategoryKind = 'EXPENSE' | 'INCOME';
export const KIND_LABEL: Record<CategoryKind, string> = { EXPENSE: 'despesa', INCOME: 'receita' };

/** Uma linha lida da planilha: número real da linha no Excel + valores como texto. */
export interface SheetRecord {
  line: number;
  values: Record<string, string>;
}

export interface SheetSpec {
  /** aba com os dados; se não existir, usa a primeira aba que não seja de apoio */
  dataSheet: string;
  /** abas de apoio (listas, instruções, exemplos) que nunca são lidas como dados */
  supportSheets: string[];
  /** colunas que precisam existir no cabeçalho */
  required: readonly string[];
  /** colunas de data: células numéricas (serial do Excel) e dd/mm/aaaa em texto viram AAAA-MM-DD */
  dateColumns: ReadonlySet<string>;
  /**
   * O outro modelo de importação. Se a planilha enviada tiver as colunas dele, o erro diz que o
   * arquivo é do outro modelo e em qual aba enviá-lo — em vez de listar colunas "faltando".
   */
  otherTemplate?: { label: string; tab: string; required: readonly string[] };
}

/** Lê a planilha (base64) e devolve as linhas preenchidas, com o número real da linha no Excel. */
export async function readSheet(base64: string, spec: SheetSpec): Promise<SheetRecord[]> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(Buffer.from(base64, 'base64') as unknown as ExcelJS.Buffer);
  } catch {
    throw Errors.badRequest(
      'Não foi possível ler o arquivo. Ele precisa ser uma planilha do Excel (.xlsx) — se você editou em outro programa, use "Salvar como" e escolha o formato .xlsx.',
    );
  }

  const ws = wb.getWorksheet(spec.dataSheet) ?? wb.worksheets.find((s) => !spec.supportSheets.includes(s.name));
  if (!ws) throw Errors.badRequest(`A planilha não tem a aba "${spec.dataSheet}". Use o modelo baixado do NodePay.`);

  const columns = new Map<number, string>();
  ws.getRow(1).eachCell((cell, col) => {
    const key = norm(cellText(cell.value, '', spec.dateColumns));
    if (key) columns.set(col, key);
  });
  const present = new Set(columns.values());
  const missing = spec.required.filter((c) => !present.has(c));
  if (missing.length && spec.otherTemplate && spec.otherTemplate.required.every((c) => present.has(c))) {
    throw Errors.badRequest(
      `Este arquivo é o modelo de ${spec.otherTemplate.label}, mas foi enviado na aba errada. Troque para a aba "${spec.otherTemplate.tab}" (no topo desta tela) e envie o mesmo arquivo de novo.`,
    );
  }
  if (missing.length) {
    throw Errors.badRequest(
      `Faltam colunas obrigatórias na primeira linha da aba "${ws.name}": ${missing.join(', ')}. Use o modelo baixado do NodePay e não altere os cabeçalhos.`,
    );
  }

  const records: SheetRecord[] = [];
  const last = Math.min(ws.rowCount, MAX_SCAN_ROWS);
  for (let r = 2; r <= last; r++) {
    const row = ws.getRow(r);
    const values: Record<string, string> = {};
    let any = false;
    for (const [col, key] of columns) {
      const text = cellText(row.getCell(col).value, key, spec.dateColumns);
      if (text) any = true;
      values[key] = text;
    }
    if (any) records.push({ line: r, values });
  }
  return records;
}

/** Texto de uma célula; datas viram AAAA-MM-DD e números ficam em ponto decimal. */
export function cellText(value: ExcelJS.CellValue, column: string, dateColumns: ReadonlySet<string>): string {
  const isDateColumn = dateColumns.has(column);
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'number') {
    // data digitada como número cru (serial do Excel) numa coluna de data
    if (isDateColumn) return new Date(Math.round((value - 25569) * 86_400_000)).toISOString().slice(0, 10);
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'sim' : 'não';
  if (typeof value === 'string') return isDateColumn ? brDateToIso(value.trim()) : value.trim();
  if ('richText' in value) return value.richText.map((p) => p.text).join('').trim();
  if ('text' in value) return String(value.text).trim(); // hiperlink
  if ('result' in value) return cellText(value.result as ExcelJS.CellValue, column, dateColumns); // fórmula
  return ''; // erro de célula (#N/A etc.)
}

/** "27/09/2026" digitado como texto → "2026-09-27"; qualquer outra coisa passa direto. */
function brDateToIso(text: string): string {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  return m ? `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}` : text;
}

/* ----------------------------- texto e números ----------------------------- */

export function norm(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()
    .toLowerCase();
}

export function categoryKey(kind: CategoryKind, name: string): string {
  return `${kind}:${norm(name)}`;
}

/** Nomes sem repetição (ignorando acento/caixa), em ordem alfabética pt-BR. */
export function uniqueSorted(names: string[]): string[] {
  const seen = new Map<string, string>();
  for (const n of names) {
    const key = norm(n);
    if (key && !seen.has(key)) seen.set(key, n.trim());
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b, 'pt-BR'));
}

/** Categorias "folha" (sem subcategorias) de um tipo — as que se usa em lançamentos. */
export function leafCategoryNames(
  categories: { id: string; name: string; kind: string; parentId: string | null }[],
  kind: CategoryKind,
): string[] {
  const parentIds = new Set(categories.map((c) => c.parentId).filter((v): v is string => !!v));
  return uniqueSorted(categories.filter((c) => c.kind === kind && !parentIds.has(c.id)).map((c) => c.name));
}

/** "1.234,56" | "1234.56" | "1234,56" | "-220" -> centavos (número); texto não numérico -> null. */
export function parseAmount(raw: string): number | null {
  let s = raw.replace(/\s|R\$/gi, '').trim();
  if (!s) return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.'); // pt-BR
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return reaisToCents(n);
}

/** AAAA-MM-DD que existe de verdade no calendário (recusa 2026-02-31). */
export function validIso(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/** Data para exibir na mensagem: dd/mm/aaaa quando está em ISO, senão o texto como veio. Não valida (a data pode ser inválida). */
export function showDate(s: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : s;
}

/** "AAAA-MM" → "MM/AAAA". */
export function showMonth(ym: string): string {
  const m = /^(\d{4})-(\d{2})/.exec(ym);
  return m ? `${m[2]}/${m[1]}` : ym;
}

export const quote = (s: string) => `"${s}"`;

/** "Contas disponíveis: A, B, C e mais 4." — corta a lista pra não virar um paredão de texto. */
export function optionsHint(label: string, names: string[], whenEmpty: string, limit = 12): string {
  if (names.length === 0) return whenEmpty;
  const shown = names.slice(0, limit).join(', ');
  return `${label}: ${shown}${names.length > limit ? ` e mais ${names.length - limit}` : ''}.`;
}

/** "Você quis dizer "X"?" quando há nome parecido (contém / diferença pequena de letras); senão null. */
export function didYouMean(value: string, names: string[]): string | null {
  const close = closeNames(value, names);
  if (close.length === 0) return null;
  return `Você quis dizer ${close.map(quote).join(' ou ')}?`;
}

/** Até 3 nomes parecidos com `value` (um contém o outro ou diferem em poucas letras). */
export function closeNames(value: string, names: string[]): string[] {
  const v = norm(value);
  if (!v) return [];
  return names
    .filter((n) => {
      const c = norm(n);
      if (v.length >= 3 && c.length >= 3 && (c.includes(v) || v.includes(c))) return true;
      return levenshtein(c, v) <= Math.max(1, Math.floor(Math.max(c.length, v.length) * 0.3));
    })
    .slice(0, 3);
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}
