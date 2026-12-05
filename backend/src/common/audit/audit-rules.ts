/*
 * Regras PURAS da auditoria — o que entra no log, o que é sensível e como se
 * calcula o "antes → depois". Sem Prisma, sem request: testável com objetos na
 * mão (`audit-rules.spec.ts`).
 */

/**
 * Tabelas que NÃO entram no log de alterações. Não são ações de pessoas: são
 * caches, dados de mercado e ingestão automática em volume (o bot captura
 * mensagens o tempo todo; a sincronização de carteira grava milhares de trades
 * e candles). Auditar isso afogaria o log — e o banco numa VPS de 1 GB — sem
 * responder a nenhuma pergunta de "quem mudou o quê".
 */
export const UNAUDITED_MODELS: ReadonlySet<string> = new Set([
  'AuditLog', // nunca: seria recursivo
  'BillingEvent', // trava de idempotência do webhook
  'CryptoScanCursor', // posição da varredura on-chain
  'OnchainCache',
  'Trade',
  'TradeAttribution',
  'TokenPosition',
  'MetricSnapshot',
  'TokenCandle',
  'TokenCandleCoverage',
  'TokenPrice',
  'SolDayPrice',
  'WalletScan',
  'CapturedMessage', // ingestão do bot
  'MessageCall',
  'Notification', // 1 por captura por usuário, em lote
  // Tracker: webhooks/crons em volume, tudo derivado e recomputável. O que é
  // ação de pessoa (TrackerFollow, handles no KolPreset) continua auditado.
  'TrackerWallet',
  'TrackerToken',
  'TrackerTrade',
  'TrackerThread',
  'TrackerCallOutcome',
  'TrackerRunnerBuyer',
  'TrackerDiscoveredWallet',
  'TrackerProviderState',
  // Deep Ranking: classificação recalculada pelo cron. A temporada (admin)
  // continua auditada.
  'RankingStanding',
  // Copy Trade: a W1 guarda a chave CIFRADA — o log automático gravaria os
  // bytes. Criação/saque são registrados à mão (W1_CREATED, WITHDRAW_*).
  'TradingWallet',
  // Decisões do executor: uma por ação de KOL por copy, em volume. A ação da
  // pessoa (criar/pausar/ajustar o Copy) continua auditada.
  'CopyEvent',
  'CopyPosition',
]);

export function isAudited(model: string | undefined): model is string {
  return !!model && !UNAUDITED_MODELS.has(model);
}

/**
 * Campos técnicos: mudam sozinhos a cada gravação/sincronização. Uma alteração
 * em que SÓ eles mudaram não vira log (senão cada sync de carteira ou login
 * geraria um registro vazio de sentido). Quando mudam junto com outros, somem
 * do diff pelo mesmo motivo.
 */
export const IGNORED_FIELDS: ReadonlySet<string> = new Set([
  'updatedAt',
  'lastSyncAt',
  'lastSyncedAt',
  'syncStatus',
  'syncError',
  'lastLoginAt', // o login tem evento próprio (LOGIN)
  'checkedAt', // varredura de cobrança cripto
  // Sincronização de carteira: gravados a cada ciclo da ingestão.
  'syncSource',
  'syncCursor',
  'syncAttempts',
  'nextRetryAt',
  'firstTxAt',
]);

/**
 * Campos sensíveis: o log registra QUE mudaram, nunca o valor. Lista EXATA (não
 * padrão aberto): um regex como /hash|token|auth/ escondia `txHash`,
 * `authorId`, `tokensAnalyzed` — dados que a auditoria precisa mostrar.
 *
 * Do schema atual: senha (hash), bytes do avatar e as credenciais da inscrição
 * de push (endpoint/p256dh/auth — com elas qualquer um manda push ao aparelho).
 * O resto são nomes clássicos de segredo, para campos que surgirem no futuro.
 */
const SENSITIVE_FIELDS: ReadonlySet<string> = new Set(
  [
    'password',
    'passwordHash',
    'avatarData',
    'endpoint',
    'p256dh',
    'auth',
    'secret',
    'refreshToken',
    'accessToken',
    'resetToken',
    'apiKey',
    'privateKey',
    'mfaSecret',
    'mfaCode',
    'otp',
    'otpCode',
    'codeHash',
    'secretCiphertext',
    'dekCiphertext',
  ].map((f) => f.toLowerCase()),
);

