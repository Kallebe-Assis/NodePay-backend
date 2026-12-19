-- Pernas de transferência (só dados — nenhuma mudança de esquema).
--
-- Cada transferência (type = TRANSFER) passa a ter 2 lançamentos "sombra": uma DESPESA na conta de
-- origem e uma RECEITA na conta de destino, com o mesmo transferGroupId. Elas só aparecem na tela de
-- Lançamentos e no extrato da conta; o saldo continua sendo movido pela própria transferência.
-- Transferência neutra (transferFlow nulo) => as duas pernas ficam fora dos totais.
--
-- Idempotente: só cria a perna que ainda não existe.

INSERT INTO "transactions" (
  "id", "userId", "type", "status", "amount", "paidAmount", "description", "notes",
  "competenceDate", "dueDate", "paidDate", "accountId", "categoryId", "transferGroupId",
  "includeInTotals", "updatedAt"
)
SELECT
  'tl' || md5(t."id" || ':out'), t."userId", 'EXPENSE', t."status", t."amount", t."paidAmount",
  t."description", t."notes", t."competenceDate", t."dueDate", t."paidDate", t."accountId",
  t."categoryId", t."transferGroupId",
  COALESCE(t."includeInTotals" AND t."transferFlow" = 'EXPENSE', false), now()
FROM "transactions" t
WHERE t."type" = 'TRANSFER'
  AND t."transferGroupId" IS NOT NULL
  AND t."accountId" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "transactions" l
    WHERE l."transferGroupId" = t."transferGroupId" AND l."userId" = t."userId" AND l."type" = 'EXPENSE'
  );

INSERT INTO "transactions" (
  "id", "userId", "type", "status", "amount", "paidAmount", "description", "notes",
  "competenceDate", "dueDate", "paidDate", "accountId", "categoryId", "transferGroupId",
  "includeInTotals", "updatedAt"
)
SELECT
  'tl' || md5(t."id" || ':in'), t."userId", 'INCOME', t."status", t."amount", t."paidAmount",
  t."description", t."notes", t."competenceDate", t."dueDate", t."paidDate", t."transferToAccountId",
  t."categoryId", t."transferGroupId",
  COALESCE(t."includeInTotals" AND t."transferFlow" = 'INCOME', false), now()
FROM "transactions" t
WHERE t."type" = 'TRANSFER'
  AND t."transferGroupId" IS NOT NULL
  AND t."transferToAccountId" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "transactions" l
    WHERE l."transferGroupId" = t."transferGroupId" AND l."userId" = t."userId" AND l."type" = 'INCOME'
  );
