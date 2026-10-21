import type { PrismaClient } from '@prisma/client';
import ExcelJS from 'exceljs';
import {
  IMPORT_COLUMNS,
  IMPORT_MAX_ROWS,
  type ImportRow,
  reaisToCents,
  todaySP,
} from '@nodepay/shared';
import { Errors } from '../../lib/errors.js';
import { numToBig } from '../../lib/money.js';
import { isoToDbDate } from '../../lib/date.js';

const DATA_SHEET = 'Lançamentos';
const HELP_SHEET = 'Instruções';
/** Aba oculta que guarda as opções (contas, categorias, fornecedores) dos menus suspensos. */
const LISTS_SHEET = 'Listas';

/** Limite defensivo de linhas lidas — a planilha pode ter milhares de linhas "formatadas" vazias. */
const MAX_SCAN_ROWS = 1000;

type CategoryKind = 'EXPENSE' | 'INCOME';

/** Uma linha lida da planilha: número real da linha no Excel + valores como texto. */
export interface SheetRecord {
  line: number;
  values: Record<string, string>;
}

/* ------------------------------ modelo (.xlsx) ----------------------------- */

const COLUMN_SPECS: Record<
  (typeof IMPORT_COLUMNS)[number],
  { width: number; note: string; required: boolean }
> = {
  data: { width: 14, required: true, note: 'Data do lançamento (dd/mm/aaaa).' },
  tipo: { width: 12, required: true, note: 'despesa ou receita — escolha na lista.' },
  descricao: { width: 34, required: true, note: 'Descrição do lançamento.' },
  valor: { width: 14, required: true, note: 'Valor em reais, maior que zero. Ex.: 199,90' },
  conta: { width: 24, required: true, note: 'Conta — escolha na lista (suas contas ativas).' },
  categoria: {
    width: 26,
    required: false,
    note: 'Categoria — escolha na lista. Em branco, as regras de categorização tentam preencher pela descrição.',
  },
  pago: { width: 10, required: true, note: 'sim se já foi pago/recebido, não se está pendente.' },
  data_pagamento: {
    width: 16,
    required: false,
    note: 'Data do pagamento (dd/mm/aaaa). Em branco usa a data do lançamento.',
  },
  local: { width: 26, required: false, note: 'Fornecedor/Favorecido — escolha na lista.' },
  etiquetas: { width: 22, required: false, note: 'Etiquetas separadas por | (ex.: mensal|casa).' },
  observacoes: { width: 30, required: false, note: 'Texto livre.' },
};

/**
 * Gera o modelo de importação já com validação de dados do Excel: contas,
 * categorias e fornecedores do próprio usuário viram menus suspensos que
 * rejeitam qualquer outro valor. É uma foto do momento do download — quem
 * cadastrar algo novo precisa baixar o modelo de novo. O servidor revalida
 * tudo na importação (colar por cima ignora a validação do Excel).
 */
