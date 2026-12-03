/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createEmptyLoadedSettings } from '../test-utils/config.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HookSystem } from './hookSystem.js';
import { DefaultHookCoordinator } from './coordinators.js';
import { Config } from '../config/config.js';
import {
  HookType,
  HookEventName,
  ConfigSource,
  SessionEndReason
} from './types.js';
import { backgroundContinuationRegistry } from '../tasks/background-continuation-registry.js';
import type { BusinessInfo } from '../qoder/business-info.js';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';

// 【補足】このファイルの役割: ランタイムフック（HookType.Runtime: シェルコマンドではなく、
// プロセス内の JavaScript 関数 action として登録されるフック）を HookSystem（hooks/hookSystem.ts）で
// 登録・発火したときの振る舞いを検証する。主な観点:
//   - registerHook() による登録と、再初期化（initialize）後も登録が残ること
//   - フック入力（第 1 引数）と実行コンテキスト（第 2 引数 execution）への情報の振り分け
//   - DefaultHookCoordinator（hooks/coordinators.ts）経由の UserPromptSubmit の二重発火防止
//   - 「全フック無効」設定でも internal フックは動くこと、フックの例外が外へ漏れないこと
//   - SessionEnd 時のバックグラウンド継続処理（background continuation）の後始末
// Config は実物を使い、フックの action だけを vi.fn() で記録する構成。

// Mock console methods
// console の各メソッドをモックにする（テスト出力をログで汚さないため）
vi.stubGlobal('console', {
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
});

// 【補足】ゴール機能が自動登録するフックを空にして、テストで登録したフックだけが数えられるようにする。
// vi.mock はファイル先頭に巻き上げ（hoist）られ、import より先にモジュールを差し替える。
vi.mock('../goal/registerGoalHooks.js', () => ({
  getGoalHooksConfiguration: vi.fn().mockReturnValue({}),
}));

