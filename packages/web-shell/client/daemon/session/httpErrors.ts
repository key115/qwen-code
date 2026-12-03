/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）への HTTP 呼び出しで発生したエラーを分類するヘルパー群。
// SDK の DaemonHttpError（HTTP ステータスとレスポンス body を持つ例外）を受け取り、
// 「セッションが消えた（404/410）」「clientId 無効」「ACP 子プロセス容量不足」
// 「セッション数上限」「システム過負荷」などを判定する。
// 主な呼び出し元: daemon/session/actions.ts、DaemonSessionProvider.tsx、
// hooks/useCapacityRecovery.ts（容量不足からの復旧 UI）、components/workspaces/CapacityRecoveryDialog.tsx。
// 【補足】引数が unknown なのは、catch 節で受け取る値は TypeScript では型が保証されないため
// （Java の catch (Exception e) と違い、任意の値が throw されうる）。

import { DaemonHttpError } from '@qwen-code/sdk/daemon';

// 【補足】エラーから HTTP ステータスコードを取り出す。DaemonHttpError 以外でも
// `status: number` を持つオブジェクト（fetch 由来のエラー等）なら拾う。取れなければ undefined。
export function extractHttpStatus(error: unknown): number | undefined {
  if (error instanceof DaemonHttpError) return error.status;
  if (isRecord(error) && typeof error['status'] === 'number') {
    return error['status'];
  }
  return undefined;
}

// 【補足】400 かつ body.code === 'invalid_client_id' のとき true。
// デーモン側がクライアント ID（接続ごとの識別子）を認識しなくなった場合で、
// actions.ts のセッション復元処理は、これが true なら clientId なしで再試行する。
export function isInvalidClientIdError(error: unknown): boolean {
  return (
    error instanceof DaemonHttpError &&
    error.status === 400 &&
    isRecord(error.body) &&
    error.body['code'] === 'invalid_client_id'
  );
}

// 【補足】ACP（Agent Client Protocol）子プロセスの容量枯渇エラーかを判定する。
// エラーコードの置き場所がレスポンス形式によって異なるため、以下 5 箇所のどれかが
// 'acp_child_capacity_exhausted' なら true とする:
//   1. body.code  2. body.data.errorKind  3. body.data.code
//   4. body.capacity.code  5. body.data.capacity.code（JSON-RPC エラーの data 内）
export function isAcpChildCapacityError(error: unknown): boolean {
  if (!(error instanceof DaemonHttpError) || !isRecord(error.body))
    return false;
  const body = error.body;
  const data = isRecord(body['data']) ? body['data'] : undefined;
  const capacity = isRecord(body['capacity']) ? body['capacity'] : undefined;
  const rpcCapacity = isRecord(data?.['capacity'])
    ? data['capacity']
    : undefined;
  return [
    body['code'],
    data?.['errorKind'],
    data?.['code'],
    capacity?.['code'],
    rpcCapacity?.['code'],
  ].includes('acp_child_capacity_exhausted');
}

// 【補足】同時セッション数の上限超過（'session_limit_exceeded'）かを判定する。
// body.code / body.data.errorKind / body.data.code のいずれかを見る。
export function isSessionLimitExceededError(error: unknown): boolean {
  if (!(error instanceof DaemonHttpError) || !isRecord(error.body))
    return false;
  const body = error.body;
  const data = isRecord(body['data']) ? body['data'] : undefined;
  return [body['code'], data?.['errorKind'], data?.['code']].includes(
    'session_limit_exceeded',
  );
}

// 【補足】デーモンがシステム過負荷（'system_overloaded'）で要求を拒否したかを判定する。
export function isSystemOverloadedError(error: unknown): boolean {
  if (!(error instanceof DaemonHttpError) || !isRecord(error.body))
    return false;
  const body = error.body;
  const data = isRecord(body['data']) ? body['data'] : undefined;
  return [body['code'], data?.['errorKind'], data?.['code']].includes(
    'system_overloaded',
  );
}

// 【補足】型ガード（type guard）。戻り値型 `value is Record<...>` により、true を返した分岐では
// TypeScript コンパイラが value をプレーンなオブジェクトとして扱える（Java の instanceof 後の
// キャストを自動で行うイメージ）。null と配列は除外する。
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】容量不足エラーのうち「ユーザー操作（他セッションを閉じる等）で回復可能」なものだけ true。
// 判定手順:
//   1. まず isAcpChildCapacityError で容量系エラーであることを確認
//   2. body.data があればそれを、無ければ body 自体を payload とみなす
//   3. コードは body.code（文字列）を優先し、無ければ payload.errorKind → payload.code の順で採用
//   4. 'acp_child_capacity_exhausted'、または retryable=true の
//      'standalone_creation_rolled_back'（作成途中でロールバックされた）なら回復可能
// hooks/useCapacityRecovery.ts などが復旧ダイアログ表示の判断に使う。
export function isRecoverableAcpCapacityError(error: unknown): boolean {
  if (
    !isAcpChildCapacityError(error) ||
    !(error instanceof DaemonHttpError) ||
    !isRecord(error.body)
  )
    return false;
  const body = error.body;
  const payload = isRecord(body['data']) ? body['data'] : body;
  const code =
    typeof body['code'] === 'string'
      ? body['code']
      : (payload['errorKind'] ?? payload['code']);
  return (
    code === 'acp_child_capacity_exhausted' ||
    (code === 'standalone_creation_rolled_back' &&
      payload['retryable'] === true)
  );
}
