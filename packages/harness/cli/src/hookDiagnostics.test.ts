/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CoreEvent,
  coreEvents,
  HookRegistry,
  createHookConfigurationRef,
  type Config,
} from '@qwen-code/core';
import type { LoadedSettings } from './config/settings.js';
import {
  buildHookDiagnostics,
  createHookDiagnosticsPublisher,
} from './hookDiagnostics.js';
// 【補足】このファイルの役割: hookDiagnostics.ts のユニットテスト。
//   - buildHookDiagnostics(): フック設定の診断（検証エラー・読み込み失敗）を正しく集め、
//     元の設定行への参照（hook_ref）を付け、パスやプラグイン名など内部情報を漏らさないこと。
//   - createHookDiagnosticsPublisher(): start() 後にだけ配信し、セッションごとに分離し、
//     連続通知をまとめ、失敗しても例外を外に漏らさず次回に再試行し、dispose() で止まること。
// 本番では thread-manager/thread-session/turn/sessionBroadcast.ts が publisher を使う。

// 【補足】setImmediate のコールバックが走るまで待つヘルパー。publisher は setImmediate で
// 収集を遅延実行するため、これを await すると「バックグラウンド処理が 1 回分終わった」状態にできる。
const flushBackground = () => new Promise<void>((resolve) => setImmediate(resolve));
const disposers: Array<() => void> = [];
afterEach(() => disposers.splice(0).forEach((dispose) => dispose()));
// 【補足】テスト用の共通セットアップ。user 設定に command 欠落の不正フックを 1 件持つ Config スタブと、
// 空の LoadedSettings、初期化済みの HookRegistry を返す。fix() を呼ぶとフック定義が空になり、
// 次の registry.initialize() で「設定が修復された」状態を再現できる。
async function fixture() {
  let hooks: unknown = { PreToolUse: [{ hooks: [{ type: 'command' }] }] };
  const settings = {
    errors: [],
    ...Object.fromEntries(
      ['user', 'project', 'local', 'flag'].map((source) => [
        source,
        {
          path: `/private/${source}.json`,
          settings: {},
          originalSettings: {},
        },
      ]),
    ),
  } as unknown as LoadedSettings;
  const config = {
    getSessionId: () => 'session-a',
    isSettingSourceAllowed: () => true,
    isTrustedFolder: () => true,
    getProjectHooks: () => undefined,
    getLocalHooks: () => undefined,
    getFlagHooks: () => undefined,
    getUserHooks: () => hooks,
    getEnabledPlugins: () => [],
    getBuiltinPluginContributions: () => undefined,
    getPluginErrors: () => [],
    getHookSystem: () => ({ getRegistry: () => registry }),
  } as unknown as Config;
  const registry = new HookRegistry(config);
  await registry.initialize({ emitToFeed: false });
  return {
    config,
    settings,
    registry,
    fix: () => {
      hooks = {};
    },
  };
}
describe('static Hook diagnostics', () => {
  // 【補足】不正なフックは登録されず、HookRegistry 自身の検証結果がそのまま診断として出ること。
  // また診断の JSON にHookRegistry が内部で使う出所ラベル（filePath の 'user config' など）が含まれないことを確認する。
  it('reuses registry validation without registering invalid hooks', async () => {
    const { config, settings, registry } = await fixture();
    expect(registry.getHooksForEvent('PreToolUse' as never)).toEqual([]);
    expect(buildHookDiagnostics(config, settings)).toMatchObject({
      readStatus: 'complete',
      diagnostics: [
        {
          code: 'hook_validation_error',
          event: 'PreToolUse',
          message: 'Command hook missing command field',
        },
      ],
    });
    expect(
      JSON.stringify(buildHookDiagnostics(config, settings)),
    ).not.toContain('user config');
  });
  // 【補足】実行時の検証エラーと、設定読み込み時の回復可能なフィールドエラー（timeout が文字列）の 2 件が、
  // どちらも同じ元の設定行を指す hook_ref を持つこと。内部の groupIndex などは出力に含めない。
  it('associates registry and recoverable field errors with the original settings row', async () => {
    const { config, settings } = await fixture();
    const original = { type: 'command', timeout: '${INVALID_TIMEOUT}' };
    settings.user.originalSettings.hooks = {
      PreToolUse: [{ hooks: [original] }],
    } as never;
    settings.errors.push({
      path: settings.user.path,
      severity: 'warning',
      message:
        'Ignored invalid setting "hooks.PreToolUse[0].hooks[0].timeout": Expected number, received string',
    });
    const expected = createHookConfigurationRef(
      'settings:user',
      'PreToolUse',
      0,
      0,
      original,
    );
    const snapshot = buildHookDiagnostics(config, settings);
    expect(snapshot.diagnostics).toHaveLength(2);
    expect(
      snapshot.diagnostics.every(
        (diagnostic) => diagnostic.hook_ref === expected,
      ),
    ).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain('groupIndex');
  });
  // 【補足】診断機能の追加で検証規則を厳しくしていないこと（空白だけの command も従来どおり登録できる）の確認。
  it('does not expand validation rules', async () => {
    const { registry } = await fixture();
    expect(() =>
      registry.registerHook(
        { type: 'command', command: '  ' } as never,
        'PreToolUse' as never,
      ),
    ).not.toThrow();
  });
  // 【補足】user 設定の読み込み拒否・project のフィールドエラー・プラグインのフック読み込み失敗が揃った場合、
  // readStatus は 'partial' で診断は 4 件（実行時検証 1 + 3）。ただし /private のパスや
  // プラグイン名 secret-plugin、理由文字列などの機密になり得る情報は一切出力しないこと。
  it('includes field errors and incomplete loads without source details', async () => {
    const { config, settings } = await fixture();
    settings.user.loadRejected = true;
    settings.errors.push({
      path: settings.project.path,
      severity: 'warning',
      message:
        'Ignored invalid setting "hooks.PreToolUse[0].hooks[0].timeout": Expected number, received string',
    });
    vi.spyOn(config, 'getPluginErrors').mockReturnValue([
      {
        type: 'hook-load-failed',
        plugin: 'secret-plugin',
        source: 'manifest',
        hookPath: '/private/hooks.json',
        reason: 'secret/path',
      },
    ]);
    const snapshot = buildHookDiagnostics(config, settings);
    expect(snapshot.readStatus).toBe('partial');
    expect(snapshot.diagnostics).toHaveLength(4);
    expect(
      snapshot.diagnostics.some((d) => d.field?.endsWith('.timeout')),
    ).toBe(true);
    expect(JSON.stringify(snapshot)).not.toMatch(
      /private|secret-plugin|secret\/path/,
    );
  });
  // 【補足】publisher のライフサイクル全体を順に確認する:
  //   1. start() 前の通知は無視、start() を 2 回呼んでも配信は 1 回（同期ではなく次の setImmediate で）
  //   2. 別セッション（session-b）の通知では配信しない
  //   3. 修復後の通知で diagnostics が空・complete になる
  //   4. failed: true の通知で readStatus が 'failed' になる
  //   5. dispose() 後は通知が来ても配信しない（合計 3 回のまま）
  it('starts after init, clears fixed issues, isolates sessions, reports failure and unsubscribes', async () => {
    const { config, settings, registry, fix } = await fixture();
    const publish = vi.fn();
    const publisher = createHookDiagnosticsPublisher({
      config,
      getSettings: () => settings,
      publish,
    });
    disposers.push(publisher.dispose);
    coreEvents.emit(CoreEvent.HookDiagnosticsChanged, {
      sessionId: 'session-a',
    });
    expect(publish).not.toHaveBeenCalled();
    publisher.start();
    publisher.start();
    expect(publish).not.toHaveBeenCalled();
    await flushBackground();
    expect(publish).toHaveBeenCalledTimes(1);
    fix();
    await registry.initialize({ emitToFeed: false });
    coreEvents.emit(CoreEvent.HookDiagnosticsChanged, {
      sessionId: 'session-b',
    });
    expect(publish).toHaveBeenCalledTimes(1);
    coreEvents.emit(CoreEvent.HookDiagnosticsChanged, {
      sessionId: 'session-a',
    });
    await flushBackground();
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({ readStatus: 'complete', diagnostics: [] }),
    );
    coreEvents.emit(CoreEvent.HookDiagnosticsChanged, {
      sessionId: 'session-a',
      failed: true,
    });
    await flushBackground();
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({ readStatus: 'failed' }),
    );
    publisher.dispose();
    coreEvents.emit(CoreEvent.HookDiagnosticsChanged, {
      sessionId: 'session-a',
    });
    await flushBackground();
    expect(publish).toHaveBeenCalledTimes(3);
  });
  // 【補足】通知を受けても同期的には設定を読まず、連続した通知（failed → 修復済み）は 1 回の収集にまとめられ、
  // 最後の状態（complete）だけが配信されること。初期化・再読み込みの呼び出し元を遅らせないための設計の検証。
  it('defers collection and coalesces refreshes to the latest repaired state', async () => {
    const { config, settings, registry, fix } = await fixture();
    const getSettings = vi.fn(() => settings);
    const publish = vi.fn();
    const publisher = createHookDiagnosticsPublisher({ config, getSettings, publish });
    disposers.push(publisher.dispose);
    publisher.start();
    coreEvents.emit(CoreEvent.HookDiagnosticsChanged, { sessionId: 'session-a', failed: true });
    fix();
    await registry.initialize({ emitToFeed: false });
    coreEvents.emit(CoreEvent.HookDiagnosticsChanged, { sessionId: 'session-a' });
    // Even promise continuations complete before the background collection.
    // Promise の後続処理まで完了してから、バックグラウンドの収集処理が始まる。
    expect(getSettings).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    await flushBackground();
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ readStatus: 'complete', diagnostics: [] }));
    coreEvents.emit(CoreEvent.HookDiagnosticsChanged, { sessionId: 'session-a' });
    coreEvents.emit(CoreEvent.HookDiagnosticsChanged, { sessionId: 'session-a', failed: true });
    await flushBackground();
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ readStatus: 'failed' }));
  });
  // 【補足】start() で予約された setImmediate が、実行前の dispose() で取り消されること。
  it('cancels queued work on disposal', async () => {
    const { config, settings } = await fixture();
    const getSettings = vi.fn(() => settings);
    const publish = vi.fn();
    const publisher = createHookDiagnosticsPublisher({ config, getSettings, publish });
    publisher.start();
    publisher.dispose();
    await flushBackground();
    expect(getSettings).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });
  // 【補足】収集（getSettings）または配信（publish）が 1 回だけ例外を投げても start() から例外が漏れず、
  // 次の通知で再び正常に配信されること。mockImplementationOnce で最初の 1 回だけ失敗させている。
  it.each(['collection', 'publication'])('isolates %s failures and retries on the next refresh', async (stage) => {
    const { config, settings } = await fixture();
    const getSettings = vi.fn(() => settings);
    const publish = vi.fn();
    const fail = () => { throw new Error('fixture failure'); };
    if (stage === 'collection') getSettings.mockImplementationOnce(fail);
    else publish.mockImplementationOnce(fail);
    const publisher = createHookDiagnosticsPublisher({ config, getSettings, publish });
    disposers.push(publisher.dispose);
    expect(() => publisher.start()).not.toThrow();
    await flushBackground();
    coreEvents.emit(CoreEvent.HookDiagnosticsChanged, { sessionId: 'session-a' });
    await flushBackground();
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ readStatus: 'complete' }));
  });

});