export const REDACTED = '[redacted]';

export function isSensitiveField(field: string): boolean {
  return SENSITIVE_FIELDS.has(field.toLowerCase());
}

/**
 * Converte um valor para algo que cabe em JSON sem perder o sentido: BigInt
 * vira string, Date vira ISO, Decimal (Prisma) vira string, bytes viram um
 * resumo. Objetos e arrays são convertidos recursivamente.
 */
export function toJsonValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null) return null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return `[${value.byteLength} bytes]`;
  if (Array.isArray(value)) return value.map(toJsonValue);
  if (typeof value === 'object') {
    // Prisma.Decimal e afins: têm toString próprio e nenhum campo útil.
    const ctor = (value as object).constructor?.name;
    if (ctor === 'Decimal' || ctor === 'Decimal2') return String(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = isSensitiveField(k) ? REDACTED : toJsonValue(v);
    }
    return out;
  }
  return value;
}

export type FieldChange = { old: unknown; new: unknown };
export type Changes = Record<string, FieldChange>;

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(toJsonValue(a)) === JSON.stringify(toJsonValue(b));
}

/**
 * Diferença campo a campo entre o registro ANTES e DEPOIS de um update. Só
 * entram campos presentes nos dois lados (um `select` estreito no update não
 * vira "campo apagado") e que de fato mudaram. `null` quando nada relevante
 * mudou — o chamador não grava log nesse caso.
 */
export function diffRecords(
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined,
): Changes | null {
  if (!before || !after) return null;
  const changes: Changes = {};
  for (const key of Object.keys(after)) {
    if (!(key in before)) continue;
    if (IGNORED_FIELDS.has(key)) continue;
    if (sameValue(before[key], after[key])) continue;
    changes[key] = isSensitiveField(key)
      ? { old: REDACTED, new: REDACTED }
      : { old: toJsonValue(before[key]), new: toJsonValue(after[key]) };
  }
  return Object.keys(changes).length > 0 ? changes : null;
}

/** CREATE: todo campo sai de `null` para o valor gravado. */
export function createdChanges(after: Record<string, unknown>): Changes {
  return snapshot(after, (v) => ({ old: null, new: v }));
}

/** DELETE: todo campo sai do valor que tinha para `null`. */
export function deletedChanges(before: Record<string, unknown>): Changes {
  return snapshot(before, (v) => ({ old: v, new: null }));
}

function snapshot(
  record: Record<string, unknown>,
  toChange: (v: unknown) => FieldChange,
): Changes {
  const changes: Changes = {};
  for (const [key, value] of Object.entries(record)) {
    if (IGNORED_FIELDS.has(key)) continue;
    changes[key] = toChange(
      isSensitiveField(key) ? REDACTED : toJsonValue(value),
    );
  }
  return changes;
}

/**
 * `updateMany`: não há "depois" por linha — o depois de cada campo é o que foi
 * aplicado (`data`). Operações atômicas (`{ increment: 1 }`) ficam registradas
 * como vieram, que é a informação honesta que se tem.
 */
export function appliedChanges(
  before: Record<string, unknown>,
  data: Record<string, unknown>,
): Changes | null {
  const after: Record<string, unknown> = { ...before };
  for (const [k, v] of Object.entries(data ?? {})) {
    after[k] =
      v !== null && typeof v === 'object' && 'set' in v
        ? (v as { set: unknown }).set
        : v;
  }
  return diffRecords(before, after);
}

/** Id de um registro para o log (`id` quando existe; senão a chave inteira). */
export function recordId(
  record: Record<string, unknown> | null | undefined,
): string | null {
  if (!record) return null;
  if (record.id !== undefined && record.id !== null) return String(record.id);
  if (record.userId !== undefined && record.userId !== null)
    return String(record.userId);
  return null;
}

/** Linhas de um *_MANY com diff por linha; acima disso, só o resumo. */
export const MANY_ROWS_DETAIL_LIMIT = 20;

/** Caminho sem query string nem fragmento (podem carregar tokens), limitado. */
export function sanitizePath(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const path = raw.split(/[?#]/)[0];
  return path.slice(0, 500) || null;
}

/** Tamanho máximo de user-agent guardado. */
export const MAX_USER_AGENT = 300;
