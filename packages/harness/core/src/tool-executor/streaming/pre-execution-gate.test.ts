/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pre-execution-gate.ts の単体テスト。
// pre-execution-gate.ts は、ストリーミングツール実行器（STE: streaming-tool-executor.ts）とツール実行器の橋渡しで、
//   - createToolPreExecutionGate: ツール実行「前」の関門。PreToolUse フック → 権限ポリシー（allow/ask/deny ルール）→
//     ユーザー承認（askHandler）を順に評価し、'proceed' / 'denied' / 'cancelled' などの結果を返す
//   - createToolExecuteCallback: 関門を通過した呼び出しを実際に ToolExecutor へ渡して実行する
// を提供する。ここでは特に「組織が管理する権限ルール（managed rules）」が承認の前後で変わった場合に、
// 関門と実行の間で判断がずれて本来拒否すべきツールが実行されてしまわないかを検証している。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createToolExecuteCallback,
  createToolPreExecutionGate,
  type ToolGateOptions,
} from './pre-execution-gate.js';
import { evaluatePreToolUseHook } from '../../hooks/preToolUseEvaluation.js';
import { createPermissionManager } from '../../test-utils/config.js';
import type { ConfigService } from '../../config-service/config-service.js';
import type { PermissionPolicySnapshot } from '../../permissions/manager/policy.js';
import type { AskHandler } from '../../permissions/manager/decision/index.js';
import type { ToolPermissionReason } from '../../tools/tool-checkers/checker-reasons.js';
import { createAskFactsStore } from '../../permissions/ask-handler/ask-facts.js';
import { runToolUseLifecycle } from '../../tools/tool-execution-lifecycle.js';
import type {
  AnyToolInvocation,
  AnyDeclarativeTool,
} from '../../tools/tools.js';
import type { ToolCallRequestInfo } from '../types.js';

// 【補足】PreToolUse フック（ユーザー定義のツール実行前フック）の評価をモック化し、各テストでフックの判定を自由に設定できるようにする。
vi.mock('../../hooks/preToolUseEvaluation.js');

// 【補足】テスト用のツール呼び出し要求を作る。Partial<T> は「T の全プロパティを省略可能にした型」で、上書きしたい項目だけ渡せる。
function makeRequest(
  overrides: Partial<ToolCallRequestInfo> = {},
): ToolCallRequestInfo {
  return {
    callId: 'call-1',
    name: 'test-tool',
    args: {},
    prompt_id: 'prompt-1',
    toolCallScopeId: 'root',
    ...overrides,
  };
}

// 【補足】最小限のツール定義フェイク。build() は引数から invocation（実行オブジェクト）を作るメソッドで、
// 承認時に引数が変更されたときの再構築（rebuild）を検証するためにモック関数にしている。
// isConcurrencySafe=true は「他のツールと並列実行してよい」ことを表す。
function makeTool(name: string): AnyDeclarativeTool {
  return {
    name,
    build: vi.fn().mockReturnValue({}),
    isConcurrencySafe: () => true,
  } as unknown as AnyDeclarativeTool;
}

// 【補足】関門（gate）に渡すオプションの既定値を作る。ToolExecutor・状態管理（state）・設定（config）はすべてフェイクで、
// toolExecutor.execute が呼ばれたかどうかで「実際にツールが実行されたか」を判定する。
// 既定の権限モードは 'yolo'（確認なしで実行）だが、各テストで context.permission を差し替えて挙動を変える。
// `ToolGateOptions['toolExecutor']` はインデックスアクセス型で、型のプロパティの型を取り出す TypeScript の構文。
function makeGateOptions(overrides: Partial<ToolGateOptions>): ToolGateOptions {
  return {
    resolveTool: vi.fn(),
    toolExecutor: {
      execute: vi.fn().mockResolvedValue({
        result: { llmContent: 'ok', returnDisplay: 'Success' },
      }),
    } as unknown as ToolGateOptions['toolExecutor'],
    state: {
      updateStatus: vi.fn(),
      updateArgs: vi.fn(),
      finalizeCall: vi.fn(),
    } as unknown as ToolGateOptions['state'],
    config: {
      getPermissionMode: () => 'yolo',
      getSessionId: () => 'session-1',
      getHookSystem: () => undefined,
      permissionAskChannel: { askFacts: createAskFactsStore() },
    } as unknown as ToolGateOptions['config'],
    context: {} as ToolGateOptions['context'],
    toolCallScopeId: 'root',
    ...overrides,
  };
}

