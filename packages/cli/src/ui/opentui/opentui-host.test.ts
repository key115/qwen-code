/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: opentui-host.ts（OpenTuiAppHost クラス）のテスト。
// OpenTuiAppHost は OpenTUI 版 UI における「スラッシュコマンドから見たアプリ状態の窓口」で、
// opentui-app-shell.tsx で 1 回生成され、commands-dispatch.ts の OpenTuiSlashDispatcher に渡される。
// ink 版では React フック useHistoryManager（ui/hooks/useHistoryManager.ts）が担う会話履歴の管理を、
// ここではクラスのフィールドと変更通知（subscribe/notify → useSyncExternalStore）で再現している。
// このテストでは主に次を検証する:
//   1. 履歴操作（addItem/updateItem/clearItems/loadHistory）が ink 版 useHistory と同じ結果になること
//   2. 変更のたびに version が増え、購読者へ通知されること
//   3. 画面表示（transcript）への投影イベントが正しく送られること
//   4. 確認ダイアログ・セッション切替などを注入された依存（deps）へ委譲すること
//   5. 呼び出し側のコールバックが例外を投げても、ホスト自体は壊れないこと
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { ReactNode } from 'react';
import type { Config, Logger } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import type {
  ExtensionUpdateAction,
  ExtensionUpdateStatus,
} from '../state/extensions.js';
import type {
  ConfirmationRequest,
  HistoryItem,
  HistoryItemWithoutId,
} from '../types.js';
import { ToolCallStatus } from '../types.js';
import { SUPERSEDED_FINDINGS_MESSAGE } from '../utils/findings-coalescing.js';
import type { OpenTuiCommandHost } from './commands-context.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';
import { handleBranchSession, handleResumeSession } from './session-switch.js';
import { OpenTuiAppHost, type OpenTuiAppHostDeps } from './opentui-host.js';
import {
  foldLiveEvent,
  rewindBoundaryHistory,
  snapshotCanonicalHistory,
  type LiveHistoryItem,
} from './live-session-model.js';

// 【補足】セッションの再開（/resume）・分岐（/branch）の実処理は重いのでモック化し、
// ホストが正しい引数で委譲しているかだけを確認する。
vi.mock('./session-switch.js', () => ({
  handleResumeSession: vi.fn(async () => {}),
  handleBranchSession: vi.fn(async () => {}),
}));

// 【補足】テスト用のホストと、注入した各依存（deps）のモック関数をまとめて返すための型。
// テストはホストを操作した後、これらのモックが呼ばれたかを検査する。
interface Harness {
  host: OpenTuiAppHost;
  onChange: ReturnType<typeof vi.fn>;
  transcriptReset: ReturnType<typeof vi.fn>;
  transcriptClear: ReturnType<typeof vi.fn>;
  transcriptAppend: ReturnType<typeof vi.fn>;
  presentShell: ReturnType<typeof vi.fn>;
  presentAction: ReturnType<typeof vi.fn>;
  toggleVim: ReturnType<typeof vi.fn>;
  reloadCommands: ReturnType<typeof vi.fn>;
  startNewSession: ReturnType<typeof vi.fn>;
  reduceExtensionState: ReturnType<typeof vi.fn>;
}

