/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ホスト型ランタイムの Monitor（シェルで起動したバックグラウンド監視処理）を
// 保守するための内部ルートの型定義。状態照会（monitor-status）と停止（monitor-stop）のみを扱う。
// 主な利用箇所: packages/cli/src/serve/managed-monitor-routes.ts、packages/cli/src/serve/managed-monitor-runtime.ts。
import type { ManagedSessionKey } from './managed-session-records.js';
import type { ManagedShellExitEvidence } from './managed-shell-protocol.js';

// H3 of #12827: the private maintenance route for Monitors, sibling to
// `managed-shell-protocol.ts`. Status and stop are the kinds: both answer
// about one supervised watch named by `targetOperationId` — the execution
// identity that started it — never about a new model turn. The stop kind
// carries the recovery `targetOperationId` as the design's recovery list
// requires. See docs/design/2026-10-03-managed-shell-monitor-runtime.md.
//
// 日本語
// #12827 の H3: Monitor 用の非公開保守ルートで、`managed-shell-protocol.ts` の兄弟にあたる。
// 種別は status と stop の 2 つで、どちらも `targetOperationId`（その監視を開始した実行の識別子）で
// 指定された 1 つの監視対象（supervised watch）についてだけ応答し、新しいモデルターンについては扱わない。
// 設計の回復手順リストが要求するとおり、stop 種別は回復用の `targetOperationId` を運ぶ。
// docs/design/2026-10-03-managed-shell-monitor-runtime.md を参照。

export const MANAGED_MONITOR_ROUTE = '/internal/managed-runtime/v3/monitors';

interface Identity {
  readonly sessionKey: ManagedSessionKey;
  readonly operationId: string;
}

// 【補足】交差型（&）とユニオン型（|）で「Identity + targetOperationId + kind が status か stop」を表す。
export type ManagedMonitorLook = Identity & {
  readonly targetOperationId: string;
} & ({ readonly kind: 'monitor-status' } | { readonly kind: 'monitor-stop' });

export type ManagedMonitorControl = ManagedMonitorLook;

/**
 * The supervised watch unit's name, derived from the execution identity,
 * so the route, the watcher and every maintainer derive the same unit
 * without a lookup.
 *
 * 日本語
 * 監視ユニット（supervised watch unit）の名前。実行の識別子から導出するので、ルート・監視プロセス・
 * すべての保守処理が検索なしで同じユニット名を得られる。
 *
 * 【補足】英数字と `._-` 以外の文字は `-` に置き換える（ユニット名として安全な文字だけにする）。
 * 例: 'op:1/a' → 'qwen-mon-op-1-a'。
 */
export function monitorUnitNameOf(targetOperationId: string): string {
  return `qwen-mon-${targetOperationId.replace(/[^a-zA-Z0-9._-]/g, '-')}`;
}

// 【補足】応答: running（実行中）/ exited（終了、evidence に終了の証拠）/ unknown（不明）。
export interface ManagedMonitorOperationView {
  readonly operationId: string;
  readonly state: 'running' | 'exited' | 'unknown';
  readonly unitName?: string;
  readonly evidence?: ManagedShellExitEvidence;
}