describe('Runtime Hooks', () => {
  let hookSystem: HookSystem;
  let config: Config;

  // 【補足】各テストで一時ディレクトリを作業ディレクトリにした新しい Config と HookSystem を用意する。
  // vi.resetAllMocks() で前のテストのモック呼び出し履歴・戻り値設定を消す。
  beforeEach(() => {
    vi.resetAllMocks();
    const testDir = path.join(os.tmpdir(), 'test-runtime-hooks');
    fs.mkdirSync(testDir, { recursive: true });

    config = new Config({
      loadedSettings: createEmptyLoadedSettings(),
      model: 'gemini-3-flash-preview',
      targetDir: testDir,
      sessionId: 'test-session',
      debugMode: false,
      cwd: testDir,
    });
    hookSystem = new HookSystem(config);
  });

  // 【補足】SessionEnd 時に、このセッションの組み込みコンテキスト（owner）が登録した継続処理
  // （'retiring'）だけを解除し、別の所有者の継続処理（'newer'）は残すことを検証する。
  // メトリクス用プラグインが無い場合でも、さらに SessionEnd フックの発火自体が失敗した場合（fails=true）でも
  // 後始末が必ず行われることを it.each で 2 パターン確認する。後始末漏れがあると、終了したセッションの
  // 継続処理が残り続けてしまう。最後の discard は他テストへの影響を避けるための掃除。
  it.each([false, true])(
    'clears owned continuations on SessionEnd without a metrics plugin (dispatch fails: %s)',
    async (fails) => {
      await hookSystem.initialize();
      const owner = config.getBuiltinSessionContext();
      const sessionId = config.getSessionId();
      backgroundContinuationRegistry.register(sessionId, 'retiring', owner);
      const newer = backgroundContinuationRegistry.register(sessionId, 'newer', {});
      if (fails) {
        vi.spyOn(hookSystem.getEventHandler(), 'fireSessionEndEvent').mockRejectedValue(Error('hook failure'));
      }
      await hookSystem.fireSessionEndEvent(SessionEndReason.Other);
      expect(backgroundContinuationRegistry.isPending(sessionId, 'retiring')).toBe(false);
      expect(backgroundContinuationRegistry.isPending(sessionId, 'newer')).toBe(true);
      backgroundContinuationRegistry.discard([newer]);
    },
  );

  // 【補足】businessId・requestSetId・turnTiming（送信時刻や所要時間）といった計測用の帰属情報
  // （attribution）は、第 2 引数の execution にだけ載り、フック入力（第 1 引数）には含まれないことを確認する。
  // フック入力はユーザー定義のシェルフックにも JSON で渡るため、内部の計測情報を混ぜないための分離。
  it('carries explicit attribution and timing only in execution', async () => {
    await hookSystem.initialize();
    const action = vi.fn();
    hookSystem.registerHook({ type: HookType.Runtime, name: 'metrics', action }, HookEventName.UserPromptSubmit);
    const timing = { submittedAtMs: 1, observedAtMs: 5, durationMs: 4 };
    await hookSystem.fireUserPromptSubmitEvent('hello', undefined, undefined, 'request', {
      businessId: 'original', requestSetId: 'request', turnTiming: timing,
    });
    expect(action.mock.calls[0][1].execution).toMatchObject({
      businessId: 'original', requestSetId: 'request', turnTiming: timing,
    });
    expect(action.mock.calls[0][0]).not.toHaveProperty('businessId');
    expect(action.mock.calls[0][0]).not.toHaveProperty('business_id');
    expect(action.mock.calls[0][0]).not.toHaveProperty('turnTiming');
  });

  // 【補足】ランタイムフックを登録すると、getAllHooks() に種別 Runtime・出所 ConfigSource.Runtime として現れる。
  it('should register a runtime hook', async () => {
    await hookSystem.initialize();

    const action = vi.fn().mockResolvedValue(undefined);
    hookSystem.registerHook(
      {
        type: HookType.Runtime,
        name: 'test-hook',
        action,
      },
      HookEventName.PreToolUse,
      { matcher: 'TestTool' },
    );

    const hooks = hookSystem.getAllHooks();
    expect(hooks).toHaveLength(1);
    expect(hooks[0].config.type).toBe(HookType.Runtime);
    expect((hooks[0].config as { name: string }).name).toBe('test-hook');
    expect(hooks[0].source).toBe(ConfigSource.Runtime);
  });

  // 【補足】DefaultHookCoordinator.fireBefore() を同じ promptId で 2 回呼んでも UserPromptSubmit は
  // 1 回しか発火しない（二重発火防止）ことと、入口で渡した request_set_id が UserPromptSubmit と
  // QueryEnd の両方のフックに同じ値で届くことを検証する。これにより、1 回のユーザー入力に対応する
  // 開始・終了イベントをフック側（計測プラグイン等）で突き合わせられる。
  // また内部 ID の prompt_id はフック入力に出さず、画像 URL（image_urls）は有無どちらでもそのまま渡る。
  // %j はテスト名に引数を JSON 形式で埋め込むプレースホルダー。
  it.each([undefined, ['https://example.com/prompt.png']])(
    'passes the entry request-set ID through the coordinator to runtime hooks with images %j',
    async (imageUrls) => {
      await hookSystem.initialize();
      const onSubmit = vi.fn();
      const onEnd = vi.fn();
      hookSystem.registerHook(
        { type: HookType.Runtime, name: 'capture-submit', action: onSubmit },
        HookEventName.UserPromptSubmit,
      );
      hookSystem.registerHook(
        { type: HookType.Runtime, name: 'capture-end', action: onEnd },
        HookEventName.QueryEnd,
      );
      const coordinator = new DefaultHookCoordinator(hookSystem);

      await coordinator.fireBefore(
        'prompt-1',
        'hello',
        imageUrls,
        'request-set-1',
      );
      await coordinator.fireBefore(
        'prompt-1',
        'hello',
        imageUrls,
        'request-set-1',
      );
      await hookSystem.fireQueryEndEvent(
        'request-set-1',
        undefined,
        'test-model',
        'end_turn',
      );

      expect(onSubmit).toHaveBeenCalledOnce();
      const submitInput = onSubmit.mock.calls[0][0];
      expect(submitInput).toMatchObject({
        session_id: 'test-session',
        hook_event_name: HookEventName.UserPromptSubmit,
        prompt: 'hello',
        request_set_id: 'request-set-1',
      });
      expect(submitInput).not.toHaveProperty('prompt_id');
      expect(submitInput.image_urls).toEqual(imageUrls);
      expect(onEnd).toHaveBeenCalledOnce();
      expect(onEnd.mock.calls[0][0].request_set_id).toBe(
        submitInput.request_set_id,
      );
      coordinator.dispose();
    },
  );

  // 【補足】setAllHooksDisabled(true)（ユーザーがフックを全無効化）しても、internal: true の
  // フックだけは実行される。製品機能として必須の内部フックが設定で止まらないようにするため。
  it('keeps internal runtime hooks active when user hooks are disabled', async () => {
    await hookSystem.initialize();
    const ordinary = vi.fn().mockResolvedValue(undefined);
    const internal = vi.fn().mockResolvedValue(undefined);
    hookSystem.registerHook(
      { type: HookType.Runtime, name: 'ordinary', action: ordinary },
      HookEventName.PreToolUse,
      { matcher: 'TestTool' },
    );
    hookSystem.registerHook(
      {
        type: HookType.Runtime,
        name: 'internal',
        action: internal,
        internal: true,
      },
      HookEventName.PreToolUse,
      { matcher: 'TestTool' },
    );
    config.setAllHooksDisabled(true);

    await hookSystem
      .getEventHandler()
      .firePreToolUseEvent('TestTool', {}, 'tool-use-1');

    expect(ordinary).not.toHaveBeenCalled();
    expect(internal).toHaveBeenCalledOnce();
  });

  // 【補足】PreToolUse 発火時に、ツール名・ツール引数・イベント名を含む入力で action が呼ばれ、
  // action の戻り値（systemMessage）が集約結果 finalOutput に反映されることを確認する。
  it('should execute a runtime hook', async () => {
    await hookSystem.initialize();

    const action = vi.fn().mockImplementation(async () => ({
      decision: 'allow',
      systemMessage: 'Hook ran',
    }));

    hookSystem.registerHook(
      {
        type: HookType.Runtime,
        name: 'test-hook',
        action,
      },
      HookEventName.PreToolUse,
      { matcher: 'TestTool' },
    );

    const result = await hookSystem
      .getEventHandler()
      .firePreToolUseEvent('TestTool', { foo: 'bar' }, 'tool-use-1');

    expect(action).toHaveBeenCalled();
    expect(action.mock.calls[0][0]).toMatchObject({
      tool_name: 'TestTool',
      tool_input: { foo: 'bar' },
      hook_event_name: 'PreToolUse',
    });

    expect(result.finalOutput?.systemMessage).toBe('Hook ran');
  });

  // 【補足】action が例外を投げても、フック発火の呼び出し元には例外が伝わらない（エージェントを止めない）。
  it('should handle runtime hook errors', async () => {
    await hookSystem.initialize();

    const action = vi.fn().mockRejectedValue(new Error('Hook failed'));

    hookSystem.registerHook(
      {
        type: HookType.Runtime,
        name: 'fail-hook',
        action,
      },
      HookEventName.PreToolUse,
      { matcher: 'TestTool' },
    );

    // 例外は投げず、エラーを穏当に処理するはず
    // Should not throw, but handle error gracefully
    await hookSystem
      .getEventHandler()
      .firePreToolUseEvent('TestTool', {}, 'tool-use-2');

    expect(action).toHaveBeenCalled();
  });

  // 【補足】Stop フック（応答完了時）に、最後のアシスタント応答と親リクエストの情報
  // （parent_request_set_id / parent_business_info）が渡ることを確認する。
  // 親子関係（例: サブエージェントやバックグラウンド継続から見た元のリクエスト）を計測側で追跡するため。
  it('should pass lifecycle context to Stop runtime hooks', async () => {
    await hookSystem.initialize();

    const businessInfo: Readonly<BusinessInfo> = {
      version: 'test',
      id: 'business-1',
      product: 'cli',
      type: 'agent',
    };
    const action = vi.fn().mockResolvedValue(undefined);

    hookSystem.registerHook(
      {
        type: HookType.Runtime,
        name: 'stop-hook',
        action,
      },
      HookEventName.Stop,
    );

    await hookSystem.fireStopEvent('prompt', 'response', false, {
      parentRequestSetId: 'request-set-1',
      parentBusinessInfo: businessInfo,
    });

    expect(action).toHaveBeenCalledWith(
      expect.objectContaining({
        hook_event_name: HookEventName.Stop,
        last_assistant_message: 'response',
        parent_request_set_id: 'request-set-1',
        parent_business_info: businessInfo,
      }),
      expect.any(Object),
    );
  });

  // 【補足】設定ファイル由来のフックは initialize() で読み直されるが、コードから登録したランタイムフックは
  // 再初期化しても消えないことを確認する（設定リロードで内部フックが失われると機能が壊れるため）。
  it('should preserve runtime hooks across re-initialization', async () => {
    await hookSystem.initialize();

    hookSystem.registerHook(
      {
        type: HookType.Runtime,
        name: 'persist-hook',
        action: async () => {},
      },
      HookEventName.PreToolUse,
      { matcher: 'TestTool' },
    );

    expect(hookSystem.getAllHooks()).toHaveLength(1);

    // 再初期化する
    // Re-initialize
    await hookSystem.initialize();

    expect(hookSystem.getAllHooks()).toHaveLength(1);
    expect((hookSystem.getAllHooks()[0].config as { name: string }).name).toBe(
      'persist-hook',
    );
  });
});
