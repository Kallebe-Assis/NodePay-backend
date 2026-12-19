import { describe, expect, it } from 'vitest';
import { decodeOfx, ofxAmount, ofxDate, parseOfx } from '../src/lib/ofx.js';

const SGML = `OFXHEADER:100
DATA:OFXSGML
VERSION:102
ENCODING:USASCII
CHARSET:1252

<OFX>
<BANKMSGSRSV1><STMTTRNRS><STMTRS>
<CURDEF>BRL
<BANKACCTFROM>
<BANKID>0077
<ACCTID>123456-7
<ACCTTYPE>CHECKING
</BANKACCTFROM>
<BANKTRANLIST>
<DTSTART>20261201000000[-3:BRT]
<DTEND>20261231000000[-3:BRT]
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20261205120000[-3:BRT]
<TRNAMT>-123.45
<FITID>abc-1
<MEMO>Pix enviado: MERCADO SAO JOSE
</STMTTRN>
<STMTTRN>
<TRNTYPE>CREDIT
<DTPOSTED>20261210
<TRNAMT>8450,00
<FITID>abc-2
<NAME>SALARIO
<MEMO>SALARIO
</STMTTRN>
</BANKTRANLIST>
</STMTRS></STMTTRNRS></BANKMSGSRSV1>
</OFX>`;

const XML = `<?xml version="1.0" encoding="UTF-8"?>
<?OFX OFXHEADER="200" VERSION="211"?>
<OFX><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS>
<CCACCTFROM><ACCTID>4111********1111</ACCTID></CCACCTFROM>
<BANKTRANLIST><DTSTART>20261101</DTSTART><DTEND>20261130</DTEND>
<STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20261103</DTPOSTED><TRNAMT>-59.90</TRNAMT><FITID>x1</FITID><MEMO>Netflix &amp; cia</MEMO></STMTTRN>
<STMTTRN><TRNTYPE>CREDIT</TRNTYPE><DTPOSTED>20261110</DTPOSTED><TRNAMT>500.00</TRNAMT><FITID>x2</FITID><MEMO>Pagamento recebido</MEMO></STMTTRN>
</BANKTRANLIST></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>`;

describe('OFX', () => {
  it('lê extrato em SGML (OFX 1.x)', () => {
    const st = parseOfx(SGML);
    expect(st.kind).toBe('bank');
    expect(st.bankId).toBe('0077');
    expect(st.acctId).toBe('123456-7');
    expect(st.from).toBe('2026-12-01');
    expect(st.to).toBe('2026-12-31');
    expect(st.transactions).toEqual([
      { fitId: 'abc-1', date: '2026-12-05', amount: -12345, description: 'Pix enviado: MERCADO SAO JOSE', trnType: 'DEBIT' },
      { fitId: 'abc-2', date: '2026-12-10', amount: 845000, description: 'SALARIO', trnType: 'CREDIT' },
    ]);
  });

  it('lê fatura de cartão em XML (OFX 2.x)', () => {
    const st = parseOfx(XML);
    expect(st.kind).toBe('card');
    expect(st.acctId).toBe('4111********1111');
    expect(st.transactions.map((t) => [t.date, t.amount, t.description])).toEqual([
      ['2026-11-03', -5990, 'Netflix & cia'],
      ['2026-11-10', 50000, 'Pagamento recebido'],
    ]);
  });

  it('valores e datas em formatos variados', () => {
    expect(ofxAmount('-1.234,56')).toBe(-123456);
    expect(ofxAmount('1234.5')).toBe(123450);
    expect(ofxAmount('+10')).toBe(1000);
    expect(ofxAmount('abc')).toBeNull();
    expect(ofxDate('20260229')).toBe('2026-02-29');
    expect(ofxDate('2026')).toBeNull();
  });

  it('respeita o charset 1252 (acentos)', () => {
    const buf = Buffer.from('CHARSET:1252\n<OFX><STMTTRN><DTPOSTED>20261201<TRNAMT>-1<MEMO>Pão</STMTTRN></OFX>', 'latin1');
    expect(parseOfx(decodeOfx(buf)).transactions[0]!.description).toBe('Pão');
  });

  it('rejeita arquivo que não é OFX', () => {
    expect(() => parseOfx('data;valor\n01/12;10')).toThrow(/OFX/);
  });
});
