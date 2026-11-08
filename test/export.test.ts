import { describe, it, expect } from 'vitest';
import ExcelJS from 'exceljs';
import { exportTransactionsQuerySchema } from '@nodepay/shared';

describe('exportação de lançamentos', () => {
  it('aceita csv/txt/json/xlsx e assume csv', () => {
    expect(exportTransactionsQuerySchema.parse({}).format).toBe('csv');
    for (const f of ['csv', 'txt', 'json', 'xlsx']) {
      expect(exportTransactionsQuerySchema.parse({ format: f }).format).toBe(f);
    }
    expect(() => exportTransactionsQuerySchema.parse({ format: 'pdf' })).toThrow();
  });
  it('exceljs gera buffer xlsx legível', async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('x').addRow(['a', 1]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const back = new ExcelJS.Workbook();
    await back.xlsx.load(buf as never);
    expect(back.worksheets[0]!.getRow(1).getCell(2).value).toBe(1);
  });
});
