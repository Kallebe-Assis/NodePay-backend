/**
 * Importação em massa de compras de FATURA DE CARTÃO (planilha .xlsx).
 *
 * Cada linha da planilha é uma compra, lançada exatamente como a tela "Cartão"
 * do novo lançamento faria: o mesmo `TransactionsService.create` decide a
 * fatura de cada parcela pelo ciclo de fechamento do cartão. Aqui ficam o
 * modelo com menus suspensos, a validação detalhada, o preview (em que fatura
 * cada parcela cai, soma por fatura, avisos de duplicidade) e o commit.
 */
import type { PrismaClient } from '@prisma/client';
import ExcelJS from 'exceljs';
import {
  addMonths,
  type CardEntryBody,
  CARD_IMPORT_COLUMNS,
  type CardImportInvoiceSummary,
  type CardImportPlanItem,
  type CardImportRow,
  distribute,
  formatBRL,
  IMPORT_MAX_ROWS,
  type ImportIssue,
  invoicesForInstallments,
  todaySP,
} from '@nodepay/shared';
import { Errors } from '../../lib/errors.js';
import { dbDateToIso, isoToDbDate } from '../../lib/date.js';
import { nb } from '../../lib/money.js';
import {
  categoryKey,
  type CategoryKind,
  closeNames,
  didYouMean,
  HELP_SHEET,
  leafCategoryNames,
  LISTS_SHEET,
  norm,
  optionsHint,
  parseAmount,
  quote,
  readSheet,
  type SheetSpec,
  showDate,
  showMonth,
  uniqueSorted,
  validIso,
} from './import-shared.js';
import { TransactionsService } from './transactions.service.js';

const DATA_SHEET = 'Fatura';
const EXAMPLES_SHEET = 'Exemplos';

type Column = (typeof CARD_IMPORT_COLUMNS)[number];

/* ------------------------------ colunas do modelo -------------------------- */

const COLUMN_SPECS: Record<Column, { width: number; required: boolean; note: string }> = {
  cartao: { width: 26, required: true, note: 'Cartão da fatura — escolha na lista (seus cartões ativos).' },
  data_compra: {
    width: 14,
    required: true,
    note: 'Data da COMPRA (dd/mm/aaaa), como aparece na fatura. Em compra parcelada, use a data da compra ORIGINAL (a da parcela 1).',
  },
  descricao: { width: 34, required: true, note: 'Descrição da compra, como aparece na fatura.' },
  valor: {
    width: 14,
    required: true,
    note: 'Valor em reais, sempre positivo. Em compra parcelada, a coluna valor_tipo diz se é o total da compra ou o de cada parcela.',
  },
  valor_tipo: {
    width: 20,
    required: false,
    note: 'Só para compra parcelada: "total da compra" (o NodePay divide pelas parcelas) ou "de cada parcela" (o NodePay multiplica). Obrigatória quando parcelas for 2 ou mais.',
  },
  parcelas: { width: 11, required: false, note: 'Em quantas vezes a compra foi parcelada. Vazio = à vista (1).' },
  parcela_atual: {
    width: 14,
    required: false,
    note: 'Compra em andamento: qual parcela aparece nesta fatura (ex.: "Parcela 3 de 10" → 3). O NodePay lança da parcela atual até a última; as anteriores não são criadas. Vazio = 1.',
  },
  fatura: {
    width: 11,
    required: false,
    note: 'Opcional, mês/ano (ex.: 10/2026): fatura em que a parcela atual deve cair. Se o ciclo do cartão colocar em outra fatura, o NodePay avisa.',
  },
  categoria: { width: 26, required: false, note: 'Categoria de despesa — escolha na lista. Em branco, as regras de categorização tentam preencher pela descrição.' },
  local: { width: 26, required: false, note: 'Fornecedor/Favorecido — escolha na lista.' },
  recorrencia: {
    width: 14,
    required: false,
    note: 'Assinatura que se repete: mensal ou semanal. Só vale para compra à vista (sem parcelas).',
  },
  ocorrencias: {
    width: 13,
    required: false,
    note: 'Com recorrência: quantas ocorrências lançar agora. Vazio = o NodePay continua sozinho (~12 meses à frente).',
  },
  etiquetas: { width: 22, required: false, note: 'Etiquetas separadas por | (ex.: mensal|casa).' },
  observacoes: { width: 30, required: false, note: 'Texto livre.' },
};

const REQUIRED_COLUMNS = CARD_IMPORT_COLUMNS.filter((c) => COLUMN_SPECS[c].required);

const SHEET_SPEC: SheetSpec = {
  dataSheet: DATA_SHEET,
  supportSheets: [LISTS_SHEET, HELP_SHEET, EXAMPLES_SHEET],
  required: REQUIRED_COLUMNS,
  dateColumns: new Set(['data_compra', 'fatura']),
  otherTemplate: { label: 'lançamentos em conta', tab: 'Lançamentos em conta', required: ['data', 'tipo', 'descricao', 'valor', 'conta', 'pago'] },
};

type CardRow = { id: string; name: string; lastDigits: string | null; closingDay: number; dueDay: number };

/** Como o cartão aparece nos menus: "Nubank" ou "Nubank (final 1234)". */
const cardLabel = (c: Pick<CardRow, 'name' | 'lastDigits'>) => (c.lastDigits ? `${c.name} (final ${c.lastDigits})` : c.name);

const VALUE_MODE_LABELS = { total: 'total da compra', each: 'de cada parcela' } as const;
const RECURRENCE_LABELS = { none: 'nenhuma', MONTHLY: 'mensal', WEEKLY: 'semanal' } as const;

