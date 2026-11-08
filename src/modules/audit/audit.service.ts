import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { AUDIT_CHECKS, type AuditJob, type AuditTx } from '@nodepay/shared';

type CategoryGroup = NonNullable<AuditJob['results']>['categoryNames'][number];
import { nb } from '../../lib/money.js';
import { dbDateToIso } from '../../lib/date.js';
import { Errors } from '../../lib/errors.js';
import { normName, TYPES_BY_KIND } from '../categories/categories.tools.js';

const BATCH = 2000;
const DAY_MS = 86_400_000;
/** Dois lançamentos "parecem o mesmo" se a data difere em até isso. */
const NEAR_DAYS = 3;
const MAX_GROUPS = 300;
const MAX_LIST = 500;
const KEEP_MS = 60 * 60 * 1000;

type Confidence = 'alta' | 'media' | 'baixa';
const RANK: Record<Confidence, number> = { alta: 3, media: 2, baixa: 1 };

interface Light {
  tx: AuditTx;
  ms: number;
  desc: string; // normalizado
  series: string | null; // parcelamento/recorrência: ocorrências da mesma série não são duplicata
}

interface Entry {
  userId: string;
  job: AuditJob;
}

/** Jobs em memória (por processo). Somem sozinhos depois de 1 h. */
const jobs = new Map<string, Entry>();

function prune() {
  const now = Date.now();
  for (const [id, e] of jobs) {
    if (e.job.finishedAt && now - Date.parse(e.job.finishedAt) > KEEP_MS) jobs.delete(id);
  }
}

const tick = () => new Promise<void>((r) => setImmediate(r));

/** Começa uma verificação do usuário. Devolve o job (status "running"); o trabalho segue em segundo plano. */
export function startAudit(db: PrismaClient, userId: string): AuditJob {
  prune();
  // uma verificação por vez por usuário: reaproveita a que está rodando
  for (const e of jobs.values()) {
    if (e.userId === userId && e.job.status === 'running') return e.job;
  }
  const job: AuditJob = {
    id: randomUUID(),
    status: 'running',
    progress: 0,
    step: 'Preparando…',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    scanned: { transactions: 0, categories: 0 },
    checks: AUDIT_CHECKS.map((c) => ({ key: c.key, label: c.label, status: 'pending' as const, found: 0 })),
    results: null,
  };
  jobs.set(job.id, { userId, job });
  void run(db, userId, job).catch((err) => {
    job.status = 'failed';
    job.error = err instanceof Error ? err.message : String(err);
    job.finishedAt = new Date().toISOString();
  });
  return job;
}

export function getAudit(id: string, userId: string | undefined): AuditJob {
  const e = jobs.get(id);
  if (!e || (userId && e.userId !== userId)) throw Errors.notFound('Verificação');
  return e.job;
}

function setCheck(job: AuditJob, key: string, status: 'pending' | 'running' | 'done', found?: number) {
  const c = job.checks.find((x) => x.key === key);
  if (!c) return;
  c.status = status;
  if (found !== undefined) c.found = found;
}