// 【補足】「関門（gate）で承認された後、実行（execute）までの間」の権限判断の引き継ぎを検証するテスト群。
describe('managed approval handoff from gate to execution', () => {
  // 【補足】PreToolUse フックが Bash を allow しても、ワークスペース外（/elsewhere）へのリダイレクト書き込みは
  // 安全チェックとして引き続きユーザー確認が必要であることを確認する。askHandler が拒否するので結果は denied になり、
  // ツールは実行されない。フックの allow が危険な操作の確認を素通りさせないための重要な検証。
  // 【補足】シェルコマンドの解析（リダイレクト先の検出）に tree-sitter 系パーサーを使うため、事前に初期化している【推測】。
  it('still prompts for an outside-workspace redirect after a hook allows Bash', async () => {
    const { initializeShellParsers } = await import(
      '../../utils/shell-utils.js'
    );
    await initializeShellParsers();
    const askHandler = vi.fn<AskHandler<ToolPermissionReason>>(async () => ({
      kind: 'rejected',
    }));
    const permission = createPermissionManager({
      cwd: '/repo',
      permissionMode: 'default',
      askHandler,
      checkerDeps: {
        skill: {
          isAllowedForMainSession: () => true,
          isDisabled: () => false,
          hasOnlySafeProperties: () => true,
        },
        mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
      },
    });
    const options = makeGateOptions({
      context: { permission } as ToolGateOptions['context'],
    });
    const request = makeRequest({
      name: 'Bash',
      args: { command: 'echo hi > /elsewhere/out.txt' },
    });
    vi.mocked(evaluatePreToolUseHook).mockResolvedValue({
      status: 'continue',
      hookDecision: 'allow',
    });
    const result = await createToolPreExecutionGate(options)(
      { params: request.args } as AnyToolInvocation,
      request,
      makeTool('Bash'),
      new AbortController().signal,
    );
    expect(askHandler).toHaveBeenCalledOnce();
    expect(result.status).toBe('denied');
    expect(options.toolExecutor.execute).not.toHaveBeenCalled();
  });

  // 【補足】以降のテストでは既定で PreToolUse フックは何も判定しない（continue）ようにする。
  beforeEach(() => {
    vi.mocked(evaluatePreToolUseHook).mockResolvedValue({
      status: 'continue',
    } as Awaited<ReturnType<typeof evaluatePreToolUseHook>>);
  });
  // 【補足】権限ルール付きのテスト環境を作るヘルパー。
  //   - initial: 組織管理ポリシーの初期ルール（deny/ask のリスト。例: 'Agent(Explore)' は Explore サブエージェントの起動）
  //   - handler: ユーザー承認を求められたときの応答（askHandler）
  // ConfigService のフェイクは getValue() で常に現在の rules を返すため、update() でルールを差し替えると、
  // 次に権限を評価した時点から新しいルールが効く（＝管理者がポリシーを途中で変更した状況を再現できる）。
  // 戻り値の gate() / execute() で、関門と実行を個別に呼び出せる。
  function setup(
    initial: PermissionPolicySnapshot['rules'],
    handler?: AskHandler<ToolPermissionReason>,
    permissionContext?: ToolGateOptions['context']['permissionContext'],
  ) {
    let rules = initial;
    const source: ConfigService = {
      start: async () => {},
      stop: async () => {},
      getValue: <T>() => ({ disabledModes: [], rules }) as T,
      onValueChange: () => () => {},
      onError: () => () => {},
    };
    const permission = createPermissionManager({
      cwd: '/repo',
      permissionMode: 'yolo',
      organizationPolicy: source,
      askHandler: handler,
      checkerDeps: {
        skill: {
          isAllowedForMainSession: () => true,
          isDisabled: () => false,
          hasOnlySafeProperties: () => true,
        },
        mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
      },
    });
    const options = makeGateOptions({
      context: {
        permission,
        permissionContext,
      } as ToolGateOptions['context'],
    });
    const request = makeRequest({
      name: 'Agent',
      args: { subagent_type: 'explore' },
    });
    const invocation = { params: request.args } as AnyToolInvocation;
    const tool = makeTool('Agent');
    const signal = new AbortController().signal;
    const gate = createToolPreExecutionGate(options);
    const execute = createToolExecuteCallback(options);
    return {
      permission,
      request,
      options,
      invocation,
      tool,
      signal,
      gate: () => gate(invocation, request, tool, signal),
      execute: () => execute(invocation, request, tool, signal),
      update(next: PermissionPolicySnapshot['rules']) {
        rules = next;
      },
    };
  }

  // 【補足】ユーザー承認の待ち中に管理者が deny ルールを追加した場合、承認されても実行されないことを確認する。
  // handler の中で s.update() を呼ぶことで「承認ダイアログ表示中にポリシーが変わった」状況を作る。
  // runToolUseLifecycle は関門 → 実行の一連の流れを動かす本番の関数で、結果は pre-gate 段階での denied になるべき。
  it('blocks execution when managed deny arrives during approval', async () => {
    const handler = vi.fn<AskHandler<ToolPermissionReason>>(async () => {
      s.update({ deny: ['Agent(Explore)'], ask: [] });
      return { kind: 'approved' };
    });
    const s = setup({ deny: [], ask: ['Agent(Explore)'] }, handler);
    const result = await runToolUseLifecycle({
      invocation: s.invocation,
      request: s.request,
      tool: s.tool,
      signal: s.signal,
      preExecutionGate: createToolPreExecutionGate(s.options),
      execute: (invocation, signal) =>
        createToolExecuteCallback(s.options)(
          invocation,
          s.request,
          s.tool,
          signal,
        ),
    });
    expect(result.stage).toBe('pre-gate');
    expect(result.preExecutionStatus).toBe('denied');
    expect(handler).toHaveBeenCalledOnce();
    expect(s.options.toolExecutor.execute).not.toHaveBeenCalled();
  });

  // 【補足】ユーザーが承認時に引数を書き換えた場合（input を返す）、書き換え後の引数でもう一度ポリシーを確認してから
  // invocation を再構築・実行することを確認する。denied=true では書き換え後の 'build' が deny ルールに該当するため
  // 実行も再構築もされず、denied=false では新しい引数で build() され実行される。
  // 「確認済みの引数」と「実際に実行される引数」が食い違うと、承認を悪用して禁止操作が実行できてしまうため。
  it.each([false, true])(
    'checks approved args before rebuilding and executing (denied=%s)',
    async (denied) => {
      const input = { subagent_type: 'build' };
      const handler = vi.fn<AskHandler<ToolPermissionReason>>(async () => ({
        kind: 'approved',
        input,
      }));
      const s = setup(
        { deny: denied ? ['Agent(Build)'] : [], ask: ['Agent(Explore)'] },
        handler,
      );
      vi.mocked(s.tool.build).mockReturnValue({
        params: input,
      } as AnyToolInvocation);
      const result = await runToolUseLifecycle({
        invocation: s.invocation,
        request: s.request,
        tool: s.tool,
        signal: s.signal,
        preExecutionGate: createToolPreExecutionGate(s.options),
        execute: (invocation, signal) =>
          createToolExecuteCallback(s.options)(
            invocation,
            s.request,
            s.tool,
            signal,
          ),
      });
      expect(handler).toHaveBeenCalledOnce();
      expect(s.options.toolExecutor.execute).toHaveBeenCalledTimes(
        denied ? 0 : 1,
      );
      if (denied) {
        expect(result.preExecutionStatus).toBe('denied');
        expect(s.tool.build).not.toHaveBeenCalled();
      } else {
        expect(s.request.args).toEqual(input);
        expect(s.tool.build).toHaveBeenCalledWith(input, undefined);
        expect(
          vi.mocked(s.options.toolExecutor.execute).mock.calls[0][0].call,
        ).toMatchObject({ invocation: { params: input } });
      }
    },
  );

  // 【補足】ポリシーが変わっていなければ、関門で一度承認されたものを実行時にもう一度ユーザーに尋ねないことを確認する（二重確認の防止）。
  it('does not duplicate an unchanged managed approval', async () => {
    const handler = vi.fn<AskHandler<ToolPermissionReason>>(async () => ({
      kind: 'approved',
    }));
    const s = setup({ deny: [], ask: ['Agent(Explore)'] }, handler);
    expect((await s.gate()).status).toBe('proceed');
    expect((await s.execute()).error).toBeUndefined();
    expect(handler).toHaveBeenCalledOnce();
  });

  // 【補足】同じ外部呼び出し ID（callId）を持つ並列呼び出しが、互いの承認状態を混同せず別々に扱われることを確認する。
  it('keeps parallel calls with the same external call id separate', async () => {
    const s = setup({ deny: ['Agent(Build)'], ask: [] });
    const second = { ...s.request, args: { subagent_type: 'explore' } };
    const invocation = { params: second.args } as AnyToolInvocation;
    expect((await s.gate()).status).toBe('proceed');
    expect(
      (
        await createToolPreExecutionGate(s.options)(
          invocation,
          second,
          s.tool,
          s.signal,
        )
      ).status,
    ).toBe('proceed');
    await s.execute();
    expect(
      (
        await createToolExecuteCallback(s.options)(
          invocation,
          second,
          s.tool,
          s.signal,
        )
      ).error,
    ).toBeUndefined();
    expect(s.options.toolExecutor.execute).toHaveBeenCalledTimes(2);
  });
  // 【補足】権限ルールが設定されていない通常の場合は、そのまま実行されることを確認する。
  it('preserves ordinary execution without command rules', async () => {
    const s = setup(undefined);
    await s.gate();
    expect((await s.execute()).error).toBeUndefined();
    expect(s.options.toolExecutor.execute).toHaveBeenCalledOnce();
  });

  // 【補足】関門通過後に管理ルールが撤廃された場合でも、実行は妨げられないことを確認する。
  it('allows execution after managed command rules are cleared', async () => {
    const s = setup({ deny: ['Agent(Build)'], ask: [] });
    await s.gate();
    s.update({ deny: [], ask: [] });
    expect((await s.execute()).error).toBeUndefined();
    expect(s.options.toolExecutor.execute).toHaveBeenCalledOnce();
  });
});
