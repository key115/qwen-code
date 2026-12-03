/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI CommandContext builder against the ink processor's
 * `commandContext` useMemo (ui/hooks/slashCommandProcessor.ts).
 *
 * 日本語
 * OpenTUI 版の CommandContext 組み立て処理が、Ink 版プロセッサの `commandContext`
 * （ui/hooks/slashCommandProcessor.ts 内の useMemo）と同じ内容になることを検証する。
 *
 * 【補足】このファイルの役割: ./commands-context.ts の createOpenTuiCommandContext() の単体テスト。
 * CommandContext はスラッシュコマンド（/clear, /resume など）の実装に渡される「UI 操作・サービス・
 * セッション情報」の詰め合わせ（Java でいうコンテキストオブジェクト）。コマンド実装は Ink 版と
 * OpenTUI 版で共通なので、OpenTUI 側でも同じ形・同じ呼び出し順のコンテキストを作る必要がある。
 * テストでは各 UI 操作を「呼ばれた名前を calls に記録するだけ」の偽ホスト（fake host）で置き換え、
 * 呼び出し順や委譲先を検証する。
 */

import { describe, it, expect, vi } from 'vitest';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import type { LoadedSettings } from '../../config/settings.js';
import { ExtensionRefreshState } from '../../config/extension-refresh-state.js';
import {
  createOpenTuiCommandContext,
  type OpenTuiCommandHost,
} from './commands-context.js';

// clear() must NOT call clearScreen(): the OpenTUI renderer owns the screen
// (audit 01 G-20); the mock records any accidental raw-ANSI regression.
// The vi.mock factory runs at module load time, so the mock must be hoisted.
// 日本語
// clear() は clearScreen() を呼んではならない。画面は OpenTUI レンダラーが管理しているため
// （監査 01 G-20）。このモックは、生の ANSI で画面を消してしまう退行が起きたら記録する。
// vi.mock のファクトリはモジュール読み込み時に実行されるので、モックは vi.hoisted で巻き上げる必要がある。
const clearScreenMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/stdioHelpers.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/stdioHelpers.js')>();
  return { ...actual, clearScreen: clearScreenMock };
});

// 【補足】OpenTuiCommandHost（OpenTUI アプリ側が提供する UI 操作の窓口）の偽物を作る。
// ほとんどのメソッドは record(name) で「呼ばれた順に名前を記録する」だけの関数。
// `as never` は型チェックを通すための強制キャスト（テスト用なのでシグネチャを厳密に合わせない）。
function createFakeHost(): OpenTuiCommandHost & {
  calls: string[];
  sessionNames: Array<string | null>;
  newSessionIds: string[];
} {
  const calls: string[] = [];
  const sessionNames: Array<string | null> = [];
  const record = (name: string) => () => {
    calls.push(name);
  };
  return {
    calls,
    sessionNames,
    newSessionIds: [] as string[],
    getHistory: () => [{ id: 1, type: 'info', text: 'existing' }] as never,
    addItem: record('addItem') as never,
    updateItem: record('updateItem') as never,
    clearItems: record('clearItems'),
    loadHistory: record('loadHistory') as never,
    resetTranscript: record('resetTranscript'),
    refreshStatic: record('refreshStatic'),
    clearPendingState: record('clearPendingState'),
    cancelBtw: record('cancelBtw'),
    btwItem: null,
    setBtwItem: record('setBtwItem') as never,
    btwAbortControllerRef: { current: null },
    pendingItem: null,
    setPendingItem: record('setPendingItem') as never,
    setDebugMessage: record('setDebugMessage') as never,
    toggleVimEnabled: async () => {
      calls.push('toggleVimEnabled');
      return true;
    },
    setMemoryFileCount: record('setMemoryFileCount') as never,
    reloadCommands: record('reloadCommands'),
    setSessionName: (name: string | null) => {
      calls.push('setSessionName');
      sessionNames.push(name);
    },
    isIdle: () => true,
    isStreaming: () => false,
    extensionsUpdateState: new Map(),
    dispatchExtensionStateUpdate: record(
      'dispatchExtensionStateUpdate',
    ) as never,
    addConfirmUpdateExtensionRequest: record(
      'addConfirmUpdateExtensionRequest',
    ) as never,
    sessionStats: {
      sessionId: 'sess-1',
    } as unknown as SessionStatsState,
    sessionShellAllowlist: new Set(['ls']),
    addSessionShellAllowlist: record('addSessionShellAllowlist') as never,
    setIsProcessing: record('setIsProcessing') as never,
    presentShellConfirmation: async () => ({
      outcome: ToolConfirmationOutcome.Cancel,
    }),
    presentActionConfirmation: async () => false,
    handleResume: record('handleResume') as never,
    handleBranch: record('handleBranch') as never,
    // Shorthand, not an arrow: the real host's method reads `this.deps`, so a
    // reference detached from the host must fail here too.
    // 日本語: アロー関数ではなくメソッド省略記法にしている。本物のホストのメソッドは `this.deps` を
    // 読むので、ホストから切り離された参照で呼ぶとここでも失敗するようにする（this の束縛を検証するため）。
    startNewSession(sessionId: string) {
      this.newSessionIds.push(sessionId);
    },
  };
}