export async function buildImportTemplate(db: PrismaClient, userId: string): Promise<Buffer> {
  const [accounts, categories, places] = await Promise.all([
    db.account.findMany({ where: { userId, archived: false }, select: { name: true }, orderBy: { name: 'asc' } }),
    db.category.findMany({ where: { userId }, select: { id: true, name: true, parentId: true } }),
    db.place.findMany({ where: { userId, archived: false }, select: { name: true }, orderBy: { name: 'asc' } }),
  ]);

  // Só categorias "folha" (sem subcategorias) — são as que se usa em lançamentos.
  // Mesmo nome em despesa e receita aparece uma vez; o servidor escolhe pelo tipo.
  const parentIds = new Set(categories.map((c) => c.parentId).filter((v): v is string => !!v));
  const categoryNames = uniqueSorted(categories.filter((c) => !parentIds.has(c.id)).map((c) => c.name));
  const accountNames = uniqueSorted(accounts.map((a) => a.name));
  const placeNames = uniqueSorted(places.map((p) => p.name));

  const wb = new ExcelJS.Workbook();
  wb.creator = 'NodePay';
  wb.created = new Date();

  // ---- aba de dados ----
  const ws = wb.addWorksheet(DATA_SHEET, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = IMPORT_COLUMNS.map((key) => ({ header: key, key, width: COLUMN_SPECS[key].width }));
  const header = ws.getRow(1);
  header.height = 22;
  IMPORT_COLUMNS.forEach((key, i) => {
    const cell = header.getCell(i + 1);
    const spec = COLUMN_SPECS[key];
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: spec.required ? 'FF0F766E' : 'FF475569' } };
    cell.alignment = { vertical: 'middle' };
    cell.note = `${spec.required ? 'Obrigatória. ' : 'Opcional. '}${spec.note}`;
  });

  // ---- aba oculta com as listas ----
  const lists = wb.addWorksheet(LISTS_SHEET, { state: 'hidden' });
  const listColumns = { conta: accountNames, categoria: categoryNames, local: placeNames } as const;
  const listLetter = { conta: 'A', categoria: 'B', local: 'C' } as const;
  (Object.keys(listColumns) as (keyof typeof listColumns)[]).forEach((key, i) => {
    lists.getCell(1, i + 1).value = key;
    listColumns[key].forEach((name, j) => (lists.getCell(j + 2, i + 1).value = name));
  });

  const colLetter = (key: (typeof IMPORT_COLUMNS)[number]) => String.fromCharCode(65 + IMPORT_COLUMNS.indexOf(key));
  const lastRow = IMPORT_MAX_ROWS + 1;
  const stop = { showErrorMessage: true, errorStyle: 'stop' as const };
  const minDate = new Date(Date.UTC(2000, 0, 1));

  const listValidation = (formula: string, what: string): ExcelJS.DataValidation => ({
    type: 'list',
    allowBlank: true,
    formulae: [formula],
    ...stop,
    errorTitle: 'Valor não permitido',
    error: `Escolha ${what} da lista.`,
  });
  const dateValidation = (allowBlank: boolean): ExcelJS.DataValidation => ({
    type: 'date',
    operator: 'greaterThan',
    allowBlank,
    formulae: [minDate],
    ...stop,
    errorTitle: 'Data inválida',
    error: 'Informe uma data válida, como 27/09/2026.',
  });

  // Uma faixa por coluna (A2:A51). Cadastrar célula a célula faz o exceljs
  // gerar faixas sobrepostas (ordena "A10" antes de "A2"), e o Excel recusa
  // o arquivo por conter validações em conflito.
  const rangeOf = (key: (typeof IMPORT_COLUMNS)[number]) => `${colLetter(key)}2:${colLetter(key)}${lastRow}`;
  // `dataValidations.add(faixa, ...)` existe no exceljs mas não nas definições de tipo
  const dataValidations = (ws as unknown as { dataValidations: { add(range: string, v: ExcelJS.DataValidation): void } }).dataValidations;
  const validate = (key: (typeof IMPORT_COLUMNS)[number], validation: ExcelJS.DataValidation) =>
    dataValidations.add(rangeOf(key), validation);
  const listRange = (letter: string, count: number) => `${LISTS_SHEET}!$${letter}$2:$${letter}$${count + 1}`;

  for (let r = 2; r <= lastRow; r++) {
    ws.getCell(`${colLetter('data')}${r}`).numFmt = 'dd/mm/yyyy';
    ws.getCell(`${colLetter('data_pagamento')}${r}`).numFmt = 'dd/mm/yyyy';
    ws.getCell(`${colLetter('valor')}${r}`).numFmt = '#,##0.00';
  }

  validate('data', dateValidation(false));
  validate('data_pagamento', dateValidation(true));
  validate('tipo', listValidation('"despesa,receita"', 'uma opção'));
  validate('pago', listValidation('"sim,não"', 'uma opção'));
  validate('valor', {
    type: 'decimal',
    operator: 'greaterThan',
    allowBlank: false,
    formulae: [0],
    ...stop,
    errorTitle: 'Valor inválido',
    error: 'Informe um valor numérico maior que zero. Ex.: 199,90',
  });
  // lista vazia (ex.: nenhum fornecedor cadastrado) tornaria a validação inválida no Excel
  if (accountNames.length) validate('conta', listValidation(listRange(listLetter.conta, accountNames.length), 'uma conta'));
  if (categoryNames.length) validate('categoria', listValidation(listRange(listLetter.categoria, categoryNames.length), 'uma categoria'));
  if (placeNames.length) validate('local', listValidation(listRange(listLetter.local, placeNames.length), 'um fornecedor/favorecido'));

  // ---- instruções ----
  const help = wb.addWorksheet(HELP_SHEET);
  help.getColumn(1).width = 110;
  const lines = [
    'Importação em massa de lançamentos',
    '',
    `1. Preencha a aba "${DATA_SHEET}" — uma linha por lançamento, no máximo ${IMPORT_MAX_ROWS} por importação.`,
    '2. Colunas com cabeçalho verde são obrigatórias; as cinzas são opcionais. Passe o mouse no cabeçalho para ver a dica.',
    '3. Conta, categoria e fornecedor/favorecido são menus suspensos com os SEUS cadastros — só aceitam valores da lista.',
    '4. Cadastrou uma conta, categoria ou fornecedor novo? Baixe o modelo de novo para a lista incluí-lo.',
    '5. A categoria precisa ser do mesmo tipo do lançamento (categoria de despesa para despesa, de receita para receita).',
    '6. Colar valores de outra planilha ignora os menus suspensos; o NodePay confere tudo de novo e mostra os erros antes de importar.',
    '7. Salve o arquivo como .xlsx e envie em Configurações → Importação.',
  ];
  lines.forEach((text, i) => {
    const cell = help.getCell(i + 1, 1);
    cell.value = text;
    cell.alignment = { wrapText: true, vertical: 'top' };
    if (i === 0) cell.font = { bold: true, size: 14 };
  });

  return Buffer.from(await wb.xlsx.writeBuffer());
}

