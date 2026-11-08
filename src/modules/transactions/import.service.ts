import type { PrismaClient } from '@prisma/client';
import ExcelJS from 'exceljs';
import {
  IMPORT_COLUMNS,
  IMPORT_MAX_ROWS,
  type ImportIssue,
  type ImportRow,
  todaySP,
} from '@nodepay/shared';
import { Errors } from '../../lib/errors.js';
import { numToBig } from '../../lib/money.js';
import { isoToDbDate } from '../../lib/date.js';
import {
  type CategoryKind,
  categoryKey,
  didYouMean,
  HELP_SHEET,
  KIND_LABEL,
  leafCategoryNames,
  LISTS_SHEET,
  norm,
  optionsHint,
  parseAmount,
  quote,
  readSheet,
  type SheetRecord,
  type SheetSpec,
  showDate,
  uniqueSorted,
  validIso,
} from './import-shared.js';

export type { SheetRecord } from './import-shared.js';

const DATA_SHEET = 'Lançamentos';
type Column = (typeof IMPORT_COLUMNS)[number];

/* ------------------------------ modelo (.xlsx) ----------------------------- */

const COLUMN_SPECS: Record<Column, { width: number; note: string; required: boolean }> = {
  data: { width: 14, required: true, note: 'Data do lançamento (dd/mm/aaaa).' },
  tipo: { width: 12, required: true, note: 'despesa ou receita — escolha na lista. Preencha ANTES da categoria.' },
  descricao: { width: 34, required: true, note: 'Descrição do lançamento.' },
  valor: { width: 14, required: true, note: 'Valor em reais, sempre positivo e maior que zero. Ex.: 199,90' },
  conta: { width: 24, required: true, note: 'Conta — escolha na lista (suas contas ativas).' },
  categoria: {
    width: 26,
    required: false,
    note: 'Categoria — a lista mostra só as do tipo escolhido (despesa ou receita). Em branco, as regras de categorização tentam preencher pela descrição.',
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

const REQUIRED_COLUMNS = IMPORT_COLUMNS.filter((c) => COLUMN_SPECS[c].required);

/**
 * Gera o modelo de importação já com validação de dados do Excel: contas,
 * categorias e fornecedores do próprio usuário viram menus suspensos que
 * rejeitam qualquer outro valor. A lista de categorias muda conforme o `tipo`
 * da linha (despesa ou receita). É uma foto do momento do download — quem
 * cadastrar algo novo precisa baixar o modelo de novo. O servidor revalida
 * tudo na importação (colar por cima ignora a validação do Excel).
 */
export async function buildImportTemplate(db: PrismaClient, userId: string): Promise<Buffer> {
  return Buffer.from(await (await buildImportWorkbook(db, userId)).xlsx.writeBuffer());
}

/**
 * O modelo como workbook, antes de virar arquivo. Quem precisa preencher linhas
 * deve fazê-lo aqui e gravar em seguida: reabrir um .xlsx e regravar faz o
 * exceljs sobrepor as faixas de validação, e o Excel passa a acusar arquivo corrompido.
 */
export async function buildImportWorkbook(db: PrismaClient, userId: string): Promise<ExcelJS.Workbook> {
  const [accounts, categories, places] = await Promise.all([
    db.account.findMany({ where: { userId, archived: false }, select: { name: true }, orderBy: { name: 'asc' } }),
    db.category.findMany({ where: { userId }, select: { id: true, name: true, kind: true, parentId: true } }),
    db.place.findMany({ where: { userId, archived: false }, select: { name: true }, orderBy: { name: 'asc' } }),
  ]);

  const accountNames = uniqueSorted(accounts.map((a) => a.name));
  const expenseNames = leafCategoryNames(categories, 'EXPENSE');
  const incomeNames = leafCategoryNames(categories, 'INCOME');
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
  // A..D = conta, categorias de despesa, categorias de receita, fornecedor; E fica
  // sempre vazia (serve de origem para uma lista sem opções).
  const lists = wb.addWorksheet(LISTS_SHEET, { state: 'hidden' });
  const listColumns: { letter: string; header: string; names: string[] }[] = [
    { letter: 'A', header: 'conta', names: accountNames },
    { letter: 'B', header: 'categoria_despesa', names: expenseNames },
    { letter: 'C', header: 'categoria_receita', names: incomeNames },
    { letter: 'D', header: 'local', names: placeNames },
  ];
  listColumns.forEach(({ header: title, names }, i) => {
    lists.getCell(1, i + 1).value = title;
    names.forEach((name, j) => (lists.getCell(j + 2, i + 1).value = name));
  });
  const listRange = (letter: string, count: number) =>
    count > 0 ? `${LISTS_SHEET}!$${letter}$2:$${letter}$${count + 1}` : `${LISTS_SHEET}!$E$2:$E$2`;
  const [accountList, expenseList, incomeList, placeList] = listColumns.map((c) => listRange(c.letter, c.names.length)) as [
    string,
    string,
    string,
    string,
  ];
  // Nomes definidos: a fórmula de validação da categoria alterna entre eles conforme o tipo.
  wb.definedNames.add(expenseList, 'categorias_despesa');
  wb.definedNames.add(incomeList, 'categorias_receita');

  const colLetter = (key: Column) => String.fromCharCode(65 + IMPORT_COLUMNS.indexOf(key));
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

  // Uma faixa por coluna (A2:A251). Cadastrar célula a célula faz o exceljs
  // gerar faixas sobrepostas (ordena "A10" antes de "A2"), e o Excel recusa
  // o arquivo por conter validações em conflito.
  const rangeOf = (key: Column) => `${colLetter(key)}2:${colLetter(key)}${lastRow}`;
  // `dataValidations.add(faixa, ...)` existe no exceljs mas não nas definições de tipo
  const dataValidations = (ws as unknown as { dataValidations: { add(range: string, v: ExcelJS.DataValidation): void } }).dataValidations;
  const validate = (key: Column, validation: ExcelJS.DataValidation) => dataValidations.add(rangeOf(key), validation);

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
  // lista vazia (ex.: nenhum fornecedor cadastrado) usa a coluna E, que é vazia de propósito
  validate('conta', listValidation(accountList, 'uma conta'));
  validate('local', listValidation(placeList, 'um fornecedor/favorecido'));
  // Fórmula relativa à 1ª célula da faixa: em F2 olha o tipo de B2, em F3 o de B3… Tipo em
  // branco cai na lista de despesas.
  validate(
    'categoria',
    listValidation(`IF($${colLetter('tipo')}2="receita",categorias_receita,categorias_despesa)`, 'uma categoria do tipo do lançamento'),
  );

  // ---- instruções ----
  const help = wb.addWorksheet(HELP_SHEET);
  help.getColumn(1).width = 110;
  const lines = [
    'Importação em massa de lançamentos',
    '',
    `1. Preencha a aba "${DATA_SHEET}" — uma linha por lançamento, no máximo ${IMPORT_MAX_ROWS} por importação.`,
    '2. Colunas com cabeçalho verde são obrigatórias; as cinzas são opcionais. Passe o mouse no cabeçalho para ver a dica.',
    '3. Conta, categoria e fornecedor/favorecido são menus suspensos com os SEUS cadastros — só aceitam valores da lista.',
    '4. Preencha o "tipo" (despesa ou receita) ANTES da categoria: o menu de categoria mostra só as categorias do tipo escolhido.',
    '5. O valor é sempre positivo; é o "tipo" que diz se o dinheiro sai ou entra.',
    '6. Cadastrou uma conta, categoria ou fornecedor novo? Baixe o modelo de novo para a lista incluí-lo.',
    '7. Colar valores de outra planilha ignora os menus suspensos; o NodePay confere tudo de novo e lista cada problema antes de importar.',
    '8. Salve o arquivo como .xlsx e envie em Configurações → Importação.',
  ];
  lines.forEach((text, i) => {
    const cell = help.getCell(i + 1, 1);
    cell.value = text;
    cell.alignment = { wrapText: true, vertical: 'top' };
    if (i === 0) cell.font = { bold: true, size: 14 };
  });

  return wb;
}

/* ------------------------------ leitura (.xlsx) ---------------------------- */

const SHEET_SPEC: SheetSpec = {
  dataSheet: DATA_SHEET,
  supportSheets: [LISTS_SHEET, HELP_SHEET],
  required: REQUIRED_COLUMNS,
  dateColumns: new Set(['data', 'data_pagamento']),
  otherTemplate: { label: 'fatura do cartão', tab: 'Fatura do cartão', required: ['cartao', 'data_compra', 'descricao', 'valor'] },
};

/** Lê a planilha (base64) e devolve as linhas preenchidas, com o número real da linha no Excel. */
export const readImportSheet = (base64: string): Promise<SheetRecord[]> => readSheet(base64, SHEET_SPEC);

/* ------------------------------ preview / commit --------------------------- */

/**
 * Analisa a planilha, validando cada linha contra as contas/categorias do
 * usuário. Cada problema vira um item de `issues` com a coluna, o valor que
 * veio na planilha e uma dica de como corrigir.
 */
export async function previewImport(db: PrismaClient, userId: string, xlsx: string) {
  const records = await readImportSheet(xlsx);
  if (records.length === 0) {
    throw Errors.badRequest(
      `Não encontrei nenhum lançamento na aba "${DATA_SHEET}". Preencha a partir da linha 2, logo abaixo dos cabeçalhos.`,
    );
  }
  if (records.length > IMPORT_MAX_ROWS) {
    throw Errors.badRequest(
      `A planilha tem ${records.length} lançamentos e o limite é ${IMPORT_MAX_ROWS} por importação. Divida em mais de um arquivo.`,
    );
  }

  const [accounts, categories, places, rules] = await Promise.all([
    db.account.findMany({ where: { userId, archived: false }, select: { id: true, name: true } }),
    db.category.findMany({ where: { userId }, select: { id: true, name: true, kind: true, parentId: true } }),
    db.place.findMany({ where: { userId }, select: { id: true, name: true } }),
    db.categoryRule.findMany({
      where: { userId, active: true },
      orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
      select: { match: true, categoryId: true },
    }),
  ]);
  const accByName = new Map(accounts.map((a) => [norm(a.name), a]));
  // categoria é única por (tipo, nome): "Outros" pode existir em despesa e em receita
  const catByKindName = new Map(categories.map((c) => [categoryKey(c.kind as CategoryKind, c.name), c]));
  const catById = new Map(categories.map((c) => [c.id, c]));
  const placeByName = new Map(places.map((p) => [norm(p.name), p]));

  // nomes para dica ("você quis dizer…", "opções disponíveis…")
  const accountNames = uniqueSorted(accounts.map((a) => a.name));
  const placeNames = uniqueSorted(places.map((p) => p.name));
  const categoryNames: Record<CategoryKind, string[]> = {
    EXPENSE: leafCategoryNames(categories, 'EXPENSE'),
    INCOME: leafCategoryNames(categories, 'INCOME'),
  };
  const anyCategoryNames = uniqueSorted([...categoryNames.EXPENSE, ...categoryNames.INCOME]);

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
    const issues: ImportIssue[] = [];
    const issue = (column: Column, message: string, hint: string | null = null) => issues.push({ column, message, hint });

    const rawPago = norm(get('pago'));
    const draft: ImportRow = {
      line,
      ok: false,
      error: null,
      issues,
      date: get('data'),
      direction: 'expense',
      description: get('descricao'),
      amount: 0,
      accountName: get('conta'),
      categoryName: get('categoria') || null,
      paid: /^(s|sim|1|true|yes)$/.test(rawPago),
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

    // data
    if (!draft.date) {
      issue('data', 'Data não informada.', 'Preencha com uma data, como 27/09/2026.');
    } else if (!validIso(draft.date)) {
      issue(
        'data',
        `${quote(showDate(draft.date))} não é uma data válida.`,
        'Use o formato dd/mm/aaaa, como 27/09/2026, e confira se o dia existe naquele mês.',
      );
    }

    // data de pagamento (opcional — vazia usa a mesma data do lançamento)
    const rawPayDate = get('data_pagamento');
    if (rawPayDate && !validIso(rawPayDate)) {
      issue(
        'data_pagamento',
        `${quote(showDate(rawPayDate))} não é uma data de pagamento válida.`,
        'Use dd/mm/aaaa ou deixe em branco para usar a data do lançamento.',
      );
    }

    // tipo
    const rawTipo = get('tipo');
    const tipo = norm(rawTipo);
    let tipoOk = true;
    if (['despesa', 'expense', 'saida'].includes(tipo)) draft.direction = 'expense';
    else if (['receita', 'income', 'entrada'].includes(tipo)) draft.direction = 'income';
    else {
      tipoOk = false;
      issue('tipo', rawTipo ? `Tipo ${quote(rawTipo)} não reconhecido.` : 'Tipo não informado.', 'Use "despesa" ou "receita".');
    }

    // descrição
    if (!draft.description) {
      issue('descricao', 'Descrição não informada.', 'Escreva o que foi esse lançamento, por exemplo "Mercado do mês".');
    }

    // valor
    const rawValor = get('valor');
    const cents = parseAmount(rawValor);
    if (!rawValor) {
      issue('valor', 'Valor não informado.', 'Informe o valor em reais, como 199,90.');
    } else if (cents == null) {
      issue(
        'valor',
        `${quote(rawValor)} não é um número válido.`,
        'Use só números, com vírgula ou ponto nos centavos (ex.: 199,90). Remova letras e símbolos.',
      );
    } else if (cents < 0) {
      issue(
        'valor',
        `O valor ${rawValor} é negativo.`,
        'Informe o valor sem sinal: a coluna "tipo" (despesa/receita) já diz se o dinheiro sai ou entra. Pagamento de fatura de cartão não deve ser importado aqui — pague a fatura pelo app.',
      );
    } else if (cents === 0) {
      issue('valor', 'O valor é zero.', 'Informe um valor maior que zero.');
    } else {
      draft.amount = cents;
    }

    // conta
    if (!draft.accountName) {
      issue('conta', 'Conta não informada.', optionsHint('Contas disponíveis', accountNames, 'Você não tem contas ativas cadastradas.'));
    } else if (!accByName.has(norm(draft.accountName))) {
      issue(
        'conta',
        `Conta ${quote(draft.accountName)} não encontrada.`,
        didYouMean(draft.accountName, accountNames) ??
          optionsHint('Contas disponíveis', accountNames, 'Você não tem contas ativas cadastradas.'),
      );
    }

    // categoria (opcional). Sem categoria na planilha → tenta as regras de
    // auto-categorização pela descrição.
    const kind: CategoryKind = draft.direction === 'income' ? 'INCOME' : 'EXPENSE';
    if (!draft.categoryName && draft.description && tipoOk) {
      const byRule = ruleCategory(draft.description, kind);
      if (byRule) draft.categoryName = byRule.name;
    }
    if (draft.categoryName) {
      const name = draft.categoryName;
      const existsAsKind = catByKindName.has(categoryKey(kind, name));
      const otherKind: CategoryKind = kind === 'EXPENSE' ? 'INCOME' : 'EXPENSE';
      const existsAsOther = catByKindName.has(categoryKey(otherKind, name));

      if (!tipoOk) {
        // sem saber o tipo não dá para checar despesa x receita — só se a categoria existe de algum tipo
        if (!existsAsKind && !existsAsOther) {
          issue('categoria', `Categoria ${quote(name)} não existe.`, didYouMean(name, anyCategoryNames));
        }
      } else if (!existsAsKind && existsAsOther) {
        issue(
          'categoria',
          `${quote(name)} é uma categoria de ${KIND_LABEL[otherKind]}, mas este lançamento é uma ${KIND_LABEL[kind]}.`,
          `Escolha uma categoria de ${KIND_LABEL[kind]}, deixe em branco ou cadastre ${quote(name)} também como categoria de ${KIND_LABEL[kind]} (menu Categorias). ` +
            optionsHint(`Exemplos de ${KIND_LABEL[kind]}`, categoryNames[kind], `Você não tem categorias de ${KIND_LABEL[kind]} cadastradas.`, 5),
        );
      } else if (!existsAsKind) {
        issue(
          'categoria',
          `Categoria ${quote(name)} não existe entre as suas categorias de ${KIND_LABEL[kind]}.`,
          (didYouMean(name, categoryNames[kind]) ??
            optionsHint(`Exemplos de ${KIND_LABEL[kind]}`, categoryNames[kind], `Você não tem categorias de ${KIND_LABEL[kind]} cadastradas.`, 6)) +
            ' Ou deixe a categoria em branco.',
        );
      }
    }

    // fornecedor/favorecido (opcional) — precisa já existir, igual à categoria
    if (draft.placeName && !placeByName.has(norm(draft.placeName))) {
      issue(
        'local',
        `Fornecedor/favorecido ${quote(draft.placeName)} não encontrado.`,
        (didYouMean(draft.placeName, placeNames) ?? optionsHint('Cadastrados', placeNames, 'Você não tem fornecedores/favorecidos cadastrados.')) +
          ' Ou deixe em branco.',
      );
    }

    // pago (em branco = pendente; qualquer outra coisa precisa ser sim/não)
    if (rawPago && !/^(s|sim|1|true|yes|n|nao|0|false|no)$/.test(rawPago)) {
      issue('pago', `${quote(get('pago'))} não é um valor válido para "pago".`, 'Use "sim" (já foi pago/recebido) ou "não" (ainda pendente).');
    }

    draft.ok = issues.length === 0;
    draft.error = issues.length ? issues.map((i) => i.message).join(' ') : null;
    return draft;
  });

  const valid = rows.filter((r) => r.ok).length;
  return { rows, total: rows.length, valid, invalid: rows.length - valid };
}

/** Reanalisa a planilha, exige 100% válida e insere. */
export async function commitImport(db: PrismaClient, userId: string, xlsx: string) {
  const preview = await previewImport(db, userId, xlsx);
  if (preview.invalid > 0) {
    throw Errors.badRequest(
      `Há ${preview.invalid} linha(s) com problema. Envie o arquivo de novo para ver cada erro, corrija a planilha e tente outra vez.`,
    );
  }

  const [accounts, categories, places] = await Promise.all([
    db.account.findMany({ where: { userId }, select: { id: true, name: true } }),
    db.category.findMany({ where: { userId }, select: { id: true, name: true, kind: true } }),
    db.place.findMany({ where: { userId }, select: { id: true, name: true } }),
  ]);
  const accId = new Map(accounts.map((a) => [norm(a.name), a.id]));
  const catId = new Map(categories.map((c) => [categoryKey(c.kind as CategoryKind, c.name), c.id]));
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
          // igual à tela de novo lançamento: lançamento pago já nasce com o valor pago preenchido
          paidAmount: numToBig(r.paid ? r.amount : 0),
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