// 【補足】OpenTuiAppHost を最小限の偽依存で組み立てる。
//   - transcript: 画面のトランスクリプト（会話表示）へイベントを送る口。reset/clear/append をモック化
//   - confirmations: シェル実行や操作の確認ダイアログ。既定で「許可」を返す
//   - startupHistory: 起動時（/resume 後など）に引き継ぐ履歴
// sessionStats は /stats 表示などで参照されるセッション統計。
function makeHost(
  sessionStats: SessionStatsState = {
    sessionId: 'sess-1',
  } as SessionStatsState,
  startupHistory?: HistoryItem[],
): Harness {
  const onChange = vi.fn();
  const transcriptReset = vi.fn();
  const transcriptClear = vi.fn();
  const transcriptAppend = vi.fn();
  const presentShell = vi.fn(async () => ({ outcome: 'proceed_once' }));
  const presentAction = vi.fn(async () => true);
  const toggleVim = vi.fn(async () => true);
  const reloadCommands = vi.fn(() => {});
  const startNewSession = vi.fn(() => {});
  const reduceExtensionState = vi.fn(() => {});

  const deps: OpenTuiAppHostDeps = {
    config: { getSessionId: () => 'sess-1' } as unknown as Config,
    settings: { merged: {} } as unknown as LoadedSettings,
    logger: null as unknown as Logger,
    startupHistory,
    transcript: {
      reset: transcriptReset,
      clear: transcriptClear,
      append: transcriptAppend,
    },
    confirmations: {
      presentShell:
        presentShell as OpenTuiAppHostDeps['confirmations']['presentShell'],
      presentAction:
        presentAction as unknown as OpenTuiAppHostDeps['confirmations']['presentAction'],
    },
    onChange,
    toggleVimEnabled: toggleVim,
    reloadCommands,
    startNewSession,
    getSessionStats: () => sessionStats,
    reduceExtensionState:
      reduceExtensionState as OpenTuiAppHostDeps['reduceExtensionState'],
  };

  return {
    host: new OpenTuiAppHost(deps),
    onChange,
    transcriptReset,
    transcriptClear,
    transcriptAppend,
    presentShell,
    presentAction,
    toggleVim,
    reloadCommands,
    startNewSession,
    reduceExtensionState,
  };
}

// 【補足】ink 版 useHistory と同じ ID 採番・重複排除・更新・初期化の規則になっているかを確認する。
// `as never` はテストで型チェックを黙らせるためのキャスト（HistoryItem の必須項目を省略している）。
describe('OpenTuiAppHost — history parity with useHistory', () => {
  // 【補足】ID は「基準タイムスタンプ + 連番」。同じ基準値で 2 回追加すると 1001, 1002 になる。
  it('assigns incrementing ids off the base timestamp', () => {
    const { host } = makeHost();
    const id1 = host.addItem({ type: 'info', text: 'a' } as never, 1000);
    const id2 = host.addItem({ type: 'info', text: 'b' } as never, 1000);
    expect(id1).toBe(1001);
    expect(id2).toBe(1002);
    expect(host.getHistory().map((h) => h.id)).toEqual([1001, 1002]);
  });

  // 【補足】同じユーザー発言が連続したら 2 件目は履歴に入れない（二重表示防止）。ただし呼び出し側が
  // ID を前提に処理を続けられるよう、ID の採番自体は進めて返す（500 → 501 は追加、502 は破棄分）。
  it('drops a consecutive duplicate user message but still returns an id', () => {
    const { host } = makeHost();
    host.addItem({ type: 'user', text: 'hi' } as never, 500);
    const dupId = host.addItem({ type: 'user', text: 'hi' } as never, 500);
    expect(host.getHistory()).toHaveLength(1);
    expect(dupId).toBe(502);
    host.addItem({ type: 'user', text: 'yo' } as never, 500);
    expect(host.getHistory()).toHaveLength(2);
  });

  // 【補足】起動時に復元した履歴は同じ配列参照のまま共有され、新しい ID は復元済み行の最大 ID より
  // 大きく採番されること（500 の次は 501、loadHistory で 900 を読んだ後は 901）を確認する。
  // ID が衝突すると、表示側が別の行を上書きしてしまう。
  it('shares the startup canonical snapshot and keeps new source IDs beyond restored rows', () => {
    const initial: HistoryItem[] = [
      { id: 500, type: 'user', text: 'resumed', promptId: 'old-prompt' },
    ];
    const { host, transcriptAppend } = makeHost(undefined, initial);
    expect(host.getHistory()).toBe(initial);
    const first = host.addItem(
      { type: 'info', text: 'new command output' },
      100,
    );
    expect(first).toBe(501);
    host.loadHistory([{ id: 900, type: 'user', text: 'branch' }]);
    const second = host.addItem({ type: 'info', text: 'branch output' }, 100);
    expect(second).toBe(901);
    expect(
      transcriptAppend.mock.calls.map(([event]) => event.historyId),
    ).toEqual([501, 901]);
  });

  // 【補足】存在しない ID の更新では version が増えない＝無駄な再描画が起きないことも確認している。
  it('updateItem merges by id and ignores unknown ids', () => {
    const { host } = makeHost();
    const id = host.addItem({ type: 'info', text: 'x' } as never, 1);
    host.updateItem(id, { text: 'y' } as never);
    expect(host.getHistory()[0]?.text).toBe('y');
    const before = host.getVersion();
    host.updateItem(9999, { text: 'z' } as never);
    expect(host.getVersion()).toBe(before);
  });

  it('clearItems resets history and the id counter; loadHistory replaces', () => {
    const { host } = makeHost();
    host.addItem({ type: 'info', text: 'x' } as never, 10);
    host.clearItems();
    expect(host.getHistory()).toEqual([]);
    const id = host.addItem({ type: 'info', text: 'new' } as never, 10);
    expect(id).toBe(11);
    const loaded: HistoryItem[] = [
      { id: 1, type: 'info', text: 'loaded' } as unknown as HistoryItem,
    ];
    host.loadHistory(loaded);
    expect(host.getHistory()).toBe(loaded);
  });
});

