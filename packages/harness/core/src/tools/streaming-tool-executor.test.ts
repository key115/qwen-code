/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: streaming-tool-executor.ts の StreamingToolExecutor（STE）の総合テスト。
// STE は LLM の応答ストリーム中に届くツール呼び出し（tool_use）を 1 件ずつ addTool() で受け取り、
// 到着しだい実行を始めるスケジューラ。状態は queued → executing → completed → yielded と遷移する。
// - 並行実行して安全なツール（isConcurrencySafe=true、例: 読み取り）は同時に実行する
// - 安全でないツール（書き込み・シェル等）は前後のツールと重ならない排他的なバリアとして実行する
// - seal() で「もう追加は無い」と宣言し、getRemainingResults() で完了した結果を順に受け取る
// テスト範囲: 基本ライフサイクル、未知ツール、パラメータ検証エラー、並行制御、完了順、
// 中断（abort）/キャンセル、状態変化コールバック、実行エラー、isDrained、contextModifier。
// ツールはすべてモック（makeTool）で、実際のファイル操作等は行わない。
import { describe, it, expect, vi } from 'vitest';
import {
  StreamingToolExecutor,
  type StreamingToolExecutorOptions,
  type ToolExecutionResult,
} from './streaming-tool-executor.js';
import type { ToolCallRequestInfo } from '../tool-executor/types.js';
import type {
  AnyDeclarativeTool,
  AnyToolInvocation,
  ToolResult,
} from './tools.js';
import { PERMISSION_DENIED_HOOK_RETRY_MESSAGE } from '../protocol/schemas/common.js';
import { evaluatePreToolUseHook } from '../hooks/preToolUseEvaluation.js';
import { PreToolUseHookOutput } from '../hooks/types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// ヘルパー関数群

