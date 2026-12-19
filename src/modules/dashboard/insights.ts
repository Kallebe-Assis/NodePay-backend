/**
 * Cálculos puros (sem banco) do dashboard: "idade do dinheiro" e a projeção
 * mensal usada pelo simulador "e se…". Ficam aqui para serem testados à parte.
 */

const DAY = 86_400_000;
const toTime = (iso: string) => Date.parse(`${iso}T12:00:00Z`);

export interface CashFlow {
  /** AAAA-MM-DD (data em que o dinheiro entrou/saiu da conta) */
  date: string;
  /** centavos: positivo = entrada, negativo = saída */
  value: number;
}

/**
 * Idade do dinheiro (como no YNAB): em média, há quantos dias o dinheiro que
 * você gasta entrou na conta. Fila FIFO — cada saída consome as entradas mais
 * antigas ainda disponíveis; a idade de uma saída é a média (ponderada pelo
 * valor) dos dias desde a entrada de cada parte consumida. O resultado é a
 * média das últimas `window` saídas.
 *
 * - `opening`: saldos iniciais das contas, tratados como entradas na data dada.
 * - Saídas maiores que o dinheiro disponível só contam a parte coberta.
 * Retorna `null` se não houver saída nenhuma coberta por entradas.
 */
export function ageOfMoney(opening: CashFlow[], flows: CashFlow[], window = 10): number | null {
  const all = [...opening.filter((o) => o.value > 0), ...flows]
    .filter((f) => f.value !== 0)
    // no mesmo dia, entradas antes das saídas
    .sort((a, b) => (a.date === b.date ? b.value - a.value : a.date < b.date ? -1 : 1));

  const queue: { t: number; left: number }[] = [];
  let head = 0;
  const ages: number[] = [];

  for (const f of all) {
    const t = toTime(f.date);
    if (f.value > 0) {
      queue.push({ t, left: f.value });
      continue;
    }
    let need = -f.value;
    let covered = 0;
    let weighted = 0;
    while (need > 0 && head < queue.length) {
      const b = queue[head]!;
      const take = Math.min(b.left, need);
      weighted += take * ((t - b.t) / DAY);
      covered += take;
      b.left -= take;
      need -= take;
      if (b.left === 0) head++;
    }
    if (covered > 0) ages.push(weighted / covered);
  }
  if (ages.length === 0) return null;
  const last = ages.slice(-window);
  return Math.round(last.reduce((s, a) => s + a, 0) / last.length);
}

export interface ForecastItem {
  /** AAAA-MM-DD — quando se espera que entre/saia */
  date: string;
  /** centavos com sinal */
  value: number;
}

export interface ForecastPoint {
  month: string; // AAAA-MM
  income: number;
  expense: number;
  /** saldo projetado ao fim do mês */
  balance: number;
}

/**
 * Projeção mês a mês: parte do saldo atual e soma o que está previsto (em
 * aberto, agendado, faturas a vencer). Itens com data anterior ao 1º mês
 * (atrasados) entram no 1º mês.
 */
export function monthlyForecast(start: number, firstMonth: string, months: number, items: ForecastItem[]): ForecastPoint[] {
  const keys: string[] = [];
  let [y, m] = firstMonth.split('-').map(Number) as [number, number];
  for (let i = 0; i < months; i++) {
    keys.push(`${y}-${String(m).padStart(2, '0')}`);
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  const inc = new Map<string, number>();
  const exp = new Map<string, number>();
  for (const it of items) {
    let k = it.date.slice(0, 7);
    if (k < keys[0]!) k = keys[0]!;
    if (!keys.includes(k)) continue;
    if (it.value >= 0) inc.set(k, (inc.get(k) ?? 0) + it.value);
    else exp.set(k, (exp.get(k) ?? 0) - it.value);
  }
  let balance = start;
  return keys.map((k) => {
    const income = inc.get(k) ?? 0;
    const expense = exp.get(k) ?? 0;
    balance += income - expense;
    return { month: k, income, expense, balance };
  });
}
