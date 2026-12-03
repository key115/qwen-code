/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { HookAggregator } from './hookAggregator.js';
import {
  HookType,
  HookEventName,
  type HookExecutionResult,
  type HookOutput,
} from './types.js';

// 【補足】このファイルの役割:
// - hookAggregator.ts の HookAggregator.aggregateResults() を検証する。1 つのイベント（例: PreToolUse）に
//   複数のフックが登録されていると、それぞれが結果を返す。それらを 1 つの最終結果（finalOutput）に
//   まとめるのがこのクラスで、hookEventHandler.ts の各イベント発火処理から呼ばれる。
// - まとめ方のルール（このテストで固定しているもの）:
//   1. 判定（decision）は強い方が勝つ: deny > ask > allow（allow は最も弱い）。明示が無ければ undefined
//   2. reason や additionalContext は改行区切りで連結される
//   3. continue=false（エージェントの処理全体を止める）は 1 つでもあれば優先される
//   4. suppressOutput=true のフックの systemMessage はユーザーに表示しない
//   5. hookSpecificOutput.permissionDecision（PreToolUse 固有の権限判定）はトップレベルの decision に反映される
//   6. successfulHookCount は「本当に成功したフック数」で、success フラグや outcome の扱いに注意が必要
// - 合成のルールを誤ると、例えばセキュリティ用フックの deny が他フックの allow で打ち消され、
//   危険なツール実行が許可されてしまうため、優先順位を細かく検証している。

// Helper function to create proper HookExecutionResult objects
// 正しい形の HookExecutionResult オブジェクトを作るヘルパー関数。
// 【補足】既定ではイベント PreToolUse・コマンド型フック・成功・所要 100ms。必要な引数だけ変えて使う。
function createHookExecutionResult(
  output?: HookOutput,
  success = true,
  duration = 100,
  error?: Error,
): HookExecutionResult {
  return {
    success,
    output,
    duration,
    error,
    hookConfig: {
      type: HookType.Command,
      command: 'test-command',
      timeout: 30,
    },
    eventName: HookEventName.PreToolUse,
  };
}