/* ------------------------------ leitura (.xlsx) ---------------------------- */

/** Lê a planilha (base64) e devolve as linhas preenchidas, com o número real da linha no Excel. */
export async function readImportSheet(base64: string): Promise<SheetRecord[]> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(Buffer.from(base64, 'base64') as unknown as ExcelJS.Buffer);
  } catch {
    throw Errors.badRequest('Não foi possível ler o arquivo. Envie a planilha .xlsx baixada pelo modelo.');
  }

  const ws = wb.getWorksheet(DATA_SHEET) ?? wb.worksheets.find((s) => s.name !== LISTS_SHEET && s.name !== HELP_SHEET);
  if (!ws) throw Errors.badRequest(`A planilha não tem a aba "${DATA_SHEET}". Use o modelo do NodePay.`);

  const columns = new Map<number, string>();
  ws.getRow(1).eachCell((cell, col) => {
    const key = norm(cellText(cell.value, ''));
    if (key) columns.set(col, key);
  });
  if (![...columns.values()].includes('data') || ![...columns.values()].includes('descricao')) {
    throw Errors.badRequest('Cabeçalho não reconhecido. Use o modelo do NodePay, sem alterar a primeira linha.');
  }

  const records: SheetRecord[] = [];
  const last = Math.min(ws.rowCount, MAX_SCAN_ROWS);
  for (let r = 2; r <= last; r++) {
    const row = ws.getRow(r);
    const values: Record<string, string> = {};
    let any = false;
    for (const [col, key] of columns) {
      const text = cellText(row.getCell(col).value, key);
      if (text) any = true;
      values[key] = text;
    }
    if (any) records.push({ line: r, values });
  }
  return records;
}

/** Texto de uma célula; datas viram AAAA-MM-DD e números ficam em ponto decimal. */
function cellText(value: ExcelJS.CellValue, column: string): string {
  const isDateColumn = column === 'data' || column === 'data_pagamento';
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
  if ('result' in value) return cellText(value.result as ExcelJS.CellValue, column); // fórmula
  return ''; // erro de célula (#N/A etc.)
}

/** "27/09/2026" digitado como texto → "2026-09-27"; qualquer outra coisa passa direto. */
function brDateToIso(text: string): string {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  return m ? `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}` : text;
}

