import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { join } from 'path';

/*
 * Cliente do Yellowstone (Geyser gRPC) com @grpc/grpc-js — JS puro: roda no
 * Alpine e no Windows sem binário nativo. Protos oficiais em ./proto
 * (yellowstone-grpc-proto, Apache-2.0).
 *
 * Autenticação: header `x-token` (padrão do Yellowstone; Helius LaserStream,
 * Triton, QuickNode e Shyft aceitam). TLS quando a URL é https ou porta 443.
 */

const PROTO_DIR = join(__dirname, 'proto');
/** Bloco/tx grande cabe; o padrão de 4 MB do grpc-js derrubaria o stream. */
const MAX_MESSAGE = 64 * 1024 * 1024;

let cached: grpc.ServiceClientConstructor | null = null;
function geyserCtor(): grpc.ServiceClientConstructor {
  if (cached) return cached;
  const def = protoLoader.loadSync('geyser.proto', {
    includeDirs: [PROTO_DIR],
    keepCase: true,
    longs: String,
    enums: String,
    defaults: false,
    oneofs: true,
  });
  const pkg = grpc.loadPackageDefinition(def) as any;
  cached = pkg.geyser.Geyser as grpc.ServiceClientConstructor;
  return cached;
}

export interface GeyserTarget {
  address: string;
  tls: boolean;
}

/** `https://host:443`, `http://host:10000` ou `host:port` → alvo do grpc-js. */
export function parseGeyserUrl(raw: string): GeyserTarget {
  const v = raw.trim();
  if (/^[a-z]+:\/\//i.test(v)) {
    const u = new URL(v);
    const tls = u.protocol === 'https:' || u.protocol === 'grpcs:';
    const port = u.port || (tls ? '443' : '80');
    return { address: `${u.hostname}:${port}`, tls };
  }
  const port = v.split(':')[1];
  return { address: port ? v : `${v}:443`, tls: !port || port === '443' };
}

export type GeyserStream = grpc.ClientDuplexStream<unknown, any>;

export function openGeyserStream(url: string, token: string): { client: grpc.Client; stream: GeyserStream } {
  const target = parseGeyserUrl(url);
  const Ctor = geyserCtor();
  const client = new Ctor(
    target.address,
    target.tls ? grpc.credentials.createSsl() : grpc.credentials.createInsecure(),
    {
      'grpc.max_receive_message_length': MAX_MESSAGE,
      'grpc.max_send_message_length': MAX_MESSAGE,
      'grpc.keepalive_time_ms': 20_000,
      'grpc.keepalive_timeout_ms': 10_000,
      'grpc.keepalive_permit_without_calls': 1,
    },
  );
  const md = new grpc.Metadata();
  if (token) md.set('x-token', token);
  const stream = (client as any).Subscribe(md) as GeyserStream;
  return { client, stream };
}
