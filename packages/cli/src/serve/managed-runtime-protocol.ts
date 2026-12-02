/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime（ホスト側サービスが管理するツール実行ランタイム）との
// 間で交わす「準備（prepare）/ マニフェスト / 実行 / キャンセル」のリクエスト・レスポンス型を定義する。
// 型定義のみで、実行時のロジックは sameManagedRuntimeIdentity() だけ。
// 現状、外部から import されているのは ManagedRuntimePrepareRequest のみで、
// packages/cli/src/serve/managed-runtime-broker-client.ts の ManagedRuntimeBrokerClient.acquire() が引数型として使う。
// 【推測】その他のレスポンス型と sameManagedRuntimeIdentity() は現時点でリポジトリ内に参照元がなく、
// 旧プロトコル（v1）の名残、または将来用の定義と思われる。

import type {
  BridgeManagedRuntimeToolExecuteResult,
  BridgeManagedRuntimeToolManifest,
} from '@qwen-code/acp-bridge/bridgeTypes';

// 【補足】`as const` によりこの定数の型は number ではなくリテラル型 `1` になる。
// 下の各インターフェースの `typeof MANAGED_RUNTIME_PROTOCOL_VERSION` は「値 1 のみ許す型」を意味し、
// Java でいえば定数をそのまま型として使えるイメージ（バージョン不一致をコンパイル時に検出できる）。
export const MANAGED_RUNTIME_PROTOCOL_VERSION = 1 as const;

// 【補足】ランタイム準備要求。tenantId / workspaceId / workspaceCwd / sessionId の 4 つで
// 「どのテナントのどのワークスペース・セッション用のランタイムか」を識別する。
// turnKind は、そのセッションで最初のターン（'bootstrap'）か、既存ランタイムを再利用する後続ターン（'continuation'）かを表す
// （TypeScript の文字列リテラルのユニオン型で、Java の enum に近い役割）。
export interface ManagedRuntimePrepareRequest {
  readonly protocolVersion: typeof MANAGED_RUNTIME_PROTOCOL_VERSION;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly workspaceCwd: string;
  readonly sessionId: string;
  readonly turnKind: 'bootstrap' | 'continuation';
}

export interface ManagedRuntimeReadyResponse {
  readonly protocolVersion: typeof MANAGED_RUNTIME_PROTOCOL_VERSION;
  readonly ready: true;
}

export interface ManagedRuntimeManifestResponse {
  readonly protocolVersion: typeof MANAGED_RUNTIME_PROTOCOL_VERSION;
  readonly manifest: BridgeManagedRuntimeToolManifest;
}

export interface ManagedRuntimeExecuteResponse {
  readonly protocolVersion: typeof MANAGED_RUNTIME_PROTOCOL_VERSION;
  readonly result: BridgeManagedRuntimeToolExecuteResult;
}

export interface ManagedRuntimeCancelResponse {
  readonly protocolVersion: typeof MANAGED_RUNTIME_PROTOCOL_VERSION;
  readonly cancelled: boolean;
}

// 【補足】2 つの準備要求が同一ランタイム（同じテナント・ワークスペース・作業ディレクトリ・セッション）を
// 指しているかを判定する。turnKind と protocolVersion は比較対象外（同じランタイムで別ターンでも同一とみなすため）。
export function sameManagedRuntimeIdentity(
  left: ManagedRuntimePrepareRequest,
  right: ManagedRuntimePrepareRequest,
): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.workspaceId === right.workspaceId &&
    left.workspaceCwd === right.workspaceCwd &&
    left.sessionId === right.sessionId
  );
}