async function run(db: PrismaClient, userId: string, job: AuditJob) {
  // ---------------- dados de apoio (categorias, contas, cartões) ----------------
  job.step = 'Lendo categorias, contas e cartões…';
  const [categories, accounts, cards, total] = await Promise.all([
    db.category.findMany({
      where: { userId },
      select: { id: true, name: true, kind: true, parentId: true, _count: { select: { transactions: true } } },
    }),
    db.account.findMany({ where: { userId }, select: { id: true, name: true } }),
    db.creditCard.findMany({ where: { userId }, select: { id: true, name: true } }),
    db.transaction.count({ where: { userId, status: { not: 'CANCELED' } } }),
  ]);
  job.scanned.categories = categories.length;
  const catById = new Map(categories.map((c) => [c.id, c]));
  const accName = new Map(accounts.map((a) => [a.id, a.name]));
  const cardName = new Map(cards.map((c) => [c.id, c.name]));
  job.progress = 3;

  // ---------------- varredura dos lançamentos (em lotes) ----------------
  setCheck(job, 'negative', 'running');
  setCheck(job, 'categoryKind', 'running');
  setCheck(job, 'paidNoDate', 'running');
  setCheck(job, 'duplicates', 'running');

  const negative: AuditTx[] = [];
  const categoryKind: AuditTx[] = [];
  const paidNoDate: AuditTx[] = [];
  const buckets = new Map<string, Light[]>();
  let negativeCount = 0;
  let kindCount = 0;
  let noDateCount = 0;

  let cursor: string | undefined;
  let scanned = 0;
  for (;;) {
    job.step = `Examinando lançamentos… ${scanned.toLocaleString('pt-BR')} de ${total.toLocaleString('pt-BR')}`;
    const rows = await db.transaction.findMany({
      where: { userId, status: { not: 'CANCELED' } },
      orderBy: { id: 'asc' },
      take: BATCH,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        description: true,
        amount: true,
        paidAmount: true,
        type: true,
        status: true,
        competenceDate: true,
        paidDate: true,
        accountId: true,
        creditCardId: true,
        categoryId: true,
        installmentGroupId: true,
        recurrenceId: true,
      },
    });
    if (rows.length === 0) break;

    for (const r of rows) {
      const amount = nb(r.amount);
      const cat = r.categoryId ? catById.get(r.categoryId) : undefined;
      const tx: AuditTx = {
        id: r.id,
        description: r.description,
        amount,
        type: r.type,
        status: r.status,
        date: dbDateToIso(r.competenceDate),
        where: r.accountId ? (accName.get(r.accountId) ?? null) : r.creditCardId ? (cardName.get(r.creditCardId) ?? null) : null,
        category: cat ? cat.name : null,
      };

      // 1) negativo / zerado
      if (amount <= 0 || nb(r.paidAmount) < 0) {
        negativeCount++;
        if (negative.length < MAX_LIST) negative.push(tx);
      }
      // 2) categoria do tipo errado (despesa numa categoria de receita e vice-versa)
      if (cat && r.type !== 'TRANSFER') {
        const expected = (TYPES_BY_KIND[cat.kind] as readonly string[]).includes(r.type);
        if (!expected) {
          kindCount++;
          if (categoryKind.length < MAX_LIST) categoryKind.push(tx);
        }
      }
      // 3) pago sem data de pagamento
      if (r.status === 'PAID' && !r.paidDate) {
        noDateCount++;
        if (paidNoDate.length < MAX_LIST) paidNoDate.push(tx);
      }
      // 4) candidatos a duplicata: mesma conta/cartão + tipo + valor
      const place = r.accountId ?? (r.creditCardId ? `c:${r.creditCardId}` : '-');
      const key = `${place}|${r.type}|${amount}`;
      const light: Light = {
        tx,
        ms: r.competenceDate.getTime(),
        desc: normName(r.description),
        series: r.installmentGroupId ?? r.recurrenceId ?? null,
      };
      const list = buckets.get(key);
      if (list) list.push(light);
      else buckets.set(key, [light]);
    }

    scanned += rows.length;
    cursor = rows[rows.length - 1]!.id;
    job.scanned.transactions = scanned;
    job.progress = 3 + Math.min(70, (scanned / Math.max(total, 1)) * 70);
    setCheck(job, 'negative', 'running', negativeCount);
    setCheck(job, 'categoryKind', 'running', kindCount);
    setCheck(job, 'paidNoDate', 'running', noDateCount);
    await tick();
    if (rows.length < BATCH) break;
  }
  setCheck(job, 'negative', 'done', negativeCount);
  setCheck(job, 'categoryKind', 'done', kindCount);
  setCheck(job, 'paidNoDate', 'done', noDateCount);

  // ---------------- duplicatas ----------------
  job.step = 'Comparando lançamentos parecidos…';
  const duplicateGroups: { confidence: Confidence; transactions: AuditTx[] }[] = [];
  let processed = 0;
  const bucketCount = buckets.size;
  for (const list of buckets.values()) {
    processed++;
    if (list.length > 1) findDuplicateGroups(list, duplicateGroups);
    if (processed % 2000 === 0) {
      job.progress = 73 + Math.min(17, (processed / Math.max(bucketCount, 1)) * 17);
      setCheck(job, 'duplicates', 'running', duplicateGroups.length);
      await tick();
    }
  }
  duplicateGroups.sort(
    (a, b) =>
      RANK[b.confidence] - RANK[a.confidence] ||
      (b.transactions[0]?.date ?? '').localeCompare(a.transactions[0]?.date ?? ''),
  );
  const duplicatesTruncated = duplicateGroups.length > MAX_GROUPS;
  const duplicates = duplicateGroups.slice(0, MAX_GROUPS);
  setCheck(job, 'duplicates', 'done', duplicateGroups.length);

  // ---------------- nomes de categoria repetidos ----------------
  job.step = 'Conferindo nomes de categorias e subcategorias…';
  job.progress = 92;
  setCheck(job, 'categoryNames', 'running');
  const categoryNames = findCategoryNameClashes(categories, catById);
  setCheck(job, 'categoryNames', 'done', categoryNames.length);

  job.results = { duplicates, duplicatesTruncated, negative, categoryNames, categoryKind, paidNoDate };
  job.progress = 100;
  job.step = 'Concluído';
  job.status = 'done';
  job.finishedAt = new Date().toISOString();
}

