/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { HookType, HookEventName } from '../hooks/types.js';
import { startHookLifecycle } from './hook-lifecycle.js';

// 【補足】このファイルの役割: hook-lifecycle.ts の startHookLifecycle()（フック実行の開始/終了を
// チャット記録に UI テレメトリとして保存する関数）の単体テスト。本番では hooks/hookEventHandler.ts が
// 各フックの開始時に呼び、戻り値の finish() をフック完了時に呼ぶ。保存された記録は後で
// session-transcript-reader.ts などが読み戻し、UI のフック一覧・統計に使われる。
// 検証の要点: 機密（コマンド文字列・環境変数）を記録しないこと、終了は 1 回だけ記録すること、
// 記録対象外（サブエージェント・ターンに属さないイベント）を除外すること、記録失敗でフック実行を止めないこと。

// 【補足】フックを実行した主体（どのランタイム・セッション・ターンか）。agentId null はメインエージェント。
const owner = {
  runtimeId: 'runtime',
  sessionId: 'session',
  agentId: null,
  historyPromptId: 'turn',
};
// 【補足】わざと 'SECRET' を含むコマンドと環境変数を持つフック定義。記録内容に漏れないかの確認に使う。
// `HookType.Command as const` は、型を列挙型全体ではなく Command という特定のメンバーに絞るための指定。
const hook = {
  type: HookType.Command as const,
  command: 'SECRET_COMMAND',
  env: { TOKEN: 'SECRET_ENV' },
};
// 【補足】フック実行結果（成功、所要 10ms）。
const result = {
  hookConfig: hook,
  eventName: HookEventName.Stop,
  success: true,
  duration: 10,
};

describe('hook lifecycle recording', () => {
  // 【補足】Config のモック。getChatRecordingService() が返す記録サービスの recordUiTelemetryEvent を vi.fn() にし、
  // 何が記録されたかを後で確認できるようにする。
  function fixture() {
    const recordUiTelemetryEvent = vi.fn();
    const config = {
      getSessionId: () => 'session',
      getChatRecordingService: () => ({ recordUiTelemetryEvent }),
    } as unknown as Config;
    return { config, recordUiTelemetryEvent };
  }
  // 【補足】開始イベントには promptId・表示名（名前の無いフックは "command #1" のように順番から作る）・source が入る。
  // finish() は 1 回目だけ終了イベントを返し、2 回目は undefined（二重記録しない）。記録は開始と終了の計 2 回で、
  // どこにも 'SECRET' が含まれない。
  it('captures safe immutable identity and records only one terminal', () => {
    const { config, recordUiTelemetryEvent } = fixture();
    const lifecycle = startHookLifecycle(
      config,
      owner,
      'Stop',
      hook,
      0,
      'project',
    )!;
    expect(lifecycle.started).toMatchObject({
      promptId: 'turn',
      name: 'command #1',
      phase: 'started',
      source: 'project',
    });
    expect(lifecycle.finish(result, 'success')).toMatchObject({
      executionId: lifecycle.started.executionId,
      phase: 'ended',
      durationMs: 10,
    });
    expect(lifecycle.finish(result, 'success')).toBeUndefined();
    expect(recordUiTelemetryEvent).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(recordUiTelemetryEvent.mock.calls)).not.toContain(
      'SECRET',
    );
  });
  // 【補足】記録サービスは開始時に取得して保持するので、途中で Config 側が変わって（ここでは例外を投げるようになって）も
  // 同じ記録先に終了を書ける。非同期フック（isAsync: true）は完了を待たずに投げるだけなので、
  // 'ended' ではなく 'dispatched' として記録し、所要時間（durationMs）は付けない。
  it('uses the captured recorder after config changes and reports dispatch separately', () => {
    const { config, recordUiTelemetryEvent } = fixture();
    const lifecycle = startHookLifecycle(
      config,
      owner,
      'Stop',
      hook,
      0,
      'user',
    )!;
    config.getChatRecordingService = () => {
      throw new Error('new recorder');
    };
    expect(
      lifecycle.finish({ ...result, duration: 0, isAsync: true }, 'success'),
    ).toMatchObject({ phase: 'dispatched' });
    expect(recordUiTelemetryEvent).toHaveBeenCalledTimes(2);
    expect(recordUiTelemetryEvent.mock.calls[1]?.[0]).not.toHaveProperty(
      'durationMs',
    );
  });
  // 【補足】非同期フックでも、受け渡し自体に失敗した（success: false）場合は 'dispatched' ではなくエラー終了として記録する。
  it('records a refused async handoff as an error rather than dispatch', () => {
    const { config } = fixture();
    const lifecycle = startHookLifecycle(
      config,
      owner,
      'Stop',
      hook,
      0,
      'user',
    )!;
    expect(
      lifecycle.finish({ ...result, isAsync: true, success: false }, 'error'),
    ).toMatchObject({
      phase: 'ended',
      outcome: 'error',
      durationMs: 10,
    });
  });
  // 【補足】記録対象外の 3 パターン: ターン（プロンプト ID）に属さない実行、サブエージェント（agentId あり）の実行、
  // SessionStart のような特定ターンに属さないセッション単位のイベント。いずれも undefined を返し何も記録しない。
  it('excludes unowned, child and session lifecycle executions', () => {
    const { config, recordUiTelemetryEvent } = fixture();
    expect(
      startHookLifecycle(
        config,
        { ...owner, historyPromptId: undefined },
        'Stop',
        hook,
        0,
        'user',
      ),
    ).toBeUndefined();
    expect(
      startHookLifecycle(
        config,
        { ...owner, agentId: 'child' },
        'Stop',
        hook,
        0,
        'user',
      ),
    ).toBeUndefined();
    expect(
      startHookLifecycle(config, owner, 'SessionStart', hook, 0, 'user'),
    ).toBeUndefined();
    expect(recordUiTelemetryEvent).not.toHaveBeenCalled();
  });
  // 【補足】ディスク書き込み失敗などで記録が例外を投げても、フック実行側には例外を伝えない。
  it('does not throw when recording fails', () => {
    const { config, recordUiTelemetryEvent } = fixture();
    recordUiTelemetryEvent.mockImplementation(() => {
      throw new Error('disk failed');
    });
    const lifecycle = startHookLifecycle(
      config,
      owner,
      'Stop',
      hook,
      0,
      'user',
    )!;
    expect(() => lifecycle.finish(result, 'error')).not.toThrow();
  });
});
