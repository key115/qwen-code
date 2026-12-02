/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime の「ユーザー端末（Web ターミナル）」用
// 内部メンテナンスルートの型と URL 定数を定義するプロトコル定義ファイル（実行ロジックは無い）。
// - MANAGED_TERMINAL_ROUTE は packages/cli/src/serve/managed-terminal-routes.ts で HTTP ルートとして登録される。
// - ManagedTerminalLook は packages/cli/src/serve/managed-runtime-terminal.ts で
//   「状態問い合わせ / 強制終了」要求の型として使われる。
// - 兄弟ファイル managed-shell-protocol.ts（バックグラウンド Shell の状態確認・停止用）と同じ形の設計。
import type { ManagedSessionKey } from './managed-session-records.js';

// The private maintenance route for user terminals, sibling to
// `managed-shell-protocol.ts`. Status and terminate are the only kinds: both
// answer about one open terminal named by `targetOperationId` — the terminal
// id the relay admitted the hold for — never about a new model turn. See
// docs/design/2026-11-10-managed-web-terminal.md.
//
// 日本語
// ユーザー端末用の非公開メンテナンスルート。`managed-shell-protocol.ts` の兄弟にあたる。
// 種類は status（状態確認）と terminate（終了）の 2 つだけで、どちらも
// `targetOperationId`（リレーが保持（hold）を許可した端末 ID）で指定される 1 つの開いた端末について応答する。
// 新しいモデルのターンについて応答することは決してない。
// 詳細は docs/design/2026-11-10-managed-web-terminal.md を参照。

export const MANAGED_TERMINAL_ROUTE = '/internal/managed-runtime/v3/terminals';

// 【補足】全リクエスト共通の識別情報。operationId はこの問い合わせ自体の ID、
// 対象端末は下の targetOperationId で別に指定する。
interface Identity {
  // A terminal is addressed by tenant + Session (the Session is the workspace
  // selector); unlike a Turn it carries no separate workspaceId.
  // 端末はテナント + セッションで指定される（セッションがワークスペースの選択子を兼ねる）。
  // ターン（Turn）とは異なり、別個の workspaceId は持たない。
  // 【補足】Pick<T, K> は型 T から指定プロパティだけを抜き出す TypeScript のユーティリティ型
  // （Java には直接の対応物がない。部分インターフェースを型レベルで自動生成するイメージ）。
  readonly sessionKey: Pick<ManagedSessionKey, 'tenantId' | 'sessionId'>;
  readonly operationId: string;
}

// 【補足】交差型（&）とユニオン型（|）の組み合わせ。kind の値で分岐できる
// 判別共用体（discriminated union）で、Java の sealed interface + record に近い。
export type ManagedTerminalLook = Identity & {
  readonly targetOperationId: string;
} & (
    | { readonly kind: 'terminal-status' }
    | { readonly kind: 'terminal-terminate' }
  );

// 【補足】端末プロセスの終了証拠。通常終了なら exitCode、シグナルで終了したなら exitSignal が入る想定。
export interface ManagedTerminalExitEvidence {
  readonly exitCode: number | null;
  readonly exitSignal: string | null;
}

export interface ManagedTerminalOperationView {
  readonly operationId: string;
  /** `exited` is proven, `running` is registered-live, `unknown` is nothing. （`exited` は終了が証明済み、`running` は稼働中として登録済み、`unknown` は何の情報もない状態） */
  readonly state: 'exited' | 'running' | 'unknown';
  /** The worker's unit name; the wire requires it on a `running` answer. （ワーカーのユニット名。`running` の応答では通信仕様上必須） */
  readonly unitName?: string;
  readonly evidence?: ManagedTerminalExitEvidence;
}
