/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';

// 【補足】このファイルの役割: LLM クライアント（core の client.ts）が持つ「テレメトリ切り替え用スロット
// （telemetry swap slot）」の振る舞いを状態付きで真似るフェイク。/resume や /branch でセッションを
// 切り替える際、クライアントは begin → (initialize) → commit または abort というトランザクションで
// テレメトリの状態を差し替える。そのフックが正しい順序で呼ぶかをテストするために使う。
// 利用元: packages/cli/src/ui/hooks/useResumeCommand.test.ts、useBranchCommand.test.ts。

/**
 * Stateful fake of the real LlmClient's single swap-slot contract (see
 * beginTelemetrySwap's JSDoc in core client.ts): one open transaction at a
 * time; commit/abort release the slot. Shared by the /resume and /branch
 * hook tests so the contract has exactly one home — when it evolves,
 * updating this file updates both suites at once (#9844 review).
 *
 * `abortTelemetrySwap` models HALF of the real boolean return: true when a
 * transaction was open, false when nothing was open. The real client
 * additionally returns false when the open transaction never armed an undo
 * ("abort with an open but unarmed transaction is a no-op" in
 * client.telemetrySwap.test.ts) — the fake cannot observe initialize()'s
 * replay decision, so it over-approximates. Tests must therefore not
 * assert the true return for shapes where the forward initialize() never
 * ran; assert the call counts and the commit-vs-abort choice instead
 * (#9844 review).
 *
 * 日本語
 * 本物の LlmClient が持つ「スワップスロットは 1 つだけ」という契約（core の client.ts にある
 * beginTelemetrySwap の JSDoc を参照）を状態付きで再現するフェイク: 同時に開けるトランザクションは 1 つで、
 * commit/abort でスロットが解放される。/resume と /branch のフックのテストで共有し、契約の定義場所を
 * 1 箇所にしている。契約が変わったらこのファイルを直せば両スイートが同時に更新される（#9844 のレビュー）。
 *
 * `abortTelemetrySwap` は本物の真偽値の戻り値の「半分」だけを再現する: トランザクションが開いていれば true、
 * 何も開いていなければ false。本物のクライアントはさらに、開いているトランザクションが undo を一度も
 * 準備（arm）していない場合にも false を返す（client.telemetrySwap.test.ts の「開いているが未準備の
 * トランザクションの abort は何もしない」）。フェイクは initialize() の再実行判断を観測できないため、
 * 実際より広め（over-approximate）に true を返す。したがってテストでは、前段の initialize() が実行されなかった
 * ケースで true の戻り値を検証してはならない。代わりに呼び出し回数と commit/abort のどちらを選んだかを
 * 検証すること（#9844 のレビュー）。
 */
export function makeSwapSlotClient() {
  // 【補足】トランザクションが開いているか。クロージャ内の変数として各メソッドで共有する。
  let open = false;
  return {
    initialize: vi.fn().mockResolvedValue(undefined),
    beginTelemetrySwap: vi.fn(() => {
      if (open) return false;
      open = true;
      return true;
    }),
    isTelemetrySwapInProgress: () => open,
    commitTelemetrySwap: vi.fn(() => {
      open = false;
    }),
    abortTelemetrySwap: vi.fn(() => {
      if (!open) return false;
      open = false;
      return true;
    }),
  };
}

// 【補足】ReturnType<typeof f> は関数 f の戻り値の型を取り出す TypeScript のユーティリティ型。
// フェイクの形からそのまま型を作るので、別途 interface を書く必要がない。
export type SwapSlotClient = ReturnType<typeof makeSwapSlotClient>;
