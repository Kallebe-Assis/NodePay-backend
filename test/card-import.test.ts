import type { PrismaClient } from '@prisma/client';
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import {
  buildCardImportWorkbook,
  commitCardImport,
  previewCardImport,
  type CardImportActions,
} from '../src/modules/transactions/card-import.service.js';

interface Opts {
  existingTx?: { creditCardId: string; description: string; amount: bigint; competenceDate: Date }[];
  invoices?: { creditCardId: string; referenceMonth: Date; status: string; total: bigint }[];
  rules?: { match: string; categoryId: string }[];
}

/** Banco falso: Nubank fecha dia 20 / vence 27; Inter fecha dia 10 / vence 17. */
function fakeDb(o: Opts = {}) {
  return {
    creditCard: {
      findMany: async () => [
        { id: 'k1', name: 'Nubank', lastDigits: '1234', closingDay: 20, dueDay: 27 },
        { id: 'k2', name: 'Inter', lastDigits: null, closingDay: 10, dueDay: 17 },
      ],
    },
    category: {
      findMany: async () => [
        { id: 'c-alim', name: 'Alimentação', kind: 'EXPENSE', parentId: null },
        { id: 'c-merc', name: 'Mercado', kind: 'EXPENSE', parentId: 'c-alim' },
        { id: 'c-sal', name: 'Salário', kind: 'INCOME', parentId: null },
      ],
    },
    place: { findMany: async () => [{ id: 'p1', name: 'Supermercado Extra' }] },
    categoryRule: { findMany: async () => o.rules ?? [] },
    transaction: { findMany: async () => o.existingTx ?? [] },
    invoice: { findMany: async () => o.invoices ?? [] },
  } as unknown as PrismaClient;
}

type Cell = string | number | Date | null;
const day = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));

/** Colunas: A cartao, B data_compra, C descricao, D valor, E valor_tipo, F parcelas, G parcela_atual, H fatura, I categoria, J local, K recorrencia, L ocorrencias, M etiquetas, N observacoes */
async function filled(rows: Cell[][]): Promise<string> {
  const wb = await buildCardImportWorkbook(fakeDb(), 'u1'); // preenche ANTES de gravar
  const ws = wb.getWorksheet('Fatura')!;
  rows.forEach((row, i) => row.forEach((value, j) => value !== null && (ws.getCell(i + 2, j + 1).value = value)));
  return Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
}

const NU = 'Nubank (final 1234)';

describe('modelo da fatura do cartão (.xlsx)', () => {
  it('traz abas de apoio e menus suspensos com os cartões do usuário', async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await (await buildCardImportWorkbook(fakeDb(), 'u1')).xlsx.writeBuffer()) as unknown as ExcelJS.Buffer);

    expect(wb.worksheets.map((w) => [w.name, w.state])).toEqual([
      ['Fatura', 'visible'],
      ['Listas', 'hidden'],
      ['Instruções', 'visible'],
      ['Exemplos', 'visible'],
    ]);
    const ws = wb.getWorksheet('Fatura')!;
    expect(ws.getRow(1).values).toEqual([
      undefined, 'cartao', 'data_compra', 'descricao', 'valor', 'valor_tipo', 'parcelas', 'parcela_atual', 'fatura',
      'categoria', 'local', 'recorrencia', 'ocorrencias', 'etiquetas', 'observacoes',
    ]);
    expect(ws.getCell('A2').dataValidation).toMatchObject({ type: 'list', formulae: ['Listas!$A$2:$A$3'] });
    expect(ws.getCell('E2').dataValidation).toMatchObject({ type: 'list', formulae: ['"total da compra,de cada parcela"'] });
    expect(ws.getCell('F2').dataValidation).toMatchObject({ type: 'whole', formulae: [1, 60] });
    expect(ws.getCell('G251').dataValidation.type).toBe('whole');
    expect(ws.getCell('K2').dataValidation).toMatchObject({ type: 'list', formulae: ['"nenhuma,mensal,semanal"'] });
    // só categorias de despesa folha: Salário (receita) e Alimentação (tem subcategoria) ficam de fora
    const lists = wb.getWorksheet('Listas')!;
    expect(lists.getColumn(1).values.slice(2)).toEqual(['Inter', 'Nubank (final 1234)']);
    expect(lists.getColumn(2).values.slice(2)).toEqual(['Mercado']);
  });
});

