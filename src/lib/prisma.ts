import { PrismaClient } from '@prisma/client';
import { env, isDbConfigured } from '../config/env.js';
import { hideTransferLegs } from './transfer-legs.js';

/**
 * Acrescenta `connection_limit`/`pool_timeout` à URL quando ela não os traz.
 * O Prisma abre por padrão (núcleos × 2 + 1) conexões por processo e o pooler do
 * Supabase em modo sessão aceita só 15 no total — estourar isso devolve
 * `EMAXCONNSESSION` e as telas que consultam em paralelo (dashboard, lançamentos)
 * caem em 500. Um `connection_limit` explícito na URL sempre prevalece.
 */
export function withPoolDefaults(url: string, limit: number): string {
  const add = (current: string, key: string, value: number) =>
    new RegExp(`[?&]${key}=`).test(current) ? current : `${current}${current.includes('?') ? '&' : '?'}${key}=${value}`;
  // pool_timeout: com poucas conexões as consultas esperam na fila; 30 s evita falso erro de "timeout" em picos
  return add(add(url, 'connection_limit', limit), 'pool_timeout', 30);
}

/**
 * Cliente Prisma único. Só é instanciado se DATABASE_URL estiver preenchida;
 * caso contrário fica `null` e as rotas de domínio respondem 503.
 */
export const prisma: PrismaClient | null = isDbConfigured
  ? hideTransferLegs(new PrismaClient({
      datasourceUrl: withPoolDefaults(env.DATABASE_URL, env.DB_CONNECTION_LIMIT),
      // O padrão do Prisma é 5 s por transação interativa. Compras parceladas e séries fazem várias
      // consultas por parcela; com o banco a ~200 ms de distância (dev local → Supabase nos EUA) isso
      // estoura e dá "Transaction not found". Quem passar `{ timeout }` explícito continua valendo.
      transactionOptions: { maxWait: 20_000, timeout: 120_000 },
      log: env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
    }))
  : null;

export function getPrisma(): PrismaClient {
  if (!prisma) {
    throw Object.assign(new Error('DB_UNAVAILABLE'), { statusCode: 503, code: 'DB_UNAVAILABLE' });
  }
  return prisma;
}