/* --------------------------------- modelo ---------------------------------- */

export async function buildCardImportTemplate(db: PrismaClient, userId: string): Promise<Buffer> {
  return Buffer.from(await (await buildCardImportWorkbook(db, userId)).xlsx.writeBuffer());
}

/**
 * O modelo como workbook, antes de virar arquivo (mesmo cuidado do modelo de
 * lançamentos: reabrir e regravar um .xlsx sobrepõe as faixas de validação).
 */
export async function buildCardImportWorkbook(db: PrismaClient, userId: string): Promise<ExcelJS.Workbook> {
  const [cards, categories, places] = await Promise.all([
    db.creditCard.findMany({
      where: { userId, archived: false },
      select: { id: true, name: true, lastDigits: true, closingDay: true, dueDay: true },
      orderBy: { name: 'asc' },
    }),
    db.category.findMany({ where: { userId }, select: { id: true, name: true, kind: true, parentId: true } }),
    db.place.findMany({ where: { userId, archived: false }, select: { name: true }, orderBy: { name: 'asc' } }),
  ]);

  const cardNames = uniqueSorted(cards.map(cardLabel));
  const categoryNames = leafCategoryNames(categories, 'EXPENSE'); // compra no cartão é sempre despesa
  const placeNames = uniqueSorted(places.map((p) => p.name));

  const wb = new ExcelJS.Workbook();
  wb.creator = 'NodePay';
  wb.created = new Date();

  // ---- aba de dados ----
  const ws = wb.addWorksheet(DATA_SHEET, { views: [{ state: 'frozen', ySplit: 1, xSplit: 3 }] });
  ws.columns = CARD_IMPORT_COLUMNS.map((key) => ({ header: key, key, width: COLUMN_SPECS[key].width }));
  const header = ws.getRow(1);
  header.height = 22;
  CARD_IMPORT_COLUMNS.forEach((key, i) => {
    const cell = header.getCell(i + 1);
    const spec = COLUMN_SPECS[key];
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: spec.required ? 'FF0F766E' : 'FF475569' } };
    cell.alignment = { vertical: 'middle' };
    cell.note = `${spec.required ? 'Obrigatória. ' : 'Opcional. '}${spec.note}`;
  });

  // ---- aba oculta com as listas (E fica vazia, para listas sem opções) ----
  const lists = wb.addWorksheet(LISTS_SHEET, { state: 'hidden' });
  const listColumns = [
    { letter: 'A', header: 'cartao', names: cardNames },
    { letter: 'B', header: 'categoria', names: categoryNames },
    { letter: 'C', header: 'local', names: placeNames },
  ];
  listColumns.forEach(({ header: title, names }, i) => {
    lists.getCell(1, i + 1).value = title;
    names.forEach((name, j) => (lists.getCell(j + 2, i + 1).value = name));
  });
  const listRange = (letter: string, count: number) =>
    count > 0 ? `${LISTS_SHEET}!$${letter}$2:$${letter}$${count + 1}` : `${LISTS_SHEET}!$E$2:$E$2`;

  const colLetter = (key: Column) => String.fromCharCode(65 + CARD_IMPORT_COLUMNS.indexOf(key));
  const lastRow = IMPORT_MAX_ROWS + 1;
  const stop = { showErrorMessage: true, errorStyle: 'stop' as const };
  const minDate = new Date(Date.UTC(2000, 0, 1));

  const list = (formula: string, what: string): ExcelJS.DataValidation => ({
    type: 'list',
    allowBlank: true,
    formulae: [formula],
    ...stop,
    errorTitle: 'Valor não permitido',
    error: `Escolha ${what} da lista.`,
  });
  const whole = (min: number, max: number, what: string): ExcelJS.DataValidation => ({
    type: 'whole',
    operator: 'between',
    allowBlank: true,
    formulae: [min, max],
    ...stop,
    errorTitle: 'Número inválido',
    error: `${what} deve ser um número inteiro de ${min} a ${max}.`,
  });
  const date = (what: string, allowBlank: boolean): ExcelJS.DataValidation => ({
    type: 'date',
    operator: 'greaterThan',
    allowBlank,
    formulae: [minDate],
    ...stop,
    errorTitle: 'Data inválida',
    error: `Informe ${what} válida.`,
  });

  // Uma faixa por coluna (ver nota em import.service.ts sobre faixas sobrepostas do exceljs).
  const dataValidations = (ws as unknown as { dataValidations: { add(range: string, v: ExcelJS.DataValidation): void } }).dataValidations;
  const validate = (key: Column, v: ExcelJS.DataValidation) => dataValidations.add(`${colLetter(key)}2:${colLetter(key)}${lastRow}`, v);

  for (let r = 2; r <= lastRow; r++) {
    ws.getCell(`${colLetter('data_compra')}${r}`).numFmt = 'dd/mm/yyyy';
    ws.getCell(`${colLetter('valor')}${r}`).numFmt = '#,##0.00';
    ws.getCell(`${colLetter('fatura')}${r}`).numFmt = 'mm/yyyy';
  }

  validate('cartao', list(listRange('A', cardNames.length), 'um cartão'));
  validate('data_compra', date('uma data de compra', false));
  validate('valor', {
    type: 'decimal',
    operator: 'greaterThan',
    allowBlank: false,
    formulae: [0],
    ...stop,
    errorTitle: 'Valor inválido',
    error: 'Informe um valor numérico maior que zero. Ex.: 199,90',
  });
  validate('valor_tipo', list(`"${VALUE_MODE_LABELS.total},${VALUE_MODE_LABELS.each}"`, 'uma opção'));
  validate('parcelas', whole(1, 60, 'O número de parcelas'));
  validate('parcela_atual', whole(1, 60, 'A parcela atual'));
  validate('fatura', date('um mês/ano de fatura, como 10/2026,', true));
  validate('categoria', list(listRange('B', categoryNames.length), 'uma categoria'));
  validate('local', list(listRange('C', placeNames.length), 'um fornecedor/favorecido'));
  validate('recorrencia', list(`"${RECURRENCE_LABELS.none},${RECURRENCE_LABELS.MONTHLY},${RECURRENCE_LABELS.WEEKLY}"`, 'uma opção'));
  validate('ocorrencias', whole(1, 360, 'O número de ocorrências'));

  // ---- instruções ----
  const help = wb.addWorksheet(HELP_SHEET);
  help.getColumn(1).width = 120;
  const lines = [
    'Importação de fatura de cartão de crédito',
    '',
    `1. Preencha a aba "${DATA_SHEET}" — uma linha por compra que aparece na fatura, no máximo ${IMPORT_MAX_ROWS} por importação. Cabeçalho verde = obrigatório; cinza = opcional. Passe o mouse no cabeçalho para ver a dica.`,
    '2. cartao, categoria e local são menus suspensos com os SEUS cadastros. Cadastrou algo novo? Baixe o modelo de novo para a lista incluir.',
    '3. data_compra é a data da COMPRA, como a fatura mostra. Em compra parcelada, use a data da compra ORIGINAL (a da parcela 1) — é a que as faturas repetem em cada parcela.',
    '4. valor é sempre positivo. Estornos, créditos e o "pagamento da fatura" que aparecem na fatura NÃO devem ser importados aqui.',
    '5. Compra à vista: deixe parcelas em branco (ou 1) e ignore valor_tipo e parcela_atual.',
    '6. Compra parcelada: informe parcelas (em quantas vezes) e valor_tipo, para o NodePay saber como ler o valor:',
    '      • "total da compra": o valor é o da compra inteira — o NodePay divide pelas parcelas (sobra de centavos vai para as primeiras).',
    '      • "de cada parcela": o valor é o de UMA parcela, que é o que a fatura costuma mostrar — o NodePay multiplica pelo número de parcelas.',
    '7. Parcelamento em andamento (a fatura mostra "Parcela 3 de 10"): parcelas = 10 e parcela_atual = 3. O NodePay lança da parcela 3 até a 10, cada uma na fatura certa; as parcelas 1 e 2 NÃO são criadas (já vieram em faturas anteriores).',
    '8. fatura (opcional, mês/ano, ex.: 10/2026): a fatura em que a parcela atual deve cair. Serve de conferência — se o fechamento do cartão colocar a compra em outra fatura, o NodePay avisa em vez de importar errado.',
    '9. recorrencia (assinaturas): "mensal" ou "semanal" repete a compra — só vale para compra sem parcelas. ocorrencias limita quantas; vazio = continua sozinho (~12 meses à frente).',
    '10. Antes de importar, o NodePay mostra para cada compra em que fatura cada parcela cai, a soma por fatura (compare com o total da fatura real) e avisa se algo parece já ter sido importado.',
    '11. Salve como .xlsx e envie em Configurações → Importação → Fatura do cartão.',
  ];
  lines.forEach((text, i) => {
    const cell = help.getCell(i + 1, 1);
    cell.value = text;
    cell.alignment = { wrapText: true, vertical: 'top' };
    if (i === 0) cell.font = { bold: true, size: 14 };
  });

  // ---- exemplos (aba de leitura: nunca é importada) ----
  const examples = wb.addWorksheet(EXAMPLES_SHEET);
  const exampleCard = cardNames[0] ?? 'Meu cartão';
  const exCols = [...CARD_IMPORT_COLUMNS, 'o que acontece'];
  examples.addRow(exCols).font = { bold: true };
  const day = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
  const exampleRows: (string | number | Date | null)[][] = [
    [exampleCard, day(2026, 10, 8), 'Mercado', 189.9, null, null, null, null, null, null, null, null, null, null, 'Compra à vista: 1 lançamento, na fatura que o fechamento do cartão definir.'],
    [exampleCard, day(2026, 9, 12), 'Notebook', 3000, 'total da compra', 10, 1, null, null, null, null, null, null, null, 'Parcelado em 10x, valor é o da compra toda: cria 10 parcelas de R$ 300,00, uma em cada fatura.'],
    [exampleCard, day(2026, 7, 20), 'Celular', 250, 'de cada parcela', 12, 4, day(2026, 10, 1), null, null, null, null, null, null, 'Em andamento: a fatura de 10/2026 mostra "Parcela 4 de 12" de R$ 250,00. Cria as parcelas 4 a 12 (9 lançamentos); a 1ª a 3ª não.'],
    [exampleCard, day(2026, 10, 5), 'Streaming', 55.9, null, null, null, null, null, null, 'mensal', null, null, null, 'Assinatura mensal: cria a compra repetida todo mês.'],
  ];
  exampleRows.forEach((r) => examples.addRow(r));
  examples.columns.forEach((c, i) => (c.width = i === 14 ? 80 : (COLUMN_SPECS[CARD_IMPORT_COLUMNS[i] as Column]?.width ?? 14)));
  for (let r = 2; r <= exampleRows.length + 1; r++) {
    examples.getCell(`B${r}`).numFmt = 'dd/mm/yyyy';
    examples.getCell(`D${r}`).numFmt = '#,##0.00';
    examples.getCell(`H${r}`).numFmt = 'mm/yyyy';
  }

  return wb;
}