/* ------------------------------ preview / commit --------------------------- */

/** Analisa a planilha, validando cada linha contra as contas/categorias do usuário. */
export async function previewImport(db: PrismaClient, userId: string, xlsx: string) {
  const records = await readImportSheet(xlsx);
  if (records.length === 0) throw Errors.badRequest('Planilha vazia ou sem linhas de dados.');
  if (records.length > IMPORT_MAX_ROWS) {
    throw Errors.badRequest(`Máximo de ${IMPORT_MAX_ROWS} lançamentos por importação.`);
  }

  const [accounts, categories, places, rules] = await Promise.all([
    db.account.findMany({ where: { userId, archived: false }, select: { id: true, name: true } }),
    db.category.findMany({ where: { userId }, select: { id: true, name: true, kind: true } }),
    db.place.findMany({ where: { userId }, select: { id: true, name: true } }),
    db.categoryRule.findMany({
      where: { userId, active: true },
      orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
      select: { match: true, categoryId: true },
    }),
  ]);
  const accByName = new Map(accounts.map((a) => [norm(a.name), a]));
  // categoria é única por (tipo, nome): "Outros" pode existir em despesa e em receita
  const catByKindName = new Map(categories.map((c) => [categoryKey(c.kind, c.name), c]));
  const catById = new Map(categories.map((c) => [c.id, c]));
  const placeByName = new Map(places.map((p) => [norm(p.name), p]));

  /** aplica as regras de auto-categorização a uma descrição (em memória). */
  const ruleCategory = (description: string, kind: CategoryKind) => {
    const hay = norm(description);
    for (const r of rules) {
      if (r.match && hay.includes(r.match)) {
        const cat = catById.get(r.categoryId);
        if (cat && cat.kind === kind) return cat;
      }
    }
    return null;
  };

  const rows: ImportRow[] = records.map(({ line, values }) => {
    const get = (k: string) => (values[k] ?? '').trim();

    const draft: ImportRow = {
      line,
      ok: false,
      error: null,
      date: get('data'),
      direction: 'expense',
      description: get('descricao'),
      amount: 0,
      accountName: get('conta'),
      categoryName: get('categoria') || null,
      paid: /^(s|sim|1|true|yes)$/i.test(norm(get('pago'))),
      paymentDate: get('data_pagamento') || get('data'),
      placeName: get('local') || null,
      tags: get('etiquetas')
        ? get('etiquetas')
            .split('|')
            .map((t) => t.trim())
            .filter(Boolean)
            .slice(0, 10)
        : [],
      notes: get('observacoes') || null,
    };

    const errs: string[] = [];

    // data
    if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.date) || Number.isNaN(Date.parse(`${draft.date}T00:00:00Z`))) {
      errs.push('data inválida (use dd/mm/aaaa)');
    }

    // data de pagamento (opcional — vazia usa a mesma data do lançamento)
    if (
      draft.paymentDate &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(draft.paymentDate) ||
        Number.isNaN(Date.parse(`${draft.paymentDate}T00:00:00Z`)))
    ) {
      errs.push('data_pagamento inválida (use dd/mm/aaaa ou deixe em branco)');
    }

    // tipo
    const tipo = norm(get('tipo'));
    if (['despesa', 'expense', 'saida'].includes(tipo)) draft.direction = 'expense';
    else if (['receita', 'income', 'entrada'].includes(tipo)) draft.direction = 'income';
    else errs.push("tipo deve ser 'despesa' ou 'receita'");

    // descrição
    if (!draft.description) errs.push('descrição obrigatória');

    // valor
    const cents = parseAmount(get('valor'));
    if (cents == null || cents <= 0) errs.push('valor inválido (use 199,90)');
    else draft.amount = cents;

    // conta
    const acc = accByName.get(norm(draft.accountName));
    if (!acc) errs.push(`conta "${draft.accountName}" não encontrada`);

    // categoria (opcional). Sem categoria na planilha → tenta as regras de
    // auto-categorização pela descrição.
    const kind: CategoryKind = draft.direction === 'income' ? 'INCOME' : 'EXPENSE';
    if (!draft.categoryName && draft.description) {
      const byRule = ruleCategory(draft.description, kind);
      if (byRule) draft.categoryName = byRule.name;
    }
    if (draft.categoryName && !catByKindName.has(categoryKey(kind, draft.categoryName))) {
      const otherKind: CategoryKind = kind === 'EXPENSE' ? 'INCOME' : 'EXPENSE';
      errs.push(
        catByKindName.has(categoryKey(otherKind, draft.categoryName))
          ? `categoria "${draft.categoryName}" não é de ${kind === 'EXPENSE' ? 'despesa' : 'receita'}`
          : `categoria "${draft.categoryName}" não encontrada`,
      );
    }

    // fornecedor/favorecido (opcional) — precisa já existir, igual à categoria
    if (draft.placeName && !placeByName.has(norm(draft.placeName))) {
      errs.push(`fornecedor/favorecido "${draft.placeName}" não encontrado`);
    }

    draft.ok = errs.length === 0;
    draft.error = errs.length ? errs.join('; ') : null;
    return draft;
  });

  const valid = rows.filter((r) => r.ok).length;
  return { rows, total: rows.length, valid, invalid: rows.length - valid };
}