// 【補足】ホストは React の外にある状態（external store）なので、React 側は
// useSyncExternalStore(subscribe, getVersion) で変更を検知する。状態変更ごとに version が 1 増え、
// 購読者と onChange が呼ばれること、購読解除後は呼ばれないことを確認する。
describe('OpenTuiAppHost — change notification (external store)', () => {
  it('bumps version and calls listeners + onChange on mutation', () => {
    const { host, onChange } = makeHost();
    const listener = vi.fn();
    const unsubscribe = host.subscribe(listener);
    const v0 = host.getVersion();
    host.addItem({ type: 'info', text: 'x' } as never, 1);
    expect(host.getVersion()).toBe(v0 + 1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    unsubscribe();
    host.setDebugMessage('d');
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe('OpenTuiAppHost — pending / btw / session state', () => {
  it('pendingItem reflects set/clear', () => {
    const { host } = makeHost();
    expect(host.pendingItem).toBeNull();
    host.setPendingItem({ type: 'info', text: 'p' } as never);
    expect(host.pendingItem?.text).toBe('p');
    host.clearPendingState();
    expect(host.pendingItem).toBeNull();
  });

  // 【補足】/btw は作業中に脇道の質問をするコマンド。cancelBtw は実行中の問い合わせを
  // AbortController.abort() で中断し、参照と表示アイテムを両方クリアする。
  it('cancelBtw aborts the controller and clears the item', () => {
    const { host } = makeHost();
    const controller = new AbortController();
    const spy = vi.spyOn(controller, 'abort');
    host.btwAbortControllerRef.current = controller;
    host.setBtwItem({
      id: 1,
      type: 'btw',
      btw: { question: 'q', answer: 'a', isPending: false },
    } as never);
    host.cancelBtw();
    expect(spy).toHaveBeenCalled();
    expect(host.btwAbortControllerRef.current).toBeNull();
    expect(host.btwItem).toBeNull();
  });

  it('sessionName / memoryFileCount / debugMessage getters reflect setters', () => {
    const { host } = makeHost();
    host.setSessionName('branch-7');
    host.setMemoryFileCount(3);
    host.setDebugMessage('dbg');
    expect(host.sessionName).toBe('branch-7');
    expect(host.memoryFileCount).toBe(3);
    expect(host.debugMessage).toBe('dbg');
  });
});

describe('OpenTuiAppHost — shell allowlist and idle/processing', () => {
  // 【補足】セッション中に「常に許可」されたシェルコマンドの集合。参照（Set オブジェクト）は変えずに
  // 中身だけ追加することを確認する。参照が変わると、古い Set を保持している側が更新を見失う。
  it('addSessionShellAllowlist merges into the stable set', () => {
    const { host } = makeHost();
    const set = host.sessionShellAllowlist;
    host.addSessionShellAllowlist(['ls', 'git status']);
    host.addSessionShellAllowlist(['git status', 'cat']);
    expect(host.sessionShellAllowlist).toBe(set);
    expect([...set].sort()).toEqual(['cat', 'git status', 'ls']);
  });

  // 【補足】processing = スラッシュコマンド処理中、streaming = モデル応答のストリーミング中。
  // どちらか一方でも true ならアイドルではない。isStreaming は streaming だけを見る。
  it('isIdle is false while processing or streaming', () => {
    const { host } = makeHost();
    expect(host.isIdle()).toBe(true);
    host.setIsProcessing(true);
    expect(host.isIdle()).toBe(false);
    host.setIsProcessing(false);
    host.setStreaming(true);
    expect(host.isIdle()).toBe(false);
    host.setStreaming(false);
    expect(host.isIdle()).toBe(true);
  });

  it('isStreaming tracks the live turn and ignores command processing', () => {
    const { host } = makeHost();
    host.setIsProcessing(true);
    expect(host.isStreaming()).toBe(false);
    host.setStreaming(true);
    expect(host.isStreaming()).toBe(true);
  });
});

// 【補足】ホスト自身では処理せず、アプリシェル（opentui-app-shell.tsx）から注入された関数へ
// 転送するだけの操作群（Vim モード切替、コマンド再読込、新セッション開始、確認ダイアログ、拡張機能更新）。
describe('OpenTuiAppHost — forwarded shell actions', () => {
  it('routes toggle/reload/session-rotation to the injected deps', async () => {
    const h = makeHost();
    await expect(h.host.toggleVimEnabled()).resolves.toBe(true);
    expect(h.toggleVim).toHaveBeenCalled();
    await h.host.reloadCommands();
    expect(h.reloadCommands).toHaveBeenCalled();
    h.host.startNewSession('sess-2');
    expect(h.startNewSession).toHaveBeenCalledWith('sess-2');
  });

  it('delegates confirmation dialogs to the bridge', async () => {
    const h = makeHost();
    const prompt: ReactNode = 'sure?';
    await expect(
      h.host.presentShellConfirmation(['rm -rf x']),
    ).resolves.toEqual({ outcome: 'proceed_once' });
    expect(h.presentShell).toHaveBeenCalledWith(['rm -rf x']);
    await expect(h.host.presentActionConfirmation(prompt)).resolves.toBe(true);
    expect(h.presentAction).toHaveBeenCalledWith(prompt);
  });

  it('extension updates mutate through the reducer', () => {
    const h = makeHost();
    const action = { foo: 'bar' } as unknown as ExtensionUpdateAction;
    h.host.dispatchExtensionStateUpdate(action);
    expect(h.reduceExtensionState).toHaveBeenCalledWith(
      h.host.extensionsUpdateState,
      action,
    );
  });

  // 【補足】拡張機能のインストール同意は、確認ダイアログ（presentAction）の結果で onConfirm が呼ばれる。
  // 非同期に解決されるため vi.waitFor で結果が出るまで待つ。
  it('extension consent settles through the confirmation bridge', async () => {
    const h = makeHost();
    const confirmed: boolean[] = [];
    const request: ConfirmationRequest = {
      prompt: 'install this extension?',
      onConfirm: (value) => confirmed.push(value),
    };
    h.host.addConfirmUpdateExtensionRequest(request);
    await vi.waitFor(() => expect(confirmed).toEqual([true]));
    expect(h.presentAction).toHaveBeenCalledWith('install this extension?');
  });

  // 【補足】signal（中断シグナル AbortSignal）と isCurrent（その確認がまだ有効か）は、ダイアログの
  // 寿命を呼び出し元が管理するためのオプション。ホストが加工せずそのまま渡すことを確認する。
  it('forwards owned confirmation lifetime options unchanged', async () => {
    const h = makeHost();
    const signal = new AbortController().signal;
    const isCurrent = () => true;
    const onConfirm = vi.fn();
    h.host.addConfirmUpdateExtensionRequest({
      prompt: 'owned',
      signal,
      isCurrent,
      onConfirm,
    });
    expect(h.presentAction).toHaveBeenCalledWith('owned', {
      signal,
      isCurrent,
    });
    await vi.waitFor(() => expect(onConfirm.mock.calls).toEqual([[true]]));
  });

  // 【補足】確認ダイアログ側が例外で失敗しても、onConfirm(false)（拒否扱い）で必ず決着させる。
  // 決着しないと、同意を待っている拡張機能更新処理が永久に止まってしまう。安全側に倒して拒否にする。
  it('a rejected consent bridge still settles as a denial', async () => {
    const h = makeHost();
    h.presentAction.mockRejectedValueOnce(new Error('renderer blew up'));
    const confirmed: boolean[] = [];
    h.host.addConfirmUpdateExtensionRequest({
      prompt: 'install this extension?',
      onConfirm: (value) => confirmed.push(value),
    } as ConfirmationRequest);
    await vi.waitFor(() => expect(confirmed).toEqual([false]));
  });
});

describe('OpenTuiAppHost — transcript and session switch delegation', () => {
  beforeEach(() => {
    vi.mocked(handleResumeSession).mockClear();
    vi.mocked(handleBranchSession).mockClear();
  });

  it('resetTranscript forwards events to the controller', () => {
    const h = makeHost();
    const events = [{ type: 'done' }] as OpenTuiStreamEvent[];
    h.host.resetTranscript(events);
    expect(h.transcriptReset).toHaveBeenCalledWith(events);
  });

  it('handleResume / handleBranch call session-switch with the host', async () => {
    const h = makeHost();
    await h.host.handleResume('sess-9');
    expect(handleResumeSession).toHaveBeenCalledWith(h.host, 'sess-9');
    await h.host.handleBranch('my-branch');
    expect(handleBranchSession).toHaveBeenCalledWith(h.host, 'my-branch');
  });
});

// 【補足】「投影（projection）」とは、履歴アイテム（HistoryItem、正本＝canonical）を画面表示用の
// ストリームイベント（OpenTuiStreamEvent）に変換して transcript.append へ送ること。表示側
// （live-session-model.ts の foldLiveEvent）はイベントを畳み込んで表示行（LiveHistoryItem）を作る。
// snapshotCanonicalHistory(表示行) がホストの getHistory() と一致すれば、表示と正本がずれていない。
// U-28/U-29 は設計上の課題番号と思われる（【推測】）。
describe('OpenTuiAppHost — transcript projection (U-28/U-29)', () => {
  it('projects each recorded item into a transcript append', () => {
    const { host, transcriptAppend } = makeHost();
    const id = host.addItem({ type: 'info', text: 'Done.' } as never, 1000);
    expect(transcriptAppend).toHaveBeenCalledWith({
      type: 'info',
      text: 'Done.',
      historyId: id,
      canonicalHistoryItem: host.getHistory()[0],
    });
  });

  it('does not append for a consecutive-duplicate user message', () => {
    const { host, transcriptAppend } = makeHost();
    host.addItem({ type: 'user', text: 'hi' } as never, 500);
    transcriptAppend.mockClear();
    host.addItem({ type: 'user', text: 'hi' } as never, 500);
    expect(transcriptAppend).not.toHaveBeenCalled();
  });

  // 【補足】スラッシュコマンド（例: /x）の入力行は最初「モデルに未送信」で追加され、コマンドが
  // モデルへのプロンプトを発行すると sentToModel=true と promptId が後から付く。このとき新しい行を
  // 追加せず、'canonical-history-replace' イベントで同じ行を差し替えることを確認する。
  // promptId は後で /rewind（巻き戻し）の境界として使われるため、正しく反映される必要がある。
  it('updates the same projected invocation when it reaches the model', () => {
    const { host, transcriptAppend } = makeHost();
    const id = host.addItem(
      { type: 'user', text: '/x', sentToModel: false } as never,
      1,
    );
    const initial = transcriptAppend.mock.calls[0][0] as OpenTuiStreamEvent;
    transcriptAppend.mockClear();
    host.updateItem(id, { sentToModel: true, promptId: 'turn-1' });
    expect(transcriptAppend).toHaveBeenCalledExactlyOnceWith({
      type: 'canonical-history-replace',
      item: host.getHistory()[0],
      events: [
        {
          type: 'user',
          historyId: id,
          canonicalHistoryItem: host.getHistory()[0],
          text: '/x',
          sentToModel: true,
          promptId: 'turn-1',
        },
      ],
    });
    const updated = foldLiveEvent(
      foldLiveEvent([], initial),
      transcriptAppend.mock.calls[0][0] as OpenTuiStreamEvent,
    );
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({
      kind: 'user',
      text: '/x',
      sentToModel: true,
      promptId: 'turn-1',
    });
    expect(snapshotCanonicalHistory(updated)).toEqual(host.getHistory());
    expect(host.getHistory()).toHaveLength(1);
  });

  // 【補足】同じ文面（/repeat）でも、それぞれモデルに送られた別々のターンなら重複排除せず 2 行残す。
  // 1 行に潰すと、巻き戻し（rewind）の境界 turn-1 / turn-2 の片方が失われる。
  // reduce で全イベントを畳み込み、表示行と巻き戻し境界の両方を確認している。
  it('preserves equal-text model invocations as distinct projected rewind boundaries', () => {
    const { host, transcriptAppend } = makeHost();
    const first = host.addItem(
      { type: 'user', text: '/repeat', sentToModel: false },
      1,
    );
    host.updateItem(first, { sentToModel: true, promptId: 'turn-1' });
    const second = host.addItem(
      { type: 'user', text: '/repeat', sentToModel: false },
      1,
    );
    host.updateItem(second, { sentToModel: true, promptId: 'turn-2' });
    expect([first, second]).toEqual([2, 3]);
    expect(host.getHistory()).toEqual([
      {
        id: first,
        type: 'user',
        text: '/repeat',
        sentToModel: true,
        promptId: 'turn-1',
      },
      {
        id: second,
        type: 'user',
        text: '/repeat',
        sentToModel: true,
        promptId: 'turn-2',
      },
    ]);
    const live = transcriptAppend.mock.calls.reduce<readonly LiveHistoryItem[]>(
      (items, [event]) => foldLiveEvent(items, event),
      [],
    );
    expect(
      live.map((item) => ({
        historyId: item.historyId,
        promptId: item.kind === 'user' ? item.promptId : undefined,
      })),
    ).toEqual([
      { historyId: first, promptId: 'turn-1' },
      { historyId: second, promptId: 'turn-2' },
    ]);
    expect(
      rewindBoundaryHistory(live).map((item) =>
        item.type === 'user' ? item.promptId : undefined,
      ),
    ).toEqual(['turn-1', 'turn-2']);
  });

  // 【補足】一方、モデルに送られていない（sentToModel=false のまま）同じスラッシュ入力の連続は、
  // 従来どおり重複として抑制する。
  it('still suppresses consecutive unqualified slash echoes', () => {
    const { host, transcriptAppend } = makeHost();
    host.addItem({ type: 'user', text: '/local', sentToModel: false }, 1);
    const duplicate = host.addItem(
      { type: 'user', text: '/local', sentToModel: false },
      1,
    );
    expect(duplicate).toBe(3);
    expect(host.getHistory()).toHaveLength(1);
    expect(transcriptAppend).toHaveBeenCalledTimes(1);
  });

  // 【補足】loadHistory は正本の履歴だけを差し替える。画面の作り直しは呼び出し側が resetTranscript で
  // 別途行う設計なので、ここでは transcript に何も送らないことを確認する。
  it('loadHistory replaces history without touching the transcript', () => {
    const { host, transcriptAppend, transcriptReset } = makeHost();
    host.loadHistory([
      { id: 1, type: 'info', text: 'loaded' } as unknown as HistoryItem,
    ]);
    expect(transcriptAppend).not.toHaveBeenCalled();
    expect(transcriptReset).not.toHaveBeenCalled();
  });

  it('forwards host state into the projector context', () => {
    const statsSnapshot = {
      sessionId: 'stats-sess-7',
      metrics: {
        models: {},
        tools: {
          totalCalls: 3,
          totalSuccess: 2,
          totalFail: 1,
          totalDurationMs: 0,
          totalDecisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
        },
        files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
      },
    } as unknown as SessionStatsState;
    const { host, transcriptAppend } = makeHost(statsSnapshot);
    host.addItem({ type: 'stats', duration: '9m' } as never, 1);
    // The context-free fallback renders only `Session duration: 9m`; these
    // lines exist solely because addItem forwarded deps.getSessionStats.
    // コンテキスト無しのフォールバック描画では `Session duration: 9m` しか出ない。以下の行が
    // 出るのは、addItem が deps.getSessionStats を投影処理に渡したからに他ならない。
    const text = transcriptAppend.mock.calls[0][0].text as string;
    expect(text).toContain('Session ID: stats-sess-7');
    expect(text).toContain('Tool Calls: 3');
    expect(text).toContain('Wall Time: 9m');
  });

  it('clearItems empties the visible transcript too (U-29)', () => {
    const { host, transcriptClear } = makeHost();
    host.addItem({ type: 'info', text: 'x' } as never, 1);
    expect(transcriptClear).not.toHaveBeenCalled();
    host.clearItems();
    expect(transcriptClear).toHaveBeenCalledTimes(1);
  });

  // 【補足】空の tool_group や help のように画面に何も描かない種類も、正本の履歴としては保持する
  // （canonicalOnly な行として持つ）。捨てると、表示から正本を復元したときに履歴が欠ける。
  it('retains zero-render kinds without adding a visible row', () => {
    const { host, transcriptAppend } = makeHost();
    host.addItem({ type: 'tool_group', tools: [] } as never, 1);
    host.addItem({ type: 'help', timestamp: new Date() } as never, 1);
    const items = transcriptAppend.mock.calls.reduce<
      readonly LiveHistoryItem[]
    >(
      (history, [event]) => foldLiveEvent(history, event as OpenTuiStreamEvent),
      [],
    );
    expect(items.filter((item) => !item.canonicalOnly)).toEqual([]);
    expect(snapshotCanonicalHistory(items)).toEqual(host.getHistory());
  });
});

// 【補足】セッション切替（/resume など）の途中で、購読者・onChange・transcript コントローラーが
// 例外を投げても、ホストの状態更新が中断されないこと（例外が呼び出し元へ伝播しないこと）を確認する。
// 途中で止まると、履歴と画面が半端に入れ替わった壊れた状態になる。
describe('OpenTuiAppHost — caller steps cannot break the session swap', () => {
  it('isolates a throwing subscriber and a throwing onChange', () => {
    const h = makeHost();
    h.onChange.mockImplementation(() => {
      throw new Error('entry onChange blew up');
    });
    const unsubscribe = h.host.subscribe(() => {
      throw new Error('subscriber blew up');
    });
    expect(() => h.host.setIsProcessing(true)).not.toThrow();
    expect(h.host.getVersion()).toBeGreaterThan(0);
    unsubscribe();
  });

  it('isolates a throwing transcript controller', () => {
    const h = makeHost();
    h.transcriptReset.mockImplementation(() => {
      throw new Error('controller blew up');
    });
    expect(() => h.host.resetTranscript([])).not.toThrow();
  });
});

// 【補足】主にコンパイル時の型チェック目的のテスト。OpenTuiCommandHost 型の変数へ代入できる
// （= コマンドが必要とするメンバーを全部持つ）ことを tsc に確認させ、実行時にも型を軽く確かめる。
describe('OpenTuiAppHost — satisfies the OpenTuiCommandHost surface', () => {
  it('exposes every host member', () => {
    const { host } = makeHost();
    const asHost: OpenTuiCommandHost = host;
    const stats: SessionStatsState = asHost.sessionStats;
    const extMap: Map<string, ExtensionUpdateStatus> =
      asHost.extensionsUpdateState;
    expect(typeof asHost.getHistory).toBe('function');
    expect(asHost.sessionShellAllowlist).toBeInstanceOf(Set);
    expect(stats).toBeDefined();
    expect(extMap).toBeInstanceOf(Map);
  });
});

// 【補足】/review などで report_findings ツールが複数回結果を出すと、古い指摘一覧は
// SUPERSEDED_FINDINGS_MESSAGE（「新しい結果で置き換えられた」旨）に畳まれる（coalescing）。
// その畳み込み後も、表示側から作った正本スナップショットがホストの履歴と一致し、
// 全表示行が canonicalHistoryItem を持つことを確認する。
it('keeps coalesced previous findings and the committed new group in canonical snapshots', () => {
  const { host, transcriptAppend } = makeHost();
  let live: readonly LiveHistoryItem[] = [];
  transcriptAppend.mockImplementation((event: OpenTuiStreamEvent) => {
    live = foldLiveEvent(live, event);
  });
  const group = (id: string): HistoryItemWithoutId => ({
    type: 'tool_group',
    tools: [
      {
        callId: id,
        name: 'report_findings',
        description: 'Report findings',
        status: ToolCallStatus.Success,
        confirmationDetails: undefined,
        resultDisplay: {
          type: 'findings_list',
          findings: [
            {
              id,
              severity: 'Critical',
              file: 'owned.ts',
              summary: 'owned',
              shortSummary: 'owned',
              failureScenario: 'owned',
            },
          ],
        },
      },
    ],
  });
  const first = host.addItem(group('first'), 1000);
  const second = host.addItem(group('second'), 1000);
  expect(host.getHistory().map((item) => item.id)).toEqual([first, second]);
  expect(snapshotCanonicalHistory(live)).toEqual(host.getHistory());
  const old = snapshotCanonicalHistory(live)[0];
  expect(old.type === 'tool_group' && old.tools[0].resultDisplay).toBe(
    SUPERSEDED_FINDINGS_MESSAGE,
  );
  expect(live.every((item) => item.canonicalHistoryItem !== undefined)).toBe(
    true,
  );
});