/* --------------------------------- leitura --------------------------------- */

/** Texto → inteiro estrito ("10", "10x" ok; "10,5", "abc" não); vazio → null. `bad` indica texto inválido. */
function parseIntCell(raw: string): { value: number | null; bad: boolean } {
  const t = raw.trim().toLowerCase().replace(/x$/, '').trim();
  if (!t) return { value: null, bad: false };
  if (!/^\d+$/.test(t)) return { value: null, bad: true };
  return { value: Number(t), bad: false };
}

/** "2026-10-01" | "2026-10" | "10/2026" → "2026-10"; senão null. */
function parseInvoiceMonth(raw: string): string | null {
  let m = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(raw);
  if (m) return Number(m[2]) >= 1 && Number(m[2]) <= 12 ? `${m[1]}-${m[2]}` : null;
  m = /^(\d{1,2})\/(\d{4})$/.exec(raw);
  if (m) return Number(m[1]) >= 1 && Number(m[1]) <= 12 ? `${m[2]}-${m[1]!.padStart(2, '0')}` : null;
  return null;
}

const baseDescription = (d: string) => norm(d.replace(/\s*\(\d+\/\d+\)\s*$/, ''));

/* --------------------------------- preview --------------------------------- */

/**
 * Analisa a planilha: valida cada linha, calcula em que fatura cada parcela
 * cai e junta avisos (duplicidade, fatura já paga). Cada problema traz coluna,
 * o valor recebido e como corrigir.
 */