/** Agrupa (union-find) os lançamentos do mesmo valor/conta/tipo que estão perto no tempo. */
function findDuplicateGroups(list: Light[], out: { confidence: Confidence; transactions: AuditTx[] }[]) {
  const sorted = [...list].sort((a, b) => a.ms - b.ms);
  const parent = sorted.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const best = new Map<number, Confidence>(); // raiz -> melhor confiança vista
  const edges: [number, number, Confidence][] = [];

  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const a = sorted[i]!;
      const b = sorted[j]!;
      const diff = (b.ms - a.ms) / DAY_MS;
      if (diff > NEAR_DAYS) break;
      if (a.series && a.series === b.series) continue; // mesma série (parcelas/recorrência): é esperado repetir o valor
      const sameDesc = a.desc === b.desc;
      const conf: Confidence | null = diff === 0 ? (sameDesc ? 'alta' : 'media') : sameDesc ? 'baixa' : null;
      if (conf) edges.push([i, j, conf]);
    }
  }
  for (const [i, j] of edges) parent[find(i)] = find(j);
  for (const [i, , conf] of edges) {
    const root = find(i);
    const cur = best.get(root);
    if (!cur || RANK[conf] > RANK[cur]) best.set(root, conf);
  }
  const members = new Map<number, AuditTx[]>();
  for (let i = 0; i < sorted.length; i++) {
    const root = find(i);
    if (!best.has(root)) continue;
    const arr = members.get(root);
    if (arr) arr.push(sorted[i]!.tx);
    else members.set(root, [sorted[i]!.tx]);
  }
  for (const [root, txs] of members) {
    if (txs.length > 1) out.push({ confidence: best.get(root)!, transactions: txs });
  }
}

type CatRow = { id: string; name: string; kind: 'INCOME' | 'EXPENSE'; parentId: string | null; _count: { transactions: number } };

function findCategoryNameClashes(categories: CatRow[], byId: Map<string, CatRow>): CategoryGroup[] {
  const ref = (c: CatRow) => ({
    id: c.id,
    name: c.name,
    kind: c.kind,
    parentId: c.parentId,
    parentName: c.parentId ? (byId.get(c.parentId)?.name ?? null) : null,
    transactionCount: c._count.transactions,
  });

  const byName = new Map<string, CatRow[]>();
  for (const c of categories) {
    const k = normName(c.name);
    const arr = byName.get(k);
    if (arr) arr.push(c);
    else byName.set(k, [c]);
  }

  const groups: CategoryGroup[] = [];
  for (const arr of byName.values()) {
    if (arr.length < 2) continue;
    const subs = arr.filter((c) => c.parentId);
    const tops = arr.filter((c) => !c.parentId);

    // mesmo nome sob o MESMO pai (ou várias categorias de topo com o mesmo nome)
    const byParent = new Map<string, CatRow[]>();
    for (const c of arr) {
      const k = `${c.parentId ?? 'top'}|${c.kind}`;
      const g = byParent.get(k);
      if (g) g.push(c);
      else byParent.set(k, [c]);
    }
    let reported = false;
    for (const g of byParent.values()) {
      if (g.length > 1) {
        groups.push({ type: 'same_parent', name: g[0]!.name, categories: g.map(ref) });
        reported = true;
      }
    }
    if (reported) continue;

    if (subs.length > 0 && tops.length > 0) {
      groups.push({ type: 'as_category', name: arr[0]!.name, categories: arr.map(ref) });
    } else if (subs.length > 1) {
      groups.push({ type: 'other_parent', name: arr[0]!.name, categories: arr.map(ref) });
    } else if (tops.length > 1) {
      groups.push({ type: 'same_parent', name: arr[0]!.name, categories: arr.map(ref) });
    }
  }
  return groups.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
}
