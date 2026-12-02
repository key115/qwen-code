/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバー設定に含まれる秘密情報（env の値、HTTP ヘッダーの値、OAuth の clientSecret）を
// 外部（Web UI や ACP クライアント）へ返す前に伏せ字（'__redacted__'）に置き換え（redact）、
// 編集結果が戻ってきたときに伏せ字のままの項目を保存済みの元の値へ戻す（restore）。
// こうすることで、クライアントは秘密の値を知らなくても設定を編集・保存できる。
// 主な呼び出し元: packages/cli/src/serve/workspace-agents.ts、packages/cli/src/serve/routes/workspace-settings.ts、
// packages/cli/src/serve/routes/workspace-mcp-config.ts、packages/cli/src/acp-integration/acpAgent.ts。
export const REDACTED_MCP_SECRET = '__redacted__';

// 【補足】秘密情報を持ちうる MCP サーバー設定の最小限の形。`[key: string]: unknown` はインデックスシグネチャで、
// clientSecret 以外の任意のキーも許すことを表す。
type SecretRecord = Record<string, string>;
type SecretBearingMcpServer = {
  env?: SecretRecord;
  headers?: SecretRecord;
  oauth?: { clientSecret?: string; [key: string]: unknown };
};

// 【補足】値がオブジェクトならそのまま、それ以外（null・配列・プリミティブ）なら空オブジェクトを返す（防御的な変換）。
function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// 【補足】キーは残し、値だけをすべて伏せ字にする（どの変数・ヘッダーが設定されているかは見えるようにする）。
function redactRecord(record: SecretRecord | undefined) {
  return record
    ? Object.fromEntries(
        Object.keys(record).map((key) => [key, REDACTED_MCP_SECRET]),
      )
    : record;
}

// 【補足】伏せ字の値は、同じキーの保存済みの値（文字列のとき）に戻す。新しい値はそのまま使う。
// 伏せ字なのに保存済みの値が無いキーは結果から落とす（伏せ字そのものを秘密として保存しないため）。
function restoreRecord(
  incoming: SecretRecord | undefined,
  prior: unknown,
): SecretRecord | undefined {
  if (!incoming) return incoming;
  const priorRecord = recordOf(prior);
  const result: SecretRecord = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== REDACTED_MCP_SECRET) {
      result[key] = value;
    } else if (typeof priorRecord[key] === 'string') {
      result[key] = priorRecord[key];
    }
  }
  return result;
}

// 【補足】サーバー設定 1 件の秘密情報を伏せ字にしたコピーを返す（元のオブジェクトは変更しない）。
// `<T extends SecretBearingMcpServer>` は境界付きジェネリクス（Java の <T extends X> と同じ）で、
// 呼び出し元の具体的な型を保ったまま返す。clientSecret は設定されている場合だけ置き換える。
export function redactMcpServerSecrets<T extends SecretBearingMcpServer>(
  server: T,
): T {
  return {
    ...server,
    env: redactRecord(server.env),
    headers: redactRecord(server.headers),
    ...(server.oauth?.clientSecret
      ? {
          oauth: {
            ...server.oauth,
            clientSecret: REDACTED_MCP_SECRET,
          },
        }
      : {}),
  } as T;
}

// 【補足】クライアントから戻ってきたサーバー設定 1 件の伏せ字を、existing（保存済みの設定）の値に戻す。
// clientSecret も伏せ字なら保存済みの値を使い、それが文字列でなければ undefined にする。
export function restoreRedactedMcpSecrets<T extends SecretBearingMcpServer>(
  server: T,
  existing: Record<string, unknown>,
): T {
  const existingOauth = recordOf(existing['oauth']);
  const incomingSecret = server.oauth?.clientSecret;
  const restoredSecret =
    incomingSecret === REDACTED_MCP_SECRET
      ? existingOauth['clientSecret']
      : incomingSecret;
  return {
    ...server,
    env: restoreRecord(server.env, existing['env']),
    headers: restoreRecord(server.headers, existing['headers']),
    ...(server.oauth
      ? {
          oauth: {
            ...server.oauth,
            ...(typeof restoredSecret === 'string'
              ? { clientSecret: restoredSecret }
              : { clientSecret: undefined }),
          },
        }
      : {}),
  } as T;
}

// 【補足】settings の mcpServers（サーバー名 → 設定）全体を伏せ字にする。
export function redactMcpServersSetting(value: unknown): unknown {
  const servers = recordOf(value);
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => {
      const record = recordOf(server) as SecretBearingMcpServer &
        Record<string, unknown>;
      return [name, redactMcpServerSecrets(record)];
    }),
  );
}

// 【補足】mcpServers 全体の伏せ字を戻す。保存済みの設定とはサーバー名で対応づける
// （名前を変えたサーバーは保存済みの値と対応しないので、伏せ字の項目は落ちる）。
export function restoreRedactedMcpServersSetting(
  value: unknown,
  existing: unknown,
): unknown {
  const servers = recordOf(value);
  const existingServers = recordOf(existing);
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => {
      const record = recordOf(server) as SecretBearingMcpServer &
        Record<string, unknown>;
      return [
        name,
        restoreRedactedMcpSecrets(record, recordOf(existingServers[name])),
      ];
    }),
  );
}
