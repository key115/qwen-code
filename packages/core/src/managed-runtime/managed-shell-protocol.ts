/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージドランタイム（managed runtime）でバックグラウンド Shell を
// 監視・停止するための内部 HTTP ルートの「プロトコル定義」（ルートパスと要求/応答の型）だけを置く。
// 実装は packages/cli/src/serve/managed-shell-routes.ts（ルート）と
// packages/cli/src/serve/managed-shell-runtime.ts（実行側）にある。
// 同種のファイルとして managed-hook-protocol.ts / managed-monitor-protocol.ts /
// managed-terminal-protocol.ts がある。ロジックはほぼ持たず、型と定数で呼び出し側同士の契約を固定する。

import type { ManagedSessionKey } from './managed-session-records.js';

// H3 of #12827: the private maintenance route for background Shells,
// sibling to `managed-hook-protocol.ts`. Status and terminate are the only
// kinds: both answer about one supervised process named by
// `targetOperationId` — the start call's runtime invocation identity —
// never about a new model turn. See
// docs/design/2026-10-03-managed-shell-monitor-runtime.md.
//
// 日本語
// #12827 の H3: バックグラウンド Shell 用の非公開メンテナンスルートで、
// `managed-hook-protocol.ts` の兄弟にあたる。種類は status（状態確認）と terminate（停止）のみ。
// どちらも `targetOperationId`（開始呼び出し時のランタイム起動 ID）で指定された
// 1 つの監視対象プロセスについて答えるもので、新しいモデルのターンを起こすことは決してない。
// 詳細は docs/design/2026-10-03-managed-shell-monitor-runtime.md を参照。

export const MANAGED_SHELL_ROUTE = '/internal/managed-runtime/v3/shells';

// 【補足】すべての要求に共通する識別子。sessionKey でどのセッションか、operationId で
// この要求自体の操作 ID を表す（【推測】要求の追跡・重複判定用）。
interface Identity {
  readonly sessionKey: ManagedSessionKey;
  readonly operationId: string;
}

// 【補足】`A & B & (C | D)` は交差型（intersection）と判別共用体（discriminated union）の組み合わせ。
// Java ならインターフェース継承＋サブクラスで表すところを、`kind` フィールドの文字列リテラルで
// 'shell-status' か 'shell-terminate' かを型レベルで区別する。
export type ManagedShellLook = Identity & {
  readonly targetOperationId: string;
} & ({ readonly kind: 'shell-status' } | { readonly kind: 'shell-terminate' });

// 【補足】現状は Look と同じ型の別名。【推測】将来「参照」と「制御」で型を分ける余地を残すための別名。
export type ManagedShellControl = ManagedShellLook;

/**
 * The supervised unit's name, derived from the runtime invocation
 * identity, so Java, the hosted turn and the worker all derive the same
 * unit without a lookup.
 *
 * 日本語
 * 監視対象ユニットの名前。ランタイム起動 ID から導出するので、Java 側・ホスト側ターン・
 * ワーカーの三者が検索なしで同じユニット名にたどり着ける。
 * 【補足】英数字・`.`・`_`・`-` 以外の文字は `-` に置換し、`qwen-bg-` を前置する
 * （例: `op:1/2` → `qwen-bg-op-1-2`）。【推測】systemd ユニット名などとして安全な文字だけにするため。
 */
export function shellUnitNameOf(targetOperationId: string): string {
  return `qwen-bg-${targetOperationId.replace(/[^a-zA-Z0-9._-]/g, '-')}`;
}

// 【補足】プロセス終了の証拠。正常終了なら exitCode、シグナルで終了したなら exitSignal が入る
// （どちらかが null になり得る。Node.js の child_process の 'exit' イベントと同じ形）。
export interface ManagedShellExitEvidence {
  readonly exitCode: number | null;
  readonly exitSignal: string | null;
}

// 【補足】status/terminate 要求への応答ビュー。state が 'exited' のときに evidence が付く想定。
export interface ManagedShellOperationView {
  readonly operationId: string;
  /** `exited` is proven, `running` is registered-live, `unknown` is nothing. （`exited` は終了が証明済み、`running` は稼働中として登録済み、`unknown` は何も分からない状態） */
  readonly state: 'exited' | 'running' | 'unknown';
  readonly unitName?: string;
  readonly evidence?: ManagedShellExitEvidence;
}