describe('prévia da fatura: cálculo das parcelas e das faturas', () => {
  it('compra à vista cai na fatura definida pelo fechamento do cartão', async () => {
    // Nubank fecha dia 20: dia 8 → fatura de outubro (vence 27/10); dia 25 → novembro (vence 27/11)
    const xlsx = await filled([
      [NU, day(2026, 10, 8), 'Mercado', 189.9],
      ['Nubank', day(2026, 10, 25), 'Farmácia', 50], // só o nome, pois é único
    ]);
    const res = await previewCardImport(fakeDb(), 'u1', xlsx);
    expect(res).toMatchObject({ total: 2, valid: 2, invalid: 0 });
    expect(res.rows[0]).toMatchObject({ line: 2, installments: 1, totalAmount: 18990, cardName: NU });
    expect(res.rows[0]!.plan).toEqual([
      { number: 1, total: 1, amount: 18990, competenceDate: '2026-10-08', invoiceMonth: '2026-10', closingDate: '2026-10-20', dueDate: '2026-10-27' },
    ]);
    expect(res.rows[1]!.plan[0]).toMatchObject({ invoiceMonth: '2026-11', dueDate: '2026-11-27' });
  });

  it('parcelado com valor TOTAL: divide entre as parcelas, cada uma na sua fatura', async () => {
    const xlsx = await filled([[NU, day(2026, 9, 12), 'Notebook', 3000, 'total da compra', 10, 1]]);
    const [row] = (await previewCardImport(fakeDb(), 'u1', xlsx)).rows;
    expect(row).toMatchObject({ ok: true, installments: 10, currentInstallment: 1, amountMode: 'total', inputAmount: 300000, totalAmount: 300000 });
    expect(row!.plan).toHaveLength(10);
    expect(row!.plan.every((p) => p.amount === 30000)).toBe(true);
    expect(row!.plan.map((p) => p.invoiceMonth)).toEqual([
      '2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02', '2027-03', '2027-04', '2027-05', '2027-06',
    ]);
    expect(row!.plan[1]).toMatchObject({ number: 2, competenceDate: '2026-10-12' });
  });

  it('valor total que não divide certo: a sobra de centavos vai para as primeiras parcelas', async () => {
    const xlsx = await filled([[NU, day(2026, 9, 12), 'Cadeira', 100, 'total', 3]]);
    const [row] = (await previewCardImport(fakeDb(), 'u1', xlsx)).rows;
    expect(row!.plan.map((p) => p.amount)).toEqual([3334, 3333, 3333]);
  });

  it('parcelamento em andamento com valor DE CADA PARCELA: lança da parcela atual até a última', async () => {
    // compra original 20/07 (fecha dia 20 → fatura de julho); a parcela 4 cai em outubro
    const xlsx = await filled([[NU, day(2026, 7, 20), 'Celular', 250, 'de cada parcela', 12, 4, day(2026, 10, 1)]]);
    const [row] = (await previewCardImport(fakeDb(), 'u1', xlsx)).rows;
    expect(row).toMatchObject({ ok: true, currentInstallment: 4, amountMode: 'each', inputAmount: 25000, totalAmount: 300000, expectedInvoice: '2026-10' });
    expect(row!.plan.map((p) => p.number)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12]); // 9 lançamentos; a 1ª a 3ª não existem
    expect(row!.plan[0]).toMatchObject({ invoiceMonth: '2026-10', competenceDate: '2026-10-20', dueDate: '2026-10-27' });
    expect(row!.plan[8]).toMatchObject({ invoiceMonth: '2027-06' });
    expect(row!.plan.every((p) => p.amount === 25000)).toBe(true);
  });

  it('fatura esperada que não bate com o ciclo do cartão vira erro explicado', async () => {
    const xlsx = await filled([[NU, day(2026, 7, 20), 'Celular', 250, 'de cada parcela', 12, 4, '09/2026']]);
    const [row] = (await previewCardImport(fakeDb(), 'u1', xlsx)).rows;
    expect(row!.ok).toBe(false);
    const [issue] = row!.issues;
    expect(issue!.column).toBe('fatura');
    expect(issue!.message).toContain('fecha dia 20, vence dia 27');
    expect(issue!.message).toContain('a parcela 4/12 cai na fatura de 10/2026 (vence 27/10/2026), não na de 09/2026');
    expect(issue!.hint).toContain('data da compra ORIGINAL');
  });

  it('assinatura recorrente mostra só a primeira ocorrência', async () => {
    const xlsx = await filled([[NU, day(2026, 10, 5), 'Streaming', 55.9, null, null, null, null, null, null, 'mensal', 6]]);
    const [row] = (await previewCardImport(fakeDb(), 'u1', xlsx)).rows;
    expect(row).toMatchObject({ ok: true, recurrence: 'MONTHLY', occurrences: 6, installments: 1 });
    expect(row!.plan).toHaveLength(1);
  });

  it('soma por fatura, para conferir com o total da fatura real', async () => {
    const xlsx = await filled([
      [NU, day(2026, 10, 8), 'Mercado', 100],
      [NU, day(2026, 10, 9), 'Padaria', 50.5],
      [NU, day(2026, 9, 25), 'Notebook', 200, 'total', 2], // 25/09 já é depois do fechamento: parcelas em out e nov
      ['Inter', day(2026, 10, 8), 'Cinema', 40],
    ]);
    const res = await previewCardImport(fakeDb(), 'u1', xlsx);
    expect(res.invoices).toEqual([
      { cardName: 'Inter', referenceMonth: '2026-10', dueDate: '2026-10-17', closingDate: '2026-10-10', amount: 4000, count: 1, existingStatus: null, existingTotal: null },
      { cardName: NU, referenceMonth: '2026-10', dueDate: '2026-10-27', closingDate: '2026-10-20', amount: 25050, count: 3, existingStatus: null, existingTotal: null },
      { cardName: NU, referenceMonth: '2026-11', dueDate: '2026-11-27', closingDate: '2026-11-20', amount: 10000, count: 1, existingStatus: null, existingTotal: null },
    ]);
  });
});