/** Reanalisa a planilha, exige 100% válida e insere. */
export async function commitImport(db: PrismaClient, userId: string, xlsx: string) {
  const preview = await previewImport(db, userId, xlsx);
  if (preview.invalid > 0) {
    throw Errors.badRequest('Há linhas inválidas. Corrija o arquivo e tente de novo.');
  }

  const [accounts, categories, places] = await Promise.all([
    db.account.findMany({ where: { userId }, select: { id: true, name: true } }),
    db.category.findMany({ where: { userId }, select: { id: true, name: true, kind: true } }),
    db.place.findMany({ where: { userId }, select: { id: true, name: true } }),
  ]);
  const accId = new Map(accounts.map((a) => [norm(a.name), a.id]));
  const catId = new Map(categories.map((c) => [categoryKey(c.kind, c.name), c.id]));
  const placeId = new Map(places.map((p) => [norm(p.name), p.id]));
  const today = todaySP();

  await db.$transaction(
    preview.rows.map((r) => {
      const dueIso = r.paid ? r.paymentDate : r.date;
      const kind: CategoryKind = r.direction === 'income' ? 'INCOME' : 'EXPENSE';
      return db.transaction.create({
        data: {
          userId,
          type: r.direction === 'expense' ? 'EXPENSE' : 'INCOME',
          amount: numToBig(r.amount),
          description: r.description,
          competenceDate: isoToDbDate(r.date),
          dueDate: isoToDbDate(dueIso),
          paidDate: r.paid ? isoToDbDate(r.paymentDate) : null,
          status: r.paid ? 'PAID' : dueIso > today ? 'SCHEDULED' : 'PENDING',
          accountId: accId.get(norm(r.accountName))!,
          categoryId: r.categoryName ? (catId.get(categoryKey(kind, r.categoryName)) ?? null) : null,
          placeId: r.placeName ? (placeId.get(norm(r.placeName)) ?? null) : null,
          tags: r.tags,
          notes: r.notes,
        },
      });
    }),
  );

  return { created: preview.rows.length };
}

/* ----------------------------- helpers ----------------------------------- */

function norm(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()
    .toLowerCase();
}

function categoryKey(kind: CategoryKind, name: string): string {
  return `${kind}:${norm(name)}`;
}

/** Nomes sem repetição (ignorando acento/caixa), em ordem alfabética pt-BR. */
function uniqueSorted(names: string[]): string[] {
  const seen = new Map<string, string>();
  for (const n of names) {
    const key = norm(n);
    if (key && !seen.has(key)) seen.set(key, n.trim());
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b, 'pt-BR'));
}

/** "1.234,56" | "1234.56" | "1234,56" -> centavos (número). */
function parseAmount(raw: string): number | null {
  let s = raw.replace(/\s|R\$/gi, '').trim();
  if (!s) return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.'); // pt-BR
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return reaisToCents(n);
}