export async function previewCardImport(db: PrismaClient, userId: string, xlsx: string) {
  const records = await readSheet(xlsx, SHEET_SPEC);
  if (records.length === 0) {
    throw Errors.badRequest(
      `Não encontrei nenhuma compra na aba "${DATA_SHEET}". Preencha a partir da linha 2, logo abaixo dos cabeçalhos.`,
    );
  }
  if (records.length > IMPORT_MAX_ROWS) {
    throw Errors.badRequest(
      `A planilha tem ${records.length} compras e o limite é ${IMPORT_MAX_ROWS} por importação. Divida em mais de um arquivo.`,
    );
  }

  const [cards, categories, places, rules] = await Promise.all([
    db.creditCard.findMany({
      where: { userId, archived: false },
      select: { id: true, name: true, lastDigits: true, closingDay: true, dueDay: true },
    }),
    db.category.findMany({ where: { userId }, select: { id: true, name: true, kind: true, parentId: true } }),
    db.place.findMany({ where: { userId }, select: { id: true, name: true } }),
    db.categoryRule.findMany({
      where: { userId, active: true },
      orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
      select: { match: true, categoryId: true },
    }),
  ]);

  // cartão pelo rótulo completo ("Nubank (final 1234)") ou só pelo nome, quando o nome é único
  const cardByKey = new Map<string, CardRow>();
  const nameCount = new Map<string, number>();
  cards.forEach((c) => nameCount.set(norm(c.name), (nameCount.get(norm(c.name)) ?? 0) + 1));
  for (const c of cards) {
    cardByKey.set(norm(cardLabel(c)), c);
    if (nameCount.get(norm(c.name)) === 1) cardByKey.set(norm(c.name), c);
  }
  const cardNames = uniqueSorted(cards.map(cardLabel));
  const catByKindName = new Map(categories.map((c) => [categoryKey(c.kind as CategoryKind, c.name), c]));
  const catById = new Map(categories.map((c) => [c.id, c]));
  const expenseCategoryNames = leafCategoryNames(categories, 'EXPENSE');
  const placeByName = new Map(places.map((p) => [norm(p.name), p]));
  const placeNames = uniqueSorted(places.map((p) => p.name));

  const ruleCategory = (description: string) => {
    const hay = norm(description);
    for (const r of rules) {
      if (r.match && hay.includes(r.match)) {
        const cat = catById.get(r.categoryId);
        if (cat && cat.kind === 'EXPENSE') return cat;
      }
    }
    return null;
  };

  const today = todaySP();
  const cardOfRow = new Map<number, CardRow>(); // linha → cartão (para o resumo e as consultas de aviso)

  const rows: CardImportRow[] = records.map(({ line, values }) => {
    const get = (k: string) => (values[k] ?? '').trim();
    const issues: ImportIssue[] = [];
    const warnings: ImportIssue[] = [];
    const issue = (column: Column, message: string, hint: string | null = null) => issues.push({ column, message, hint });

    // ---- cartão ----
    const rawCard = get('cartao');
    const card = rawCard ? cardByKey.get(norm(rawCard)) : undefined;
    if (!rawCard) {
      issue('cartao', 'Cartão não informado.', optionsHint('Cartões disponíveis', cardNames, 'Você não tem cartões ativos cadastrados.'));
    } else if (!card) {
      // compara também com o nome puro ("Nubank"), senão o final do cartão atrapalha a sugestão
      const aliases = cards.flatMap((c) => [
        { alias: cardLabel(c), label: cardLabel(c) },
        { alias: c.name, label: cardLabel(c) },
      ]);
      const suggested = [...new Set(closeNames(rawCard, aliases.map((a) => a.alias)).map((a) => aliases.find((x) => x.alias === a)!.label))];
      issue(
        'cartao',
        `Cartão ${quote(rawCard)} não encontrado.`,
        suggested.length
          ? `Você quis dizer ${suggested.map(quote).join(' ou ')}?`
          : optionsHint('Cartões disponíveis', cardNames, 'Você não tem cartões ativos cadastrados.'),
      );
    } else {
      cardOfRow.set(line, card);
    }

    // ---- data da compra ----
    const purchaseDate = get('data_compra');
    let dateOk = false;
    if (!purchaseDate) {
      issue('data_compra', 'Data da compra não informada.', 'Preencha com a data da compra, como 27/09/2026.');
    } else if (!validIso(purchaseDate)) {
      issue(
        'data_compra',
        `${quote(showDate(purchaseDate))} não é uma data válida.`,
        'Use o formato dd/mm/aaaa, como 27/09/2026, e confira se o dia existe naquele mês.',
      );
    } else if (purchaseDate > addMonths(today, 1)) {
      issue('data_compra', `A data da compra (${showDate(purchaseDate)}) está no futuro.`, 'Confira o ano — compras no cartão são lançadas na data em que foram feitas.');
    } else {
      dateOk = true;
    }

    // ---- descrição ----
    const description = get('descricao');
    if (!description) {
      issue('descricao', 'Descrição não informada.', 'Escreva a descrição da compra como aparece na fatura.');
    } else if (description.length > 150) {
      issue('descricao', `A descrição tem ${description.length} caracteres e o máximo é 150.`, 'Encurte o texto — o NodePay ainda acrescenta "(parcela/total)" nas parcelas.');
    }

    // ---- parcelas ----
    const parsedInstallments = parseIntCell(get('parcelas'));
    let installments = 1;
    let installmentsOk = true;
    if (parsedInstallments.bad) {
      installmentsOk = false;
      issue('parcelas', `${quote(get('parcelas'))} não é um número de parcelas válido.`, 'Use um número inteiro de 1 a 60. Vazio significa à vista.');
    } else if (parsedInstallments.value != null) {
      installments = parsedInstallments.value;
      if (installments < 1 || installments > 60) {
        installmentsOk = false;
        issue('parcelas', `${installments} parcelas está fora do permitido (1 a 60).`, 'Use um número inteiro de 1 a 60. Vazio significa à vista.');
      }
    }

    // ---- parcela atual ----
    const parsedCurrent = parseIntCell(get('parcela_atual'));
    let current = 1;
    let currentOk = true;
    if (parsedCurrent.bad) {
      currentOk = false;
      issue('parcela_atual', `${quote(get('parcela_atual'))} não é um número de parcela válido.`, 'Use o número da parcela que aparece nesta fatura (ex.: 3 em "Parcela 3 de 10").');
    } else if (parsedCurrent.value != null) {
      current = parsedCurrent.value;
      if (current < 1) {
        currentOk = false;
        issue('parcela_atual', 'A parcela atual precisa ser 1 ou mais.', 'Use o número da parcela que aparece nesta fatura (ex.: 3 em "Parcela 3 de 10").');
      } else if (installmentsOk && current > installments) {
        currentOk = false;
        issue(
          'parcela_atual',
          `A parcela atual (${current}) é maior que o total de parcelas (${installments}).`,
          installments === 1
            ? 'Para compra à vista deixe parcela_atual em branco; se for parcelada, informe o total em "parcelas".'
            : `Informe a parcela como aparece na fatura (de 1 a ${installments}) ou corrija o total de parcelas.`,
        );
      }
    }

    // ---- valor + como ler o valor ----
    const rawValue = get('valor');
    const cents = parseAmount(rawValue);
    let amountOk = false;
    if (!rawValue) {
      issue('valor', 'Valor não informado.', 'Informe o valor em reais, como 199,90.');
    } else if (cents == null) {
      issue('valor', `${quote(rawValue)} não é um número válido.`, 'Use só números, com vírgula ou ponto nos centavos (ex.: 199,90). Remova letras e símbolos.');
    } else if (cents < 0) {
      issue(
        'valor',
        `O valor ${rawValue} é negativo.`,
        'Informe o valor sem sinal. Estornos, créditos e o pagamento da própria fatura não devem ser importados aqui — esses lançamentos têm tratamento próprio no app.',
      );
    } else if (cents === 0) {
      issue('valor', 'O valor é zero.', 'Informe um valor maior que zero.');
    } else {
      amountOk = true;
    }

    const rawMode = norm(get('valor_tipo'));
    let amountMode: 'total' | 'each' = 'total';
    if (rawMode) {
      if (/total/.test(rawMode)) amountMode = 'total';
      else if (/parcela|cada/.test(rawMode)) amountMode = 'each';
      else {
        issue('valor_tipo', `${quote(get('valor_tipo'))} não é uma opção válida.`, 'Use "total da compra" ou "de cada parcela".');
      }
    } else if (installmentsOk && installments > 1) {
      issue(
        'valor_tipo',
        `Compra em ${installments} parcelas: falta dizer se o valor é o total ou o de cada parcela.`,
        'Preencha "total da compra" (o NodePay divide pelas parcelas) ou "de cada parcela" (o NodePay multiplica). Na fatura, o valor mostrado costuma ser o de cada parcela.',
      );
    }
    // à vista não tem "de cada parcela": o valor é o da compra
    if (installments === 1) amountMode = 'total';

    // ---- recorrência ----
    const rawRecurrence = norm(get('recorrencia'));
    let recurrence: 'none' | 'MONTHLY' | 'WEEKLY' = 'none';
    if (rawRecurrence && !['nenhuma', 'nao', 'nenhum', 'n'].includes(rawRecurrence)) {
      if (rawRecurrence === 'mensal') recurrence = 'MONTHLY';
      else if (rawRecurrence === 'semanal') recurrence = 'WEEKLY';
      else issue('recorrencia', `${quote(get('recorrencia'))} não é uma opção válida.`, 'Use "nenhuma", "mensal" ou "semanal".');
    }
    const parsedOccurrences = parseIntCell(get('ocorrencias'));
    let occurrences: number | null = null;
    if (parsedOccurrences.bad || (parsedOccurrences.value != null && (parsedOccurrences.value < 1 || parsedOccurrences.value > 360))) {
      issue('ocorrencias', `${quote(get('ocorrencias'))} não é um número de ocorrências válido.`, 'Use um número inteiro de 1 a 360, ou deixe vazio para continuar sozinho.');
    } else {
      occurrences = parsedOccurrences.value;
    }
    if (recurrence !== 'none') {
      if (installmentsOk && installments > 1) {
        issue('recorrencia', 'Compra recorrente não combina com parcelamento.', 'Deixe "parcelas" vazio para uma assinatura que se repete, ou deixe "recorrencia" como nenhuma para uma compra parcelada.');
      } else if (currentOk && current > 1) {
        issue('recorrencia', 'Compra recorrente não usa "parcela_atual".', 'Deixe "parcela_atual" vazia numa assinatura.');
      }
    } else if (occurrences != null) {
      issue('ocorrencias', 'Ocorrências só valem junto com uma recorrência.', 'Escolha "mensal" ou "semanal" em "recorrencia", ou apague "ocorrencias".');
    }

    // ---- fatura esperada ----
    const rawInvoice = get('fatura');
    let expectedInvoice: string | null = null;
    if (rawInvoice) {
      expectedInvoice = parseInvoiceMonth(rawInvoice);
      if (!expectedInvoice) {
        issue('fatura', `${quote(showDate(rawInvoice))} não é um mês de fatura válido.`, 'Use mês/ano, como 10/2026.');
      }
    }

    // ---- categoria (compra no cartão é sempre despesa) ----
    let categoryName: string | null = get('categoria') || null;
    if (!categoryName && description) {
      const byRule = ruleCategory(description);
      if (byRule) categoryName = byRule.name;
    }
    if (categoryName && !catByKindName.has(categoryKey('EXPENSE', categoryName))) {
      if (catByKindName.has(categoryKey('INCOME', categoryName))) {
        issue(
          'categoria',
          `${quote(categoryName)} é uma categoria de receita, mas compra no cartão é sempre despesa.`,
          `Escolha uma categoria de despesa ou deixe em branco. ${optionsHint('Exemplos', expenseCategoryNames, 'Você não tem categorias de despesa cadastradas.', 5)}`,
        );
      } else {
        issue(
          'categoria',
          `Categoria ${quote(categoryName)} não existe entre as suas categorias de despesa.`,
          (didYouMean(categoryName, expenseCategoryNames) ??
            optionsHint('Exemplos de despesa', expenseCategoryNames, 'Você não tem categorias de despesa cadastradas.', 6)) + ' Ou deixe a categoria em branco.',
        );
      }
    }

    // ---- fornecedor/favorecido ----
    const placeName = get('local') || null;
    if (placeName && !placeByName.has(norm(placeName))) {
      issue(
        'local',
        `Fornecedor/favorecido ${quote(placeName)} não encontrado.`,
        (didYouMean(placeName, placeNames) ?? optionsHint('Cadastrados', placeNames, 'Você não tem fornecedores/favorecidos cadastrados.')) + ' Ou deixe em branco.',
      );
    }

    // ---- etiquetas e observações ----
    const tags = get('etiquetas')
      ? get('etiquetas')
          .split('|')
          .map((t) => t.trim())
          .filter(Boolean)
          .slice(0, 10)
      : [];
    const longTag = tags.find((t) => t.length > 24);
    if (longTag) issue('etiquetas', `A etiqueta ${quote(longTag)} tem mais de 24 caracteres.`, 'Encurte a etiqueta (máximo 24 caracteres).');
    const notes = get('observacoes') || null;
    if (notes && notes.length > 500) issue('observacoes', `A observação tem ${notes.length} caracteres e o máximo é 500.`, 'Encurte o texto.');

    // ---- plano: quais parcelas serão lançadas e em que fatura caem ----
    const plan: CardImportPlanItem[] = [];
    let totalAmount = cents != null && cents > 0 ? cents : 0;
    if (card && dateOk && amountOk && installmentsOk && currentOk && cents != null) {
      const cycle = { closingDay: card.closingDay, dueDay: card.dueDay };
      const total = amountMode === 'each' && installments > 1 ? cents * installments : cents;
      totalAmount = total;
      const parts = distribute(total, installments);
      const placements = invoicesForInstallments(purchaseDate, installments, cycle);
      // compra recorrente: mostra só a 1ª ocorrência (as demais seguem o mesmo ciclo)
      const from = recurrence === 'none' ? current - 1 : 0;
      const to = recurrence === 'none' ? installments : 1;
      for (let i = from; i < to; i++) {
        const p = placements[i]!;
        plan.push({
          number: i + 1,
          total: installments,
          amount: parts[i]!,
          competenceDate: addMonths(purchaseDate, i),
          invoiceMonth: p.referenceMonth.slice(0, 7),
          closingDate: p.closingDate,
          dueDate: p.dueDate,
        });
      }

      // a fatura que o usuário disse esperar tem que ser a que o ciclo do cartão define
      if (expectedInvoice && plan[0] && plan[0].invoiceMonth !== expectedInvoice) {
        const which = installments > 1 && recurrence === 'none' ? `a parcela ${plan[0].number}/${installments}` : 'esta compra';
        issue(
          'fatura',
          `Pelo ciclo do cartão ${quote(cardLabel(card))} (fecha dia ${card.closingDay}, vence dia ${card.dueDay}), ${which} cai na fatura de ${showMonth(plan[0].invoiceMonth)} (vence ${showDate(plan[0].dueDate)}), não na de ${showMonth(expectedInvoice)}.`,
          `Confira a data da compra${installments > 1 ? ' (em compra parcelada use a data da compra ORIGINAL, da parcela 1)' : ''}${installments > 1 ? ', a parcela atual' : ''} e o dia de fechamento cadastrado no cartão.`,
        );
      }
    }

    const draft: CardImportRow = {
      line,
      ok: issues.length === 0,
      error: issues.length ? issues.map((i) => i.message).join(' ') : null,
      issues,
      warnings,
      cardName: card ? cardLabel(card) : rawCard,
      purchaseDate,
      description,
      installments,
      currentInstallment: current,
      amountMode,
      inputAmount: cents != null && cents > 0 ? cents : 0,
      totalAmount,
      expectedInvoice,
      categoryName,
      placeName,
      recurrence,
      occurrences,
      tags,
      notes,
      plan,
    };
    return draft;
  });

  // ------------------------------ avisos (não bloqueiam) ------------------------------
  const okRows = rows.filter((r) => r.ok && r.plan.length > 0);

  // 1) a mesma compra repetida dentro da própria planilha
  const seen = new Map<string, number>();
  for (const r of okRows) {
    const key = [r.cardName, r.purchaseDate, baseDescription(r.description), r.inputAmount, r.installments, r.currentInstallment, r.amountMode].join('|');
    const first = seen.get(key);
    if (first != null) {
      r.warnings.push({
        column: 'descricao',
        message: `Igual à linha ${first} desta planilha (mesmo cartão, data, descrição e valor).`,
        hint: 'Se são duas compras iguais, siga; se foi repetida sem querer, apague uma das linhas.',
      });
    } else seen.set(key, r.line);
  }

  // 2) já existe no sistema / fatura já paga ou fechada
  const cardIds = [...new Set(okRows.map((r) => cardOfRow.get(r.line)!.id))];
  const invoiceInfo = new Map<string, { status: 'OPEN' | 'CLOSED' | 'PAID'; total: number }>();
  if (okRows.length > 0) {
    const firstDates = okRows.map((r) => r.plan[0]!.competenceDate).sort();
    const months = okRows.flatMap((r) => r.plan.map((p) => p.invoiceMonth)).sort();
    const [existing, invoices] = await Promise.all([
      db.transaction.findMany({
        where: {
          userId,
          type: 'CARD_EXPENSE',
          creditCardId: { in: cardIds },
          competenceDate: { gte: isoToDbDate(firstDates[0]!), lte: isoToDbDate(firstDates[firstDates.length - 1]!) },
        },
        select: { creditCardId: true, description: true, amount: true, competenceDate: true },
      }),
      db.invoice.findMany({
        where: {
          userId,
          creditCardId: { in: cardIds },
          referenceMonth: { gte: isoToDbDate(`${months[0]!}-01`), lte: isoToDbDate(`${months[months.length - 1]!}-01`) },
        },
        select: { creditCardId: true, referenceMonth: true, status: true, total: true },
      }),
    ]);
    for (const inv of invoices) {
      invoiceInfo.set(`${inv.creditCardId}|${dbDateToIso(inv.referenceMonth).slice(0, 7)}`, {
        status: inv.status as 'OPEN' | 'CLOSED' | 'PAID',
        total: nb(inv.total),
      });
    }

    for (const r of okRows) {
      const cardId = cardOfRow.get(r.line)!.id;
      const first = r.plan[0]!;
      const dup = existing.find(
        (e) =>
          e.creditCardId === cardId &&
          nb(e.amount) === first.amount &&
          dbDateToIso(e.competenceDate) === first.competenceDate &&
          baseDescription(e.description) === baseDescription(r.description),
      );
      if (dup) {
        r.warnings.push({
          column: 'descricao',
          message: `Já existe um lançamento parecido neste cartão: ${quote(dup.description)}, ${formatBRL(nb(dup.amount))} em ${showDate(dbDateToIso(dup.competenceDate))}.`,
          hint: 'Se esta fatura já foi importada, não importe de novo para não duplicar. Se for outra compra igual, pode seguir.',
        });
      }
      const flagged = new Set<string>();
      for (const p of r.plan) {
        const inv = invoiceInfo.get(`${cardId}|${p.invoiceMonth}`);
        if (inv && inv.status !== 'OPEN' && !flagged.has(p.invoiceMonth)) {
          flagged.add(p.invoiceMonth);
          r.warnings.push({
            column: 'fatura',
            message: `A fatura de ${showMonth(p.invoiceMonth)} deste cartão já está ${inv.status === 'PAID' ? 'paga' : 'fechada'}; esta compra será somada a ela.`,
            hint: inv.status === 'PAID' ? 'O total da fatura muda depois de paga e pode deixar de bater com o valor que você pagou.' : 'O total da fatura fechada muda com este lançamento.',
          });
        }
      }
    }
  }

  // ------------------------------ resumo por fatura ------------------------------
  const summary = new Map<string, CardImportInvoiceSummary>();
  for (const r of rows.filter((x) => x.ok)) {
    const card = cardOfRow.get(r.line)!;
    for (const p of r.plan) {
      const key = `${card.id}|${p.invoiceMonth}`;
      const cur =
        summary.get(key) ??
        ({
          cardName: cardLabel(card),
          referenceMonth: p.invoiceMonth,
          dueDate: p.dueDate,
          closingDate: p.closingDate,
          amount: 0,
          count: 0,
          existingStatus: invoiceInfo.get(key)?.status ?? null,
          existingTotal: invoiceInfo.get(key)?.total ?? null,
        } satisfies CardImportInvoiceSummary);
      cur.amount += p.amount;
      cur.count += 1;
      summary.set(key, cur);
    }
  }

  const valid = rows.filter((r) => r.ok).length;
  return {
    rows,
    total: rows.length,
    valid,
    invalid: rows.length - valid,
    warned: rows.filter((r) => r.ok && r.warnings.length > 0).length,
    invoices: [...summary.values()].sort((a, b) => a.cardName.localeCompare(b.cardName, 'pt-BR') || a.referenceMonth.localeCompare(b.referenceMonth)),
  };
}

