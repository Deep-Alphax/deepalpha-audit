/**
 * Cliente JSON-RPC mínimo (Solana e EVM falam o mesmo envelope).
 *
 * `fetch` nativo com timeout: uma chamada presa não pode segurar a varredura
 * inteira. A URL NUNCA entra em mensagem de erro — a da Helius carrega a API
 * key na query string, e erro vai para log.
 */
const TIMEOUT_MS = 10_000;

export class JsonRpcError extends Error {}

export async function jsonRpc<T>(
  url: string,
  method: string,
  params: unknown[],
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new JsonRpcError(`${method}: ${(err as Error).name}`);
  }
  if (!res.ok) throw new JsonRpcError(`${method}: HTTP ${res.status}`);

  const body = (await res.json()) as {
    result?: T;
    error?: { code: number; message: string };
  };
  if (body.error) {
    throw new JsonRpcError(
      `${method}: ${body.error.code} ${body.error.message}`,
    );
  }
  return body.result as T;
}
