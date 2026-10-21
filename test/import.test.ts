import type { PrismaClient } from '@prisma/client';
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { buildImportTemplate, previewImport } from '../src/modules/transactions/import.service.js';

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

describe('modelo de importação (.xlsx)', () => {
  it('traz menus suspensos com os cadastros do usuário', async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await buildImportTemplate(fakeDb(), 'u1')) as unknown as ExcelJS.Buffer);
    const ws = wb.getWorksheet('Lançamentos')!;

    expect(ws.getCell('B2').dataValidation).toMatchObject({ type: 'list', formulae: ['"despesa,receita"'] });
    expect(ws.getCell('E2').dataValidation).toMatchObject({ type: 'list', formulae: ['Listas!$A$2:$A$3'] });
    expect(ws.getCell('F2').dataValidation.type).toBe('list');
    expect(ws.getCell('I2').dataValidation.type).toBe('list');
    expect(ws.getCell('A2').dataValidation.type).toBe('date');
    expect(ws.getCell('D2').dataValidation.type).toBe('decimal');
    // vale até a última linha importável (50)
    expect(ws.getCell('E51').dataValidation.type).toBe('list');

    const lists = wb.getWorksheet('Listas')!;
    expect(lists.state).toBe('hidden');
    const column = (n: number) => lists.getColumn(n).values.slice(2);
    expect(column(1)).toEqual(['Nubank', 'Carteira'].sort((a, b) => a.localeCompare(b, 'pt-BR')));
    // só categorias folha e sem repetir o "Outros" de despesa/receita
    expect(column(2)).toEqual(['Mercado', 'Outros', 'Salário']);
    expect(column(3)).toEqual(['Supermercado Extra']);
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

  it('recusa categoria do tipo errado, mas resolve o mesmo nome pelo tipo', async () => {
    const xlsx = await filled([
      [day(2026, 9, 1), 'receita', 'Bônus', 100, 'Nubank', 'Mercado', 'sim'],
      [day(2026, 9, 1), 'despesa', 'Diversos', 10, 'Nubank', 'Outros', 'sim'],
      [day(2026, 9, 1), 'receita', 'Extra', 10, 'Nubank', 'Outros', 'sim'],
    ]);
    const res = await previewImport(fakeDb(), 'u1', xlsx);
    expect(res.rows[0]).toMatchObject({ ok: false, error: 'categoria "Mercado" não é de receita' });
    expect(res.rows[1]!.ok).toBe(true);
    expect(res.rows[2]!.ok).toBe(true);
  });

  it('aponta conta, categoria e fornecedor inexistentes', async () => {
    const xlsx = await filled([[day(2026, 9, 1), 'despesa', 'X', 10, 'Banco Fantasma', 'Inexistente', 'sim', null, 'Loja Fantasma']]);
    const [row] = (await previewImport(fakeDb(), 'u1', xlsx)).rows;
    expect(row!.ok).toBe(false);
    expect(row!.error).toContain('conta "Banco Fantasma" não encontrada');
    expect(row!.error).toContain('categoria "Inexistente" não encontrada');
    expect(row!.error).toContain('fornecedor/favorecido "Loja Fantasma" não encontrado');
  });

  it('usa a regra de categorização quando a categoria está em branco', async () => {
    const xlsx = await filled([[day(2026, 9, 1), 'despesa', 'Compra no mercado', 10, 'Nubank', null, 'sim']]);
    const res = await previewImport(fakeDb({ rules: [{ match: 'mercado', categoryId: 'c-merc' }] }), 'u1', xlsx);
    expect(res.rows[0]).toMatchObject({ ok: true, categoryName: 'Mercado' });
  });

  it('rejeita arquivo que não é xlsx e planilha sem linhas', async () => {
    await expect(previewImport(fakeDb(), 'u1', Buffer.from('data;tipo\n2026-09-01;despesa').toString('base64'))).rejects.toThrow(
      /Não foi possível ler o arquivo/,
    );
    await expect(previewImport(fakeDb(), 'u1', await filled([]))).rejects.toThrow(/sem linhas/);
  });

  it('limita a 50 lançamentos por importação', async () => {
    const rows: Cell[][] = Array.from({ length: 51 }, (_, i) => [day(2026, 9, 1), 'despesa', `Item ${i}`, 1, 'Nubank', null, 'sim']);
    await expect(previewImport(fakeDb(), 'u1', await filled(rows))).rejects.toThrow(/Máximo de 50/);
  });
});
