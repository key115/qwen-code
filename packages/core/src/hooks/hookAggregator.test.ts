/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hookAggregator.ts（HookAggregator）の単体テスト。
// 1 つのイベントで複数フックが実行されたとき、その出力をどう 1 つの finalOutput にまとめるかを検証する。
// 主な観点:
//   - 失敗したコマンドフック（終了コード 0/2 以外）の制御フィールドは無視し、終了コード 2 は「ブロック」として保つ。
//   - OR 論理（mergeWithOrLogic）: block/deny は 1 つでもあれば勝つ、reason/additionalContext は改行で連結。
//   - PermissionRequest 専用マージ、単純マージ（mergeSimple: 後勝ち）、StopFailure の撃ちっぱなし扱い。
//   - PreToolUse の permissionDecision は deny > ask > allow の順位で決まる。
// 集約結果は types.ts のイベント別出力クラス（PreToolUseHookOutput 等）のメソッドで読み戻して検証することが多い。
// 本体は hookEventHandler.ts の各 fire*Event() から hookSystem 経由で呼ばれる。
import { describe, it, expect } from 'vitest';
import { HookAggregator } from './hookAggregator.js';
import { HookRunner } from './hookRunner.js';
import {
  HookEventName,
  HookType,
  createHookOutput,
  isBlockingHookOutput,
} from './types.js';
import type {
  DefaultHookOutput,
  HookExecutionResult,
  HookOutput,
  PermissionRequestHookOutput,
  PostToolBatchHookOutput,
  PreToolUseHookOutput,
  StopHookOutput,
} from './types.js';

