/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted（リモートのセッションストアに状態を置く）Harness が、
// あるセッションの書き込み権（writer ownership）を手放すときにやり取りする型だけを定義する。
// 実行コードは無く、`import type` で参照される型定義専用モジュール（コンパイル後は空に近い）。
// - リクエストを送り、レシート（受領証）を組み立てるのは
//   packages/core/src/managed-runtime/http-managed-session-store.ts の releaseOwnership()。
// - 呼び出し側は packages/cli/src/serve/hosted-harness-session/session-suspension.ts
//   （セッションの一時停止時）や session-open.ts / session-state.ts（配置情報の保持）。
// 【補足】`import type` は型情報だけを取り込む ESM 構文で、実行時には消える
// （Java の import と違い、値の読み込みを伴わないことを明示できる）。
import type { ManagedSessionCommitProof } from './managed-session-storage.js';
import type { ManagedSessionKey } from './managed-session-records.js';

// 【補足】Harness の「配置（placement）」を識別する情報。どのインスタンス（instanceId）の、
// どの起動（bootId。http-managed-session-store.ts では writerId と一致することを検証）で、
// 何世代目の配置（placementEpoch。1 以上の安全な整数）かを表す。【推測】古い配置からの解放要求を
// 取り違えないためのフェンス（fencing）として使われる。
export interface HostedHarnessPlacement {
  readonly instanceId: string;
  readonly bootId: string;
  readonly placementEpoch: number;
}

// 【補足】所有権解放リクエスト。配置情報に加えて、冪等性のための操作 ID（operationId）と、
// 「ここまでのジャーナルを確定させた」ことの証明（commitProof: 最終コミット番号とその接頭辞ハッシュ）を持つ。
// releaseOwnership() は commitProof がサーバーから付与された現在の確定ヘッドと一致しない場合に拒否する。
// 【補足】`extends` によるインターフェース継承は Java と同様だが、TS では構造的型付けなので
// 同じ形のオブジェクトであれば明示的な implements が無くても代入できる。
export interface HostedHarnessReleaseRequest extends HostedHarnessPlacement {
  readonly operationId: string;
  readonly commitProof: ManagedSessionCommitProof;
}

// 【補足】解放完了のレシート。リクエスト内容とセッションキー（tenantId/workspaceId/sessionId）を
// すべて含み（インターフェースの多重継承）、サーバー側で確定した書き込み世代・ジャーナル版数・
// 確定済みシーケンス番号を付け加える。
// format と state は文字列リテラル型で、その値以外は型エラーになる（列挙型の代わりに使われる TS の慣用）。
export interface HostedHarnessReleaseReceipt
  extends HostedHarnessReleaseRequest,
    ManagedSessionKey {
  readonly format: 'qwen-hosted-harness-release/1';
  readonly writerGeneration: number;
  readonly journalRevision: number;
  readonly committedSequence: number;
  readonly state: 'RELEASED';
}