describe('prévia da fatura: erros explicados', () => {
  it('compra parcelada exige dizer se o valor é o total ou o de cada parcela', async () => {
    const xlsx = await filled([[NU, day(2026, 9, 12), 'Notebook', 3000, null, 10]]);
    const [row] = (await previewCardImport(fakeDb(), 'u1', xlsx)).rows;
    expect(row!.issues).toHaveLength(1);
    expect(row!.issues[0]).toMatchObject({
      column: 'valor_tipo',
      message: 'Compra em 10 parcelas: falta dizer se o valor é o total ou o de cada parcela.',
    });
    expect(row!.issues[0]!.hint).toContain('"total da compra"');
  });

  it('valida parcelas, parcela atual, recorrência e ocorrências', async () => {
    const xlsx = await filled([
      [NU, day(2026, 9, 12), 'A', 10, 'total', 70], // parcelas fora de 1..60
      [NU, day(2026, 9, 12), 'B', 10, 'total', 3, 5], // atual > total
      [NU, day(2026, 9, 12), 'C', 10, 'total', 3, null, null, null, null, 'mensal'], // recorrência + parcelas
      [NU, day(2026, 9, 12), 'D', 10, null, null, null, null, null, null, null, 4], // ocorrências sem recorrência
      [NU, day(2026, 9, 12), 'E', 10, null, 'abc'], // parcelas não numérico
    ]);
    const { rows } = await previewCardImport(fakeDb(), 'u1', xlsx);
    expect(rows[0]!.issues[0]!.message).toBe('70 parcelas está fora do permitido (1 a 60).');
    expect(rows[1]!.issues[0]).toMatchObject({ column: 'parcela_atual', message: 'A parcela atual (5) é maior que o total de parcelas (3).' });
    expect(rows[2]!.issues[0]).toMatchObject({ column: 'recorrencia', message: 'Compra recorrente não combina com parcelamento.' });
    expect(rows[3]!.issues[0]).toMatchObject({ column: 'ocorrencias', message: 'Ocorrências só valem junto com uma recorrência.' });
    expect(rows[4]!.issues[0]!.message).toBe('"abc" não é um número de parcelas válido.');
  });

  it('cartão inexistente sugere o nome parecido; valor negativo explica; categoria de receita é recusada', async () => {
    const xlsx = await filled([
      ['Nubanc', day(2026, 10, 8), 'X', 10],
      [NU, day(2026, 10, 8), 'Estorno', -50],
      [NU, day(2026, 10, 8), 'Y', 10, null, null, null, null, 'Salário'],
      [NU, day(2026, 10, 8), 'Z', 10, null, null, null, null, 'Mercadoo', 'Loja Fantasma'],
    ]);
    const { rows } = await previewCardImport(fakeDb(), 'u1', xlsx);
    expect(rows[0]!.issues[0]).toMatchObject({ column: 'cartao', message: 'Cartão "Nubanc" não encontrado.', hint: 'Você quis dizer "Nubank (final 1234)"?' });
    expect(rows[1]!.issues[0]!.message).toBe('O valor -50 é negativo.');
    expect(rows[1]!.issues[0]!.hint).toContain('pagamento da própria fatura');
    expect(rows[2]!.issues[0]!.message).toBe('"Salário" é uma categoria de receita, mas compra no cartão é sempre despesa.');
    expect(rows[3]!.issues.map((i) => i.column)).toEqual(['categoria', 'local']);
    expect(rows[3]!.issues[0]!.hint).toContain('Você quis dizer "Mercado"?');
  });

  it('data inválida e data no futuro', async () => {
    const xlsx = await filled([['Nubank', '31/02/2026', 'X', 10], ['Nubank', day(2030, 1, 1), 'Y', 10]]);
    const { rows } = await previewCardImport(fakeDb(), 'u1', xlsx);
    expect(rows[0]!.issues[0]!.message).toBe('"31/02/2026" não é uma data válida.');
    expect(rows[1]!.issues[0]!.message).toContain('está no futuro');
  });

  it('usa a regra de categorização quando a categoria está em branco', async () => {
    const xlsx = await filled([[NU, day(2026, 10, 8), 'Compra no mercado', 10]]);
    const res = await previewCardImport(fakeDb({ rules: [{ match: 'mercado', categoryId: 'c-merc' }] }), 'u1', xlsx);
    expect(res.rows[0]).toMatchObject({ ok: true, categoryName: 'Mercado' });
  });
});

