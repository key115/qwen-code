// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type React from 'react';
import { act } from 'react';
import { waitFor } from '@testing-library/react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { TOUCH_COMPOSER_QUERY } from './useIsTouchComposer';
import { createFakeIndexedDB } from '../test/fake-indexeddb';
import { publishSidechannelRemotePrompt } from '../daemon/remotePromptSidechannel';
import type {
  DaemonInputHistoryResult,
  DaemonWorkspaceContextValue,
} from '../daemon/workspace/types';
import { ComposerWorkspaceProvider } from './useComposerWorkspace';
import {
  useComposerCore,
  type UseComposerCoreOptions,
  type UseComposerCoreReturn,
} from './useComposerCore';
import { getPromptHistoryStorageKey } from './useInputHistory';

// 【補足】このファイルの役割: 入力履歴（↑キーや履歴検索で呼び出す過去の入力）の
// 「端末をまたいだ同期（cross-device sync）」を、useComposerCore.ts を実際に描画して検証する。
// 仕組みの概要:
// - 入力履歴はブラウザの localStorage に保存されるが（useInputHistory.ts）、daemon が
//   'workspace_input_history' 機能を持っていれば、daemon 側の履歴（remote）も
//   loadInputHistory() で取得して統合する。送信時は recordInputHistory() で daemon に記録する。
// - 'workspace_qualified_rest_core' 機能があれば、プライマリ以外のワークスペースは
//   workspaceId を付けて問い合わせる。信頼されていない（trusted でない）/ 不明な
//   ワークスペースではプライマリへフォールバックせず、問い合わせ自体をしない。
// - 2 回目以降の取得は ifNoneMatch（HTTP の If-None-Match / ETag に相当、'"v1:<revision>"'）
//   付きの条件付き取得になり、変化が無ければ notModified が返る。
// - 同じセッションで別端末が送信すると SSE（Server-Sent Events）のサイドチャネル経由で
//   通知が届き（publishSidechannelRemotePrompt で模擬）、履歴を取り直す。
// - '<key>:pending-remote' は「送信したが daemon の履歴でまだ確認できていない項目」の保存先。
// テストの多くは mockTouchDevice() でスマホ相当の環境にし、textarea 版の入力欄で検証する。

// 【補足】act() 使用時の警告を抑える React のテスト環境フラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】ComposerWorkspaceProvider に渡すワークスペース情報（daemon との接続文脈）のモック。
// capabilities.features は daemon が対応している機能名、workspaces は登録済みワークスペース、
// actions は履歴の取得/記録 API。テストごとに差し替えてから mount() する。
let currentWorkspace:
  | {
      workspaceCwd?: string;
      capabilities?: {
        features?: string[];
        workspaces?: Array<{
          id: string;
          cwd: string;
          primary?: boolean;
          trusted?: boolean;
        }>;
      };
      actions?: {
        loadInputHistory?: ReturnType<typeof vi.fn>;
        recordInputHistory?: ReturnType<typeof vi.fn>;
      };
      client: {
        workspaceByCwd: ReturnType<typeof vi.fn>;
      };
    }
  | undefined;

// 【補足】ワークスペースのファイル操作 API を持つクライアントのダミー。このテストでは
// 中身は使わず、存在することだけが必要。
function makeFakeClient() {
  return {
    workspaceByCwd: vi.fn(() => ({
      globWorkspace: vi.fn(),
      readWorkspaceFileBytes: vi.fn(),
      statWorkspaceFile: vi.fn(),
      listWorkspaceDirectory: vi.fn(),
    })),
  };
}

// 【補足】タッチ端末の模擬で書き換えるグローバルを、後で元に戻すために保存しておく。
const originalMatchMedia = window.matchMedia;
const originalMaxTouchPoints = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  'maxTouchPoints',
);

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let latest: UseComposerCoreReturn | null = null;

// 【補足】タッチ端末（スマホ）を模擬する。matchMedia(TOUCH_COMPOSER_QUERY) を true にし、
// navigator.maxTouchPoints を 5 にすると、useIsTouchComposer がタッチ用入力欄
// （CodeMirror ではなく textarea）を選ぶ。
function mockTouchDevice() {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === TOUCH_COMPOSER_QUERY,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
  Object.defineProperty(navigator, 'maxTouchPoints', {
    value: 5,
    configurable: true,
  });
}

// 【補足】タッチ端末なら mobileComposer（textarea 用の値とハンドラー）が返るので textarea を、
// そうでなければ CodeMirror を載せる div を描画する。
function Harness({
  options,
}: {
  options: UseComposerCoreOptions;
}): React.JSX.Element {
  latest = useComposerCore(options);
  return latest.mobileComposer ? (
    <textarea
      ref={latest.mobileComposer.textareaRef}
      value={latest.mobileComposer.value}
      onChange={latest.mobileComposer.onChange}
      placeholder={latest.mobileComposer.placeholder}
    />
  ) : (
    <div ref={latest.containerRef} />
  );
}