describe('createOpenTuiCommandContext (ink commandContext parity)', () => {
  // 【補足】コマンドに渡すサービス群（config・settings・logger）と、ディスパッチ前に待機状態だったかの情報。
  const services = {
    config: null,
    settings: {} as LoadedSettings,
    logger: null,
  };
  const idle = { wasIdleBeforeDispatch: true };

  // 【補足】ui.clear() が Ink と同じ順序で処理を呼び、clearScreen だけは呼ばず、
  // 最後にセッション名を null に戻すことを検証。
  it('clear() runs the ink sequence minus clearScreen, ending with setSessionName(null)', () => {
    const host = createFakeHost();
    const context = createOpenTuiCommandContext(host, services, idle);
    context.ui.clear();
    // Ink: cancelBtw → clearPendingState → clearItems → clearScreen →
    // refreshStatic → setSessionName(null). The clearScreen step is skipped:
    // clearItems already clears the renderer-level transcript.
    // 日本語
    // Ink: cancelBtw → clearPendingState → clearItems → clearScreen → refreshStatic → setSessionName(null)。
    // clearScreen の段階は飛ばす: clearItems がすでにレンダラー側の会話表示を消しているため。
    expect(host.calls).toEqual([
      'cancelBtw',
      'clearPendingState',
      'clearItems',
      'refreshStatic',
      'setSessionName',
    ]);
    expect(clearScreenMock).not.toHaveBeenCalled();
    // Ink clears the session name as the final step.
    // 日本語: Ink は最後の段階でセッション名を消す。
    expect(host.sessionNames).toEqual([null]);
  });

  // 【補足】session.startNewSession をホストから取り出して呼んでも、this がホストを指したままであることを検証。
  it('keeps the host receiver on session.startNewSession', () => {
    const host = createFakeHost();
    const context = createOpenTuiCommandContext(host, services, idle);
    // `/clear` calls this before `ui.clear()`; a reference detached from the
    // host threw here and left the transcript standing.
    // 日本語: `/clear` は `ui.clear()` の前にこれを呼ぶ。以前はホストから切り離された参照のせいで
    // ここで例外が発生し、会話表示が残ったままになっていた。
    context.session.startNewSession?.('sess-9');
    expect(host.newSessionIds).toEqual(['sess-9']);
  });

  // 【補足】ui.history はホストの履歴をその都度読み出すゲッターであることを検証。
  it('exposes a live history getter backed by the host', () => {
    const host = createFakeHost();
    const context = createOpenTuiCommandContext(host, services, idle);
    expect(context.ui.history).toEqual([
      { id: 1, type: 'info', text: 'existing' },
    ]);
  });

  // 【補足】isIdleRef.current（コマンド実行時に UI が待機中だったか）の判定を検証する。
  // 「ディスパッチ前に待機中だった」かつ「現在ストリーミング中でない」なら待機中とみなす。
  describe('isIdleRef', () => {
    // The dispatcher sets processing before it builds the context, so the
    // live host.isIdle() always reads false here.
    // 日本語: ディスパッチャーはコンテキストを作る前に処理中フラグを立てるため、
    // ここでの host.isIdle() は常に false を返す（だから isIdle() ではなく事前の値を使う）。
    function busyHost() {
      const host = createFakeHost();
      host.isIdle = () => false;
      return host;
    }

    it('is idle when idle before dispatch and not streaming', () => {
      const context = createOpenTuiCommandContext(busyHost(), services, idle);
      expect(context.ui.isIdleRef.current).toBe(true);
    });

    it('is busy when the host was busy before dispatch', () => {
      const host = createFakeHost();
      host.isIdle = () => true;
      const context = createOpenTuiCommandContext(host, services, {
        wasIdleBeforeDispatch: false,
      });
      expect(context.ui.isIdleRef.current).toBe(false);
    });

    it('is busy while a turn streams, read live', () => {
      let streaming = false;
      const host = busyHost();
      host.isStreaming = () => streaming;
      const context = createOpenTuiCommandContext(host, services, idle);
      expect(context.ui.isIdleRef.current).toBe(true);
      streaming = true;
      expect(context.ui.isIdleRef.current).toBe(false);
    });
  });

  // 【補足】extensionRefreshState が渡されなければ新しいインスタンスを作り（Ink の useRef 相当）、
  // 渡されればそれをそのまま使うことを検証。
  it('falls back to a fresh ExtensionRefreshState like the ink useRef', () => {
    const host = createFakeHost();
    const context = createOpenTuiCommandContext(host, services, idle);
    expect(context.services.extensionRefreshState).toBeInstanceOf(
      ExtensionRefreshState,
    );
    const provided = new ExtensionRefreshState();
    const withProvided = createOpenTuiCommandContext(
      host,
      { ...services, extensionRefreshState: provided },
      idle,
    );
    expect(withProvided.services.extensionRefreshState).toBe(provided);
  });

  // 【補足】実行モード・サービス・セッション統計・シェル許可リストが Ink と同じく配線されることを検証。
  it('wires services and session state like the ink context', () => {
    const host = createFakeHost();
    const context = createOpenTuiCommandContext(host, services, idle);
    expect(context.executionMode).toBe('interactive');
    expect(context.services.config).toBeNull();
    expect(context.services.settings).toBe(services.settings);
    expect(context.services.logger).toBeNull();
    expect(context.session.stats.sessionId).toBe('sess-1');
    expect(context.session.sessionShellAllowlist).toEqual(new Set(['ls']));
  });

  // 【補足】UI 操作（vim 切替・デバッグメッセージ・再描画）がホストへ委譲されることを検証。
  it('routes ui primitives through the host', async () => {
    const host = createFakeHost();
    const context = createOpenTuiCommandContext(host, services, idle);
    expect(await context.ui.toggleVimEnabled()).toBe(true);
    context.ui.setDebugMessage('dbg');
    context.ui.refreshStatic();
    expect(host.calls).toContain('toggleVimEnabled');
    expect(host.calls).toContain('setDebugMessage');
    expect(host.calls).toContain('refreshStatic');
  });
});
