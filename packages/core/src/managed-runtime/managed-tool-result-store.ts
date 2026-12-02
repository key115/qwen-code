/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール実行結果（大きな出力をセグメント分割して保存する「O1a セグメントプロトコル」）
// の保存先ストアのインターフェースだけを定義する。
// - 実装は resource-tool-result-store.ts（ResourceToolResultStore）など。
// - 利用側は packages/cli/src/serve/remote-shell-result-publication.ts や
//   managed-external-publication.ts、managed-background-delivery.ts など。
// - 結果データの型（マニフェスト・レシート等）は managed-tool-result.ts で定義されている。
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import type {
  ToolResultManifest,
  ToolResultPrefix,
  ToolResultSealReceipt,
  ToolResultSegmentReceipt,
  ToolResultStoreOutcome,
} from './managed-tool-result.js';

// 【補足】範囲読み出し時に「読もうとしているマニフェストが本当に期待したツール呼び出しのものか」を
// 照合するための識別フィールド群。マニフェストの型から必要なキーだけを Pick で抜き出している。
export type ToolResultExpectedIdentity = Pick<
  ToolResultManifest,
  | 'tenantId'
  | 'sessionId'
  | 'turnId'
  | 'executionCallId'
  | 'callId'
  | 'invocationDigest'
  | 'bindingGeneration'
  | 'captureId'
  | 'revision'
>;

// 【補足】マニフェストが示す指定ストリーム（stdout 等）から offset/length のバイト範囲を読む要求。
export interface ToolResultRangeRequest {
  readonly manifestRef: ManagedSessionDurableRef;
  readonly expectedIdentity: ToolResultExpectedIdentity;
  readonly streamId: string;
  readonly offset: number;
  readonly length: number;
}

/** Private, Session-owned storage for the O1a segment protocol. （O1a セグメントプロトコル用の、セッションが所有する非公開ストレージ） */
// 【補足】各メソッドの役割:
// - publish: 結果の 1 セグメント（チャンク）を保存する。
// - seal: ストリーム 1 本を、セグメント数・総バイト数・ダイジェストを確定させて封印する（以後追記不可）。
// - prefix: ordinal 0 から連続して保存済みの部分の要約（セグメント数・バイト数・ダイジェスト・封印済みか）を返す。
// - readRange: マニフェスト → ページ → セグメントを辿って、ストリームの任意のバイト範囲を読む。
// - close: リソース解放。
// request が unknown なのは、実装側で必ず実行時検証（parse）してから使う前提のため【推測】。
// 戻り値は ok/refused の判別共用体で、例外ではなく拒否コードで失敗を返す。
export interface ToolResultSegmentStore {
  publish(
    request: unknown,
  ): Promise<ToolResultStoreOutcome<ToolResultSegmentReceipt>>;
  seal(
    request: unknown,
  ): Promise<ToolResultStoreOutcome<ToolResultSealReceipt>>;
  prefix(request: unknown): Promise<ToolResultStoreOutcome<ToolResultPrefix>>;
  readRange(
    request: ToolResultRangeRequest,
  ): Promise<ToolResultStoreOutcome<Buffer>>;
  close(): Promise<void>;
}
