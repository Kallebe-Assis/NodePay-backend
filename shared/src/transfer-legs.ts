/**
 * Uma transferência gera 2 lançamentos "sombra" (despesa na origem, receita no destino) que aparecem na
 * tela de Lançamentos e no extrato, mas só podem ser alterados pela própria transferência.
 */
export function isTransferLeg(t: { type: string; transferGroupId?: string | null }): boolean {
  return !!t.transferGroupId && (t.type === 'EXPENSE' || t.type === 'INCOME');
}