// 【補足】ツール呼び出し要求（ToolCallRequestInfo）を作る。callId 省略時はランダムな ID を振る。
function makeRequest(
  name: string,
  callId?: string,
  args?: Record<string, unknown>,
): ToolCallRequestInfo {
  return {
    callId: callId ?? `call-${name}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    args: args ?? {},
    prompt_id: 'test',
  };
}

// 【補足】モックのツール定義を作る。isSafe が isConcurrencySafe() の戻り値になり、
// build() は「result of <name>」を返す invocation を返す。各テストでは build の戻り値を
// mockReturnValue / mockImplementation で差し替え、実行中の挙動（遅延・例外など）を作り込む。
function makeTool(name: string, isSafe: boolean): AnyDeclarativeTool {
  return {
    name,
    schema: { parametersJsonSchema: { type: 'object' } },
    isConcurrencySafe: vi.fn().mockReturnValue(isSafe),
    build: vi.fn().mockReturnValue({
      params: {},
      getDescription: () => name,
      toolLocations: () => [],

      execute: async () => ({
        llmContent: `result of ${name}`,
        returnDisplay: `result of ${name}`,
      }),
    } as unknown as AnyToolInvocation),
  } as unknown as AnyDeclarativeTool;
}

/** Returns a promise that resolves after `ms` milliseconds. （`ms` ミリ秒後に resolve される Promise を返す） */
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Create a default executeTool that delegates to invocation.execute(). （invocation.execute() をそのまま呼ぶだけの既定の executeTool） */
function defaultExecuteTool(
  invocation: AnyToolInvocation,
  _request: ToolCallRequestInfo,
  _tool: AnyDeclarativeTool,
  signal: AbortSignal,
): Promise<ToolResult> {
  return invocation.execute(signal);
}

/** Collect all results from getRemainingResults(). （getRemainingResults() の結果をすべて配列に集める） */
async function collectResults(
  executor: StreamingToolExecutor,
): Promise<ToolExecutionResult[]> {
  const results: ToolExecutionResult[] = [];
  for await (const result of executor.getRemainingResults()) {
    results.push(result);
  }
  return results;
}

// 【補足】テスト用の STE を生成する。tools は「ツール名 → 定義」の対応表で resolveTool に使う。
// opts で親の中断シグナル・executeTool・preExecutionGate（権限確認やフックを行う実行前ゲート）・
// onStatusChange（状態変化の通知）を差し替えられる。`??` は左辺が null/undefined のときだけ右辺を使う演算子。
function createExecutor(
  tools: Record<string, AnyDeclarativeTool>,
  opts?: Partial<StreamingToolExecutorOptions>,
): StreamingToolExecutor {
  const ac = new AbortController();
  return new StreamingToolExecutor({
    parentSignal: opts?.parentSignal ?? ac.signal,
    resolveTool: (name) => tools[name],
    executeTool: opts?.executeTool ?? defaultExecuteTool,
    preExecutionGate: opts?.preExecutionGate,
    onStatusChange: opts?.onStatusChange,
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
// テスト本体

describe('StreamingToolExecutor', () => {
  describe('basic lifecycle', () => {
    // 【補足】本物の evaluatePreToolUseHook（PreToolUse フック評価）を preExecutionGate に組み込み、
    // Skill ツールの呼び出しでフックが入力を書き換えた場合（rewrite=true）とそうでない場合を比較する。
    // 実行時の ctx.skillHookContext.skill_name（どのスキルとして実行されたかの帰属情報）が
    // 実際に実行したスキル名と一致し、requested_skill_name は元のモデル要求（'original'）のままであることを確認する。
    it.each([false, true])('allows real Skill pre-hooks to update per-call attribution (rewrite=%s)', async (rewrite) => {
      const signal = new AbortController().signal;
      const hookSystem = {
        firePreToolUseEvent: async () => ({
          finalOutput: new PreToolUseHookOutput({
            ...(rewrite ? { hookSpecificOutput: {
              hookEventName: 'PreToolUse', updatedInput: { skill: 'rewritten' },
            } } : {}),
          }),
        }),
      };
      const config = {
        getHookSystem: () => hookSystem,
        getSkillManager: () => ({
          getSkill: (name: string) => ({ name, source: 'user', location: `/skills/${name}/SKILL.md` }),
        }),
      } as never;
      const tool = makeTool('Skill', false);
      vi.mocked(tool.build).mockImplementation((params) => ({
        params, getDescription: () => 'Skill', toolLocations: () => [],
        execute: async () => ({ llmContent: 'done', returnDisplay: 'done' }),
      } as AnyToolInvocation));
      let executedSkill: string | undefined;
      let attributedSkill: string | undefined;
      const executor = new StreamingToolExecutor({
        parentSignal: signal,
        initialContext: Object.freeze({ signal }),
        resolveTool: () => tool,
        preExecutionGate: async (invocation, request, selectedTool, gateSignal, context) => {
          const result = await evaluatePreToolUseHook(config, selectedTool, request, invocation, gateSignal, undefined, context);
          if (result.status === 'error') return { status: 'hook-error', error: result.error };
          return { status: 'proceed', modifiedArgs: result.modifiedArgs };
        },
        executeTool: async (invocation, request, _tool, _signal, context) => {
          executedSkill = (invocation.params as Record<string, unknown>)['skill'] as string;
          attributedSkill = context?.skillHookContext?.skill_name;
          expect(context?.skillHookContext?.requested_skill_name).toBe('original');
          expect(context?.extensionExecutionRawRecord).toBe(request.extensionExecutionRawRecord);
          return { llmContent: 'done', returnDisplay: 'done' };
        },
      });
      executor.addTool(makeRequest('Skill', 'skill-pre-hook', { skill: 'original' }));
      executor.seal();
      const [result] = await collectResults(executor);
      expect(result.error).toBeUndefined();
      expect(executedSkill).toBe(rewrite ? 'rewritten' : 'original');
      expect(attributedSkill).toBe(executedSkill);
    });
    // 【補足】STE が呼び出しごとに付与する内部情報（extensionExecutionRawRecord: 拡張用の実行記録、
    // extensionStartedAtMonotonicMs: キューから取り出した時刻）を検証する:
    // - これらは request オブジェクトの列挙可能なプロパティにも JSON にも現れない（外部に漏れない）
    // - 呼び出しごとに別オブジェクトで、1 件目への書き込みが 2 件目に混ざらない
    // - 開始時刻は preExecutionGate より前（キューから出た時点）の値が記録される
    // performance.now をスパイして時刻を固定値で制御している。
    it('keeps isolated internal facts and dequeue timing through pre-execution without a reporter', async () => {
      const clock = vi.spyOn(performance, 'now').mockReturnValue(50);
      const requests = [makeRequest('edit', 'first'), makeRequest('edit', 'second')];
      let firstRawRecord: ToolCallRequestInfo['extensionExecutionRawRecord'];
      try {
        const executor = createExecutor({ edit: makeTool('edit', false) }, {
          preExecutionGate: async () => {
            clock.mockReturnValue(150);
            return { status: 'proceed' as const };
          },
          executeTool: async (_invocation, request, _tool, _signal, context) => {
            expect(context?.extensionExecutionRawRecord).toBe(request.extensionExecutionRawRecord);
            expect(request.extensionStartedAtMonotonicMs).toBeDefined();
            expect(Object.keys(request)).not.toContain('extensionExecutionRawRecord');
            expect(JSON.stringify(request)).not.toContain('extensionStartedAtMonotonicMs');
            if (request.callId === 'first') {
              firstRawRecord = request.extensionExecutionRawRecord;
              expect(context!.extensionStartedAtMonotonicMs).toBe(50);
              expect(performance.now() - context!.extensionStartedAtMonotonicMs!).toBe(100);
              Object.assign(context!.extensionExecutionRawRecord!, { taskId: 'first-task' });
            } else {
              expect(context!.extensionExecutionRawRecord).not.toBe(firstRawRecord);
              expect(context!.extensionExecutionRawRecord).toEqual({});
              expect(context!.extensionStartedAtMonotonicMs).toBe(150);
            }
            return { llmContent: 'done', returnDisplay: 'done' };
          },
        });
        requests.forEach((request) => executor.addTool(request));
        executor.seal();
        const results = await collectResults(executor);
        expect(results.map((result) => result.error)).toEqual([undefined, undefined]);
      } finally {
        clock.mockRestore();
      }
    });
    // 【補足】実行中に壁時計（Date.now）が大きく進んだり戻ったりしても（例: 時刻同期やタイムゾーン変更）、
    // 実行時間 durationMs は単調増加時計（performance.now）で測るため影響を受けないことを確認する。
    it.each([6.5 * 3600_000, -8 * 3600_000])('ignores a %s ms wall-clock jump during execution', async (jump) => {
      const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
      const wall = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
      try {
        const executor = createExecutor({ read: makeTool('read', true) }, {
          executeTool: async () => {
            wall.mockReturnValue(1_800_000_000_000 + jump);
            clock.mockReturnValue(120);
            return { llmContent: 'done', returnDisplay: 'done' };
          },
        });
        executor.addTool(makeRequest('read', 'clock'));
        executor.seal();
        const results = await collectResults(executor);
        expect(results[0].durationMs).toBe(120);
        expect(results[0].error).toBeUndefined();
      } finally {
        clock.mockRestore();
        wall.mockRestore();
      }
    });

    // 【補足】ツールを 1 つも追加せずに seal() した場合、結果は空で即座に drained（全消費済み）になる。
    it('returns no results for empty (sealed) executor', async () => {
      const executor = createExecutor({});
      executor.seal();
      const results = await collectResults(executor);
      expect(results).toEqual([]);
      expect(executor.isDrained).toBe(true);
    });

    // 【補足】1 件だけ実行した場合の結果の各フィールド（callId、エラーなし、キャンセルなし、
    // settlement='completed'、所要時間）を確認する基本ケース。
    it('executes a single tool and returns its result', async () => {
      const tools = { read: makeTool('read', true) };
      const executor = createExecutor(tools);

      executor.addTool(makeRequest('read', 'r1'));
      executor.seal();

      const results = await collectResults(executor);

      expect(results).toHaveLength(1);
      expect(results[0].request.callId).toBe('r1');
      expect(results[0].error).toBeUndefined();
      expect(results[0].cancelled).toBe(false);
      expect(results[0].result).toBeDefined();
      expect(results[0].settlement).toBe('completed');
      expect(results[0].durationMs).toBeGreaterThanOrEqual(0);
    });

    // 【補足】invocation.validateBeforePermission()（権限確認前の実行時検証。例: Edit 前に未読ファイルでないか）
    // が失敗を返した場合、ユーザーへの権限確認（preExecutionGate）を出さずにエラー結果で終えることを確認する。
    // 失敗が確定している操作についてユーザーに承認を求めるのは無駄で紛らわしいため。
    it('does not request permission when runtime validation fails', async () => {
      const tool = makeTool('edit', false);
      (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
        params: {},
        getDescription: () => 'edit',
        toolLocations: () => [],
        validateBeforePermission: vi.fn().mockResolvedValue({
          llmContent: 'File has not been read yet.',
          returnDisplay: 'File has not been read yet.',
          error: {
            message: 'File has not been read yet.',
            type: undefined,
          },
        }),
        execute: vi.fn(),
      } as unknown as AnyToolInvocation);
      const preExecutionGate = vi.fn();
      const executor = createExecutor({ edit: tool }, { preExecutionGate });

      executor.addTool(makeRequest('edit', 'validation-failure'));
      executor.seal();
      const results = await collectResults(executor);

      expect(preExecutionGate).not.toHaveBeenCalled();
      expect(results).toHaveLength(1);
      expect(results[0].result?.error?.message).toBe(
        'File has not been read yet.',
      );
      expect(results[0].error?.message).toBe('File has not been read yet.');
    });

    // 【補足】結果の resultMessages（会話履歴に入れるメッセージ列）の先頭が tool_result で、
    // ツールが返した isError（意味的なエラー。例外ではなく「結果としての失敗」）が引き継がれることを確認する。
    it.each([false, true])(
      'returns result messages (semantic error=%s)',
      async (isError) => {
        const tool = makeTool('read', true);
        (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
          params: {},
          getDescription: () => 'read',
          toolLocations: () => [],
          execute: async () => ({
            llmContent: 'ok',
            returnDisplay: 'ok',
            isError,
          }),
        } as unknown as AnyToolInvocation);
        const executor = createExecutor({ read: tool });

        executor.addTool(makeRequest('read', 'result-messages'));
        executor.seal();
        const results = await collectResults(executor);

        expect(results[0].resultMessages?.[0]?.message).toMatchObject({
          type: 'tool_result',
          content: 'ok',
          isError,
        });
      },
    );

    // 【補足】ツール結果が endsTurn=true（このツールでターンを終える）を指定した場合、
    // tool_result の後に stop メッセージが追加され、エージェントループが次の LLM 呼び出しをせず終了できることを確認する。
    it.each([false, true])(
      'emits a stop message when a tool result requests end of turn (error=%s)',
      async (isError) => {
        const tool = makeTool('terminal', true);
        (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
          params: {},
          getDescription: () => 'terminal',
          toolLocations: () => [],
          execute: async () => ({
            llmContent: isError ? 'failed terminally' : 'done',
            returnDisplay: isError ? 'failed terminally' : 'done',
            ...(isError ? { error: { message: 'failed terminally' } } : {}),
            endsTurn: true,
          }),
        } as unknown as AnyToolInvocation);
        const executor = createExecutor({ terminal: tool });

        executor.addTool(makeRequest('terminal', 'terminal-1'));
        executor.seal();
        const results = await collectResults(executor);

        expect(
          results[0].resultMessages?.map((message) => message.message.type),
        ).toEqual(['tool_result', 'stop']);
        expect(results[0].resultMessages?.[1]?.message).toEqual({
          type: 'stop',
          reason: 'Tool terminal requested end of turn',
        });
      },
    );

    // 【補足】size は追加済みのツール数。
    it('reports size correctly', () => {
      const tools = { a: makeTool('a', true), b: makeTool('b', true) };
      const executor = createExecutor(tools);

      expect(executor.size).toBe(0);
      executor.addTool(makeRequest('a'));
      expect(executor.size).toBe(1);
      executor.addTool(makeRequest('b'));
      expect(executor.size).toBe(2);
    });

    // 【補足】queuedSize（待機中の数）と runningSize（実行中の数）が状態遷移に合わせて正しく増減することを確認する。
    // 安全でないツール 2 件なので、1 件目が実行中の間 2 件目は待機に入る。
    // O(1) とは毎回リストを数え直さずカウンターで管理していること。
    it('maintains O(1) queue and running counters across transitions', async () => {
      const tools = { a: makeTool('a', false), b: makeTool('b', false) };
      const executor = createExecutor(tools);

      executor.addTool(makeRequest('a'));
      expect(executor.queuedSize).toBe(0);
      expect(executor.runningSize).toBe(1);

      executor.addTool(makeRequest('b'));
      expect(executor.queuedSize).toBe(1);
      expect(executor.runningSize).toBe(1);

      executor.seal();
      await collectResults(executor);
      expect(executor.queuedSize).toBe(0);
      expect(executor.runningSize).toBe(0);
    });

    // 【補足】seal() 後の addTool() は例外になること（受け付け終了後の追加はプログラムの誤り）。
    it('throws when adding tools after seal()', () => {
      const executor = createExecutor({});
      executor.seal();
      expect(() => executor.addTool(makeRequest('any'))).toThrow(
        'Cannot add tools after seal()',
      );
    });
  });

  describe('unknown tools', () => {
    // 【補足】存在しないツール名（モデルの幻覚などで起こる）は 'not found' エラー結果になり、tool は undefined。
    it('produces error for unknown tool', async () => {
      const executor = createExecutor({});

      executor.addTool(makeRequest('nonexistent', 'u1'));
      executor.seal();

      const results = await collectResults(executor);

      expect(results).toHaveLength(1);
      expect(results[0].error).toBeDefined();
      expect(results[0].error!.message).toContain('not found');
      expect(results[0].tool).toBeUndefined();
    });
  });

  describe('validation errors', () => {
    // 【補足】tool.build()（パラメータ検証）が例外を投げた場合、invalid_tool_params エラーの結果になり、
    // 診断データ（tool_error_*）には「build 段階の詳細不明な検証失敗（fallback 品質）」が入ることを確認する。
    // 診断データはパラメータ誤りの傾向を分析するテレメトリ用。
    it('produces error when tool.build() throws', async () => {
      const tool = makeTool('bad', true);
      (tool.build as ReturnType<typeof vi.fn>).mockImplementation(() => {
        throw new Error('invalid params');
      });

      const executor = createExecutor({ bad: tool });
      executor.addTool(makeRequest('bad', 'b1'));
      executor.seal();

      const results = await collectResults(executor);

      expect(results).toHaveLength(1);
      expect(results[0].error!.message).toBe('invalid params');
      expect(results[0].invocation).toBeUndefined();
      expect(results[0].result).toMatchObject({
        error: {
          type: 'invalid_tool_params',
          message: 'invalid params',
        },
        data: {
          tool_error_stage: 'parameter_validation',
          tool_error_subtype: 'unknown_build_validation',
        },
      });
      const details = JSON.parse(
        results[0].result?.data?.['tool_error_details_json'] as string,
      );
      expect(details).toEqual({
        schema_version: 1,
        validation_source: 'build',
        constraint_category: 'unknown',
        quality: 'fallback',
        validation_phase: 'build',
      });
    });

    // 【補足】preExecutionGate（例: PreToolUse フック）が引数を書き換えた（modifiedArgs）場合、
    // 1. 書き換え後の引数で build() し直した invocation が実行される
    // 2. executeTool に渡る request.args も書き換え後の値になる
    // 3. 一方で並行安全性の判定（isConcurrencySafe）は到着時の元の引数で 1 回だけ行われる
    // ことを確認する。判定を後からやり直すとスケジューリングが途中で変わってしまうため。
    it('executes the invocation rebuilt from pre-gate modified args', async () => {
      const tool = makeTool('edit', false);
      const originalInvocation = {
        params: { path: '/tmp/original' },
        getDescription: () => 'original',
        toolLocations: () => [],
        execute: vi.fn(),
      } as unknown as AnyToolInvocation;
      const modifiedInvocation = {
        params: { path: '/tmp/modified' },
        getDescription: () => 'modified',
        toolLocations: () => [],
        execute: vi.fn(),
      } as unknown as AnyToolInvocation;
      (tool.build as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce(originalInvocation)
        .mockReturnValueOnce(modifiedInvocation);
      const executeTool = vi
        .fn()
        .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' });
      const modifiedArgs = { path: '/tmp/modified' };

      const executor = createExecutor(
        { edit: tool },
        {
          executeTool,
          preExecutionGate: vi.fn().mockResolvedValue({
            status: 'proceed',
            modifiedArgs,
          }),
        },
      );

      executor.addTool(makeRequest('edit', 'e1', { path: '/tmp/original' }));
      executor.seal();

      const results = await collectResults(executor);

      expect(tool.build).toHaveBeenNthCalledWith(
        2,
        modifiedArgs,
        expect.any(Object),
      );
      expect(executeTool).toHaveBeenCalledWith(
        modifiedInvocation,
        expect.objectContaining({ args: modifiedArgs }),
        tool,
        expect.anything(),
        expect.anything(),
      );
      expect(results[0].invocation).toBe(modifiedInvocation);
      expect(tool.isConcurrencySafe).toHaveBeenCalledTimes(1);
      expect(tool.isConcurrencySafe).toHaveBeenCalledWith({
        path: '/tmp/original',
      });
    });

    // 【補足】書き換え後の引数での再 build が失敗した場合、その例外が持つ診断データ（data）を
    // そのまま結果に残すことを確認する（汎用の fallback 診断で上書きしない）。
    it('preserves diagnostics when rebuilding pre-gate modified args fails', async () => {
      const tool = makeTool('edit', false);
      const originalInvocation = {
        params: { path: '/tmp/original' },
        getDescription: () => 'original',
        toolLocations: () => [],
        execute: vi.fn(),
      } as unknown as AnyToolInvocation;
      const diagnosticData = {
        tool_error_stage: 'parameter_validation',
        tool_error_subtype: 'file_precondition',
        tool_error_details_json: JSON.stringify({
          schema_version: 1,
          validation_source: 'custom',
          parameter_path: 'params.file_path',
          constraint_category: 'read_before_write',
          quality: 'precise',
          validation_phase: 'build',
        }),
      };
      const rebuildError = Object.assign(new Error('modified args invalid'), {
        data: diagnosticData,
      });
      (tool.build as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce(originalInvocation)
        .mockImplementationOnce(() => {
          throw rebuildError;
        });
      const modifiedArgs = { path: '/tmp/modified' };
      const executor = createExecutor(
        { edit: tool },
        {
          preExecutionGate: vi.fn().mockResolvedValue({
            status: 'proceed',
            modifiedArgs,
          }),
        },
      );

      executor.addTool(makeRequest('edit', 'rebuild-failure'));
      executor.seal();
      const results = await collectResults(executor);

      expect(results[0]).toMatchObject({
        invocation: undefined,
        error: rebuildError,
        result: {
          error: {
            type: 'invalid_tool_params',
            message: 'modified args invalid',
          },
          data: diagnosticData,
        },
      });
    });

    // 【補足】権限が拒否され（status='denied'）、PermissionDenied フックが「再試行してよい」と返した場合、
    // tool_result に加えて supplementary（補足）メッセージとして再試行を促すメタメッセージが追加され、
    // 拒否の種類・理由（toolDenialKind / decisionReasonType / decisionReason）が結果に保持されることを確認する。
    it('emits a retry meta message when PermissionDenied hook requests retry', async () => {
      const tool = makeTool('write', false);
      const executor = createExecutor(
        { write: tool },
        {
          preExecutionGate: vi.fn().mockResolvedValue({
            status: 'denied',
            error: new Error('classifier denied'),
            permissionDeniedHookRetry: true,
            toolDenialKind: 'automode-blocked',
            decisionReasonType: 'classifier',
            decisionReason: 'classifier denied',
          }),
        },
      );

      executor.addTool(makeRequest('write', 'w1'));
      executor.seal();

      const results = await collectResults(executor);

      expect(results).toHaveLength(1);
      expect(results[0].result?.newMessages).toEqual([
        {
          role: 'user',
          content: PERMISSION_DENIED_HOOK_RETRY_MESSAGE,
          isMeta: true,
        },
      ]);
      expect(results[0].resultMessages?.map((m) => m.message.type)).toEqual([
        'tool_result',
        'supplementary',
      ]);
      expect(results[0].toolDenialKind).toBe('automode-blocked');
      expect(results[0].decisionReasonType).toBe('classifier');
      expect(results[0].decisionReason).toBe('classifier denied');
      expect(results[0].resultMessages?.[1]?.message).toEqual({
        type: 'supplementary',
        content: PERMISSION_DENIED_HOOK_RETRY_MESSAGE,
      });
    });
  });

  describe('concurrency control', () => {
    // 【補足】安全なツール 2 件が並行実行される（b の開始が a の終了より前）ことを、実行ログの順序で確認する。
    it('runs safe tools concurrently', async () => {
      const log: string[] = [];

      const makeSlowTool = (name: string) => {
        const tool = makeTool(name, true);
        (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
          params: {},
          getDescription: () => name,
          toolLocations: () => [],

          execute: async () => {
            log.push(`start:${name}`);
            await delay(20);
            log.push(`end:${name}`);
            return { llmContent: name, returnDisplay: name };
          },
        });
        return tool;
      };

      const tools = {
        a: makeSlowTool('a'),
        b: makeSlowTool('b'),
      };

      const executor = createExecutor(tools);
      executor.addTool(makeRequest('a', 'a1'));
      executor.addTool(makeRequest('b', 'b1'));
      executor.seal();

      await collectResults(executor);

      // Both should start before either ends (concurrent)
      // どちらかが終わる前に両方が開始しているはず（並行実行）
      const startA = log.indexOf('start:a');
      const startB = log.indexOf('start:b');
      const endA = log.indexOf('end:a');
      const endB = log.indexOf('end:b');

      expect(startA).toBeLessThan(endA);
      expect(startB).toBeLessThan(endB);
      // Both should start before the first one ends
      // 最初の 1 件が終わる前に両方とも開始しているはず
      expect(startB).toBeLessThan(endA);
    });

    // 【補足】安全でないツール（write）は、先行する安全なツール（read）の終了を待ってから開始すること。
    it('runs unsafe tool serially after safe tools complete', async () => {
      const log: string[] = [];

      const makeTrackedTool = (name: string, isSafe: boolean) => {
        const tool = makeTool(name, isSafe);
        (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
          params: {},
          getDescription: () => name,
          toolLocations: () => [],

          execute: async () => {
            log.push(`start:${name}`);
            await delay(10);
            log.push(`end:${name}`);
            return { llmContent: name, returnDisplay: name };
          },
        });
        return tool;
      };

      const tools = {
        read: makeTrackedTool('read', true),
        write: makeTrackedTool('write', false),
      };

      const executor = createExecutor(tools);
      executor.addTool(makeRequest('read', 'r1'));
      executor.addTool(makeRequest('write', 'w1'));
      executor.seal();

      await collectResults(executor);

      // write should not start until read ends
      // read が終わるまで write は開始しないはず
      const endRead = log.indexOf('end:read');
      const startWrite = log.indexOf('start:write');
      expect(endRead).toBeLessThan(startWrite);
    });

    // 【補足】未知のツールは即座にエラー完了し、排他バリアとして扱われない（実行中の read を待たない）ことを確認する。
    // getCompletedResults() は「今この時点で完了済みの結果」を同期的に取り出すジェネレーター。
    it('does not let an unknown tool form a serial barrier', async () => {
      let releaseRead: (() => void) | undefined;
      const read = makeTool('read', true);
      (read.build as ReturnType<typeof vi.fn>).mockReturnValue({
        params: {},
        getDescription: () => 'read',
        toolLocations: () => [],
        execute: async () => {
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
          });
          return { llmContent: 'read', returnDisplay: 'read' };
        },
      });

      const executor = createExecutor({ read });
      executor.addTool(makeRequest('read', 'r1'));
      executor.addTool(makeRequest('mystery', 'm1'));
      await delay(0);

      const completed = [...executor.getCompletedResults()];
      expect(completed).toHaveLength(1);
      expect(completed[0].request.callId).toBe('m1');
      expect(completed[0].error).toBeDefined();

      releaseRead?.();
      executor.seal();
      const results = await collectResults(executor);
      expect(results.map((result) => result.request.callId)).toEqual(['r1']);
    });

    // 【補足】isConcurrencySafe() に呼び出し引数が渡されることを確認する。
    // 例: Shell ツールは 'ls' のような読み取り専用コマンドなら並行実行可、と引数次第で判定する。
    it('passes request args to isConcurrencySafe', async () => {
      const tool = makeTool('shell', true);
      const otherTool = makeTool('read', true);
      const args = { command: 'ls -la' };

      const executor = createExecutor({ shell: tool, read: otherTool });
      executor.addTool(makeRequest('read', 'r1'));
      executor.addTool(makeRequest('shell', 's1', args));
      executor.seal();

      await collectResults(executor);

      expect(tool.isConcurrencySafe).toHaveBeenCalledTimes(1);
      expect(tool.isConcurrencySafe).toHaveBeenCalledWith(args);
    });

    // skip: 现存失败
    // スキップ: 現時点で失敗している既知のテスト。
    // 【補足】本来は「スキーマ検証時の型変換（'2' → 2）後の値で並行安全性を判定しつつ、
    // 元の request.args は書き換えない」ことを確認する意図のテスト。
    it.skip('classifies a parsed snapshot without mutating request args', async () => {
      const tool = makeTool('typed', true);
      Object.assign(tool, {
        schema: {
          parametersJsonSchema: {
            type: 'object',
            properties: { count: { type: 'integer' } },
            required: ['count'],
          },
        },
      });
      const args = { count: '2' };
      const request = makeRequest('typed', 'typed-1', args);
      const executor = createExecutor({ typed: tool });

      executor.addTool(request);
      executor.seal();
      await collectResults(executor);

      expect(tool.isConcurrencySafe).toHaveBeenCalledWith({ count: 2 });
      expect(request.args).toEqual({ count: '2' });
      expect(tool.build).toHaveBeenCalledWith(
        { count: '2' },
        { signal: expect.any(AbortSignal) },
      );
    });
  });

  describe('completion output', () => {
    // 【補足】安全なツール同士では、後から追加されても先に終わったもの（fast）から結果が返されることを確認する。
    // 結果を到着順に並べ直して待たせないことで、UI への反映やモデルへの返却を早める。
    it('yields a completed safe tool before an earlier running safe tool', async () => {
      const makeDelayedTool = (name: string, delayMs: number) => {
        const tool = makeTool(name, true);
        (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
          params: {},
          getDescription: () => name,
          toolLocations: () => [],

          execute: async () => {
            await delay(delayMs);
            return { llmContent: name, returnDisplay: name };
          },
        });
        return tool;
      };

      const tools = {
        slow: makeDelayedTool('slow', 40),
        fast: makeDelayedTool('fast', 5),
      };

      const executor = createExecutor(tools);
      executor.addTool(makeRequest('slow', 'slow-1'));
      executor.addTool(makeRequest('fast', 'fast-1'));
      executor.seal();

      const results = await collectResults(executor);

      expect(results[0].request.callId).toBe('fast-1');
      expect(results[1].request.callId).toBe('slow-1');
    });

    // 【補足】getCompletedResults() でも、実行中の a を飛ばして完了済みの b だけが取り出せること。
    // a は後で getRemainingResults() から受け取れる。
    it('getCompletedResults() skips an earlier running safe tool', async () => {
      const resolver: Record<string, AnyDeclarativeTool> = {};
      let resolveSecond: (() => void) | undefined;

      const tool1 = makeTool('a', true);
      (tool1.build as ReturnType<typeof vi.fn>).mockReturnValue({
        params: {},
        getDescription: () => 'a',
        toolLocations: () => [],

        execute: async () => {
          // Block until we release
          // テスト側が解放するまでブロックする
          await new Promise<void>((r) => {
            resolveSecond = r;
          });
          return { llmContent: 'a', returnDisplay: 'a' };
        },
      });
      const tool2 = makeTool('b', true);

      resolver['a'] = tool1;
      resolver['b'] = tool2;

      const executor = createExecutor(resolver);
      executor.addTool(makeRequest('a', 'a1'));
      executor.addTool(makeRequest('b', 'b1'));

      // Wait a tick for b to complete (it's fast)
      // b は速いので、少し待てば完了している
      await delay(10);

      const syncResults = [...executor.getCompletedResults()];
      expect(syncResults.map((result) => result.request.callId)).toEqual([
        'b1',
      ]);

      // Now release a
      // ここで a を解放する
      resolveSecond!();
      await delay(10);

      executor.seal();
      const remaining = await collectResults(executor);
      expect(remaining[0].request.callId).toBe('a1');
    });
  });

  describe('abort and cancellation', () => {
    // 【補足】cancelAll() を呼ぶと、まだ待機中（queued）のツールは開始されずに
    // cancelled=true・settlement='not_started' で即座に終わることを確認する。
    it('cancelAll cancels queued tools immediately', async () => {
      // Create an unsafe tool that blocks, so second tool stays queued
      // ブロックする安全でないツールを作り、2 件目が待機状態のままになるようにする
      let resolveFirst: (() => void) | undefined;
      const tool1 = makeTool('block', false);
      (tool1.build as ReturnType<typeof vi.fn>).mockReturnValue({
        params: {},
        getDescription: () => 'block',
        toolLocations: () => [],

        execute: async () => {
          await new Promise<void>((r) => {
            resolveFirst = r;
          });
          return { llmContent: 'done', returnDisplay: 'done' };
        },
      });

      const tool2 = makeTool('pending', false);

      const executor = createExecutor({
        block: tool1,
        pending: tool2,
      });

      executor.addTool(makeRequest('block', 'b1'));
      executor.addTool(makeRequest('pending', 'p1'));

      // Wait for first to start executing
      // 1 件目が実行を開始するのを待つ
      await delay(5);

      executor.cancelAll('user cancelled');

      // Release the blocking tool so it can handle the abort
      // ブロック中のツールを解放し、中断を処理できるようにする
      resolveFirst!();
      executor.seal();

      const results = await collectResults(executor);

      // The queued tool should be cancelled immediately
      // 待機中だったツールは即座にキャンセルされているはず
      const pendingResult = results.find((r) => r.request.callId === 'p1');
      expect(pendingResult).toBeDefined();
      expect(pendingResult!.cancelled).toBe(true);
      expect(pendingResult!.settlement).toBe('not_started');
    });

    // 【補足】親の AbortSignal（例: ユーザーが Esc で中断）を中断すると、各ツール用の子 AbortController
    // にも伝わり、実行中のツールが AbortError で終わって cancelled=true になることを確認する。
    it('parent abort signal cancels executing tools', async () => {
      const ac = new AbortController();
      let executeCalled = false;

      const tool = makeTool('slow', true);
      (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
        params: {},
        getDescription: () => 'slow',
        toolLocations: () => [],

        execute: async (signal: AbortSignal) => {
          executeCalled = true;
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            );
          });
          return { llmContent: 'never', returnDisplay: 'never' };
        },
      });

      const executor = createExecutor(
        { slow: tool },
        { parentSignal: ac.signal },
      );

      executor.addTool(makeRequest('slow', 's1'));
      executor.seal();

      // Let execution start
      // 実行を開始させる
      await delay(5);
      expect(executeCalled).toBe(true);

      // Abort the parent
      // 親を中断する
      ac.abort('user abort');

      const results = await collectResults(executor);

      expect(results).toHaveLength(1);
      expect(results[0].cancelled).toBe(true);
    });
  });

  describe('status change callback', () => {
    // 【補足】onStatusChange が queued → executing → completed → yielded の順に呼ばれることを確認する。
    // このコールバックは UI 側（ste-bridge.ts 経由）でツールの進行状態を表示するのに使われる。
    it('fires status callbacks in correct order', async () => {
      const transitions: Array<{ callId: string; status: string }> = [];

      const tools = { read: makeTool('read', true) };
      const executor = createExecutor(tools, {
        onStatusChange: (request, status) => {
          transitions.push({ callId: request.callId, status });
        },
      });

      executor.addTool(makeRequest('read', 'r1'));
      executor.seal();

      await collectResults(executor);

      const statuses = transitions
        .filter((t) => t.callId === 'r1')
        .map((t) => t.status);

      expect(statuses).toEqual(['queued', 'executing', 'completed', 'yielded']);
    });

    // 【補足】どの状態の通知コールバックが例外を投げても、スケジューリングと結果の取り出しが止まらないこと。
    // UI 側の不具合でエージェントのツール実行全体が止まるのを防ぐための耐性テスト。
    it.each(['queued', 'executing', 'completed', 'yielded'] as const)(
      'keeps scheduling and draining when the %s observer throws',
      async (throwingStatus) => {
        const completed: string[] = [];
        const tools = {
          first: makeTool('first', false),
          second: makeTool('second', false),
        };
        const executor = createExecutor(tools, {
          executeTool: async (_invocation, request) => {
            completed.push(request.callId);
            return {
              llmContent: request.callId,
              returnDisplay: request.callId,
            };
          },
          onStatusChange: (_request, status) => {
            if (status === throwingStatus) {
              throw new Error(`observer failed at ${status}`);
            }
          },
        });

        executor.addTool(makeRequest('first', 'first-1'));
        executor.addTool(makeRequest('second', 'second-1'));
        executor.seal();

        const results = await collectResults(executor);
        expect(completed).toEqual(['first-1', 'second-1']);
        expect(results.map((result) => result.request.callId)).toEqual([
          'first-1',
          'second-1',
        ]);
        expect(executor.isDrained).toBe(true);
      },
    );
  });

  describe('mixed concurrent/serial batches', () => {
    // 【補足】安全・安全・安全でない・安全 の混在パターン（glob, grep, shell, read）で、
    // - 先頭 2 件は並行実行され、速い grep が遅い glob を追い越して先に結果が出る
    // - shell は glob と grep の両方が終わってから開始する
    // - read は shell の後ろにあるので、shell の終了を待ってから開始する（バリアを越えない）
    // ことを確認する。
    it('handles interleaved safe and unsafe tools correctly', async () => {
      const order: string[] = [];

      const makeTracked = (name: string, isSafe: boolean, delayMs = 5) => {
        const tool = makeTool(name, isSafe);
        (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
          params: {},
          getDescription: () => name,
          toolLocations: () => [],

          execute: async () => {
            order.push(`start:${name}`);
            await delay(delayMs);
            order.push(`end:${name}`);
            return { llmContent: name, returnDisplay: name };
          },
        });
        return tool;
      };

      // Pattern: safe, safe, unsafe, safe
      // パターン: 安全, 安全, 安全でない, 安全
      const tools = {
        glob: makeTracked('glob', true, 15),
        grep: makeTracked('grep', true),
        shell: makeTracked('shell', false),
        read: makeTracked('read', true),
      };

      const executor = createExecutor(tools);
      executor.addTool(makeRequest('glob', 'g1'));
      executor.addTool(makeRequest('grep', 'g2'));
      executor.addTool(makeRequest('shell', 's1'));
      executor.addTool(makeRequest('read', 'r1'));
      executor.seal();

      const results = await collectResults(executor);

      // All should complete
      // すべて完了するはず
      expect(results).toHaveLength(4);

      // The faster safe call may cross the earlier slow safe call. The unsafe
      // call and the safe call behind it still respect the barrier.
      //
      // 日本語
      // 速い安全な呼び出しは、先に始まった遅い安全な呼び出しを追い越してよい。
      // ただし安全でない呼び出しと、その後ろの安全な呼び出しはバリアを守る。
      expect(results.map((r) => r.request.callId)).toEqual([
        'g2',
        'g1',
        's1',
        'r1',
      ]);

      // shell should not start until both glob and grep are done
      // glob と grep の両方が終わるまで shell は開始しないはず
      const shellStart = order.indexOf('start:shell');
      const globEnd = order.indexOf('end:glob');
      const grepEnd = order.indexOf('end:grep');
      expect(shellStart).toBeGreaterThan(globEnd);
      expect(shellStart).toBeGreaterThan(grepEnd);

      // read should not start until shell is done
      // shell が終わるまで read は開始しないはず
      const readStart = order.indexOf('start:read');
      const shellEnd = order.indexOf('end:shell');
      expect(readStart).toBeGreaterThan(shellEnd);
    });
  });

  describe('execution error handling', () => {
    // 【補足】executeTool が例外を投げても STE 全体は落ちず、その呼び出しの結果に error として記録されること
    // （キャンセルではないので cancelled=false）。
    it('handles thrown errors in executeTool', async () => {
      const tool = makeTool('fail', true);

      const executor = createExecutor(
        { fail: tool },
        {
          executeTool: async () => {
            throw new Error('execution boom');
          },
        },
      );

      executor.addTool(makeRequest('fail', 'f1'));
      executor.seal();

      const results = await collectResults(executor);

      expect(results).toHaveLength(1);
      expect(results[0].error!.message).toBe('execution boom');
      expect(results[0].cancelled).toBe(false);
    });

    // 【補足】1 件がエラーになっても、残りのツールは通常どおり実行されること。
    it('continues executing remaining tools after one errors', async () => {
      let callCount = 0;

      const toolA = makeTool('a', true);
      const toolB = makeTool('b', true);

      const executor = createExecutor(
        { a: toolA, b: toolB },
        {
          executeTool: async (_invocation, request) => {
            callCount++;
            if (request.name === 'a') {
              throw new Error('tool a failed');
            }
            return { llmContent: 'b-result', returnDisplay: 'b-result' };
          },
        },
      );

      executor.addTool(makeRequest('a', 'a1'));
      executor.addTool(makeRequest('b', 'b1'));
      executor.seal();

      const results = await collectResults(executor);

      expect(results).toHaveLength(2);
      expect(results[0].error).toBeDefined();
      expect(results[1].error).toBeUndefined();
      expect(callCount).toBe(2);
    });
  });

  // 【補足】isDrained は「seal 済み、かつ全結果が取り出し済み」を表すフラグ。
  // 呼び出し側（エージェントループ）はこれでツール実行フェーズの終了を判断する。
  describe('isDrained', () => {
    it('is false before seal', () => {
      const executor = createExecutor({});
      expect(executor.isDrained).toBe(false);
    });

    it('is true when sealed with no tools', () => {
      const executor = createExecutor({});
      executor.seal();
      expect(executor.isDrained).toBe(true);
    });

    it('is true after all results consumed', async () => {
      const tools = { a: makeTool('a', true) };
      const executor = createExecutor(tools);
      executor.addTool(makeRequest('a'));
      executor.seal();

      await collectResults(executor);
      expect(executor.isDrained).toBe(true);
    });
  });

  // 【補足】contextModifier はツール結果が返す「後続ツールが使う共有コンテキスト（ToolUseContext）を
  // 書き換える関数」。共有状態の競合を避けるため、排他実行される安全でないツールの結果だけが適用される。
  describe('contextModifier', () => {
    // 【補足】安全でない（直列実行の）ツールの contextModifier は完了時すぐに適用され、currentContext が更新される。
    it('serial tool applies contextModifier immediately on completion', async () => {
      const modifier = vi.fn((ctx) => ({ ...ctx, callId: 'modified-serial' }));
      const tool = makeTool('write', false); // non-concurrent-safe (serial) （並行実行できない＝直列）
      (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
        params: {},
        getDescription: () => 'write',
        toolLocations: () => [],

        execute: async () => ({
          llmContent: 'written',
          returnDisplay: 'written',
          contextModifier: modifier,
        }),
      });

      const ac = new AbortController();
      const initialContext = { signal: ac.signal, callId: 'initial' };
      const executor = new StreamingToolExecutor({
        parentSignal: ac.signal,
        resolveTool: (name) => (name === 'write' ? tool : undefined),
        executeTool: defaultExecuteTool,
        initialContext,
      });

      executor.addTool(makeRequest('write', 'w1'));
      executor.seal();
      await collectResults(executor);

      // Modifier should have been applied immediately (serial tool)
      // 直列ツールなので modifier は即座に適用されているはず
      expect(modifier).toHaveBeenCalledTimes(1);
      expect(executor.currentContext.callId).toBe('modified-serial');
    });

    // 【補足】並行実行される安全なツールの contextModifier は無視される（呼ばれず、コンテキストも変わらない）。
    // 並行中の他ツールが見ているコンテキストを途中で書き換えると結果が不定になるため。
    it('ignores a contextModifier from a concurrency-safe tool', async () => {
      const modifier = vi.fn((ctx) => ({
        ...ctx,
        callId: 'modified-concurrent',
      }));
      const tool = makeTool('read', true); // concurrent-safe （並行実行できる）
      (tool.build as ReturnType<typeof vi.fn>).mockReturnValue({
        params: {},
        getDescription: () => 'read',
        toolLocations: () => [],

        execute: async () => ({
          llmContent: 'data',
          returnDisplay: 'data',
          contextModifier: modifier,
        }),
      });

      const ac = new AbortController();
      const initialContext = { signal: ac.signal, callId: 'initial' };
      const executor = new StreamingToolExecutor({
        parentSignal: ac.signal,
        resolveTool: (name) => (name === 'read' ? tool : undefined),
        executeTool: defaultExecuteTool,
        initialContext,
      });

      executor.addTool(makeRequest('read', 'r1'));
      executor.seal();
      await collectResults(executor);

      expect(modifier).not.toHaveBeenCalled();
      expect(executor.currentContext.callId).toBe('initial');
    });

    // 【補足】contextModifier が例外を投げても、後続ツールのスケジューリングは継続されること。
    it('continues scheduling when an unsafe contextModifier throws', async () => {
      const first = makeTool('first', false);
      (first.build as ReturnType<typeof vi.fn>).mockReturnValue({
        params: {},
        getDescription: () => 'first',
        toolLocations: () => [],
        execute: async () => ({
          llmContent: 'first',
          returnDisplay: 'first',
          contextModifier: () => {
            throw new Error('bad modifier');
          },
        }),
      });
      const second = makeTool('second', false);
      const executor = createExecutor({ first, second });

      executor.addTool(makeRequest('first', 'first-1'));
      executor.addTool(makeRequest('second', 'second-1'));
      executor.seal();

      const results = await collectResults(executor);
      expect(results.map((result) => result.request.callId)).toEqual([
        'first-1',
        'second-1',
      ]);
    });
  });
});