describe('prévia da fatura: avisos que não bloqueiam', () => {
  it('avisa quando o mesmo lançamento já existe no cartão', async () => {
    const xlsx = await filled([[NU, day(2026, 10, 8), 'Mercado', 189.9]]);
    const db = fakeDb({ existingTx: [{ creditCardId: 'k1', description: 'Mercado', amount: 18990n, competenceDate: day(2026, 10, 8) }] });
    const res = await previewCardImport(db, 'u1', xlsx);
    expect(res).toMatchObject({ valid: 1, invalid: 0, warned: 1 });
    expect(res.rows[0]!.warnings[0]!.message.replace(/ /g, ' ')).toBe('Já existe um lançamento parecido neste cartão: "Mercado", R$ 189,90 em 08/10/2026.');
  });

  it('reconhece parcela já existente mesmo com o sufixo (n/m) na descrição', async () => {
    const xlsx = await filled([[NU, day(2026, 7, 20), 'Celular', 250, 'de cada parcela', 12, 4]]);
    const db = fakeDb({ existingTx: [{ creditCardId: 'k1', description: 'Celular (4/12)', amount: 25000n, competenceDate: day(2026, 10, 20) }] });
    expect((await previewCardImport(db, 'u1', xlsx)).warned).toBe(1);
  });

  it('avisa linha repetida na própria planilha', async () => {
    const xlsx = await filled([[NU, day(2026, 10, 8), 'Café', 12], [NU, day(2026, 10, 8), 'Café', 12]]);
    const res = await previewCardImport(fakeDb(), 'u1', xlsx);
    expect(res.rows[0]!.warnings).toHaveLength(0);
    expect(res.rows[1]!.warnings[0]!.message).toContain('Igual à linha 2 desta planilha');
  });

  it('avisa quando a fatura de destino já está paga', async () => {
    const xlsx = await filled([[NU, day(2026, 10, 8), 'Mercado', 100]]);
    const db = fakeDb({ invoices: [{ creditCardId: 'k1', referenceMonth: day(2026, 10, 1), status: 'PAID', total: 500000n }] });
    const res = await previewCardImport(db, 'u1', xlsx);
    expect(res.rows[0]!.warnings[0]!.message).toBe('A fatura de 10/2026 deste cartão já está paga; esta compra será somada a ela.');
    expect(res.invoices[0]).toMatchObject({ existingStatus: 'PAID', existingTotal: 500000 });
  });
});