describe('HookAggregator', () => {
  const aggregator = new HookAggregator();

  // 【補足】テスト用に上書きしたい HookExecutionResult のフィールドだけを任意指定できる型。
  // Pick で必要なキーを抜き出し、Partial で全て省略可能にし、& で command を追加している（Java の DTO ビルダーの代わり）。
  type ResultFields = Partial<
    Pick<
      HookExecutionResult,
      'success' | 'output' | 'error' | 'duration' | 'exitCode'
    >
  > & { command?: string };

  /** Aggregates `event` results; defaults: `echo test`, success, 100ms. （`event` の結果群を集約する。既定値はコマンド `echo test`・成功・所要 100ms） */
  const aggregateAll = (event: HookEventName, ...fields: ResultFields[]) =>
    aggregator.aggregateResults(
      fields.map(
        ({ command = 'echo test', ...rest }): HookExecutionResult => ({
          hookConfig: { type: HookType.Command, command },
          eventName: event,
          success: true,
          duration: 100,
          ...rest,
        }),
      ),
      event,
    );

  /** Aggregates one successful `echo test` result per output. （出力 1 件につき成功した `echo test` の結果を 1 件作って集約する） */
  const aggregate = (
    event: HookEventName,
    outputs: HookOutput[],
    duration = 100,
  ) => aggregateAll(event, ...outputs.map((output) => ({ output, duration })));

  /** The aggregate of `outputs`, read back through `event`'s output class. （`outputs` の集約結果を、`event` 用の出力クラスに包み直して返す。マージ結果が実際の利用側クラスで正しく読めるかの確認用） */
  const accessorsFor = <T extends DefaultHookOutput = DefaultHookOutput>(
    event: HookEventName,
    outputs: HookOutput[],
  ) =>
    createHookOutput(event, aggregate(event, outputs).finalOutput ?? {}) as T;

  describe('aggregateResults', () => {
    // 【補足】終了コード 1（ブロックでない失敗）のフックが continue:false や decision:block を返しても、
    // それは制御判断として採用しない（診断用の systemMessage 等は残す）。成功フックの停止要求とは共存できるが、
    // 失敗フック由来の block/deny によって全体がブロック扱いにならないことを検証する。
    it.each([
      HookEventName.PreToolUse,
      HookEventName.PostToolUse,
      HookEventName.PostToolUseFailure,
      HookEventName.PostToolBatch,
      HookEventName.PreCompact,
    ])(
      'ignores control decisions from a non-blocking command failure on %s',
      (event) => {
        const failed = {
          success: false,
          exitCode: 1,
          output: {
            continue: false,
            stopReason: 'partial result',
            systemMessage: 'check failed',
            suppressOutput: true,
            hookSpecificOutput: {
              additionalContext: 'partial diagnostics',
              artifacts: [{ title: 'log' }],
            },
          },
        };
        const alone = aggregateAll(event, failed).finalOutput;
        expect(alone?.continue).toBeUndefined();
        expect(alone?.systemMessage).toBe('check failed');
        expect(alone?.suppressOutput).toBe(true);
        expect(alone?.hookSpecificOutput).toEqual(
          failed.output.hookSpecificOutput,
        );

        const stop = { continue: false, stopReason: 'budget spent' };
        const combined = aggregateAll(
          event,
          { output: stop },
          {
            ...failed,
            output: {
              ...failed.output,
              decision: 'block',
              hookSpecificOutput: { permissionDecision: 'deny' },
            },
          },
        ).finalOutput;
        expect(combined).toMatchObject(stop);
        expect(isBlockingHookOutput(event, combined ?? {})).toBe(false);
      },
    );

    // 【補足】終了コード 2 のフックがある状態で continue:false（ターン停止）になった場合、decision を 'deny' に補正して
    // 「ツール呼び出しの拒否」の意味を保つ。終了コード 2 が無ければ deny は付かない（3 つ目の expect）。
    it.each([
      HookEventName.PreToolUse,
      HookEventName.PostToolUse,
      HookEventName.PostToolUseFailure,
      HookEventName.PostToolBatch,
    ])(
      'preserves an exit-code-2 block when a %s hook requests a turn stop',
      (event) => {
        const stop = { continue: false, stopReason: 'Budget spent' };

        expect(
          aggregateAll(event, { success: false, exitCode: 2, output: stop })
            .finalOutput,
        ).toMatchObject({ ...stop, decision: 'deny' });
        expect(
          aggregateAll(event, { success: false, exitCode: 2 }, { output: stop })
            .finalOutput,
        ).toMatchObject({ ...stop, decision: 'deny' });
        expect(
          aggregateAll(event, { output: stop }).finalOutput,
        ).not.toMatchObject({ decision: 'deny' });
      },
    );

    // 【補足】失敗したコマンドの updatedInput（ツール引数の書き換え）は除去されるため、成功フックの書き換えが残る。
    it('keeps the successful PreToolUse input when a failed command also rewrites it', () => {
      const result = aggregateAll(
        HookEventName.PreToolUse,
        {
          output: {
            hookSpecificOutput: { updatedInput: { path: 'validated' } },
          },
        },
        {
          success: false,
          exitCode: 1,
          output: { hookSpecificOutput: { updatedInput: { path: 'partial' } } },
        },
      );

      expect(result.finalOutput?.hookSpecificOutput?.['updatedInput']).toEqual({
        path: 'validated',
      });
    });

    // 【補足】deny への補正は continue:false のときだけ。終了コード 2 だけでは新たな decision を付け足さない。
    it('does not add a new PostToolUse decision for exit code 2 alone', () => {
      const { finalOutput } = aggregateAll(HookEventName.PostToolUse, {
        success: false,
        exitCode: 2,
        output: { reason: 'Blocking error' },
      });

      expect(finalOutput).toMatchObject({
        decision: 'allow',
        reason: 'Blocking error',
      });
    });

    // 【補足】失敗した SessionStart / FileChanged フックの watchPaths（ファイル監視対象）は捨てられる。
    // 除去はコピーに対して行われ、元のオブジェクト（failed）は変更されない（非破壊）ことも確認している。
    it.each([HookEventName.SessionStart, HookEventName.FileChanged])(
      'ignores watchPaths from a failed %s hook without mutating its other fields',
      (eventName) => {
        const failed: HookOutput = {
          reason: 'failed',
          hookSpecificOutput: {
            hookEventName: eventName,
            watchPaths: ['/failed'],
            additionalContext: 'kept',
          },
        };
        const result = aggregateAll(
          eventName,
          {
            output: {
              hookSpecificOutput: {
                hookEventName: eventName,
                watchPaths: ['/valid'],
              },
            },
          },
          { success: false, output: failed },
        );
        expect(result.allOutputs[0].hookSpecificOutput?.['watchPaths']).toEqual(
          ['/valid'],
        );
        expect(result.allOutputs[1]).toEqual({
          reason: 'failed',
          hookSpecificOutput: {
            hookEventName: eventName,
            additionalContext: 'kept',
          },
        });
        expect(failed.hookSpecificOutput?.['watchPaths']).toEqual(['/failed']);
      },
    );
    it('should return undefined finalOutput when no results', () => {
      const result = aggregator.aggregateResults([], HookEventName.PreToolUse);
      expect(result.success).toBe(true);
      expect(result.finalOutput).toBeUndefined();
      expect(result.allOutputs).toEqual([]);
      expect(result.errors).toEqual([]);
    });

    it('should aggregate successful results', () => {
      const result = aggregate(HookEventName.PreToolUse, [{ continue: true }]);
      expect(result.success).toBe(true);
      expect(result.finalOutput).toBeDefined();
    });

    it('should set success false when there are errors', () => {
      const result = aggregateAll(HookEventName.PreToolUse, {
        success: false,
        error: new Error('Hook failed'),
      });
      expect(result.success).toBe(false);
      expect(result.errors).toHaveLength(1);
    });

    it('should calculate total duration', () => {
      const result = aggregateAll(
        HookEventName.PreToolUse,
        { command: 'echo 1' },
        { command: 'echo 2', duration: 200 },
      );
      expect(result.totalDuration).toBe(300);
    });
  });

  // 【補足】OR 論理マージの基本規則: reason は改行連結、block は 1 つでもあれば勝つ、stopReason は後勝ち、
  // updatedInput はオブジェクト丸ごと後勝ち（ただし不正値が先にあれば不正のまま＝適用しない）、
  // additionalContext は連結、artifacts は配列を連結し不正要素は捨てる。
  describe('mergeWithOrLogic - PreToolUse', () => {
    it('should concatenate reasons', () => {
      const result = aggregate(HookEventName.PreToolUse, [
        { reason: 'first reason', decision: 'allow' },
        { reason: 'second reason', decision: 'allow' },
      ]);
      expect(result.finalOutput?.reason).toBe('first reason\nsecond reason');
    });

    it('should block when any hook blocks', () => {
      const result = aggregate(HookEventName.PreToolUse, [
        { reason: 'allowed', decision: 'allow' },
        { reason: 'blocked', decision: 'block' },
      ]);
      expect(result.finalOutput?.decision).toBe('block');
    });

    it('should use last stopReason', () => {
      const result = aggregate(HookEventName.Stop, [
        { continue: false, stopReason: 'first stop' },
        { continue: false, stopReason: 'second stop' },
      ]);
      expect(result.finalOutput?.stopReason).toBe('second stop');
    });

    // 【補足】外部コマンドの JSON は型が保証されないため、文字列でない stopReason / reason（toString:null で
    // 文字列化すら失敗するオブジェクト）が混ざっても例外にならず、正しい値だけが使われることを検証する。
    it('ignores malformed reason fields when combining matching hooks', () => {
      const invalid = JSON.parse(
        '{"continue":false,"stopReason":44,"reason":{"toString":null}}',
      ) as HookOutput;
      const output = accessorsFor(HookEventName.PreToolUse, [
        { continue: false, stopReason: 'first stop', reason: 'Valid reason' },
        invalid,
      ]);

      expect(output.reason).toBe('Valid reason');
      expect(output.getEffectiveReason()).toBe('first stop');
    });

    it('keeps the last updatedInput in hook order as a whole object', () => {
      const result = aggregate(HookEventName.PreToolUse, [
        { hookSpecificOutput: { updatedInput: { path: 'a', extra: 1 } } },
        { hookSpecificOutput: { additionalContext: 'no rewrite' } },
        { hookSpecificOutput: { updatedInput: { path: 'b' } } },
      ]);
      expect(result.finalOutput?.hookSpecificOutput?.['updatedInput']).toEqual({
        path: 'b',
      });
    });

    // 【補足】不正な書き換え（配列）が先にあると、後の正しい値で上書きされず getUpdatedInput() は null になる。
    // 【推測】あるフックの不正な指示を後続フックが黙って「修復」しないよう、安全側に倒す設計。
    it('keeps an invalid updatedInput over a later valid one', () => {
      const result = aggregate(HookEventName.PreToolUse, [
        { hookSpecificOutput: { updatedInput: ['not', 'an', 'object'] } },
        { hookSpecificOutput: { updatedInput: { path: 'b' } } },
      ]);
      expect(
        (result.finalOutput as PreToolUseHookOutput).getUpdatedInput(),
      ).toBeNull();
    });

    it('should concatenate additionalContext', () => {
      const result = aggregate(HookEventName.PreToolUse, [
        { hookSpecificOutput: { additionalContext: 'context 1' } },
        { hookSpecificOutput: { additionalContext: 'context 2' } },
      ]);
      expect(
        result.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('context 1\ncontext 2');
    });

    it('should preserve other hookSpecificOutput fields', () => {
      const result = aggregate(HookEventName.PostToolUse, [
        {
          decision: 'allow',
          reason: 'Test reason 1',
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext: 'ctx',
          },
        },
        {
          decision: 'allow',
          reason: 'Test reason 2',
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext: 'ctx2',
          },
        },
      ]);
      expect(
        result.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('ctx\nctx2');
    });

    it('should concatenate artifact arrays and drop malformed artifacts fields', () => {
      const result = aggregate(HookEventName.PostToolUse, [
        {
          hookSpecificOutput: {
            artifacts: [
              { title: 'Report', workspacePath: 'report.html' },
              { workspacePath: 'missing-title.html' },
              null,
            ],
          },
        },
        {
          hookSpecificOutput: {
            artifacts: { title: 'Malformed' },
            other: 'kept',
          },
        },
      ]);

      expect(result.finalOutput?.hookSpecificOutput).toMatchObject({
        artifacts: [{ title: 'Report', workspacePath: 'report.html' }],
        other: 'kept',
      });
    });

    // 【補足】PostToolBatch（複数ツール実行後のまとめイベント）でも、停止要求や deny が後続の continue:true / allow で
    // 打ち消されないことを、PostToolBatchHookOutput のメソッドで確認する。
    it('should preserve PostToolBatch stop decisions across multiple hooks', () => {
      const hookOutput = accessorsFor<PostToolBatchHookOutput>(
        HookEventName.PostToolBatch,
        [
          { continue: false, stopReason: 'first hook stopped' },
          { continue: true },
        ],
      );
      expect(hookOutput.shouldStopExecution()).toBe(true);
      expect(hookOutput.getEffectiveReason()).toBe('first hook stopped');
    });

    it('should preserve PostToolBatch deny decisions after aggregation', () => {
      const hookOutput = accessorsFor<PostToolBatchHookOutput>(
        HookEventName.PostToolBatch,
        [{ decision: 'deny', reason: 'blocked' }, { decision: 'allow' }],
      );
      expect(hookOutput.shouldStopExecution()).toBe(true);
      expect(hookOutput.getEffectiveReason()).toBe('blocked');
    });
  });

  // Verified through PermissionRequestHookOutput's accessors, which ensures
  // the merged output is consumable by that class.
  // PermissionRequestHookOutput のアクセサ経由で検証している。これにより、マージ済み出力がそのクラスで
  // 正しく読み取れることも保証される。
  // 【補足】PermissionRequest（権限確認ダイアログの代わりにフックが許可/拒否を決めるイベント）の判断は
  // hookSpecificOutput.decision に入る。deny 優先、message 連結、updatedInput 後勝ち、updatedPermissions 連結、
  // interrupt はどれか 1 つが true なら true、という規則を検証する。
  describe('mergePermissionRequestOutputs', () => {
    const permission = (...decisions: Array<Record<string, unknown>>) =>
      accessorsFor<PermissionRequestHookOutput>(
        HookEventName.PermissionRequest,
        decisions.map((decision) => ({ hookSpecificOutput: { decision } })),
      );

    it('should prioritize deny over allow', () => {
      const hookOutput = permission(
        { behavior: 'allow' },
        { behavior: 'deny' },
      );
      expect(hookOutput.isPermissionDenied()).toBe(true);
    });

    it('should concatenate messages', () => {
      const hookOutput = permission(
        { message: 'msg1', behavior: 'allow' },
        { message: 'msg2', behavior: 'allow' },
      );
      expect(hookOutput.getDenyMessage()).toBe('msg1\nmsg2');
    });

    it('should use last updatedInput', () => {
      const hookOutput = permission(
        { updatedInput: { arg: '1' }, behavior: 'allow' },
        { updatedInput: { arg: '2' }, behavior: 'allow' },
      );
      expect(hookOutput.getUpdatedToolInput()).toEqual({ arg: '2' });
    });

    it('should concatenate updatedPermissions', () => {
      const hookOutput = permission(
        { updatedPermissions: [{ type: 'read' }], behavior: 'allow' },
        { updatedPermissions: [{ type: 'write' }], behavior: 'allow' },
      );
      expect(hookOutput.getUpdatedPermissions()).toEqual([
        { type: 'read' },
        { type: 'write' },
      ]);
    });

    it('should set interrupt true if any hook sets it', () => {
      const hookOutput = permission(
        { behavior: 'deny', interrupt: false },
        { behavior: 'deny', interrupt: true },
      );
      expect(hookOutput.shouldInterrupt()).toBe(true);
    });

    it('should produce output consumable by PermissionRequestHookOutput accessors', () => {
      const hookOutput = permission(
        { behavior: 'allow', message: 'first msg', updatedInput: { arg: '1' } },
        { behavior: 'deny', message: 'second msg', updatedInput: { arg: '2' } },
      );

      expect(hookOutput.isPermissionDenied()).toBe(true);
      expect(hookOutput.getUpdatedToolInput()).toEqual({ arg: '2' });
      expect(hookOutput.getDenyMessage()).toBe('first msg\nsecond msg');
    });
  });

  // 【補足】PermissionRequest の updatedInput: 空オブジェクトも「有効な置き換え」として後勝ちになる。
  // 一方、null / false / 0 / '' のような不正値が先にあると、後の正しい値で上書きされず null になる。
  describe('mergePermissionRequestOutputs updatedInput', () => {
    const decisionOf = (...updatedInputs: unknown[]) =>
      (
        aggregate(
          HookEventName.PermissionRequest,
          updatedInputs.map((updatedInput) => ({
            hookSpecificOutput: {
              decision: { behavior: 'allow', updatedInput },
            },
          })),
        ).finalOutput as PermissionRequestHookOutput
      ).getUpdatedToolInput();

    it('keeps the last replacement, including an empty one', () => {
      expect(decisionOf({ a: 1 }, {})).toEqual({});
    });

    it.each([null, false, 0, ''])(
      'keeps an invalid replacement %j over a later valid one',
      (invalid) => {
        expect(decisionOf(invalid, { a: 1 })).toBeNull();
      },
    );
  });

  // 【補足】制御効果を持たないイベント（Notification など）は単純マージ: フィールドは後勝ち、
  // additionalContext だけ連結。hookSpecificOutput は丸ごと後のもので置き換わる点に注意。
  describe('mergeSimple (default case)', () => {
    it('should use later values for simple fields', () => {
      const result = aggregate(HookEventName.Notification, [
        { reason: 'first', continue: true },
        { reason: 'second', continue: false },
      ]);
      expect(result.finalOutput?.reason).toBe('second');
      expect(result.finalOutput?.continue).toBe(false);
    });

    it('should concatenate additionalContext from multiple hooks', () => {
      const result = aggregate(HookEventName.Notification, [
        {
          hookSpecificOutput: {
            additionalContext: 'ctx1',
            otherField: 'value1',
          },
        },
        { hookSpecificOutput: { additionalContext: 'ctx2' } },
      ]);
      // mergeSimple concatenates additionalContext with newlines
      // mergeSimple は additionalContext を改行区切りで連結する
      expect(
        result.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('ctx1\nctx2');
      // otherField is overwritten (later value wins since it's not special-cased)
      // otherField は上書きされる（特別扱いされていないので後の値が勝つ。後の出力に無いので undefined になる）
      expect(
        result.finalOutput?.hookSpecificOutput?.['otherField'],
      ).toBeUndefined();
    });

    it('falls through to mergeSimple/DefaultHookOutput for MessageDisplay (no control-effect merge logic)', () => {
      // MessageDisplay is fire-and-forget with no control effects, so it has no
      // case in aggregateResults's switch nor in createSpecificHookOutput. This
      // pins it to the same default path as Notification/PostCompact, not the
      // OR-logic (mergeWithOrLogic) path of control-affecting events.
      //
      // 日本語
      // MessageDisplay は制御効果を持たない撃ちっぱなし（fire-and-forget）のイベントなので、
      // aggregateResults の switch にも createSpecificHookOutput にも専用の case が無い。
      // このテストは、制御に影響するイベント用の OR 論理（mergeWithOrLogic）経路ではなく、
      // Notification / PostCompact と同じ既定経路に乗ることを固定する。
      const result = aggregate(
        HookEventName.MessageDisplay,
        [
          { hookSpecificOutput: { additionalContext: 'a' } },
          { hookSpecificOutput: { additionalContext: 'b' } },
        ],
        10,
      );

      expect(
        result.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('a\nb');
      expect(result.finalOutput?.constructor.name).toBe('DefaultHookOutput');
    });
  });

  // 【補足】集約結果がイベントに応じた出力クラスで包まれ、元のフィールドが保持されていることを確認する。
  describe('createSpecificHookOutput', () => {
    it('should create PreToolUseHookOutput for PreToolUse', () => {
      const result = aggregate(HookEventName.PreToolUse, [{ continue: true }]);
      // The finalOutput should be an instance of PreToolUseHookOutput
      // finalOutput は PreToolUseHookOutput のインスタンスであるべき
      // 【補足】ただし実際の検証はフィールド値のみで、instanceof までは確認していない。
      expect(result.finalOutput).toBeDefined();
      expect((result.finalOutput as { continue?: boolean }).continue).toBe(
        true,
      );
    });

    it('should create StopHookOutput for Stop', () => {
      const result = aggregate(HookEventName.Stop, [{ stopReason: 'test' }]);
      expect(result.finalOutput).toBeDefined();
      expect((result.finalOutput as { stopReason?: string }).stopReason).toBe(
        'test',
      );
    });

    it('should create PermissionRequestHookOutput for PermissionRequest', () => {
      const result = aggregate(HookEventName.PermissionRequest, [
        { hookSpecificOutput: { decision: { behavior: 'allow' } } },
      ]);
      expect(result.finalOutput).toBeDefined();
    });
  });

  // 【補足】境界条件: 出力 0 件 → undefined、1 件 → そのまま、hookSpecificOutput 無しでも動くこと等。
  describe('edge cases', () => {
    it('should handle empty outputs array', () => {
      const result = aggregate(HookEventName.PreToolUse, []);
      expect(result.finalOutput).toBeUndefined();
    });

    it('should handle single output', () => {
      const result = aggregate(HookEventName.PreToolUse, [
        { decision: 'allow', reason: 'single' },
      ]);
      expect(result.finalOutput?.decision).toBe('allow');
      expect(result.finalOutput?.reason).toBe('single');
    });

    it('should handle outputs without hookSpecificOutput', () => {
      const result = aggregate(HookEventName.PreToolUse, [
        { decision: 'allow' },
        { reason: 'test' },
      ]);
      expect(result.finalOutput?.decision).toBe('allow');
      expect(result.finalOutput?.reason).toBe('test');
    });

    it('should handle decision allow when no block', () => {
      const result = aggregate(HookEventName.PreToolUse, [
        { decision: 'allow' },
        { decision: 'allow' },
      ]);
      expect(result.finalOutput?.decision).toBe('allow');
    });
  });

  // 【補足】Stop / SubagentStop で、コマンドフックの stdout/stderr と終了コードから作られた結果
  // （HookRunner.commandResult() で実際の解析処理を通す）を集約し、モデルへ「続けて作業せよ」と渡す
  // 継続理由（getContinuationReason）が正しく決まるかを検証する、統合寄りのテスト。
  //   - 不正な hookSpecificOutput（文字列）は無視される。
  //   - 終了コード 1（非ブロッキングの失敗）のフィードバックは捨てられる。
  //   - 終了コード 2 では stdout ではなく stderr が継続理由になる。
  //   - additionalContext の < > は HTML エスケープされる（types.ts の getAdditionalContext によるタグ注入対策）。
  describe.each([HookEventName.Stop, HookEventName.SubagentStop])(
    '%s command feedback',
    (event) => {
      const runner = new HookRunner();
      const commandResult = (stdout: string, exitCode = 0, stderr = '') =>
        runner.commandResult(
          { type: HookType.Command, command: 'check' },
          event,
          stdout,
          stderr,
          exitCode,
          0,
        );
      const continuationFor = (...results: HookExecutionResult[]) => {
        const { finalOutput } = aggregator.aggregateResults(results, event);
        const stopOutput = finalOutput as StopHookOutput | undefined;
        return stopOutput?.getContinuationReason();
      };
      const feedback = (additionalContext: string) =>
        JSON.stringify({
          hookSpecificOutput: { hookEventName: event, additionalContext },
        });

      it('ignores a single malformed hookSpecificOutput', () => {
        const malformed = commandResult('{"hookSpecificOutput":"diagnostic"}');

        expect(continuationFor(malformed)).toBeUndefined();
      });

      it('keeps valid feedback when another hook returns a malformed hookSpecificOutput', () => {
        const malformed = commandResult('{"hookSpecificOutput":"diagnostic"}');
        const successful = commandResult(feedback('Run <tests>'));

        expect(continuationFor(malformed, successful)).toBe(
          'Run &lt;tests&gt;',
        );
      });

      it('discards feedback from a non-blocking command failure', () => {
        const failed = commandResult(feedback('Partial result'), 1);
        const successful = commandResult(feedback('Run tests'));

        expect(continuationFor(failed)).toBeUndefined();
        expect(continuationFor(failed, successful)).toBe('Run tests');
      });

      it('continues with stderr on exit code 2', () => {
        const blocked = commandResult(
          feedback('Ignored stdout'),
          2,
          'Run checks',
        );

        expect(continuationFor(blocked)).toBe('Run checks');
      });
    },
  );

  // 【補足】SubagentStop（サブエージェント終了時）も Stop と同様に OR 論理でマージされる。
  // block はサブエージェントに作業継続を促す意味を持つため、1 つでもあれば勝つ必要がある。
  describe('SubagentStop - mergeWithOrLogic', () => {
    it('should use mergeWithOrLogic for SubagentStop event', () => {
      const result = aggregate(HookEventName.SubagentStop, [
        { reason: 'first reason', decision: 'allow' },
        { reason: 'second reason', decision: 'allow' },
      ]);
      expect(result.finalOutput?.reason).toBe('first reason\nsecond reason');
    });

    it('should block when any SubagentStop hook blocks', () => {
      const result = aggregate(HookEventName.SubagentStop, [
        { reason: 'output looks good', decision: 'allow' },
        { reason: 'output too short', decision: 'block' },
      ]);
      expect(result.finalOutput?.decision).toBe('block');
    });

    it('should concatenate additionalContext for SubagentStop', () => {
      const result = aggregate(HookEventName.SubagentStop, [
        { hookSpecificOutput: { additionalContext: 'context from hook 1' } },
        { hookSpecificOutput: { additionalContext: 'context from hook 2' } },
      ]);
      expect(
        result.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('context from hook 1\ncontext from hook 2');
    });

    it('should handle continue=false for SubagentStop', () => {
      const result = aggregate(HookEventName.SubagentStop, [
        { continue: true },
        { continue: false, stopReason: 'subagent should stop' },
      ]);
      expect(result.finalOutput?.continue).toBe(false);
      expect(result.finalOutput?.stopReason).toBe('subagent should stop');
    });
  });

  describe('createSpecificHookOutput - SubagentStop', () => {
    it('should create StopHookOutput for SubagentStop', () => {
      const result = aggregate(HookEventName.SubagentStop, [
        { decision: 'block', reason: 'Output too short' },
      ]);
      expect(result.finalOutput).toBeDefined();
      expect(result.finalOutput?.decision).toBe('block');
      expect(result.finalOutput?.reason).toBe('Output too short');
    });

    // These two verify the output is consumable by StopHookOutput accessors.
    // 次の 2 つは、出力が StopHookOutput のアクセサで正しく読み取れることを検証する。
    it('should create StopHookOutput with isBlockingDecision for SubagentStop', () => {
      const hookOutput = accessorsFor(HookEventName.SubagentStop, [
        { decision: 'block', reason: 'Continue working on the task' },
      ]);
      expect(hookOutput.isBlockingDecision()).toBe(true);
      expect(hookOutput.getEffectiveReason()).toBe(
        'Continue working on the task',
      );
    });

    it('should create StopHookOutput with allow decision for SubagentStop', () => {
      const hookOutput = accessorsFor(HookEventName.SubagentStop, [
        { decision: 'allow', reason: 'Output looks complete' },
      ]);
      expect(hookOutput.isBlockingDecision()).toBe(false);
    });
  });

  // 【補足】TODO の作成/完了イベントも OR 論理: 後のフックが allow でも先の block は覆らない。
  describe('Todo events - mergeWithOrLogic', () => {
    it('should block TodoCreated when any hook blocks', () => {
      const result = aggregate(HookEventName.TodoCreated, [
        { reason: 'policy violation', decision: 'block' },
        { reason: 'looks fine', decision: 'allow' },
      ]);
      expect(result.finalOutput?.decision).toBe('block');
      expect(result.finalOutput?.reason).toBe('policy violation\nlooks fine');
    });

    it('should block TodoCompleted when a later hook allows', () => {
      const result = aggregate(HookEventName.TodoCompleted, [
        { reason: 'already completed elsewhere', decision: 'block' },
        { reason: 'completion approved', decision: 'allow' },
      ]);
      expect(result.finalOutput?.decision).toBe('block');
      expect(result.finalOutput?.reason).toBe(
        'already completed elsewhere\ncompletion approved',
      );
    });
  });

  // 【補足】PreCompact（コンテキスト圧縮の前）: block で圧縮を拒否でき、additionalContext は圧縮時の追加指示として連結される。
  // 実効的な理由（getEffectiveReason）には拒否したフックの理由だけが入り、allow したフックの理由は含まれないことを検証する。
  describe('PreCompact - mergeWithOrLogic', () => {
    it('keeps a block when a later hook allows, and joins the instructions', () => {
      const result = aggregate(HookEventName.PreCompact, [
        { decision: 'block', reason: 'deploy in progress' },
        {
          decision: 'allow',
          hookSpecificOutput: { additionalContext: 'keep file list' },
        },
        { hookSpecificOutput: { additionalContext: 'keep open todos' } },
      ]);
      expect(result.finalOutput?.decision).toBe('block');
      expect(result.finalOutput?.reason).toBe('deploy in progress');
      expect(
        result.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('keep file list\nkeep open todos');
    });

    it('reports only the effective reasons from PreCompact vetoes', () => {
      const output = accessorsFor(HookEventName.PreCompact, [
        { decision: 'block', reason: 'archive pending' },
        { decision: 'deny', continue: false, stopReason: 'deploy pending' },
        {
          decision: 'allow',
          reason: 'preflight allowed',
          continue: false,
          stopReason: 'preflight finished',
        },
      ]);

      expect(output.isBlockingDecision()).toBe(true);
      expect(output.getEffectiveReason()).toBe(
        'archive pending\ndeploy pending',
      );
    });

    it('does not report an allowing reason for a reasonless PreCompact veto', () => {
      const output = accessorsFor(HookEventName.PreCompact, [
        { decision: 'block' },
        { decision: 'allow', reason: 'preflight allowed' },
      ]);

      expect(output.getEffectiveReason()).toBe('No reason provided');
    });
  });

  // 【補足】StopFailure（API エラー等でターンが失敗終了したとき）は撃ちっぱなし: 出力もエラーも無視して常に success、
  // ただし所要時間（totalDuration）は合計する。
  describe('StopFailure - fire-and-forget special handling', () => {
    it('should always return success true for StopFailure', () => {
      const result = aggregateAll(HookEventName.StopFailure, {
        success: false,
        error: new Error('Hook failed'),
      });
      expect(result.success).toBe(true);
    });

    it('should ignore all outputs for StopFailure', () => {
      const result = aggregate(HookEventName.StopFailure, [
        { decision: 'block', reason: 'should be ignored' },
        { continue: false, stopReason: 'also ignored' },
      ]);
      expect(result.allOutputs).toEqual([]);
      expect(result.finalOutput).toBeUndefined();
    });

    it('should ignore all errors for StopFailure', () => {
      const result = aggregateAll(
        HookEventName.StopFailure,
        {
          command: 'hook1.sh',
          success: false,
          error: new Error('First error'),
          duration: 50,
        },
        {
          command: 'hook2.sh',
          success: false,
          error: new Error('Second error'),
          duration: 75,
        },
      );
      expect(result.success).toBe(true);
      expect(result.errors).toEqual([]);
    });

    it('should calculate total duration for StopFailure', () => {
      const result = aggregateAll(
        HookEventName.StopFailure,
        { command: 'hook1.sh' },
        { command: 'hook2.sh', duration: 200 },
      );
      expect(result.totalDuration).toBe(300);
    });

    it('should return empty result for StopFailure with no hooks', () => {
      const result = aggregator.aggregateResults([], HookEventName.StopFailure);
      expect(result.success).toBe(true);
      expect(result.allOutputs).toEqual([]);
      expect(result.errors).toEqual([]);
      expect(result.totalDuration).toBe(0);
      expect(result.finalOutput).toBeUndefined();
    });
  });

  // 【補足】PostCompact（コンテキスト圧縮の後）は制御効果が無いので単純マージ（後勝ち + additionalContext 連結）。
  describe('PostCompact - mergeSimple', () => {
    it('should use mergeSimple for PostCompact event', () => {
      const result = aggregate(HookEventName.PostCompact, [
        { reason: 'first', continue: true },
        { reason: 'second', continue: false },
      ]);
      // mergeSimple uses later values for simple fields
      // mergeSimple は単純なフィールドに後の値を使う
      expect(result.finalOutput?.reason).toBe('second');
      expect(result.finalOutput?.continue).toBe(false);
    });

    it('should concatenate additionalContext for PostCompact', () => {
      const result = aggregate(HookEventName.PostCompact, [
        { hookSpecificOutput: { additionalContext: 'context 1' } },
        { hookSpecificOutput: { additionalContext: 'context 2' } },
      ]);
      expect(
        result.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('context 1\ncontext 2');
    });

    it('should handle single output for PostCompact', () => {
      const result = aggregate(HookEventName.PostCompact, [
        {
          hookSpecificOutput: {
            hookEventName: 'PostCompact',
            additionalContext: 'single context',
          },
        },
      ]);
      expect(result.finalOutput).toBeDefined();
      expect(
        result.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('single context');
    });
  });

  // 【補足】terminalSequence（フックが端末に送る制御シーケンス。'\x07' はベル、'\x1b]9;…\x07' や '\x1b]0;…\x07' は
  // OSC エスケープによる通知・タイトル設定）は、どのマージ方式でも全フック分を順に連結し、他の判断には影響しない。
  describe('terminalSequence merging', () => {
    // One 10ms result per [command, output] pair.
    // [コマンド, 出力] の組 1 つにつき、所要 10ms の結果を 1 件作る。
    const aggregateTerminal = (
      event: HookEventName,
      ...hooks: Array<[string, HookOutput]>
    ) =>
      aggregateAll(
        event,
        ...hooks.map(([command, output]) => ({
          command,
          output,
          duration: 10,
        })),
      );

    it('preserves single terminalSequence in OR-logic events', () => {
      const result = aggregateTerminal(HookEventName.Notification, [
        'echo test',
        { terminalSequence: '\x07' },
      ]);
      expect(result.finalOutput?.terminalSequence).toBe('\x07');
    });

    it('concatenates terminalSequence from multiple outputs', () => {
      const result = aggregateTerminal(
        HookEventName.PreToolUse,
        ['hook1', { terminalSequence: '\x07' }],
        ['hook2', { terminalSequence: '\x1b]9;hello\x07' }],
      );
      expect(result.finalOutput?.terminalSequence).toBe('\x07\x1b]9;hello\x07');
    });

    it('omits terminalSequence when no outputs have it', () => {
      const result = aggregateTerminal(HookEventName.Stop, [
        'echo test',
        { continue: true },
      ]);
      expect(result.finalOutput?.terminalSequence).toBeUndefined();
    });

    it('preserves terminalSequence in simple merge events', () => {
      const result = aggregateTerminal(
        HookEventName.SessionStart,
        ['hook1', { terminalSequence: '\x1b]0;title\x07' }],
        ['hook2', { terminalSequence: '\x07' }],
      );
      expect(result.finalOutput?.terminalSequence).toBe('\x1b]0;title\x07\x07');
    });

    it('preserves terminalSequence in PermissionRequest merge', () => {
      const result = aggregateTerminal(HookEventName.PermissionRequest, [
        'hook1',
        {
          terminalSequence: '\x07',
          hookSpecificOutput: { decision: { behavior: 'allow' } },
        },
      ]);
      expect(result.finalOutput?.terminalSequence).toBe('\x07');
    });

    it('does not affect decision fields when terminalSequence is present', () => {
      const result = aggregateTerminal(HookEventName.PreToolUse, [
        'hook1',
        { decision: 'block', reason: 'blocked', terminalSequence: '\x07' },
      ]);
      expect(result.finalOutput?.decision).toBe('block');
      expect(result.finalOutput?.reason).toBe('blocked');
      expect(result.finalOutput?.terminalSequence).toBe('\x07');
    });
  });

  // 【補足】PreToolUse の permissionDecision は順位 deny(3) > ask(2) > allow(1) で決まり、フックの順序に依存しない。
  // 理由（permissionDecisionReason）は勝った順位の理由だけを連結する。updatedInput など無関係なフィールドは従来どおり後勝ち、
  // permissionDecision を持たないフックは順位を下げない。これにより別フックの allow で deny が黙って上書きされるのを防ぐ。
  describe('mergeWithOrLogic - PreToolUse permissionDecision ranking', () => {
    const aggregatePreToolUse = (outputs: HookOutput[]) => {
      const results: HookExecutionResult[] = outputs.map((output) => ({
        hookConfig: { type: HookType.Command, command: 'echo test' },
        eventName: HookEventName.PreToolUse,
        success: true,
        output,
        duration: 100,
      }));
      return aggregator.aggregateResults(results, HookEventName.PreToolUse);
    };

    const preToolUseOutput = (
      permissionDecision: 'allow' | 'deny' | 'ask',
      permissionDecisionReason: string,
    ): HookOutput => ({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision,
        permissionDecisionReason,
      },
    });

    it('deny wins over allow regardless of hook order (deny first)', () => {
      const result = aggregatePreToolUse([
        preToolUseOutput('deny', 'deny-hook: DENY'),
        preToolUseOutput('allow', 'allow-hook: ALLOW'),
      ]);

      const finalOutput = result.finalOutput as PreToolUseHookOutput;
      expect(finalOutput.getPermissionDecision()).toBe('deny');
      expect(finalOutput.isDenied()).toBe(true);
    });

    it('deny wins over allow regardless of hook order (allow first)', () => {
      const result = aggregatePreToolUse([
        preToolUseOutput('allow', 'allow-hook: ALLOW'),
        preToolUseOutput('deny', 'deny-hook: DENY'),
      ]);

      const finalOutput = result.finalOutput as PreToolUseHookOutput;
      expect(finalOutput.getPermissionDecision()).toBe('deny');
      expect(finalOutput.isDenied()).toBe(true);
    });

    it('deny wins over ask', () => {
      const result = aggregatePreToolUse([
        preToolUseOutput('ask', 'ask-hook: ASK'),
        preToolUseOutput('deny', 'deny-hook: DENY'),
      ]);

      const finalOutput = result.finalOutput as PreToolUseHookOutput;
      expect(finalOutput.getPermissionDecision()).toBe('deny');
    });

    it('ask wins over allow', () => {
      const result = aggregatePreToolUse([
        preToolUseOutput('ask', 'ask-hook: ASK'),
        preToolUseOutput('allow', 'allow-hook: ALLOW'),
      ]);

      const finalOutput = result.finalOutput as PreToolUseHookOutput;
      expect(finalOutput.getPermissionDecision()).toBe('ask');
      expect(finalOutput.isAsk()).toBe(true);
    });

    it('reason comes from the winning decision; same-rank reasons concatenate', () => {
      const result = aggregatePreToolUse([
        preToolUseOutput('allow', 'allow-hook: ALLOW'),
        preToolUseOutput('deny', 'deny-hook-1: DENY'),
        preToolUseOutput('deny', 'deny-hook-2: DENY'),
      ]);

      const finalOutput = result.finalOutput as PreToolUseHookOutput;
      expect(finalOutput.getPermissionDecision()).toBe('deny');
      expect(finalOutput.getPermissionDecisionReason()).toBe(
        'deny-hook-1: DENY\ndeny-hook-2: DENY',
      );
    });

    it('single hook output is unchanged', () => {
      const result = aggregatePreToolUse([
        preToolUseOutput('allow', 'allow-hook: ALLOW'),
      ]);

      const finalOutput = result.finalOutput as PreToolUseHookOutput;
      expect(finalOutput.getPermissionDecision()).toBe('allow');
      expect(finalOutput.getPermissionDecisionReason()).toBe(
        'allow-hook: ALLOW',
      );
    });

    it('keeps last-wins for unrelated hookSpecificOutput fields', () => {
      const outputs: HookOutput[] = [
        {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: 'deny-hook: DENY',
            updatedInput: { url: 'https://first.example' },
          },
        },
        {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
            permissionDecisionReason: 'allow-hook: ALLOW',
            updatedInput: { url: 'https://second.example' },
          },
        },
      ];

      const result = aggregatePreToolUse(outputs);

      const finalOutput = result.finalOutput as PreToolUseHookOutput;
      expect(finalOutput.getPermissionDecision()).toBe('deny');
      expect(finalOutput.hookSpecificOutput?.['updatedInput']).toEqual({
        url: 'https://second.example',
      });
    });

    it('hooks without permissionDecision do not lower the merged rank', () => {
      const outputs: HookOutput[] = [
        preToolUseOutput('deny', 'deny-hook: DENY'),
        { hookSpecificOutput: { additionalContext: 'ctx only' } },
      ];

      const result = aggregatePreToolUse(outputs);

      const finalOutput = result.finalOutput as PreToolUseHookOutput;
      expect(finalOutput.getPermissionDecision()).toBe('deny');
      expect(finalOutput.hookSpecificOutput?.['additionalContext']).toBe(
        'ctx only',
      );
    });
  });
});
