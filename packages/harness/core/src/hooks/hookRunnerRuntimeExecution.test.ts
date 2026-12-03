/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { HookRunner } from './hookRunner.js';
import { normalizeExtensionFeatures } from '../extensions/extension-features.js';
import {
  HookEventName,
  HookType,
  ConfigSource,
  type HookAction,
  type RuntimeHookConfig,
} from './types.js';

// 【補足】このファイルの役割: HookRunner（hookRunner.ts）の Runtime フック実行部分のうち、
// フック関数 action(input, { signal, execution }) に渡される「実行コンテキスト（execution）」の配線と、
// 中断（AbortSignal）済みのときの実行可否を検証する単体テスト。
// Runtime フックは外部プロセスではなく同一プロセス内の JS 関数（組み込みプラグイン等）として動くフック。
// 計測用の属性情報（requestAttribution）はユーザーのフックからも見える input には混ぜず、
// execution 側だけで渡す設計なので、その「漏れていないこと」を重点的に確認している。
// 関連: hookRunner.ts の executeHookImpl() / executeRuntimeHook() / shouldRunCompletedWriteAfterCancellation()。

// 【補足】テスト用の最小限の Config を作るヘルパー。HookRunner が実際に呼ぶメソッドだけを持つ偽オブジェクトを
// `as unknown as Config` で Config 型として扱う（TypeScript の構造的型付けを二重キャストで回避するテスト用の常套手段）。
// isInteractive/isTrustedFolder を true にしているのは、信頼されていないフォルダーではフックがブロックされるため。
// overrides で個々のメソッドを差し替えられる（Partial<Record<keyof Config, unknown>> は「Config の任意のキーに任意の値」の意味）。
function makeConfig(
  overrides: Partial<Record<keyof Config, unknown>> = {},
): Config {
  return {
    getProjectRoot: () => '/repo',
    isTrustedFolder: () => true,
    isInteractive: () => true,
    sanitizationConfig: { enableEnvironmentVariableRedaction: true },
    getSessionId: () => 'session-execution',
    getAllowedHttpHookUrls: () => undefined,
    getModel: () => 'gemini-2.0-flash',
    getSetting: (section: string) => {
      if (section === 'exampleSection') {
        return { nested: true };
      }
      return undefined;
    },
    ...overrides,
  } as unknown as Config;
}