describe('importação da fatura (commit)', () => {
  function actions() {
    const bodies: Parameters<CardImportActions['create']>[0][] = [];
    const removed: string[] = [];
    let failOn: number | null = null;
    const impl: CardImportActions = {
      create: async (body) => {
        if (failOn === bodies.length) throw new Error('banco indisponível');
        bodies.push(body);
        return { transactions: [{ id: `t${bodies.length}` }, { id: `t${bodies.length}b` }] };
      },
      removeGroup: async (id) => void removed.push(id),
    };
    return { impl, bodies, removed, failAt: (n: number) => (failOn = n) };
  }

  it('cria cada compra pelo caminho da tela, com o modo de valor e a parcela inicial certos', async () => {
    const a = actions();
    const xlsx = await filled([
      [NU, day(2026, 10, 8), 'Mercado', 189.9, null, null, null, null, 'Mercado', 'Supermercado Extra', null, null, 'casa|mensal', 'obs'],
      [NU, day(2026, 7, 20), 'Celular', 250, 'de cada parcela', 12, 4],
      [NU, day(2026, 9, 12), 'Notebook', 3000, 'total da compra', 10],
      [NU, day(2026, 10, 5), 'Streaming', 55.9, null, null, null, null, null, null, 'mensal', 6],
    ]);
    const res = await commitCardImport(fakeDb(), 'u1', xlsx, { actions: a.impl });
    expect(res).toEqual({ purchases: 4, created: 8 });

    expect(a.bodies[0]).toMatchObject({
      kind: 'card', amount: 18990, description: 'Mercado', purchaseDate: '2026-10-08', creditCardId: 'k1', categoryId: 'c-merc',
      placeId: 'p1', installments: 1, amountIsPerInstallment: false, recurrence: { mode: 'none' }, tags: ['casa', 'mensal'], notes: 'obs', includeInTotals: true,
    });
    expect(a.bodies[0]!.startInstallment).toBeUndefined();
    expect(a.bodies[1]).toMatchObject({ amount: 25000, installments: 12, amountIsPerInstallment: true, startInstallment: 4, purchaseDate: '2026-07-20' });
    expect(a.bodies[2]).toMatchObject({ amount: 300000, installments: 10, amountIsPerInstallment: false });
    expect(a.bodies[3]).toMatchObject({ recurrence: { mode: 'FIXED', frequency: 'MONTHLY', occurrences: 6 } });
  });

  it('é tudo ou nada: se uma compra falha, desfaz as anteriores', async () => {
    const a = actions();
    a.failAt(2); // a 3ª compra falha
    const xlsx = await filled([[NU, day(2026, 10, 1), 'A', 1], [NU, day(2026, 10, 2), 'B', 2], [NU, day(2026, 10, 3), 'C', 3]]);
    await expect(commitCardImport(fakeDb(), 'u1', xlsx, { actions: a.impl })).rejects.toThrow(/falhou na linha 4 \("C"\): banco indisponível\. Nada foi importado/);
    expect(a.removed.sort()).toEqual(['t1', 't2']);
  });

  it('importa só as compras escolhidas, mesmo havendo outras linhas com erro ou aviso', async () => {
    const a = actions();
    const xlsx = await filled([
      [NU, day(2026, 10, 1), 'Escolhida 1', 10],
      ['Banco X', day(2026, 10, 2), 'Com erro', 20], // linha 3: inválida e não marcada
      [NU, day(2026, 10, 3), 'Fora da escolha', 30], // linha 4: válida, mas não marcada
      [NU, day(2026, 10, 4), 'Escolhida 2', 40],
    ]);
    const res = await commitCardImport(fakeDb(), 'u1', xlsx, { lines: [2, 5], actions: a.impl });
    expect(res.purchases).toBe(2);
    expect(a.bodies.map((b) => b.description)).toEqual(['Escolhida 1', 'Escolhida 2']);
  });

  it('recusa uma linha marcada que tem problema, ou que não existe na planilha', async () => {
    const a = actions();
    const xlsx = await filled([[NU, day(2026, 10, 1), 'Boa', 10], ['Banco X', day(2026, 10, 2), 'Ruim', 20]]);
    await expect(commitCardImport(fakeDb(), 'u1', xlsx, { lines: [2, 3], actions: a.impl })).rejects.toThrow(
      /As linhas 3 estão marcadas mas têm problema/,
    );
    await expect(commitCardImport(fakeDb(), 'u1', xlsx, { lines: [2, 99], actions: a.impl })).rejects.toThrow(
      /As linhas 99 não existem na planilha/,
    );
    expect(a.bodies).toHaveLength(0); // nada foi criado em nenhum dos dois casos
  });

  it('não importa nada se alguma linha tem problema', async () => {
    const a = actions();
    const xlsx = await filled([[NU, day(2026, 10, 1), 'A', 1], ['Banco X', day(2026, 10, 2), 'B', 2]]);
    await expect(commitCardImport(fakeDb(), 'u1', xlsx, { actions: a.impl })).rejects.toThrow(/1 linha\(s\) com problema/);
    expect(a.bodies).toHaveLength(0);
  });
});