/* ---------------------------------- commit --------------------------------- */

/** Ações usadas pelo commit — injetáveis para testar sem banco. */
export interface CardImportActions {
  create(body: CardEntryBody): Promise<{ transactions: { id: string }[] }>;
  /** apaga a compra inteira (todas as parcelas/ocorrências) a partir de um dos lançamentos */
  removeGroup(id: string): Promise<unknown>;
}

export interface CardCommitOptions {
  /**
   * Linhas da planilha (numeração do Excel) a importar. Só estas são criadas, e só elas
   * precisam estar válidas — o resto (com erro, duplicadas, de outra fatura…) fica de fora.
   * Ausente = a planilha inteira, que então precisa estar 100% válida.
   */
  lines?: number[];
  /** injetável para testar sem banco */
  actions?: CardImportActions;
}

/**
 * Reanalisa a planilha e cria cada compra escolhida pelo MESMO caminho da tela
 * (cada parcela na fatura certa). Se uma compra falhar no meio, desfaz as que
 * já tinham sido criadas — o que foi escolhido entra por inteiro ou não entra.
 */
export async function commitCardImport(db: PrismaClient, userId: string, xlsx: string, options: CardCommitOptions = {}) {
  const { lines, actions } = options;
  const preview = await previewCardImport(db, userId, xlsx);

  let chosen = preview.rows;
  if (lines) {
    const unknown = lines.filter((l) => !preview.rows.some((r) => r.line === l));
    if (unknown.length) {
      throw Errors.badRequest(`As linhas ${unknown.join(', ')} não existem na planilha enviada. Envie o arquivo de novo.`);
    }
    const wanted = new Set(lines);
    chosen = preview.rows.filter((r) => wanted.has(r.line));
    const bad = chosen.filter((r) => !r.ok);
    if (bad.length) {
      throw Errors.badRequest(
        `As linhas ${bad.map((r) => r.line).join(', ')} estão marcadas mas têm problema e não podem ser importadas. Desmarque-as ou corrija a planilha.`,
      );
    }
  } else if (preview.invalid > 0) {
    throw Errors.badRequest(
      `Há ${preview.invalid} linha(s) com problema. Envie o arquivo de novo para ver cada erro, corrija a planilha e tente outra vez.`,
    );
  }

  const [cards, categories, places] = await Promise.all([
    db.creditCard.findMany({
      where: { userId, archived: false },
      select: { id: true, name: true, lastDigits: true, closingDay: true, dueDay: true },
    }),
    db.category.findMany({ where: { userId }, select: { id: true, name: true, kind: true } }),
    db.place.findMany({ where: { userId }, select: { id: true, name: true } }),
  ]);
  const cardId = new Map<string, string>();
  for (const c of cards) cardId.set(norm(cardLabel(c)), c.id);
  const nameCount = new Map<string, number>();
  cards.forEach((c) => nameCount.set(norm(c.name), (nameCount.get(norm(c.name)) ?? 0) + 1));
  for (const c of cards) if (nameCount.get(norm(c.name)) === 1) cardId.set(norm(c.name), c.id);
  const catId = new Map(categories.map((c) => [categoryKey(c.kind as CategoryKind, c.name), c.id]));
  const placeId = new Map(places.map((p) => [norm(p.name), p.id]));

  const svc = new TransactionsService(db);
  const act: CardImportActions = actions ?? {
    create: (body) => svc.create(userId, body) as Promise<{ transactions: { id: string }[] }>,
    removeGroup: (id) => svc.remove({ userId }, id, 'group'),
  };

  const createdFirstIds: string[] = [];
  let created = 0;
  for (const r of chosen) {
    const eachInstallment = r.amountMode === 'each' && r.installments > 1;
    const body: CardEntryBody = {
      kind: 'card',
      amount: r.inputAmount,
      description: r.description,
      purchaseDate: r.purchaseDate,
      creditCardId: cardId.get(norm(r.cardName))!,
      categoryId: r.categoryName ? catId.get(categoryKey('EXPENSE', r.categoryName)) : undefined,
      installments: r.installments,
      amountIsPerInstallment: eachInstallment,
      startInstallment: r.currentInstallment > 1 ? r.currentInstallment : undefined,
      recurrence:
        r.recurrence === 'none'
          ? { mode: 'none' }
          : { mode: 'FIXED', frequency: r.recurrence, ...(r.occurrences != null ? { occurrences: r.occurrences } : {}) },
      notes: r.notes ?? undefined,
      tags: r.tags,
      placeId: r.placeName ? placeId.get(norm(r.placeName)) : undefined,
      includeInTotals: true,
    };
    try {
      const res = await act.create(body);
      createdFirstIds.push(res.transactions[0]!.id);
      created += res.transactions.length;
    } catch (e) {
      // desfaz o que já foi criado — a importação é tudo ou nada
      for (const id of createdFirstIds.reverse()) await act.removeGroup(id).catch(() => undefined);
      const reason = e instanceof Error ? e.message : 'erro desconhecido';
      throw Errors.badRequest(
        `A importação falhou na linha ${r.line} (${quote(r.description)}): ${reason}. Nada foi importado — as compras anteriores foram desfeitas. Corrija e tente de novo.`,
      );
    }
  }

  return { purchases: chosen.length, created };
}