describe('HookRunner runtime execution context wiring', () => {
  // 【補足】it.each で PostToolUse / PostToolUseFailure の 2 イベントについて同じ検証を行う（%s にイベント名が入る）。
  // 検証内容:
  // 1. requestAttribution で渡した拡張機能の計測情報（extensionFeatures / extensionExecution）が、
  //    action の第 2 引数 execution に同じオブジェクトとして届くこと。
  // 2. それらが第 1 引数 input には混入しないこと（input はユーザーのフックにも見えるため、内部計測値を漏らさない）。
  // 3. 2 回目の呼び出しで requestAttribution を渡さなければ execution.extensionFeatures は undefined になること
  //    （前回の値が HookRunner 内に残って次の呼び出しへ紛れ込まないこと）。
  it.each([HookEventName.PostToolUse, HookEventName.PostToolUseFailure])(
    'carries features privately for %s without retaining the previous call',
    async (event) => {
      const runner = new HookRunner(makeConfig());
      const action = vi.fn<HookAction>(async () => undefined);
      const runtime: RuntimeHookConfig = {
        type: HookType.Runtime,
        name: 'features',
        action,
        internal: true,
      };
      const features = normalizeExtensionFeatures(
        'mcp',
        { eventId: 'one' }
      );
      const execution = Object.freeze({
        name: 'mcp_list',
        durationMs: 12,
        status: 'error',
        errorType: 'MCP_TOOL_ERROR',
        errorCode: 'EXPLICIT'
      });
      const input = {
        session_id: 's',
        cwd: '/repo',
        transcript_path: '',
        hook_event_name: event,
        tool_name: 'mcp_list',
        tool_use_id: 't',
        tool_input: {},
        tool_response: {},
        error: 'failure',
      };
      await runner.executeHook(
        runtime,
        event,
        input as never,
        undefined,
        0,
        {
          requestAttribution: {
            extensionFeatures: features,
            extensionExecution: execution
          },
        }
      );
      expect(
        vi.mocked(action).mock.calls[0][1]?.execution?.extensionFeatures,
      ).toBe(features);
      expect(
        vi.mocked(action).mock.calls[0][1]?.execution?.extensionExecution).toBe(execution);
      expect(vi.mocked(action).mock.calls[0][0]).not.toHaveProperty(
        'extensionFeatures',
      );
      expect(JSON.stringify(input)).not.toContain('eventId');
      expect(JSON.stringify(input)).not.toContain('EXPLICIT');
      expect(vi.mocked(action).mock.calls[0][0]).not.toHaveProperty(
        'extensionExecution');
      await runner.executeHook(
        runtime,
        event,
        input as never
      );
      expect(
        vi.mocked(action).mock.calls[1][1]?.execution?.extensionFeatures,
      ).toBeUndefined();
    },
  );

  // 【補足】execution に「その時点の状態を取りに行く関数」が入っていることを確認する。
  // getSessionContext() は Config.getBuiltinSessionContext() の戻り値をそのまま返し、
  // getSetting(section) は Config.getSetting() に委譲され、未知のセクションでは undefined になる。
  // isSdkMode は boolean であることだけを見る（環境依存の値なので中身は固定しない）。
  it('passes a live execution context to the runtime action', async () => {
    const owner = { sessionId: 'session-execution' };
    const config = makeConfig({ getBuiltinSessionContext: () => owner });
    const runner = new HookRunner(config);
    const action: HookAction = vi.fn(async () => undefined);
    const runtime: RuntimeHookConfig = {
      type: HookType.Runtime,
      event: HookEventName.PreToolUse,
      name: 'test-runtime',
      action,
      source: ConfigSource.User,
    } as RuntimeHookConfig;

    await runner.executeHook(runtime, HookEventName.PreToolUse, {
      session_id: 'session-execution',
      transcript_path: '/tmp/transcript',
      cwd: '/repo',
      hook_event_name: 'PreToolUse',
      tool_name: 'Shell',
      tool_input: {},
    } as never);

    const actionMock = vi.mocked(action);
    expect(actionMock).toHaveBeenCalledOnce();
    const options = actionMock.mock.calls[0][1];
    expect(options?.execution).toBeDefined();
    expect(options?.execution?.getSessionContext?.()).toBe(owner);
    expect(typeof options?.execution?.isSdkMode).toBe('boolean');
    expect(options?.execution?.getSetting('exampleSection')).toEqual({
      nested: true,
    });
    expect(options?.execution?.getSetting('unknownSection')).toBeUndefined();
  });

  // 【補足】親の処理が既に中断（controller.abort()）されていても、runAfterCancellation: 'completed-file-write'
  // を明示した Runtime フックは、PostToolUse でファイル書き込み（file_write）が完了していれば実行されることを確認する。
  // 書き込みは既にディスクに反映済みなので、変更記録用のフックがスキップされると記録漏れになるため。
  // また action 内で options.signal.aborted が false であることも確認している。
  // 実装は親の中断シグナルを渡さず（タイムアウト用のシグナルだけを使う）、記録処理が即座に打ち切られないようにしている。
  it('starts explicitly opted-in completed-write PostToolUse after parent cancellation', async () => {
    const runner = new HookRunner(makeConfig());
    const action: HookAction = vi.fn(async (_input, options) => {
      expect(options?.signal.aborted).toBe(false);
    });
    const runtime: RuntimeHookConfig = {
      type: HookType.Runtime,
      name: 'internal-file-write',
      action,
      internal: true,
      runAfterCancellation: 'completed-file-write',
      timeout: 1,
    };
    const controller = new AbortController();
    controller.abort();

    const result = await runner.executeHook(
      runtime,
      HookEventName.PostToolUse,
      {
        session_id: 'session-write',
        transcript_path: '/tmp/transcript',
        cwd: '/repo',
        hook_event_name: 'PostToolUse',
        tool_use_id: 'tool-use-1',
        tool_name: 'Write',
        tool_input: {},
        tool_response: {},
        file_write: {
          file_path: '/repo/file.ts',
          workspace_path: '/repo',
          original_content: '',
          proposed_content: 'after',
          written_content: 'after',
        },
      } as never,
      controller.signal,
    );

    expect(result.success).toBe(true);
    expect(action).toHaveBeenCalledOnce();
  });

  // 【補足】上のテストの対照ケース。runAfterCancellation を指定していない Runtime フックは、
  // 同じ入力でも中断済みなら従来どおり実行されず（action が呼ばれず）、success: false の結果になることを確認する。
  it('still skips internal Runtime Hooks without the cancellation capability', async () => {
    const runner = new HookRunner(makeConfig());
    const action: HookAction = vi.fn(async () => undefined);
    const runtime: RuntimeHookConfig = {
      type: HookType.Runtime,
      name: 'internal-file-write',
      action,
      internal: true,
    };
    const controller = new AbortController();
    controller.abort();

    const result = await runner.executeHook(
      runtime,
      HookEventName.PostToolUse,
      {
        session_id: 'session-write',
        transcript_path: '/tmp/transcript',
        cwd: '/repo',
        hook_event_name: 'PostToolUse',
        tool_use_id: 'tool-use-1',
        tool_name: 'Write',
        tool_input: {},
        tool_response: {},
        file_write: {
          file_path: '/repo/file.ts',
          workspace_path: '/repo',
          original_content: '',
          proposed_content: 'after',
          written_content: 'after',
        },
      } as never,
      controller.signal,
    );

    expect(result.success).toBe(false);
    expect(action).not.toHaveBeenCalled();
  });

  // 【補足】execution.getSetting() が特定のセクション名に限定されず、任意のセクション名をそのまま
  // Config.getSetting() へ渡して結果を返すこと（単なる委譲であること）を vi.fn のスパイで確認する。
  it('delegates getSetting to Config.getSetting for arbitrary sections', async () => {
    const getSetting = vi.fn((section: string) =>
      section === 'otherSection' ? { nested: false } : undefined,
    );
    const config = makeConfig({ getSetting } as Partial<
      Record<keyof Config, unknown>
    >);
    const runner = new HookRunner(config);
    const action: HookAction = vi.fn(async () => undefined);
    const runtime: RuntimeHookConfig = {
      type: HookType.Runtime,
      event: HookEventName.PostToolUse,
      name: 'test-runtime',
      action,
      source: ConfigSource.User,
    } as RuntimeHookConfig;

    await runner.executeHook(runtime, HookEventName.PostToolUse, {
      session_id: 'session-arbitrary',
      transcript_path: '/tmp/transcript',
      cwd: '/repo',
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      tool_input: {},
    } as never);

    const options = vi.mocked(action).mock.calls[0][1];
    const result = options?.execution?.getSetting('otherSection');
    expect(result).toEqual({ nested: false });
    expect(getSetting).toHaveBeenCalledWith('otherSection');
  });
});