describe('arquivo da fatura', () => {
  it('erros do arquivo inteiro dizem o que fazer', async () => {
    await expect(previewCardImport(fakeDb(), 'u1', Buffer.from('cartao;valor').toString('base64'))).rejects.toThrow(/precisa ser uma planilha do Excel/);
    await expect(previewCardImport(fakeDb(), 'u1', await filled([]))).rejects.toThrow(/Não encontrei nenhuma compra/);

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Fatura');
    ws.addRow(['cartao', 'descricao']);
    ws.addRow(['Nubank', 'X']);
    const noCols = Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
    await expect(previewCardImport(fakeDb(), 'u1', noCols)).rejects.toThrow(/Faltam colunas obrigatórias.*data_compra, valor/);
  });

  it('arquivo do outro modelo (lançamentos em conta) diz em qual aba enviar', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Lançamentos');
    ws.addRow(['data', 'tipo', 'descricao', 'valor', 'conta', 'pago']);
    ws.addRow(['2026-10-07', 'despesa', 'Padaria', 10, 'Inter', 'sim']);
    const accountFile = Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
    await expect(previewCardImport(fakeDb(), 'u1', accountFile)).rejects.toThrow(
      /modelo de lançamentos em conta, mas foi enviado na aba errada.*"Lançamentos em conta"/,
    );
  });

  it('limita a 250 compras por importação', async () => {
    const rows: Cell[][] = Array.from({ length: 251 }, (_, i) => [NU, day(2026, 10, 1), `Item ${i}`, 1]);
    await expect(previewCardImport(fakeDb(), 'u1', await filled(rows))).rejects.toThrow(/A planilha tem 251 compras e o limite é 250/);
  });
});
