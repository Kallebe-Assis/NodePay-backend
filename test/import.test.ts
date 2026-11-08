import type { PrismaClient } from '@prisma/client';
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { buildImportTemplate, commitImport, previewImport } from '../src/modules/transactions/import.service.js';

/** Banco falso: só os `findMany` que a importação usa. */
function fakeDb(extra: { rules?: { match: string; categoryId: string }[] } = {}) {
  return {
    account: {
      findMany: async () => [
        { id: 'a1', name: 'Nubank' },
        { id: 'a2', name: 'Carteira' },
      ],
    },
    category: {
      findMany: async () => [
        { id: 'c-alim', name: 'Alimentação', kind: 'EXPENSE', parentId: null },
        { id: 'c-merc', name: 'Mercado', kind: 'EXPENSE', parentId: 'c-alim' },
        { id: 'c-sal', name: 'Salário', kind: 'INCOME', parentId: null },
        { id: 'c-out-d', name: 'Outros', kind: 'EXPENSE', parentId: null },
        { id: 'c-out-r', name: 'Outros', kind: 'INCOME', parentId: null },
      ],
    },
    place: { findMany: async () => [{ id: 'p1', name: 'Supermercado Extra' }] },
    categoryRule: { findMany: async () => extra.rules ?? [] },
  } as unknown as PrismaClient;
}

type Cell = string | number | Date | null;

/** Baixa o modelo, preenche as linhas (a partir da 2) e devolve a planilha em base64. */
async function filled(rows: Cell[][]): Promise<string> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load((await buildImportTemplate(fakeDb(), 'u1')) as unknown as ExcelJS.Buffer);
  const ws = wb.getWorksheet('Lançamentos')!;
  rows.forEach((row, i) => row.forEach((value, j) => value !== null && (ws.getCell(i + 2, j + 1).value = value)));
  return Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
}

const day = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));

const definedNames = (wb: ExcelJS.Workbook) =>
  Object.fromEntries((wb.definedNames.model as { name: string; ranges: string[] }[]).map((d) => [d.name, d.ranges[0]]));

describe('modelo de importação (.xlsx)', () => {
  it('traz menus suspensos com os cadastros do usuário', async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await buildImportTemplate(fakeDb(), 'u1')) as unknown as ExcelJS.Buffer);
    const ws = wb.getWorksheet('Lançamentos')!;

    expect(ws.getCell('B2').dataValidation).toMatchObject({ type: 'list', formulae: ['"despesa,receita"'] });
    expect(ws.getCell('E2').dataValidation).toMatchObject({ type: 'list', formulae: ['Listas!$A$2:$A$3'] });
    expect(ws.getCell('I2').dataValidation).toMatchObject({ type: 'list', formulae: ['Listas!$D$2:$D$2'] });
    expect(ws.getCell('A2').dataValidation.type).toBe('date');
    expect(ws.getCell('D2').dataValidation.type).toBe('decimal');
    // vale até a última linha importável (250)
    expect(ws.getCell('E251').dataValidation.type).toBe('list');

    const lists = wb.getWorksheet('Listas')!;
    expect(lists.state).toBe('hidden');
    const column = (n: number) => lists.getColumn(n).values.slice(2);
    expect(column(1)).toEqual(['Nubank', 'Carteira'].sort((a, b) => a.localeCompare(b, 'pt-BR')));
    expect(column(4)).toEqual(['Supermercado Extra']);
  });

  it('separa as categorias por tipo e alterna a lista conforme o tipo da linha', async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await buildImportTemplate(fakeDb(), 'u1')) as unknown as ExcelJS.Buffer);
    const lists = wb.getWorksheet('Listas')!;
    const column = (n: number) => lists.getColumn(n).values.slice(2);

    // só categorias folha (Alimentação tem subcategoria e fica de fora), cada uma na lista do seu tipo
    expect(column(2)).toEqual(['Mercado', 'Outros']); // despesa
    expect(column(3)).toEqual(['Outros', 'Salário']); // receita

    const ws = wb.getWorksheet('Lançamentos')!;
    expect(ws.getCell('F2').dataValidation.formulae![0]).toBe('IF($B2="receita",categorias_receita,categorias_despesa)');
    expect(ws.getCell('F251').dataValidation.type).toBe('list');
    expect(definedNames(wb)).toEqual({ categorias_despesa: 'Listas!$B$2:$B$3', categorias_receita: 'Listas!$C$2:$C$3' });
  });

  it('lista sem opções aponta para uma coluna vazia em vez de gerar validação inválida', async () => {
    const db = {
      account: { findMany: async () => [{ name: 'Nubank' }] },
      category: { findMany: async () => [{ id: 'c1', name: 'Mercado', kind: 'EXPENSE', parentId: null }] },
      place: { findMany: async () => [] },
    } as unknown as PrismaClient;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await buildImportTemplate(db, 'u1')) as unknown as ExcelJS.Buffer);
    expect(definedNames(wb).categorias_receita).toBe('Listas!$E$2');
    expect(wb.getWorksheet('Lançamentos')!.getCell('I2').dataValidation.formulae).toEqual(['Listas!$E$2:$E$2']);
  });
});

