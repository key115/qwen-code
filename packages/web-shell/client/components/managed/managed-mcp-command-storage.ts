// 【補足】このファイルの役割: MCP サーバー管理コマンド（追加・編集・削除・有効化など）の
// 「送信中の試行（attempt）」を sessionStorage に保存・復元する。use-managed-mcp-management.ts から使われる。
// 送信後に応答を受け取る前にリロードされても、同じ requestId / idempotencyKey で結果を照会・再送でき、
// 二重実行や結果の見失いを防ぐ。sessionStorage はタブ単位で、タブを閉じると消える。
import type { ManagedMcpManagementCommand } from './managed-mcp-management-types';

// 【補足】1 回分のコマンド送信試行。operationId はサーバーが受理して非同期操作を返した後に設定される。
export interface ManagedMcpCommandAttempt {
  command: ManagedMcpManagementCommand;
  requestId: string;
  idempotencyKey: string;
  operationId?: string;
}

// 【補足】保存先を一意に決める組（ラベル付きタプル型）。プロバイダー・操作者・タブ（clientId）・
// ワークスペース・セッションのどれかが違えば別のキーになり、他人や別セッションの試行を誤って復元しない。
export type ManagedMcpCommandTarget = readonly [
  providerKey: string,
  actorScope: string,
  clientId: string,
  workspaceId: string,
  sessionId: string,
];

// 【補足】以下は保存値検証用の小さなヘルパー。record=プレーンオブジェクトか、closed=未知キーが無いか、
// token=1〜128 文字の文字列か。
function storageKey(target: ManagedMcpCommandTarget) {
  return `qwen-managed-mcp-command:v1:${JSON.stringify(target)}`;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function closed(value: Record<string, unknown>, fields: string[]) {
  return Object.keys(value).every((field) => fields.includes(field));
}

function token(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

// 【補足】保存されていた試行の厳格な検証。operationId は UUID 形式、action は既知の 7 種、
// serverId は許可文字のみ、expectedRevision は安全な非負整数。add/edit のときだけ server（ピン:
// serverId + serverRevision + 64 桁 16 進ダイジェスト）を必須とし、それ以外では存在してはならない。
function validAttempt(value: unknown): value is ManagedMcpCommandAttempt {
  if (
    !record(value) ||
    !closed(value, ['command', 'requestId', 'idempotencyKey', 'operationId']) ||
    !token(value.requestId) ||
    !token(value.idempotencyKey) ||
    (value.operationId !== undefined &&
      (typeof value.operationId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          value.operationId,
        ))) ||
    !record(value.command)
  )
    return false;
  const command = value.command;
  if (
    !closed(command, ['action', 'serverId', 'expectedRevision', 'server']) ||
    typeof command.action !== 'string' ||
    ![
      'add',
      'edit',
      'remove',
      'enable',
      'disable',
      'reload',
      'restart',
    ].includes(command.action) ||
    typeof command.serverId !== 'string' ||
    !/^[A-Za-z0-9._:-]{1,128}$/.test(command.serverId) ||
    !Number.isSafeInteger(command.expectedRevision) ||
    Number(command.expectedRevision) < 0 ||
    Number(command.expectedRevision) >= Number.MAX_SAFE_INTEGER
  )
    return false;
  const pin = command.server;
  if (command.action !== 'add' && command.action !== 'edit')
    return pin === undefined;
  return (
    record(pin) &&
    closed(pin, ['serverId', 'serverRevision', 'definitionDigest']) &&
    pin.serverId === command.serverId &&
    Number.isSafeInteger(pin.serverRevision) &&
    Number(pin.serverRevision) >= 1 &&
    typeof pin.definitionDigest === 'string' &&
    /^[0-9a-f]{64}$/.test(pin.definitionDigest)
  );
}

// 【補足】保存済みの試行を復元する。保存時の target と一致し検証に通ったものだけを返し、
// 不正なデータは削除する。ストレージ例外（無効化・容量超過など）は握りつぶして undefined を返す。
export function restoreManagedMcpCommand(
  target: ManagedMcpCommandTarget,
): ManagedMcpCommandAttempt | undefined {
  try {
    const raw = sessionStorage.getItem(storageKey(target));
    if (!raw) return undefined;
    const value: unknown = JSON.parse(raw);
    if (
      record(value) &&
      closed(value, ['target', 'attempt']) &&
      JSON.stringify(value.target) === JSON.stringify(target) &&
      validAttempt(value.attempt)
    )
      return value.attempt;
    sessionStorage.removeItem(storageKey(target));
  } catch {
    // Storage can be disabled by the embedding host.
    // 埋め込み先のホストによってストレージが無効化されている場合がある。
  }
  return undefined;
}

// 【補足】試行を保存する。attempt が undefined なら（完了・破棄時）保存値を削除する。
export function saveManagedMcpCommand(
  target: ManagedMcpCommandTarget,
  attempt: ManagedMcpCommandAttempt | undefined,
): void {
  try {
    if (attempt)
      sessionStorage.setItem(
        storageKey(target),
        JSON.stringify({ target, attempt }),
      );
    else sessionStorage.removeItem(storageKey(target));
  } catch {
    // The Hook retains the same command in memory when storage is unavailable.
    // ストレージが使えない場合でも、フック側が同じコマンドをメモリ上に保持し続ける。
  }
}