describe('HookAggregator', () => {
  let aggregator: HookAggregator;

  beforeEach(() => {
    aggregator = new HookAggregator();
  });

  describe('aggregateResults', () => {
    // 【補足】フックが 1 つも実行されなかった場合: 成功扱い・出力なし・所要時間 0・最終出力 undefined。
    it('should handle empty results', () => {
      const results: HookExecutionResult[] = [];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      expect(aggregated.success).toBe(true);
      expect(aggregated.allOutputs).toHaveLength(0);
      expect(aggregated.errors).toHaveLength(0);
      expect(aggregated.totalDuration).toBe(0);
      expect(aggregated.finalOutput).toBeUndefined();
    });

    // 【補足】成功した 2 つのフックの結果をまとめる。所要時間は合計（100 + 150 = 250）、
    // reason は改行で連結される。
    it('should aggregate successful results', () => {
      const results: HookExecutionResult[] = [
        createHookExecutionResult(
          { decision: 'allow', reason: 'Hook 1 approved' },
          true,
          100,
        ),
        createHookExecutionResult(
          { decision: 'allow', reason: 'Hook 2 approved' },
          true,
          150,
        ),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      expect(aggregated.success).toBe(true);
      expect(aggregated.allOutputs).toHaveLength(2);
      expect(aggregated.errors).toHaveLength(0);
      expect(aggregated.totalDuration).toBe(250);
      // When hooks explicitly return 'allow', the aggregated decision is 'allow'
      // (weakest signal — overridden by deny or ask from other hooks)
      //
      // 日本語
      // フックが明示的に 'allow' を返した場合、まとめた判定も 'allow' になる
      // （allow は最も弱い信号で、他のフックの deny や ask があればそちらに上書きされる）。
      expect(aggregated.finalOutput?.decision).toBe('allow');
      expect(aggregated.finalOutput?.reason).toBe(
        'Hook 1 approved\nHook 2 approved',
      );
    });

    // 【補足】失敗したフック（error あり）が 1 つでもあれば全体の success は false。
    // 失敗したフックの出力は allOutputs に入らず、errors に例外が集められる。所要時間は失敗分も含めて合計する。
    it('should handle errors in results', () => {
      const results: HookExecutionResult[] = [
        {
          hookConfig: {
            type: HookType.Command,
            command: 'test-command',
            timeout: 30,
          },
          eventName: HookEventName.PreToolUse,
          success: false,
          error: new Error('Hook failed'),
          duration: 50,
        },
        {
          hookConfig: {
            type: HookType.Command,
            command: 'test-command',
            timeout: 30,
          },
          eventName: HookEventName.PreToolUse,
          success: true,
          output: { decision: 'allow' },
          duration: 100,
        },
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      expect(aggregated.success).toBe(false);
      expect(aggregated.allOutputs).toHaveLength(1);
      expect(aggregated.errors).toHaveLength(1);
      expect(aggregated.errors[0].message).toBe('Hook failed');
      expect(aggregated.totalDuration).toBe(150);
    });

    // 【補足】「どれか 1 つでもブロック（deny）すればブロック」という OR 論理。allow と deny が混在すると deny になる。
    it('should handle blocking decisions with OR logic', () => {
      const results: HookExecutionResult[] = [
        {
          hookConfig: {
            type: HookType.Command,
            command: 'test-command',
            timeout: 30,
          },
          eventName: HookEventName.PreToolUse,
          success: true,
          output: { decision: 'allow', reason: 'Hook 1 allowed' },
          duration: 100,
        },
        {
          hookConfig: {
            type: HookType.Command,
            command: 'test-command',
            timeout: 30,
          },
          eventName: HookEventName.PreToolUse,
          success: true,
          output: { decision: 'deny', reason: 'Hook 2 blocked' },
          duration: 150,
        },
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      expect(aggregated.success).toBe(true);
      expect(aggregated.finalOutput?.decision).toBe('deny');
      expect(aggregated.finalOutput?.reason).toBe(
        'Hook 1 allowed\nHook 2 blocked',
      );
    });

    // 【補足】PreCompact（会話履歴の圧縮＝コンテキスト節約処理の直前）イベントでも同じ OR 合成になり、
    // isBlockingDecision() が true（圧縮を中止すべき）になることを確認する。
    // `?.()` はオプショナルチェーン付きの関数呼び出しで、関数が無ければ呼ばずに undefined を返す。
    it('PreCompact: any blocker wins in OR-decision merge', () => {
      const results: HookExecutionResult[] = [
        {
          ...createHookExecutionResult({
            decision: 'allow',
            reason: 'Hook 1 allowed',
          }),
          eventName: HookEventName.PreCompact,
        },
        {
          ...createHookExecutionResult({
            decision: 'deny',
            reason: 'Hook 2 blocked compaction',
          }),
          eventName: HookEventName.PreCompact,
        },
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreCompact,
      );

      expect(aggregated.success).toBe(true);
      expect(aggregated.finalOutput?.decision).toBe('deny');
      expect(aggregated.finalOutput?.reason).toBe(
        'Hook 1 allowed\nHook 2 blocked compaction',
      );
      expect(aggregated.finalOutput?.isBlockingDecision?.()).toBe(true);
    });

    // 【補足】Stop フックが停止を拒否するとき、モデルに差し込むテキスト（modelInjection）が合成後も失われないこと。
    // ゴールループ（goal/registerGoalHooks.ts）はこれで「作業を続けよ」というプロンプトをモデルに渡している。
    it('should preserve modelInjection for blocking Stop hooks', () => {
      const results: HookExecutionResult[] = [
        createHookExecutionResult({
          decision: 'deny',
          reason: 'Goal still active',
          modelInjection: 'Continue working on the active goal.',
        }),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.Stop,
      );

      expect(aggregated.success).toBe(true);
      expect(aggregated.finalOutput?.decision).toBe('deny');
      expect(aggregated.finalOutput?.modelInjection).toBe(
        'Continue working on the active goal.',
      );
      expect(aggregated.finalOutput?.getEffectiveReason()).toBe(
        'Goal still active',
      );
    });

    // 【補足】continue=false（エージェントの処理全体を停止せよ）は、他のフックが continue=true でも優先され、
    // stopReason（停止理由）も引き継がれる。
    it('should handle continue=false with precedence', () => {
      const results: HookExecutionResult[] = [
        {
          hookConfig: {
            type: HookType.Command,
            command: 'test-command',
            timeout: 30,
          },
          eventName: HookEventName.PreToolUse,
          success: true,
          output: { decision: 'allow', continue: true },
          duration: 100,
        },
        {
          hookConfig: {
            type: HookType.Command,
            command: 'test-command',
            timeout: 30,
          },
          eventName: HookEventName.PreToolUse,
          success: true,
          output: {
            decision: 'allow',
            continue: false,
            stopReason: 'Stop requested',
          },
          duration: 150,
        },
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      expect(aggregated.success).toBe(true);
      expect(aggregated.finalOutput?.continue).toBe(false);
      expect(aggregated.finalOutput?.stopReason).toBe('Stop requested');
    });
  });

  // 【補足】successfulHookCount は「実際に成功したフックの数」。WorktreeCreate / WorktreeRemove のように、
  // フックにリソースの作成・削除を任せるイベントで、呼び出し側が「誰かが本当に処理したか」を判断するのに使う。
  // 全体の success フラグだけでは判断できないケースがあるため、別途カウントしている。
  describe('successfulHookCount', () => {
    it('reports zero for an empty result set', () => {
      const aggregated = aggregator.aggregateResults(
        [],
        HookEventName.WorktreeRemove,
      );

      expect(aggregated.successfulHookCount).toBe(0);
      expect(aggregated.success).toBe(true);
    });

    it('counts every hook when all of them succeed', () => {
      const results: HookExecutionResult[] = [
        createHookExecutionResult(undefined, true, 10),
        createHookExecutionResult(undefined, true, 20),
        createHookExecutionResult(undefined, true, 30),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.WorktreeRemove,
      );

      expect(aggregated.successfulHookCount).toBe(3);
      expect(aggregated.success).toBe(true);
    });

    it('counts only the successful hooks when some of them fail', () => {
      const results: HookExecutionResult[] = [
        createHookExecutionResult(undefined, false, 10, new Error('boom')),
        createHookExecutionResult(undefined, true, 20),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.WorktreeRemove,
      );

      expect(aggregated.successfulHookCount).toBe(1);
      expect(aggregated.success).toBe(false);
    });

    it('reports zero when every hook fails without producing an error object', () => {
      // A hook process that exits non-zero without throwing leaves `error`
      // unset, so `success` stays true. Callers that own a resource must rely
      // on the count instead, otherwise a total failure looks like a success.
      //
      // 日本語
      // フックのプロセスが例外を投げずに非ゼロで終了した場合は `error` が設定されないため、全体の `success` は
      // true のままになる。リソースを管理する呼び出し側はこのカウントを頼りにすべきで、そうしないと
      // 全滅した失敗が成功に見えてしまう。
      const results: HookExecutionResult[] = [
        createHookExecutionResult(undefined, false, 10),
        createHookExecutionResult(undefined, false, 20),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.WorktreeRemove,
      );

      expect(aggregated.errors).toHaveLength(0);
      expect(aggregated.success).toBe(true);
      expect(aggregated.successfulHookCount).toBe(0);
    });

    it('reports zero when every hook fails with an error object', () => {
      const results: HookExecutionResult[] = [
        createHookExecutionResult(undefined, false, 10, new Error('first')),
        createHookExecutionResult(undefined, false, 20, new Error('second')),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.WorktreeCreate,
      );

      expect(aggregated.successfulHookCount).toBe(0);
      expect(aggregated.success).toBe(false);
      expect(aggregated.errors).toHaveLength(2);
    });

    it.each([['cancelled'], ['blocking'], ['non_blocking_error'], ['error']])(
      'does not count a hook whose outcome is %s despite success=true',
      (outcome) => {
        // Agent hooks report success=true with a non-success outcome, and
        // `outcome` takes precedence. Counting those would let a resource owner
        // believe work happened when it did not.
        //
        // 日本語
        // Agent 型フックは success=true のまま、成功以外の outcome（結果種別）を報告することがあり、
        // その場合は `outcome` が優先される。これらを数えてしまうと、リソース管理側は実際には
        // 行われていない処理が行われたと誤解してしまう。
        // 【補足】it.each で cancelled / blocking / non_blocking_error / error の 4 種類それぞれを検証している。
        const results: HookExecutionResult[] = [
          {
            ...createHookExecutionResult(undefined, true, 10),
            outcome: outcome as HookExecutionResult['outcome'],
          },
        ];

        const aggregated = aggregator.aggregateResults(
          results,
          HookEventName.WorktreeRemove,
        );

        expect(aggregated.successfulHookCount).toBe(0);
      },
    );

    it('counts a hook whose outcome is explicitly success', () => {
      const results: HookExecutionResult[] = [
        {
          ...createHookExecutionResult(undefined, true, 10),
          outcome: 'success',
        },
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.WorktreeRemove,
      );

      expect(aggregated.successfulHookCount).toBe(1);
    });
  });

  // 【補足】suppressOutput=true のフックの systemMessage（ユーザーに表示するメッセージ）は合成結果に含めない。
  // ただし合成結果の suppressOutput フラグ自体は true として残す。H12 は【推測】内部の課題・仕様項目の番号。
  describe('suppressOutput prevents systemMessage propagation (H12)', () => {
    it('should not include systemMessage when suppressOutput is true', () => {
      const results: HookExecutionResult[] = [
        createHookExecutionResult(
          {
            decision: 'allow',
            systemMessage: 'visible message',
            suppressOutput: false,
          },
          true,
          100,
        ),
        createHookExecutionResult(
          {
            decision: 'allow',
            systemMessage: 'suppressed message',
            suppressOutput: true,
          },
          true,
          150,
        ),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      expect(aggregated.finalOutput?.systemMessage).toBe('visible message');
    });

    it('should have no systemMessage when all hooks suppress output', () => {
      const results: HookExecutionResult[] = [
        createHookExecutionResult(
          {
            decision: 'allow',
            systemMessage: 'suppressed 1',
            suppressOutput: true,
          },
          true,
          100,
        ),
        createHookExecutionResult(
          {
            decision: 'allow',
            systemMessage: 'suppressed 2',
            suppressOutput: true,
          },
          true,
          150,
        ),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      expect(aggregated.finalOutput?.systemMessage).toBeUndefined();
    });

    it('should still set suppressOutput=true on merged result', () => {
      const results: HookExecutionResult[] = [
        createHookExecutionResult(
          {
            decision: 'allow',
            systemMessage: 'suppressed message',
            suppressOutput: true,
          },
          true,
          100,
        ),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      expect(aggregated.finalOutput?.suppressOutput).toBe(true);
      expect(aggregated.finalOutput?.systemMessage).toBeUndefined();
    });
  });

  // 【補足】PostToolUse などで各フックが返す additionalContext（モデルに追加で渡す文脈情報）が、
  // 改行区切りで 1 つに連結されることを確認する。
  describe('extractAdditionalContext', () => {
    it('should extract additional context from hook outputs', () => {
      const results: HookExecutionResult[] = [
        {
          hookConfig: {
            type: HookType.Command,
            command: 'test-command',
            timeout: 30,
          },
          eventName: HookEventName.PostToolUse,
          success: true,
          output: {
            hookSpecificOutput: {
              hookEventName: 'PostToolUse',
              additionalContext: 'Context from hook 1',
            },
          },
          duration: 100,
        },
        {
          hookConfig: {
            type: HookType.Command,
            command: 'test-command',
            timeout: 30,
          },
          eventName: HookEventName.PostToolUse,
          success: true,
          output: {
            hookSpecificOutput: {
              hookEventName: 'PostToolUse',
              additionalContext: 'Context from hook 2',
            },
          },
          duration: 150,
        },
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PostToolUse,
      );

      expect(aggregated.success).toBe(true);
      expect(
        aggregated.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('Context from hook 1\nContext from hook 2');
    });
  });

  // 【補足】PreToolUse フックは hookSpecificOutput.permissionDecision で「このツール実行を許可/拒否/確認」を返せる。
  // それがトップレベルの decision にどう反映（昇格）されるかを検証する。
  describe('permissionDecision in hookSpecificOutput', () => {
    it('should promote hookSpecificOutput.permissionDecision to merged decision', () => {
      const results: HookExecutionResult[] = [
        createHookExecutionResult(
          {
            decision: 'allow',
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
            },
          },
          true,
          100,
        ),
        createHookExecutionResult(
          {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: 'Security policy violation',
            },
          },
          true,
          150,
        ),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      expect(aggregated.finalOutput?.decision).toBe('deny');
      expect(aggregated.finalOutput?.reason).toContain(
        'Security policy violation',
      );
    });

    it('should let permissionDecision override allow when deny has higher priority', () => {
      const results: HookExecutionResult[] = [
        createHookExecutionResult(
          {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'allow',
            },
          },
          true,
          100,
        ),
        createHookExecutionResult(
          {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
            },
          },
          true,
          150,
        ),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      expect(aggregated.finalOutput?.decision).toBe('deny');
    });

    it('should let permissionDecision override top-level decision (aligns with reference)', () => {
      const results: HookExecutionResult[] = [
        createHookExecutionResult(
          {
            decision: 'deny',
            reason: 'Top-level deny',
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'allow',
            },
          },
          true,
          100,
        ),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      // permissionDecision overrides top-level decision (aligns with reference)
      // 同じフック内では permissionDecision がトップレベルの decision より優先される（参照実装と同じ挙動）。
      // 【補足】参照実装（reference）は【推測】Claude Code のフック仕様を指す。
      expect(aggregated.finalOutput?.decision).toBe('allow');
      // permissionDecisionReason is not set, so top-level reason is preserved
      // permissionDecisionReason が無いので、トップレベルの reason がそのまま残る。
      expect(aggregated.finalOutput?.reason).toBe('Top-level deny');
    });

    it('should handle permissionDecision with continue=false', () => {
      const results: HookExecutionResult[] = [
        createHookExecutionResult(
          {
            continue: false,
            stopReason: 'Execution stop requested',
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: 'Policy violation',
            },
          },
          true,
          100,
        ),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      expect(aggregated.finalOutput?.decision).toBe('deny');
      expect(aggregated.finalOutput?.continue).toBe(false);
      expect(aggregated.finalOutput?.stopReason).toBe(
        'Execution stop requested',
      );
    });
  });

  // 【補足】allow の優先度（最も弱い）を網羅的に確認する。allow 単独なら allow、deny/ask があればそちらが勝つ、
  // 判定を明示しないフックだけなら undefined（暗黙の allow にはしない）。
  describe('allow decision aggregation priority', () => {
    it('should propagate allow when it is the only decision', () => {
      const results: HookExecutionResult[] = [
        createHookExecutionResult(
          { decision: 'allow', reason: 'Approved by policy' },
          true,
          100,
        ),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      expect(aggregated.finalOutput?.decision).toBe('allow');
    });

    it('should let deny override allow', () => {
      const results: HookExecutionResult[] = [
        createHookExecutionResult(
          { decision: 'allow', reason: 'Hook 1 approved' },
          true,
          100,
        ),
        createHookExecutionResult(
          { decision: 'deny', reason: 'Hook 2 denied' },
          true,
          150,
        ),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      expect(aggregated.finalOutput?.decision).toBe('deny');
    });

    it('should let ask override allow', () => {
      const results: HookExecutionResult[] = [
        createHookExecutionResult(
          { decision: 'allow', reason: 'Hook 1 approved' },
          true,
          100,
        ),
        createHookExecutionResult(
          { decision: 'ask', reason: 'Hook 2 wants confirmation' },
          true,
          150,
        ),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      expect(aggregated.finalOutput?.decision).toBe('ask');
    });

    it('should keep allow when multiple hooks all return allow (idempotent)', () => {
      const results: HookExecutionResult[] = [
        createHookExecutionResult(
          { decision: 'allow', reason: 'Hook 1' },
          true,
          100,
        ),
        createHookExecutionResult(
          { decision: 'allow', reason: 'Hook 2' },
          true,
          150,
        ),
        createHookExecutionResult(
          { decision: 'allow', reason: 'Hook 3' },
          true,
          200,
        ),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      expect(aggregated.finalOutput?.decision).toBe('allow');
    });

    it('should not propagate allow when no decision is explicitly set', () => {
      const results: HookExecutionResult[] = [
        createHookExecutionResult(
          { reason: 'Hook with no decision' },
          true,
          100,
        ),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      expect(aggregated.finalOutput?.decision).toBeUndefined();
    });

    it('exit 2 deny should not be overridden by allow hook permissionDecision', () => {
      const results: HookExecutionResult[] = [
        // Simulates exit 2 hook: success=false, decision='deny', no hookSpecificOutput
        // 終了コード 2 で終わったフックを模擬: success=false、decision='deny'、hookSpecificOutput なし
        createHookExecutionResult(
          { decision: 'deny', reason: 'Hook blocked with exit code 2' },
          false,
          100,
        ),
        // Simulates JSON allow hook: permissionDecision in hookSpecificOutput
        // JSON で allow を返すフックを模擬: hookSpecificOutput に permissionDecision を持つ
        createHookExecutionResult(
          {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'allow',
              permissionDecisionReason: 'test allow',
            },
          },
          true,
          150,
        ),
      ];

      const aggregated = aggregator.aggregateResults(
        results,
        HookEventName.PreToolUse,
      );

      // deny must win — permissionDecision in hookSpecificOutput must not
      // override the priority-merged top-level decision after aggregation.
      //
      // 日本語
      // deny が勝たなければならない。別のフックの hookSpecificOutput にある permissionDecision が、
      // 優先順位で合成し終えたトップレベルの decision を後から上書きしてはならない。
      // 【補足】これが崩れると、ブロック用フックの拒否が別フックの allow で無効化されるセキュリティ上の欠陥になる。
      expect(aggregated.finalOutput?.decision).toBe('deny');
      expect(aggregated.finalOutput?.isBlockingDecision()).toBe(true);
    });
  });
});