describe('importação de planilha', () => {
  it('lê data como célula de data, valor como número e guarda a linha real do Excel', async () => {
    const xlsx = await filled([
      [day(2026, 9, 27), 'despesa', 'Mercado do mês', 199.9, 'Nubank', 'Mercado', 'sim', null, 'Supermercado Extra', 'mensal|casa', 'obs'],
      [null, null, null, null, null, null, null, null, null, null, null], // linha em branco entre as duas
      [day(2026, 10, 1), 'receita', 'Salário', 5000, 'Nubank', 'Salário', 'não', day(2026, 10, 5), null, null, null],
    ]);
    const res = await previewImport(fakeDb(), 'u1', xlsx);

    expect(res).toMatchObject({ total: 2, valid: 2, invalid: 0 });
    expect(res.rows[0]).toMatchObject({
      line: 2,
      ok: true,
      issues: [],
      date: '2026-09-27',
      direction: 'expense',
      amount: 19990,
      categoryName: 'Mercado',
      placeName: 'Supermercado Extra',
      paid: true,
      paymentDate: '2026-09-27',
      tags: ['mensal', 'casa'],
    });
    expect(res.rows[1]).toMatchObject({ line: 4, direction: 'income', amount: 500000, paid: false, paymentDate: '2026-10-05' });
  });

  it('aceita data digitada como texto dd/mm/aaaa', async () => {
    const xlsx = await filled([['27/09/2026', 'despesa', 'Padaria', '12,50', 'Carteira', null, 'sim']]);
    const res = await previewImport(fakeDb(), 'u1', xlsx);
    expect(res.rows[0]).toMatchObject({ ok: true, date: '2026-09-27', amount: 1250 });
  });

  it('categoria do tipo errado: explica o motivo, resolve o mesmo nome pelo tipo e sugere opções', async () => {
    const xlsx = await filled([
      [day(2026, 9, 1), 'receita', 'Bônus', 100, 'Nubank', 'Mercado', 'sim'],
      [day(2026, 9, 1), 'despesa', 'Diversos', 10, 'Nubank', 'Outros', 'sim'],
      [day(2026, 9, 1), 'receita', 'Extra', 10, 'Nubank', 'Outros', 'sim'],
    ]);
    const res = await previewImport(fakeDb(), 'u1', xlsx);
    const [issue] = res.rows[0]!.issues;
    expect(res.rows[0]!.ok).toBe(false);
    expect(issue).toMatchObject({
      column: 'categoria',
      message: '"Mercado" é uma categoria de despesa, mas este lançamento é uma receita.',
    });
    expect(issue!.hint).toContain('Exemplos de receita: Outros, Salário.');
    expect(issue!.hint).toContain('cadastre "Mercado" também como categoria de receita');
    expect(res.rows[1]!.ok).toBe(true);
    expect(res.rows[2]!.ok).toBe(true);
  });

  it('aponta conta, categoria e fornecedor inexistentes com a coluna e o valor recebido', async () => {
    const xlsx = await filled([[day(2026, 9, 1), 'despesa', 'X', 10, 'Banco Fantasma', 'Inexistente', 'sim', null, 'Loja Fantasma']]);
    const [row] = (await previewImport(fakeDb(), 'u1', xlsx)).rows;
    expect(row!.ok).toBe(false);
    expect(row!.issues.map((i) => i.column)).toEqual(['conta', 'categoria', 'local']);
    expect(row!.issues[0]!.message).toBe('Conta "Banco Fantasma" não encontrada.');
    expect(row!.issues[0]!.hint).toBe('Contas disponíveis: Carteira, Nubank.');
    expect(row!.issues[1]!.message).toBe('Categoria "Inexistente" não existe entre as suas categorias de despesa.');
    expect(row!.issues[2]!.message).toBe('Fornecedor/favorecido "Loja Fantasma" não encontrado.');
    expect(row!.error).toContain('Conta "Banco Fantasma" não encontrada.');
  });

  it('sugere o nome parecido quando é erro de digitação', async () => {
    const xlsx = await filled([[day(2026, 9, 1), 'despesa', 'X', 10, 'Nubanc', 'Mercadoo', 'sim', null, 'Supermercado Exta']]);
    const [row] = (await previewImport(fakeDb(), 'u1', xlsx)).rows;
    expect(row!.issues[0]!.hint).toBe('Você quis dizer "Nubank"?');
    expect(row!.issues[1]!.hint).toContain('Você quis dizer "Mercado"?');
    expect(row!.issues[2]!.hint).toContain('Você quis dizer "Supermercado Extra"?');
  });

  it('explica cada problema de data, tipo, valor e pago', async () => {
    const xlsx = await filled([
      ['31/02/2026', 'transferencia', null, -220, 'Nubank', null, 'talvez'],
      [day(2026, 9, 1), 'despesa', 'Zerada', 0, 'Nubank'],
      [day(2026, 9, 1), 'despesa', 'Texto', 'abc', 'Nubank'],
      [day(2026, 9, 1), 'despesa', 'Sem valor', null, 'Nubank'],
    ]);
    const { rows } = await previewImport(fakeDb(), 'u1', xlsx);
    const by = (i: number) => Object.fromEntries(rows[i]!.issues.map((x) => [x.column, x]));

    expect(by(0).data!.message).toBe('"31/02/2026" não é uma data válida.'); // dia que não existe no mês
    expect(by(0).tipo!.message).toBe('Tipo "transferencia" não reconhecido.');
    expect(by(0).tipo!.hint).toBe('Use "despesa" ou "receita".');
    expect(by(0).descricao!.message).toBe('Descrição não informada.');
    expect(by(0).valor!.message).toBe('O valor -220 é negativo.');
    expect(by(0).valor!.hint).toContain('Pagamento de fatura de cartão não deve ser importado aqui');
    expect(by(0).pago!.message).toBe('"talvez" não é um valor válido para "pago".');
    expect(by(1).valor!.message).toBe('O valor é zero.');
    expect(by(2).valor!.message).toBe('"abc" não é um número válido.');
    expect(by(3).valor!.message).toBe('Valor não informado.');
  });

  it('grava o valor pago junto com o status "pago" (e zero no que está pendente)', async () => {
    const xlsx = await filled([
      [day(2026, 9, 27), 'despesa', 'Pago', 199.9, 'Nubank', null, 'sim'],
      [day(2026, 9, 28), 'despesa', 'Pendente', 50, 'Nubank', null, 'não'],
    ]);
    const created: { data: { description: string; status: string; paidAmount: bigint; amount: bigint } }[] = [];
    const db = Object.assign(fakeDb(), {
      transaction: { create: (args: (typeof created)[number]) => (created.push(args), args) },
      $transaction: async (ops: unknown[]) => ops,
    }) as unknown as PrismaClient;

    await commitImport(db, 'u1', xlsx);
    const byName = Object.fromEntries(created.map((c) => [c.data.description, c.data]));
    expect(byName.Pago).toMatchObject({ status: 'PAID', amount: 19990n, paidAmount: 19990n });
    expect(byName.Pendente!.paidAmount).toBe(0n);
  });

  it('usa a regra de categorização quando a categoria está em branco', async () => {
    const xlsx = await filled([[day(2026, 9, 1), 'despesa', 'Compra no mercado', 10, 'Nubank', null, 'sim']]);
    const res = await previewImport(fakeDb({ rules: [{ match: 'mercado', categoryId: 'c-merc' }] }), 'u1', xlsx);
    expect(res.rows[0]).toMatchObject({ ok: true, categoryName: 'Mercado' });
  });

  it('erros do arquivo todo dizem o que fazer', async () => {
    await expect(previewImport(fakeDb(), 'u1', Buffer.from('data;tipo\n2026-09-01;despesa').toString('base64'))).rejects.toThrow(
      /precisa ser uma planilha do Excel \(\.xlsx\)/,
    );
    await expect(previewImport(fakeDb(), 'u1', await filled([]))).rejects.toThrow(/Não encontrei nenhum lançamento/);

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Lançamentos');
    ws.addRow(['data', 'descricao']);
    ws.addRow(['2026-09-01', 'X']);
    const noColumns = Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
    await expect(previewImport(fakeDb(), 'u1', noColumns)).rejects.toThrow(
      /Faltam colunas obrigatórias na primeira linha da aba "Lançamentos": tipo, valor, conta, pago/,
    );
  });

  it('arquivo do outro modelo (fatura do cartão) diz em qual aba enviar', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Fatura');
    ws.addRow(['cartao', 'data_compra', 'descricao', 'valor']);
    ws.addRow(['Inter', '2026-10-07', 'Padaria', 10]);
    const cardFile = Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
    await expect(previewImport(fakeDb(), 'u1', cardFile)).rejects.toThrow(
      /modelo de fatura do cartão, mas foi enviado na aba errada.*"Fatura do cartão"/,
    );
  });

  it('limita a 250 lançamentos por importação', async () => {
    const rows: Cell[][] = Array.from({ length: 251 }, (_, i) => [day(2026, 9, 1), 'despesa', `Item ${i}`, 1, 'Nubank', null, 'sim']);
    await expect(previewImport(fakeDb(), 'u1', await filled(rows))).rejects.toThrow(
      /A planilha tem 251 lançamentos e o limite é 250 por importação/,
    );
  });
});