// 【補足】Harness を描画（2 回目以降は同じルートに再描画）する。currentWorkspace を変えてから
// 呼ぶと「ワークスペース切り替え」や「daemon の機能情報の更新」を再現できる。
// `as unknown as ...` はモックを本物の型として渡すための二段階の型アサーション。
async function mount(overrides: Partial<UseComposerCoreOptions> = {}) {
  if (!container) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  const options: UseComposerCoreOptions = {
    onSubmit: vi.fn(),
    commands: [],
    sessionId: 'session-shared',
    ...overrides,
  };
  await act(async () => {
    root!.render(
      <I18nProvider>
        <WebShellPortalRootContext.Provider value={container}>
          <ComposerWorkspaceProvider
            value={
              currentWorkspace as unknown as
                | DaemonWorkspaceContextValue
                | undefined
            }
          >
            <Harness options={options} />
          </ComposerWorkspaceProvider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
    await Promise.resolve();
  });
}

describe('useComposerCore cross-device input history sync', () => {
  beforeEach(() => {
    mockTouchDevice();
    currentWorkspace = undefined;
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    latest = null;
    currentWorkspace = undefined;
    window.matchMedia = originalMatchMedia;
    if (originalMaxTouchPoints) {
      Object.defineProperty(
        Navigator.prototype,
        'maxTouchPoints',
        originalMaxTouchPoints,
      );
    }
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.history.replaceState({}, '', '/');
  });

  // 【補足】ウェルカム画面（セッション未作成）で下書きを履歴へ保存する機能の検証。
  // 空白だけの下書きは保存せず、前後空白を除いて secondary ワークスペースへ記録する。
  // daemon への記録が失敗（offline）しても、その後の remote リビジョン取得で下書きが
  // 消えないこと、履歴から復元しても送信はされないこと、別ワークスペースには出ないことを確認。
  it('restores a saved welcome draft in the selected workspace without submitting', async () => {
    const draft = "Summarize yesterday's failed jobs";
    const recommendation = 'Show my upcoming jobs';
    const onSubmit = vi.fn();
    const recordInputHistory = vi.fn().mockRejectedValue(new Error('offline'));
    let revision = 0;
    const loadInputHistory = vi.fn(
      async (): Promise<DaemonInputHistoryResult> => ({
        notModified: false,
        kind: 'prompt',
        entries: [],
        revision: `rev${++revision}`,
      }),
    );
    currentWorkspace = {
      workspaceCwd: '/repo/primary',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          { id: 'primary', cwd: '/repo/primary', primary: true },
          { id: 'secondary', cwd: '/repo/secondary', trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory },
      client: makeFakeClient(),
    };
    const options = { sessionId: undefined, onSubmit };
    await mount({ ...options, atWorkspaceCwd: '/repo/secondary' });
    await act(async () => {
      const { handle } = latest!;
      handle.setText(' \n ');
      handle.saveCurrentDraftToHistory();
      handle.setText(` ${draft} `);
      handle.saveCurrentDraftToHistory();
      handle.setText(recommendation);
    });
    expect(latest!.handle.getText()).toBe(recommendation);
    expect(recordInputHistory).toHaveBeenCalledExactlyOnceWith({
      kind: 'prompt',
      workspaceId: 'secondary',
      entry: draft,
    });

    // The draft survives successive remote revisions even if the write fails.
    // daemon への書き込みが失敗しても、下書きは remote の連続したリビジョン更新を生き残る。
    for (let attempt = 0; attempt < 3; attempt++) {
      await act(async () => latest!.searchState.openHistorySearch());
      expect(latest!.searchState.searchMatches).toEqual([draft]);
      act(() => latest!.searchState.closeSearch(true));
    }
    expect(loadInputHistory).toHaveBeenCalledTimes(4);
    act(() => latest!.searchState.restoreSearchMatch!(draft));
    expect(latest!.handle.getText()).toBe(draft);
    expect(onSubmit).not.toHaveBeenCalled();

    await mount({ ...options, atWorkspaceCwd: '/repo/primary' });
    await act(async () => latest!.searchState.openHistorySearch());
    expect(latest!.searchState.searchMatches).toEqual([]);
  });

  // 【補足】マウント時に先読み（prefetch）したデスクトップ側の履歴が、モバイルの履歴パネルに
  // すぐ表示され、パネルを開いた時の条件付き再取得の結果でその場で更新されること。
  it('shows desktop history in mobile Input history panel and live-updates while open', async () => {
    let resolveOpenRefresh!: (value: DaemonInputHistoryResult) => void;
    const loadInputHistory = vi
      .fn()
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['from desktop 1'],
        revision: 'rev1',
      } satisfies DaemonInputHistoryResult)
      .mockImplementationOnce(
        () =>
          new Promise<DaemonInputHistoryResult>((resolve) => {
            resolveOpenRefresh = resolve;
          }),
      );

    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory: vi.fn() },
      client: makeFakeClient(),
    };

    await mount({ atWorkspaceCwd: '/repo/a' });
    expect(loadInputHistory).toHaveBeenCalledTimes(1);
    expect(loadInputHistory).toHaveBeenLastCalledWith({
      kind: 'prompt',
      workspaceId: undefined,
    });

    // Open mobile Input history: initially shows prefetched desktop entry.
    // モバイルの入力履歴パネルを開く: 最初は先読みしたデスクトップの項目が表示される。
    act(() => latest!.searchState.openHistorySearch());
    expect(latest!.searchState.searchMatches).toEqual(['from desktop 1']);
    expect(loadInputHistory).toHaveBeenCalledTimes(2);
    expect(loadInputHistory).toHaveBeenLastCalledWith({
      kind: 'prompt',
      workspaceId: undefined,
      ifNoneMatch: '"v1:rev1"',
    });

    // Desktop submits another prompt while mobile panel is open -> panel updates live.
    // モバイルのパネルを開いている間にデスクトップが別のプロンプトを送信 → パネルがその場で更新される。
    // 【補足】searchMatches は新しい順に並ぶ。
    await act(async () => {
      resolveOpenRefresh({
        notModified: false,
        kind: 'prompt',
        entries: ['from desktop 1', 'from desktop 2'],
        revision: 'rev2',
      });
      await Promise.resolve();
    });
    expect(latest!.searchState.searchMatches).toEqual([
      'from desktop 2',
      'from desktop 1',
    ]);
  });

  // 【補足】タッチ用の編集キー ↑ を最初に押したときにも remote 履歴を取り直すこと。
  it('refreshes remote history on the first touch editing-row Up', async () => {
    const loadInputHistory = vi
      .fn()
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['from desktop 1'],
        revision: 'rev1',
      } satisfies DaemonInputHistoryResult)
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['from desktop 1', 'from desktop 2'],
        revision: 'rev2',
      } satisfies DaemonInputHistoryResult);

    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory: vi.fn() },
      client: makeFakeClient(),
    };

    await mount({ atWorkspaceCwd: '/repo/a' });
    expect(loadInputHistory).toHaveBeenCalledTimes(1);

    await act(async () => {
      latest!.pressEditingKey('up');
      await Promise.resolve();
    });
    expect(loadInputHistory).toHaveBeenCalledTimes(2);
    expect(loadInputHistory).toHaveBeenLastCalledWith({
      kind: 'prompt',
      workspaceId: undefined,
      ifNoneMatch: '"v1:rev1"',
    });
    expect(latest!.mobileComposer!.value).toBe('from desktop 1');

    // The run keeps its starting snapshot, then the next run picks up the
    // refreshed entry without opening the panel.
    // 一連の ↑/↓ 操作の間は開始時点のスナップショットを使い続け、次の一連の操作で、
    // パネルを開かなくても更新後の項目を拾う。
    // 【補足】操作中に履歴が入れ替わると、↑ を押すたびに出てくる項目がずれて混乱するため。
    act(() => latest!.pressEditingKey('up'));
    expect(latest!.mobileComposer!.value).toBe('from desktop 1');
    act(() => latest!.pressEditingKey('down'));
    expect(latest!.mobileComposer!.value).toBe('');
    act(() => latest!.pressEditingKey('up'));
    expect(latest!.mobileComposer!.value).toBe('from desktop 2');
    expect(loadInputHistory).toHaveBeenCalledTimes(3);
    expect(loadInputHistory).toHaveBeenLastCalledWith({
      kind: 'prompt',
      workspaceId: undefined,
      ifNoneMatch: '"v1:rev2"',
    });
  });

  // 【補足】同じセッションへの別クライアントの送信通知（SSE サイドチャネル）では取り直し、
  // 別セッションの通知は無視すること。
  it('refreshes prompt history when another client submits on the same session via SSE sidechannel', async () => {
    const loadInputHistory = vi
      .fn()
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['initial'],
        revision: 'rev1',
      } satisfies DaemonInputHistoryResult)
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['initial', 'live from desktop'],
        revision: 'rev2',
      } satisfies DaemonInputHistoryResult);

    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory: vi.fn() },
      client: makeFakeClient(),
    };

    await mount({ sessionId: 'session-live', atWorkspaceCwd: '/repo/a' });
    expect(loadInputHistory).toHaveBeenCalledTimes(1);

    // Other session's signal is ignored.
    // 別セッションの通知は無視される。
    await act(async () => {
      publishSidechannelRemotePrompt({
        sessionId: 'session-other',
        kind: 'prompt',
      });
      await Promise.resolve();
    });
    expect(loadInputHistory).toHaveBeenCalledTimes(1);

    // Same session's remote prompt signal triggers refresh immediately.
    // 同じセッションのリモートプロンプト通知は、ただちに再取得を引き起こす。
    await act(async () => {
      publishSidechannelRemotePrompt({
        sessionId: 'session-live',
        kind: 'prompt',
      });
      await Promise.resolve();
    });
    expect(loadInputHistory).toHaveBeenCalledTimes(2);

    act(() => latest!.searchState.openHistorySearch());
    expect(latest!.searchState.searchMatches).toEqual([
      'live from desktop',
      'initial',
    ]);
  });

  // 【補足】信頼済みのセカンダリは workspaceId 付きで問い合わせ、信頼されていない・未登録の
  // ワークスペースでは問い合わせない（プライマリの履歴を誤って見せたり書いたりしないため）。
  it('routes trusted non-primary workspaces by workspaceId and never falls back to primary for untrusted ones', async () => {
    const loadInputHistory = vi.fn().mockResolvedValue({
      notModified: false,
      kind: 'prompt',
      entries: ['secondary entry'],
      revision: 'rev-sec',
    } satisfies DaemonInputHistoryResult);

    currentWorkspace = {
      workspaceCwd: '/repo/primary',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          {
            id: 'ws-primary',
            cwd: '/repo/primary',
            primary: true,
            trusted: true,
          },
          {
            id: 'ws-secondary',
            cwd: '/repo/secondary',
            primary: false,
            trusted: true,
          },
          {
            id: 'ws-untrusted',
            cwd: '/repo/untrusted',
            primary: false,
            trusted: false,
          },
        ],
      },
      actions: { loadInputHistory, recordInputHistory: vi.fn() },
      client: makeFakeClient(),
    };

    await mount({ atWorkspaceCwd: '/repo/secondary' });
    expect(loadInputHistory).toHaveBeenCalledWith({
      kind: 'prompt',
      workspaceId: 'ws-secondary',
    });

    loadInputHistory.mockClear();
    await mount({ atWorkspaceCwd: '/repo/untrusted' });
    expect(loadInputHistory).not.toHaveBeenCalled();

    await mount({ atWorkspaceCwd: '/repo/unknown' });
    expect(loadInputHistory).not.toHaveBeenCalled();
  });

  // 【補足】シェルモードに入るとシェルコマンド履歴（kind: 'shell'）も同期する。daemon が
  // 'workspace_input_history' を持たなければ一切問い合わせずローカルのみで動く。
  it('syncs shell history on entering shellMode and stays local-only without capability', async () => {
    const loadInputHistory = vi.fn().mockImplementation(async ({ kind }) => ({
      notModified: false,
      kind,
      entries: kind === 'shell' ? ['git status', 'npm test'] : ['hello'],
      revision: `rev-${kind}`,
    }));

    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory: vi.fn() },
      client: makeFakeClient(),
    };

    await mount({ atWorkspaceCwd: '/repo/a', shellModeEnabled: true });
    expect(loadInputHistory).toHaveBeenCalledTimes(1);
    expect(loadInputHistory).toHaveBeenCalledWith({
      kind: 'prompt',
      workspaceId: undefined,
    });

    await act(async () => {
      latest!.setShellMode(true);
      await Promise.resolve();
    });
    expect(loadInputHistory).toHaveBeenCalledWith({
      kind: 'shell',
      workspaceId: undefined,
    });

    act(() => latest!.searchState.openHistorySearch());
    expect(latest!.searchState.searchMatches).toEqual([
      'npm test',
      'git status',
    ]);

    // Without workspace_input_history capability, no daemon calls happen.
    // workspace_input_history 機能が無ければ、daemon への呼び出しは発生しない。
    loadInputHistory.mockClear();
    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: { features: [] },
      actions: { loadInputHistory, recordInputHistory: vi.fn() },
      client: makeFakeClient(),
    };
    await mount({ atWorkspaceCwd: '/repo/a', shellModeEnabled: true });
    expect(loadInputHistory).not.toHaveBeenCalled();
  });

  // 【補足】(1) 中身が同じワークスペース情報が別オブジェクトとして再描画されても再取得しない。
  // (2) 取得中に SSE 通知が来たら、完了後に追加の取得を 1 回だけ行う（取りこぼし防止）。
  it('does not refetch on workspace context re-render and queues a follow-up when SSE arrives mid-flight', async () => {
    let resolveFirst!: (value: DaemonInputHistoryResult) => void;
    const loadInputHistory = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<DaemonInputHistoryResult>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['first', 'arrived mid-flight'],
        revision: 'rev2',
      } satisfies DaemonInputHistoryResult);

    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', primary: true, trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory: vi.fn() },
      client: makeFakeClient(),
    };

    await mount({ sessionId: 'session-flight', atWorkspaceCwd: '/repo/a' });
    expect(loadInputHistory).toHaveBeenCalledTimes(1);

    // Re-rendering with a fresh workspace object for the same targetKey must not trigger a refetch.
    // 同じ targetKey のまま新しいワークスペースオブジェクトで再描画しても、再取得してはならない。
    currentWorkspace = { ...currentWorkspace };
    await mount({ sessionId: 'session-flight', atWorkspaceCwd: '/repo/a' });
    expect(loadInputHistory).toHaveBeenCalledTimes(1);

    // An SSE remote prompt signal arriving while the first GET is in-flight queues one follow-up.
    // 最初の GET の実行中に SSE のリモートプロンプト通知が届くと、後続の取得が 1 つ予約される。
    publishSidechannelRemotePrompt({
      sessionId: 'session-flight',
      kind: 'prompt',
    });
    expect(loadInputHistory).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst({
        notModified: false,
        kind: 'prompt',
        entries: ['first'],
        revision: 'rev1',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(loadInputHistory).toHaveBeenCalledTimes(2);
    expect(loadInputHistory).toHaveBeenLastCalledWith({
      kind: 'prompt',
      workspaceId: undefined,
      ifNoneMatch: '"v1:rev1"',
    });
  });

  // 【補足】送信先ワークスペースを特定できない（登録一覧に cwd が無い）ときは、daemon 確認待ち
  // （pending-remote）を作らずローカル履歴にだけ残す。一覧に載った後の送信では作られる。
  // vi.stubGlobal('indexedDB', ...) は、下書き添付の保存（composer-draft-attachments.ts）が使う
  // IndexedDB を偽物に差し替えるため（jsdom には IndexedDB が無い）。
  it('does not create pending history without a resolved workspace target', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    currentWorkspace = {
      workspaceCwd: '/repo/unresolved',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          { id: 'known', cwd: '/repo/known', primary: true, trusted: true },
        ],
      },
      actions: {
        loadInputHistory: vi.fn().mockResolvedValue({
          notModified: false,
          kind: 'prompt',
          entries: [],
          revision: 'rev',
        } satisfies DaemonInputHistoryResult),
      },
      client: makeFakeClient(),
    };

    const onSubmit: UseComposerCoreOptions['onSubmit'] = vi.fn();
    const storageKey = getPromptHistoryStorageKey('/repo/unresolved');
    await mount({ atWorkspaceCwd: '/repo/unresolved', onSubmit });
    act(() => latest!.setText('/init'));
    await waitFor(() => expect(latest!.canSubmit).toBe(true));
    await act(async () => latest!.submitText());
    expect(onSubmit).toHaveBeenCalled();

    expect(localStorage.getItem(`${storageKey}:pending-remote`)).toBeNull();
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual(['/init']);

    currentWorkspace = {
      ...currentWorkspace,
      capabilities: {
        ...currentWorkspace.capabilities,
        workspaces: [
          ...currentWorkspace.capabilities.workspaces!,
          { id: 'resolved', cwd: '/repo/unresolved', trusted: true },
        ],
      },
    };
    await mount({ atWorkspaceCwd: '/repo/unresolved', onSubmit });
    act(() => latest!.setText('/init'));
    await waitFor(() => expect(latest!.canSubmit).toBe(true));
    await act(async () => latest!.submitText());
    expect(localStorage.getItem(`${storageKey}:pending-remote`)).not.toBeNull();
  });

  // 【補足】workspaces 一覧が無い daemon では「暗黙のプライマリ」として扱う。機能非対応の
  // daemon の間に入力したローカル履歴は、後で機能が有効になって remote と統合されても残り、
  // ウィンドウの focus イベントでも remote を取り直すこと。
  it('supports implicit primary history and keeps local input from an unsupported daemon', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    const loadInputHistory = vi.fn().mockResolvedValue({
      notModified: false,
      kind: 'prompt',
      entries: [],
      revision: 'r0',
    } satisfies DaemonInputHistoryResult);
    const onSubmit: UseComposerCoreOptions['onSubmit'] = vi.fn();
    currentWorkspace = {
      workspaceCwd: '/repo/primary',
      capabilities: { features: [] },
      actions: { loadInputHistory },
      client: makeFakeClient(),
    };

    await mount({ onSubmit });
    act(() => latest!.setText('local input'));
    await waitFor(() => expect(latest!.canSubmit).toBe(true));
    await act(async () => latest!.submitText());
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(
      localStorage.getItem('qwen-web-shell-history:pending-remote'),
    ).toBeNull();
    expect(loadInputHistory).not.toHaveBeenCalled();

    loadInputHistory
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['from desktop'],
        revision: 'r1',
      } satisfies DaemonInputHistoryResult)
      .mockResolvedValueOnce({
        notModified: false,
        kind: 'prompt',
        entries: ['from another desktop'],
        revision: 'r2',
      } satisfies DaemonInputHistoryResult);
    currentWorkspace = {
      ...currentWorkspace,
      capabilities: {
        ...currentWorkspace.capabilities,
        features: ['workspace_input_history'],
      },
    };
    await mount({ onSubmit });
    await waitFor(() => expect(loadInputHistory).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem('qwen-web-shell-history')!),
      ).toEqual(['local input', 'from desktop']),
    );
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    await waitFor(() => expect(loadInputHistory).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem('qwen-web-shell-history')!),
      ).toEqual(['local input', 'from another desktop']),
    );
  });

  // 【補足】暗黙のプライマリが送信先なら pending-remote を作ること（上のテストと対になる）。
  it('creates pending history for an implicit primary target', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    const loadInputHistory = vi.fn().mockResolvedValue({
      notModified: false,
      kind: 'prompt',
      entries: [],
      revision: 'rev',
    } satisfies DaemonInputHistoryResult);
    const onSubmit: UseComposerCoreOptions['onSubmit'] = vi.fn();
    currentWorkspace = {
      workspaceCwd: '/repo/primary',
      capabilities: { features: ['workspace_input_history'] },
      actions: { loadInputHistory },
      client: makeFakeClient(),
    };

    await mount({ onSubmit });
    act(() => latest!.setText('implicit primary input'));
    await waitFor(() => expect(latest!.canSubmit).toBe(true));
    await act(async () => latest!.submitText());
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(
      JSON.parse(
        localStorage.getItem('qwen-web-shell-history:pending-remote')!,
      ),
    ).toEqual([expect.objectContaining({ text: 'implicit primary input' })]);
    expect(loadInputHistory).toHaveBeenCalled();
  });

  // 【補足】onSubmit が false を返すと「受理の確定は後で」（遅延受理）になり、受け取った
  // accepted（commitAccepted）を後から呼ぶと履歴に記録される。暗黙のプライマリで送信した後、
  // 機能情報に明示的なプライマリが載っても、同じプライマリへの記録として扱われること。
  it('keeps deferred primary history when the capability list becomes specific', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    const recordInputHistory = vi.fn().mockResolvedValue(undefined);
    let commitAccepted: (() => void) | undefined;
    const onSubmit: UseComposerCoreOptions['onSubmit'] = vi.fn(
      (_text, _images, _files, accepted) => {
        commitAccepted = accepted;
        return false;
      },
    );
    currentWorkspace = {
      workspaceCwd: '/repo/primary',
      capabilities: { features: ['workspace_input_history'] },
      actions: {
        loadInputHistory: vi.fn().mockResolvedValue({
          notModified: false,
          kind: 'prompt',
          entries: [],
          revision: 'rev',
        } satisfies DaemonInputHistoryResult),
        recordInputHistory,
      },
      client: makeFakeClient(),
    };
    const options: Partial<UseComposerCoreOptions> = {
      composerScopeKey: 'same-primary',
      atWorkspaceCwd: '/repo/primary',
      onSubmit,
    };

    await mount(options);
    act(() => latest!.setText('/init'));
    await waitFor(() => expect(latest!.canSubmit).toBe(true));
    await act(async () => latest!.submitText());
    expect(onSubmit).toHaveBeenCalled();

    currentWorkspace = {
      ...currentWorkspace,
      capabilities: {
        features: ['workspace_input_history'],
        workspaces: [
          {
            id: 'primary-id',
            cwd: '/repo/primary',
            primary: true,
            trusted: true,
          },
        ],
      },
    };
    await mount(options);
    await act(async () => {
      commitAccepted?.();
      await Promise.resolve();
    });

    expect(recordInputHistory).toHaveBeenCalledWith({
      kind: 'prompt',
      entry: '/init',
    });
  });

  // 【補足】セッション未作成で '/goal ...' を送信し、新しいセッションが割り当てられた後に
  // 受理が確定しても、1 回だけ正しく記録されること。
  it('records a deferred slash acceptance after a new session is allocated', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    const recordInputHistory = vi.fn().mockResolvedValue(undefined);
    let commitAccepted: (() => void) | undefined;
    const onSubmit: UseComposerCoreOptions['onSubmit'] = vi.fn(
      (_text, _images, _files, accepted) => {
        commitAccepted = accepted;
        return false;
      },
    );
    currentWorkspace = {
      workspaceCwd: '/repo/primary',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          {
            id: 'primary-id',
            cwd: '/repo/primary',
            primary: true,
            trusted: true,
          },
        ],
      },
      actions: {
        loadInputHistory: vi.fn().mockResolvedValue({
          notModified: false,
          kind: 'prompt',
          entries: [],
          revision: 'rev',
        } satisfies DaemonInputHistoryResult),
        recordInputHistory,
      },
      client: makeFakeClient(),
    };

    await mount({
      sessionId: undefined,
      atWorkspaceCwd: '/repo/primary',
      onSubmit,
    });
    act(() => latest!.setText('/goal improve shared history'));
    await waitFor(() => expect(latest!.canSubmit).toBe(true));
    await act(async () => latest!.submitText());
    expect(onSubmit).toHaveBeenCalled();

    await mount({
      sessionId: 'allocated-session',
      atWorkspaceCwd: '/repo/primary',
    });
    await act(async () => {
      commitAccepted?.();
      await Promise.resolve();
    });

    expect(recordInputHistory).toHaveBeenCalledTimes(1);
    expect(recordInputHistory).toHaveBeenCalledWith({
      kind: 'prompt',
      entry: '/goal improve shared history',
    });
  });

  // 【補足】ワークスペース A で送信 → 受理確定前に B へ切り替え → 確定、の場合、B の daemon
  // 履歴へは記録しない（ローカル履歴には残る）。A のままなら workspaceId 付きで記録される。
  it('does not commit deferred slash history to a newly selected workspace', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    const recordInputHistory = vi.fn().mockResolvedValue(undefined);
    const loadInputHistory = vi.fn().mockResolvedValue({
      notModified: false,
      kind: 'prompt',
      entries: [],
      revision: 'rev-a',
    } satisfies DaemonInputHistoryResult);
    let commitAccepted: (() => void) | undefined;
    const onSubmit: UseComposerCoreOptions['onSubmit'] = vi.fn(
      (_text, _images, _files, accepted) => {
        commitAccepted = accepted;
        return false;
      },
    );
    const options: Partial<UseComposerCoreOptions> = {
      composerScopeKey: 'shared-live-key',
      onSubmit,
    };
    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', trusted: true },
          { id: 'ws-b', cwd: '/repo/b', trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory },
      client: makeFakeClient(),
    };

    await mount({ ...options, atWorkspaceCwd: '/repo/a' });
    act(() => latest!.setText('/init'));
    await waitFor(() => expect(latest!.canSubmit).toBe(true));
    expect(latest!.getText()).toBe('/init');
    await act(async () => latest!.submitText());
    expect(onSubmit).toHaveBeenCalled();
    expect(commitAccepted).toEqual(expect.any(Function));

    currentWorkspace = { ...currentWorkspace, workspaceCwd: '/repo/b' };
    await mount({ ...options, atWorkspaceCwd: '/repo/b' });
    await act(async () => {
      commitAccepted?.();
      await Promise.resolve();
    });
    expect(recordInputHistory).not.toHaveBeenCalled();
    expect(
      JSON.parse(
        localStorage.getItem('qwen-web-shell-history:shared-live-key')!,
      ),
    ).toEqual(['/init']);

    // A control acceptance in the original workspace does record its target.
    // 対照: 元のワークスペースでの受理なら、その送信先に記録される。
    currentWorkspace = { ...currentWorkspace, workspaceCwd: '/repo/a' };
    await mount({ ...options, atWorkspaceCwd: '/repo/a' });
    act(() => latest!.setText('/init again'));
    await act(async () => {
      latest!.submitText();
      commitAccepted?.();
    });
    expect(recordInputHistory).toHaveBeenCalledWith({
      kind: 'prompt',
      entry: '/init again',
      workspaceId: 'ws-a',
    });
  });

  // 【補足】composerScopeKey で明示的に共有した（ワークスペースに紐付かない）履歴キーでは、
  // ワークスペースを切り替えても daemon から取得せず、ローカル履歴と pending-remote を
  // 一切書き換えないこと。
  it('does not fetch remote data for an explicitly shared non-workspace key', async () => {
    localStorage.setItem(
      'qwen-web-shell-history:shared-sync-scope',
      JSON.stringify(['local-a']),
    );
    localStorage.setItem(
      'qwen-web-shell-history:shared-sync-scope:pending-remote',
      JSON.stringify([
        {
          text: 'local-a',
          seenRemoteRevision: 'rev-a',
          missedRemoteSnapshots: 0,
        },
      ]),
    );
    const loadInputHistory = vi.fn();
    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', trusted: true },
          { id: 'ws-b', cwd: '/repo/b', trusted: true },
        ],
      },
      actions: { loadInputHistory },
      client: makeFakeClient(),
    };
    await mount({
      composerScopeKey: 'shared-sync-scope',
      atWorkspaceCwd: '/repo/a',
    });
    currentWorkspace = { ...currentWorkspace, workspaceCwd: '/repo/b' };
    await mount({
      composerScopeKey: 'shared-sync-scope',
      atWorkspaceCwd: '/repo/b',
    });
    await act(async () => {
      publishSidechannelRemotePrompt({
        sessionId: 'session-shared',
        kind: 'prompt',
        baseSeq: 1,
      });
      latest!.searchState.openHistorySearch();
      await Promise.resolve();
    });

    expect(loadInputHistory).not.toHaveBeenCalled();
    expect(
      JSON.parse(
        localStorage.getItem('qwen-web-shell-history:shared-sync-scope')!,
      ),
    ).toEqual(['local-a']);
    expect(
      localStorage.getItem(
        'qwen-web-shell-history:shared-sync-scope:pending-remote',
      ),
    ).toBe(
      JSON.stringify([
        {
          text: 'local-a',
          seenRemoteRevision: 'rev-a',
          missedRemoteSnapshots: 0,
        },
      ]),
    );
  });

  // 【補足】内部でプライマリを表す予約名 '<primary>' と同じ ID を持つセカンダリがあっても
  // 混同しないこと: プライマリで送信した遅延受理をセカンダリ切替後に確定しても記録せず、
  // 切替前のプライマリの古い応答はセカンダリの履歴に混ざらない。
  it('namespaces a reserved secondary id when switching away from primary', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    const resolvers: Array<(result: DaemonInputHistoryResult) => void> = [];
    const loadInputHistory = vi.fn(
      () =>
        new Promise<DaemonInputHistoryResult>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const recordInputHistory = vi.fn().mockResolvedValue(undefined);
    let accept: (() => void) | undefined;
    const onSubmit: UseComposerCoreOptions['onSubmit'] = vi.fn(
      (_text, _images, _files, accepted) => {
        accept = accepted;
        return false;
      },
    );
    currentWorkspace = {
      workspaceCwd: '/repo/primary',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          {
            id: 'root-primary',
            cwd: '/repo/primary',
            primary: true,
            trusted: true,
          },
          { id: '<primary>', cwd: '/repo/other', trusted: true },
        ],
      },
      actions: { loadInputHistory, recordInputHistory },
      client: makeFakeClient(),
    };
    await mount({ onSubmit, atWorkspaceCwd: '/repo/primary' });
    act(() => latest!.setText('/init'));
    await vi.waitFor(() => expect(latest!.canSubmit).toBe(true));
    await act(async () => latest!.submitText());
    expect(accept).toEqual(expect.any(Function));

    currentWorkspace = { ...currentWorkspace, workspaceCwd: '/repo/other' };
    await mount({ atWorkspaceCwd: '/repo/other' });
    expect(loadInputHistory).toHaveBeenCalledTimes(2);
    expect(loadInputHistory.mock.calls[1][0]).toMatchObject({
      kind: 'prompt',
      workspaceId: '<primary>',
    });
    await act(async () => {
      accept?.();
      await Promise.resolve();
    });
    expect(recordInputHistory).not.toHaveBeenCalled();

    act(() => latest!.searchState.openHistorySearch());
    await act(async () => {
      resolvers[0]({
        notModified: false,
        kind: 'prompt',
        entries: ['old-main'],
        revision: 'old',
      });
      await Promise.resolve();
    });
    expect(latest!.searchState.searchMatches).not.toContain('old-main');
    await act(async () => {
      resolvers[1]({
        notModified: false,
        kind: 'prompt',
        entries: ['other-workspace'],
        revision: 'other',
      });
      await Promise.resolve();
    });
    expect(latest!.searchState.searchMatches).toContain('other-workspace');
  });

  // 【補足】A → B → A と切り替えたとき、応答が順不同で返っても最新の A のリクエストだけを
  // 正とする。responses[i] は i 番目の loadInputHistory 呼び出しを解決する関数。
  // 呼び出し順: 0=最初の A、1=B、2=新しい A、3=パネルを開いたときの A、4=予約された追加取得。
  it('keeps the latest A request authoritative across A → B → A switches', async () => {
    const responses: Array<(value: DaemonInputHistoryResult) => void> = [];
    const loadInputHistory = vi.fn(
      () =>
        new Promise<DaemonInputHistoryResult>((resolve) => {
          responses.push(resolve);
        }),
    );
    const snapshot = (
      entries: string[],
      revision: string,
    ): DaemonInputHistoryResult => ({
      notModified: false,
      kind: 'prompt',
      entries,
      revision,
    });
    currentWorkspace = {
      workspaceCwd: '/repo/a',
      capabilities: {
        features: ['workspace_input_history', 'workspace_qualified_rest_core'],
        workspaces: [
          { id: 'ws-a', cwd: '/repo/a', trusted: true },
          { id: 'ws-b', cwd: '/repo/b', trusted: true },
        ],
      },
      actions: { loadInputHistory },
      client: makeFakeClient(),
    };
    const select = async (workspaceCwd: string) => {
      currentWorkspace = { ...currentWorkspace, workspaceCwd };
      await mount({
        composerScopeKey: workspaceCwd,
        atWorkspaceCwd: workspaceCwd,
      });
    };
    const settle = async (
      index: number,
      entries: string[],
      revision: string,
    ) => {
      await act(async () => {
        responses[index](snapshot(entries, revision));
        await Promise.resolve();
      });
    };

    await select('/repo/a');
    await select('/repo/b');
    await select('/repo/a');
    expect(loadInputHistory).toHaveBeenCalledTimes(3);

    // The new A wins, even though the older A carries the same target key.
    // 古い A も同じ targetKey を持っているが、勝つのは新しい A。
    await settle(2, ['old', 'new'], 'new-a');
    act(() => latest!.searchState.openHistorySearch());
    expect(loadInputHistory).toHaveBeenCalledTimes(4);
    expect(latest!.searchState.searchMatches).toEqual(['new', 'old']);

    // An older A must neither apply its snapshot nor clear the newest GET.
    // 古い A は、自分のスナップショットを適用してはならず、最新の GET（実行中の記録）を消してもならない。
    // 【補足】実行中の記録が残っているので、SSE 通知が来ても新たな取得は始めず予約に回る（呼び出し回数は 4 のまま）。
    await settle(0, ['stale'], 'stale-a');
    await act(async () => {
      publishSidechannelRemotePrompt({
        sessionId: 'session-shared',
        kind: 'prompt',
        baseSeq: 1,
      });
      await Promise.resolve();
    });
    expect(loadInputHistory).toHaveBeenCalledTimes(4);
    expect(latest!.searchState.searchMatches).toEqual(['new', 'old']);

    // The unrelated B response is ignored; the queued current A is refreshed once.
    // 無関係な B の応答は無視され、予約されていた現在の A の再取得が 1 回だけ行われる。
    await settle(1, ['other-workspace'], 'b');
    await settle(3, ['old', 'new', 'latest'], 'latest-a');
    expect(latest!.searchState.searchMatches).toEqual(['latest', 'new', 'old']);
    await vi.waitFor(() => expect(loadInputHistory).toHaveBeenCalledTimes(5));
    await act(async () => {
      responses[4]({ notModified: true, kind: 'prompt' });
      await Promise.resolve();
    });
  });
});
