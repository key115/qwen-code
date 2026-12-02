/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Permission decisions on the Agent Host wire, shared by the
 * coordinator routes and the Host client.
 *
 * The coordinator keeps a run's decisions until the Host reports
 * `permission_resolved`, so the same decision arrives many times. A decision
 * is told apart by its key: the coordinator's `decisionId` when it stamps one
 * (one per answer, so a person answering a re-armed request again is a new
 * decision), else the answer itself.
 *
 * 日本語
 * Agent Host の通信上でやり取りされる権限判定（permission decision）。コーディネーター側の
 * ルートと Host クライアントの両方で共有される。
 *
 * コーディネーターは、Host が `permission_resolved` を報告するまで実行（run）の判定を保持し続けるため、
 * 同じ判定が何度も届く。判定はキーで区別される: コーディネーターが `decisionId` を付与していれば
 * それを使い（回答ごとに 1 つなので、再提示されたリクエストに人がもう一度回答すれば別の判定になる）、
 * 付与されていなければ回答そのもの（選択肢 ID）を使う。
 */

// 【補足】このファイルの役割: Agent Host（`qwen serve --join` でコーディネーターに参加したデーモン）が
// コーディネーターから受け取る権限判定の重複排除ロジックを提供する。
// 主な利用元: packages/cli/src/serve/agent-host-client.ts（Host 側で判定をポーリング・適用）と
// packages/cli/src/serve/routes/agent-hosts.ts（コーディネーター側ルート）。
// 判定は繰り返し配送される（at-least-once 的）ため、「既に使ったキー（seen）」と照合して
// 未使用のものだけを取り出す仕組みになっている。

import type { HostPermissionDecision } from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';

/** A decision as it travels; older coordinators send no `decisionId`. （通信上を流れる判定。古いコーディネーターは `decisionId` を送らない） */
// 【補足】`A & { ... }` は交差型（intersection type）で、HostPermissionDecision の全プロパティに
// 任意の decisionId を加えた型になる。Java でいえばインターフェースを継承してフィールドを足すのに近い。
export type HostDecision = HostPermissionDecision & { decisionId?: string };

/** One request a Host is waiting on, with the decision keys it has used. （Host が待っている 1 件のリクエストと、それに対して既に使用した判定キーの一覧） */
export interface HostAwaitedPermission {
  runId: string;
  attempt: number;
  requestId: string;
  seen: string[];
}

// 【補足】判定の重複排除キーを作る。decisionId があれば `id:<decisionId>`、なければ
// `option:<optionId>`。接頭辞を付けるのは、両者の値が偶然一致しても衝突しないようにするため【推測】。
export function hostDecisionKey(decision: HostDecision): string {
  return typeof decision.decisionId === 'string' && decision.decisionId
    ? `id:${decision.decisionId}`
    : `option:${decision.optionId}`;
}

/** The decisions that answer a request the Host waits on, not yet used. （Host が待っているリクエストに答える判定のうち、まだ使用していないものを返す） */
// 【補足】runId・attempt（再試行番号）・requestId が一致し、かつキーが seen に含まれない判定だけを残す。
// attempt まで照合するので、前回の試行（attempt）向けの古い判定が新しい試行に誤適用されない。
export function decisionsForAwaited(
  decisions: readonly HostDecision[],
  awaited: readonly HostAwaitedPermission[],
): HostDecision[] {
  return decisions.filter((decision) =>
    awaited.some(
      (entry) =>
        entry.runId === decision.runId &&
        entry.attempt === decision.attempt &&
        entry.requestId === decision.requestId &&
        !entry.seen.includes(hostDecisionKey(decision)),
    ),
  );
}
