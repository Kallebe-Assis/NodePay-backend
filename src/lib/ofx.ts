/**
 * Leitor de OFX (Open Financial Exchange) — o arquivo de extrato/fatura que os
 * bancos brasileiros exportam. Aceita as duas variantes:
 *  - OFX 1.x (SGML): cabeçalho "OFXHEADER:100" e tags sem fechamento (<TRNAMT>-10.00)
 *  - OFX 2.x (XML): tags fechadas (<TRNAMT>-10.00</TRNAMT>)
 * Só lê o que importa: tipo do extrato, banco/conta, período e as transações.
 */

export interface OfxTransaction {
  fitId: string | null;
  /** AAAA-MM-DD */
  date: string;
  /** centavos com sinal (negativo = saída) */
  amount: number;
  description: string;
  trnType: string | null;
}

export interface OfxStatement {
  kind: 'bank' | 'card';
  bankId: string | null;
  acctId: string | null;
  from: string | null;
  to: string | null;
  transactions: OfxTransaction[];
}

/** Decodifica o arquivo respeitando o charset do cabeçalho (bancos BR costumam usar 1252). */
export function decodeOfx(buf: Buffer): string {
  const head = buf.subarray(0, 600).toString('latin1');
  const wantsLatin = /CHARSET:\s*(1252|8859|ISO-8859|WINDOWS)/i.test(head) || /ENCODING:\s*USASCII/i.test(head);
  if (!wantsLatin) {
    const utf = buf.toString('utf8');
    if (!utf.includes('\uFFFD')) return utf;
  }
  return buf.toString('latin1');
}

/** Valor de uma tag dentro de um bloco (funciona com e sem fechamento). */
function tag(block: string, name: string): string | null {
  const m = block.match(new RegExp(`<${name}>([^<\\r\\n]*)`, 'i'));
  if (!m) return null;
  const v = m[1]!.trim();
  return v.length ? v : null;
}

/** 20261205120000[-3:BRT] → 2026-12-05 */
export function ofxDate(raw: string | null): string | null {
  if (!raw) return null;
  const m = raw.match(/^(\d{4})(\d{2})(\d{2})/);
  if (!m) return null;
  const [, y, mo, d] = m;
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${y}-${mo}-${d}`;
}

/** "-1.234,56" | "-1234.56" | "1,5" → centavos */
export function ofxAmount(raw: string | null): number | null {
  if (!raw) return null;
  let s = raw.replace(/\s/g, '');
  const neg = s.startsWith('-');
  s = s.replace(/^[+-]/, '');
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma > lastDot) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  const cents = Math.round(n * 100);
  return neg ? -cents : cents;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function cleanDescription(name: string | null, memo: string | null): string {
  const parts = [name, memo].filter((p): p is string => !!p).map((p) => decodeEntities(p).replace(/\s+/g, ' ').trim());
  // nome e memo costumam repetir a mesma informação
  const uniq = parts.filter((p, i) => parts.findIndex((q) => q.toLowerCase() === p.toLowerCase()) === i);
  const out = uniq.join(' — ') || 'Lançamento importado';
  return out.slice(0, 160);
}

export function parseOfx(text: string): OfxStatement {
  if (!/<OFX>/i.test(text)) {
    throw new Error('Arquivo não parece ser um OFX (não encontrei a tag <OFX>).');
  }
  const kind: 'bank' | 'card' = /<CCSTMTRS>/i.test(text) ? 'card' : 'bank';
  const acctBlock =
    text.match(/<(BANKACCTFROM|CCACCTFROM)>([\s\S]*?)(<\/\1>|<BANKTRANLIST>)/i)?.[2] ?? '';
  const list = text.match(/<BANKTRANLIST>([\s\S]*?)(<\/BANKTRANLIST>|$)/i)?.[1] ?? text;

  const transactions: OfxTransaction[] = [];
  const re = /<STMTTRN>([\s\S]*?)(?=<\/STMTTRN>|<STMTTRN>|<\/BANKTRANLIST>)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(list))) {
    const b = m[1]!;
    const date = ofxDate(tag(b, 'DTPOSTED')) ?? ofxDate(tag(b, 'DTUSER'));
    const amount = ofxAmount(tag(b, 'TRNAMT'));
    if (!date || amount == null || amount === 0) continue;
    transactions.push({
      fitId: tag(b, 'FITID'),
      date,
      amount,
      description: cleanDescription(tag(b, 'NAME') ?? tag(b, 'PAYEE'), tag(b, 'MEMO')),
      trnType: tag(b, 'TRNTYPE'),
    });
  }

  return {
    kind,
    bankId: tag(acctBlock, 'BANKID'),
    acctId: tag(acctBlock, 'ACCTID'),
    from: ofxDate(tag(list, 'DTSTART')),
    to: ofxDate(tag(list, 'DTEND')),
    transactions,
  };
}
