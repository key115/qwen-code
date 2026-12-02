/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime（ホストがワークスペースごとに起動する
// 隔離ワーカー）を「アクティベート（起動・利用）」する側が共有する型と定数だけを定義する。
// 実装は持たず、local-process-runtime-activator.ts（ローカル子プロセスとしてワーカーを
// 起動する実装）などがこれらの型を使う。

import type { WorkspaceRuntime } from './workspace-registry.js';

// 【補足】ワーカー起動完了までの待ち時間上限（5 分）。
export const MANAGED_RUNTIME_STARTUP_MS = 5 * 60_000;
// 【補足】ワーカーへの各リクエストに付けるリース ID / エポックのヘッダー名。
// ワーカー側は managed-runtime-attestation-contract.ts の authorizeManagedRuntime() で照合する。
export const MANAGED_LEASE_ID_HEADER = 'X-Qwen-Managed-Lease-Id';
export const MANAGED_LEASE_EPOCH_HEADER = 'X-Qwen-Managed-Lease-Epoch';

// 【補足】どのテナントのどのワークスペースランタイムに対する要求かを表すスコープ。
export interface ManagedRuntimeScope {
  readonly tenantId: string;
  readonly runtime: WorkspaceRuntime;
}
// 【補足】ワーカー起動時に渡す boot ペイロード。cliEntry は起動する CLI エントリーの
// パス、gatewayIncarnation は起動元ゲートウェイの世代 ID、token はワーカー認証用の秘密、
// outputRoot はワーカー用の出力ディレクトリ（local-process-runtime-activator.ts では
// <stateDir>/workers/<leaseId> を 0o700 で作成し、停止時に削除する）。
export interface ManagedWorkerBoot {
  readonly type: 'boot';
  readonly cliEntry: string;
  readonly version: 1;
  readonly gatewayIncarnation: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly workspaceCwd: string;
  readonly token: string;
  readonly outputRoot: string;
}
// 【補足】起動済みワーカーへの接続先。deadline は起動（準備）の期限（Date.now() 基準のミリ秒時刻）で、
// local-process-runtime-activator.ts では起動開始時刻 + MANAGED_RUNTIME_STARTUP_MS（options.startupMs で
// 上書き可）から計算され、既に ready な世代を再利用する場合は現在時刻から計算し直される。
export interface ManagedRuntimeEndpoint {
  readonly url: string;
  readonly boot: ManagedWorkerBoot;
  readonly deadline: number;
}
// 【補足】ランタイム利用の終了理由（文字列リテラルのユニオン型。Java の enum に近い使い方）。
export type RuntimeFinishReason = 'completed' | 'failed' | 'cancelled';
// 【補足】ランタイムが解放・停止されたことを示す例外。中断シグナル（AbortSignal）の理由として
// 使われる（例: 'Managed Runtime evicted.'、'Managed Runtime use ended.'）。
export class ManagedRuntimeReleasedError extends Error {}
// 【補足】ランタイム 1 回分の利用ハンドル。
// - endpoint: 起動完了で解決される接続先（Promise）
// - signal: ランタイムが使えなくなったときに中断される AbortSignal
// - exited: ワーカープロセス終了で解決される Promise
// - release(reason): 利用を終える
// - beginOperation(): 操作の開始を記録し、終了時に呼ぶ関数を返す。引数 certain が false
//   （結果が不確定）だと、local-process-runtime-activator.ts ではそのワーカーを引退扱いにし、
//   利用者がいなくなった時点で停止する（不確定な実行の封じ込め）
export interface ManagedRuntimeUse {
  readonly endpoint: Promise<ManagedRuntimeEndpoint>;
  readonly signal: AbortSignal;
  readonly exited: Promise<void>;
  release(reason: RuntimeFinishReason): void;
  beginOperation(): (certain: boolean) => void;
}
