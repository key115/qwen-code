/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
//
// "Update Now" flow (issue #11884): the detail view must surface a busy line
// while the update runs, and a successful update must stop the menu offering
// "Update Now" — both for the visible mount and after leaving/re-entering the
// detail view, which remounts the view and re-reads the parent's update-state
// map.
//
// Unlike ExtensionActionsView.test.tsx, this suite drives the real
// PluginDetailView / RadioButtonSelect through stdin instead of mocking them,
// and wraps the view in a harness that mirrors InstalledTab's wiring: the
// update state comes from the app's `extensionsUpdateState` map (held here by
// the real reducer), so a remount re-supplies whatever the map still says.
//
// 日本語
// 「Update Now」（今すぐ更新）フローのテスト（issue #11884）: 詳細画面は更新の実行中に
// 処理中であることを示す行（busy line）を表示しなければならない。また更新が成功したら、
// メニューは「Update Now」を出さなくなる必要がある。これは表示中のマウントでも、
// 詳細画面を離れて戻った後（ビューが再マウントされ、親の更新状態マップを読み直す）でも同様。
//
// ExtensionActionsView.test.tsx と異なり、このテストは PluginDetailView / RadioButtonSelect を
// モック化せず本物を stdin 経由で操作する。さらにビューを InstalledTab の配線を模した
// ハーネス（Harness）で包む: 更新状態はアプリの `extensionsUpdateState` マップ（ここでは本物の
// reducer が保持）から来るので、再マウント時にはマップに残っている値が改めて渡される。
//
// 【補足】このファイルの役割:
// ExtensionActionsView.tsx の「更新」操作まわりの UI 状態遷移を検証する。主な観点は
// 1. 更新中は二重実行を防ぐ（2 回目の Enter を無視）
// 2. 成功後は再マウントしても「Update Now」を出さない（親マップの古い状態を再利用しない）
// 3. 失敗時はメニューを維持し、カーソルも「Update Now」に戻す
// 4. 行が消えてもカーソル位置を保つ（先頭の Disable に飛んで誤操作させない）
// 5. 更新が固まったら Esc で中断（AbortSignal）できる
// 6. マネージャーが確定した最終状態（警告あり/再起動が必要 等）をそのまま親へ伝える

import { act, useReducer, useRef } from 'react';
import { render } from 'ink-testing-library';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import {
  ExtensionUpdateState,
  type Config,
  type Extension,
} from '@qwen-code/qwen-code-core';
import { KeypressProvider } from '../../../contexts/KeypressContext.js';
import {
  extensionUpdatesReducer,
  initialExtensionUpdatesState,
} from '../../../state/extensions.js';
import type { StatusMessage } from '../ExtensionsManagerDialog.js';
import { ExtensionActionsView } from './ExtensionActionsView.js';

// 【補足】上下矢印キーの ANSI エスケープシーケンス。stdin に書き込んでキー操作を再現する。
const ARROW_DOWN = '\u001B[B';
const ARROW_UP = '\u001B[A';

const extension = {
  id: 'demo-id',
  name: 'demo',
  version: '1.0.0',
  path: '/extensions/demo',
  isActive: true,
  installMetadata: { type: 'git', source: 'owner/demo' },
  mcpServers: {},
  commands: [],
  skills: [],
  agents: [],
  resolvedSettings: [],
  config: {},
  contextFiles: [],
} as unknown as Extension;

// 【補足】ExtensionManager のモック。updateExtension の挙動（成功・失敗・停止）はテストごとに
// mockImplementation で与える。disableExtension は「誤って先頭行 Disable が実行されていないか」の
// 検証に使う。
function createManager() {
  return {
    isFavorite: vi.fn(() => false),
    getExtensionScope: vi.fn(() => 'user' as const),
    updateExtension: vi.fn(),
    disableExtension: vi.fn(async () => ({ warnings: [] })),
  };
}

// 【補足】外から resolve / reject できる Promise を作るヘルパー（Deferred パターン）。
// 「更新処理が実行中のまま止まっている」状態を作り、任意のタイミングで完了させるために使う。
// `let resolve!:` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】テストからハーネスを外部操作するためのハンドル。remount / setState は
// Harness の描画中に実体が差し込まれる（controlsRef.current への代入）。
interface HarnessControls {
  /** Simulates leaving the detail view and re-entering it (a fresh mount). （詳細画面を離れて戻る操作＝新規マウントを模擬する） */
  remount: () => void;
  /** Simulates the app's own background update check landing a new state. （アプリ自身のバックグラウンド更新チェックが新しい状態を反映したことを模擬する） */
  setState: (state: ExtensionUpdateState) => void;
  /** The view's request to leave the detail view (InstalledTab's goToList). （ビューからの「詳細画面を離れる」要求。InstalledTab の goToList に相当） */
  onExit: ReturnType<typeof vi.fn>;
}

/**
 * Mirrors InstalledTab: the view's `updateState` comes from the parent map and
 * the view reports resolved states back into it.
 *
 * 日本語
 * InstalledTab の構成を再現する: ビューの `updateState` は親のマップから渡され、
 * ビューは確定した状態をそのマップへ報告し返す。
 * 【補足】
 * - useReducer(extensionUpdatesReducer) で本物の reducer を使い、demo を「更新あり」で初期化する
 * - mount カウンターを key に渡すことで、remount() 時に ExtensionActionsView を作り直す
 *   （React は key が変わると別コンポーネントとして破棄・再生成する）
 * - onUpdateStateChange で受けた状態を SET_STATE で親マップに書き戻す
 */
function Harness({
  manager,
  onStatus,
  controls,
  onAdopt,
}: {
  manager: ReturnType<typeof createManager>;
  onStatus: (status: StatusMessage | null) => void;
  controls: HarnessControls;
  /** Observes what the view reports as the state the update settled on. （更新が最終的に落ち着いた状態としてビューが報告した値を観測する） */
  onAdopt?: (name: string, state: string) => void;
}) {
  const [map, dispatch] = useReducer(extensionUpdatesReducer, {
    ...initialExtensionUpdatesState,
    extensionStatuses: new Map([
      [
        extension.name,
        { status: ExtensionUpdateState.UPDATE_AVAILABLE, processed: true },
      ],
    ]),
  });
  const [mount, setMount] = useReducer((count: number) => count + 1, 0);
  const controlsRef = useRef(controls);
  controlsRef.current.remount = () => setMount();
  controlsRef.current.setState = (state: ExtensionUpdateState) =>
    dispatch({ type: 'SET_STATE', payload: { name: extension.name, state } });

  const config = {
    getExtensionManager: () => manager,
  } as unknown as Config;

  return (
    <KeypressProvider kittyProtocolEnabled={false}>
      <ExtensionActionsView
        key={mount}
        config={config}
        extension={extension}
        isActive
        updateState={map.extensionStatuses.get(extension.name)?.status}
        onStatus={onStatus}
        onReload={vi.fn()}
        onExit={controls.onExit}
        onUpdateStateChange={(name, state) => {
          onAdopt?.(name, state);
          dispatch({ type: 'SET_STATE', payload: { name, state } });
        }}
      />
    </KeypressProvider>
  );
}

// 【補足】ハーネスを描画し、lastFrame / stdin と外部操作用の controls を返す。
// controls の remount / setState は初期値が空関数で、Harness の描画時に本物へ差し替わる。
function renderDetail(
  manager: ReturnType<typeof createManager>,
  onStatus: (status: StatusMessage | null) => void = vi.fn(),
  onAdopt?: (name: string, state: string) => void,
) {
  const controls: HarnessControls = {
    remount: () => {},
    setState: () => {},
    onExit: vi.fn(),
  };
  const { lastFrame, stdin } = render(
    <Harness
      manager={manager}
      onStatus={onStatus}
      controls={controls}
      onAdopt={onAdopt}
    />,
  );
  return { lastFrame, stdin, controls };
}

async function selectUpdateNow(
  stdin: { write: (data: string) => void },
  lastFrame: () => string | undefined,
): Promise<void> {
  await waitFor(() => expect(lastFrame()).toContain('Update Now'));
  // Actions: Disable, Add to Favorites, Change scope, Mark for Update,
  // Update Now — the update entry sits at index 4.
  // （訳）操作メニューは Disable、Add to Favorites、Change scope、Mark for Update、
  // Update Now の順で、更新項目はインデックス 4。だから下矢印 4 回 + Enter で選ぶ。
  for (let i = 0; i < 4; i++) {
    stdin.write(ARROW_DOWN);
  }
  stdin.write('\r');
}

/** The label of the row the list is pointing at, read off its `›` marker. （一覧のカーソルが指している行のラベル。`›` マーカーの付いた行から読み取る） */
function cursorRow(lastFrame: () => string | undefined): string {
  const line = lastFrame()
    ?.split('\n')
    .find((row) => row.includes('›'));
  return line?.replace('›', '').trim() ?? '';
}

describe('ExtensionActionsView update flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】更新の実行中は「Updating demo...」を表示し、その間の 2 回目の Enter で
  // updateExtension が再度呼ばれない（並行更新が起きない）こと。
  // deferred の pending を resolve するまで更新は完了しないので、実行中状態を観察できる。
  it('shows a busy line while the update runs and ignores a second Enter', async () => {
    const manager = createManager();
    const pending = deferred<{ warnings?: unknown[] }>();
    manager.updateExtension.mockImplementation(
      async (
        ext: Extension,
        _state: ExtensionUpdateState,
        callback: (name: string, state: ExtensionUpdateState) => void,
      ) => {
        callback(ext.name, ExtensionUpdateState.UPDATING);
        await pending.promise;
        callback(ext.name, ExtensionUpdateState.UPDATED);
        return {
          name: ext.name,
          originalVersion: '1.0.0',
          updatedVersion: '1.0.1',
        };
      },
    );
    const { lastFrame, stdin } = renderDetail(manager);

    await selectUpdateNow(stdin, lastFrame);

    await waitFor(() => expect(manager.updateExtension).toHaveBeenCalledOnce());
    expect(lastFrame()).toContain('Updating demo...');

    // The action list (and its focused select) is gone while the update runs,
    // so a second Enter cannot start a concurrent update.
    // （訳）更新中は操作一覧（とフォーカス中の選択 UI）が消えているので、
    // 2 回目の Enter で並行して更新が始まることはない。
    // 【補足】`await act(async () => {})` は保留中の state 更新・Effect を流し切るための空 act。
    stdin.write('\r');
    await act(async () => {});
    expect(manager.updateExtension).toHaveBeenCalledOnce();

    await act(async () => {
      pending.resolve({});
    });
    await waitFor(() => expect(lastFrame()).not.toContain('Updating demo...'));
  });

  // 【補足】更新が成功したら「Update Now」が消えて success ステータスが出ること、
  // さらに再マウント後も（親マップに古い「更新あり」が残っていて）復活しないことを検証する。
  it('stops offering "Update Now" after a successful update', async () => {
    const manager = createManager();
    manager.updateExtension.mockImplementation(
      async (
        ext: Extension,
        _state: ExtensionUpdateState,
        callback: (name: string, state: ExtensionUpdateState) => void,
      ) => {
        callback(ext.name, ExtensionUpdateState.UPDATING);
        callback(ext.name, ExtensionUpdateState.UPDATED);
        return {
          name: ext.name,
          originalVersion: '1.0.0',
          updatedVersion: '1.0.1',
        };
      },
    );
    const statuses: Array<StatusMessage | null> = [];
    const { lastFrame, stdin, controls } = renderDetail(manager, (status) =>
      statuses.push(status),
    );

    await selectUpdateNow(stdin, lastFrame);

    await waitFor(() => expect(lastFrame()).not.toContain('Update Now'));
    expect(statuses).toContainEqual({
      type: 'success',
      text: 'Updated "demo".',
    });

    // Leaving the detail view and coming back remounts the view; the parent
    // map must not re-supply the superseded "update available" state.
    // （訳）詳細画面を離れて戻るとビューは再マウントされる。このとき親のマップが、
    // 既に古くなった「更新あり」の状態を渡し直してはならない。
    await act(async () => {
      controls.remount();
    });
    await waitFor(() => expect(lastFrame()).toContain('Mark for Update'));
    expect(lastFrame()).not.toContain('Update Now');
  });

  // 【補足】更新が失敗（ERROR を通知して例外）した場合は error ステータスを出し、
  // 更新はまだ必要なので「Update Now」を残すこと。さらに再表示された一覧のカーソルが
  // 「Update Now」に戻っており、そのまま Enter すると再試行（2 回目の updateExtension）になり、
  // 先頭行の Disable が誤って実行されないことも確認する。
  it('keeps offering "Update Now" when the update fails', async () => {
    const manager = createManager();
    const pending = deferred<void>();
    manager.updateExtension.mockImplementation(
      async (
        ext: Extension,
        _state: ExtensionUpdateState,
        callback: (name: string, state: ExtensionUpdateState) => void,
      ) => {
        callback(ext.name, ExtensionUpdateState.UPDATING);
        // Keep the update in flight long enough for the busy line to paint, so
        // the action list really is unmounted and remounted here.
        // （訳）処理中の行が描画されるまで更新を実行中のままにしておく。これにより
        // 操作一覧が本当にいったんアンマウントされ、ここで再マウントされる。
        await pending.promise;
        callback(ext.name, ExtensionUpdateState.ERROR);
        throw new Error('swap failed');
      },
    );
    const statuses: Array<StatusMessage | null> = [];
    const { lastFrame, stdin } = renderDetail(manager, (status) =>
      statuses.push(status),
    );

    await selectUpdateNow(stdin, lastFrame);
    await waitFor(() => expect(lastFrame()).toContain('Updating demo...'));

    await act(async () => {
      pending.resolve();
    });
    await waitFor(() =>
      expect(statuses).toContainEqual({ type: 'error', text: 'swap failed' }),
    );
    // The extension still has an update pending, so the menu must keep it.
    // （訳）拡張にはまだ未適用の更新があるので、メニューはそれを残さなければならない。
    await waitFor(() => expect(lastFrame()).toContain('Update Now'));

    // The busy line unmounted the action list and it is remounted here with the
    // same rows, so the cursor has to come back on "Update Now" too: a bare
    // Enter retries the update instead of running the row that sits first.
    // （訳）処理中の行で操作一覧はアンマウントされ、ここで同じ行構成のまま再マウントされる。
    // そのためカーソルも「Update Now」に戻っていなければならない。そうすれば素の Enter で
    // 先頭の行を実行するのではなく、更新が再試行される。
    stdin.write('\r');
    await waitFor(() =>
      expect(manager.updateExtension).toHaveBeenCalledTimes(2),
    );
    expect(manager.disableExtension).not.toHaveBeenCalled();
  });

  // 【補足】一覧がマウントされたまま行が 1 つ消えても（バックグラウンドの更新チェックで
  // 「Update Now」が消える）、カーソルはユーザーが選んでいた行（Mark for Update）に留まること。
  // 手順: 更新失敗で一覧が再表示 → ↑ で Mark for Update へ → setState(UPDATED) で Update Now が消える →
  // カーソルが動いていないこと → さらに ↑ + Enter で Change scope が実行され、Disable は呼ばれないこと。
  // カーソルが先頭に飛ぶと、確認なしで実行される Disable を誤って押してしまう危険がある。
  it('keeps the cursor on its row when a row disappears under the mounted list', async () => {
    const manager = createManager();
    const pending = deferred<void>();
    manager.updateExtension.mockImplementation(
      async (
        ext: Extension,
        _state: ExtensionUpdateState,
        callback: (name: string, state: ExtensionUpdateState) => void,
      ) => {
        callback(ext.name, ExtensionUpdateState.UPDATING);
        // Held in flight long enough for the busy line to paint, so the action
        // list really is unmounted and remounted by the time it fails.
        // （訳）処理中の行が描画されるまで実行中のままにし、失敗する時点で操作一覧が
        // 本当にアンマウント→再マウントされているようにする。
        await pending.promise;
        callback(ext.name, ExtensionUpdateState.ERROR);
        throw new Error('swap failed');
      },
    );
    const { lastFrame, stdin, controls } = renderDetail(manager);

    await selectUpdateNow(stdin, lastFrame);
    await act(async () => {
      pending.resolve();
    });
    // The list is back, seeded with the row the user activated.
    // （訳）一覧が戻り、カーソルの初期位置（seed）はユーザーが実行した行になっている。
    await waitFor(() => expect(lastFrame()).toContain('Update Now'));
    expect(cursorRow(lastFrame)).toBe('Update Now');

    // Move off it. From here on the list is NOT remounted — the only thing that
    // changes is the row set itself.
    // （訳）そこから離れる。ここから先は一覧は再マウントされず、変わるのは行の集合だけ。
    stdin.write(ARROW_UP);
    await act(async () => {});
    expect(cursorRow(lastFrame)).toBe('Mark for Update');

    // The app's own background check lands and takes "Update Now" away under
    // the mounted list. The cursor seed must not be re-derived from the rows
    // now on screen: a changed seed reads as "move the cursor here" and would
    // drag the highlight to the first row instead.
    // （訳）アプリ自身のバックグラウンドチェックが反映され、マウント中の一覧から「Update Now」が
    // 消える。このときカーソルの初期位置を現在の行から算出し直してはならない。初期位置が変わると
    // 「カーソルをここへ移動せよ」と解釈され、ハイライトが先頭行に引きずられてしまう。
    await act(async () => {
      controls.setState(ExtensionUpdateState.UPDATED);
    });
    await waitFor(() => expect(lastFrame()).not.toContain('Update Now'));
    expect(cursorRow(lastFrame)).toBe('Mark for Update');

    // And the keys that follow must run the row under the cursor, one up from
    // here — not first-row "Disable", which `toggle` runs with no confirmation
    // step at all.
    // （訳）そして後続のキー操作は、カーソル下の行（ここから 1 つ上）を実行しなければならない。
    // 先頭行の「Disable」ではない。Disable は `toggle` 操作で、確認ステップなしで実行されてしまう。
    stdin.write(ARROW_UP);
    await act(async () => {});
    expect(cursorRow(lastFrame)).toBe('Change scope');
    stdin.write('\r');
    await waitFor(() =>
      expect(lastFrame()).toContain('Change scope for "demo":'),
    );
    expect(manager.disableExtension).not.toHaveBeenCalled();
  });

  // 【補足】更新が固まった（完了も失敗もしない）とき、Esc で中断できること。
  // updateExtension の第 5 引数の AbortSignal を捕まえ、abort されたら reject する Promise で
  // 「キャンセルされたときだけ終わる fetch」を再現している。検証内容:
  // 1. 実行中の Esc は画面を抜けず（onExit 未呼び出し）、signal.aborted が true になる
  // 2. 中断後は処理中表示が消え、error ステータスが出て、「Update Now」が残る（成功扱いしない）
  // 3. 対照実験: 何も実行中でないときの Esc は画面を抜ける（キー自体は届いていることの証明）
  it('cancels a stalled update on Escape instead of ignoring the key', async () => {
    const manager = createManager();
    let signal: AbortSignal | undefined;
    manager.updateExtension.mockImplementation(
      async (
        ext: Extension,
        _state: ExtensionUpdateState,
        callback: (name: string, state: ExtensionUpdateState) => void,
        _enableReloading?: boolean,
        abortSignal?: AbortSignal,
      ) => {
        signal = abortSignal;
        callback(ext.name, ExtensionUpdateState.UPDATING);
        // A fetch that stalls rather than fails, and that only settles when it
        // is cancelled — the shape the manager's own signal support exists for
        // (the git client hands the signal to the fetch underneath).
        // （訳）失敗するのではなく停止し、キャンセルされたときだけ決着する fetch。
        // マネージャー自身の signal 対応はまさにこの形のために存在する
        // （git クライアントが下層の fetch に signal を渡す）。
        await new Promise<never>((_resolve, reject) => {
          abortSignal?.addEventListener('abort', () =>
            reject(new Error('This operation was aborted')),
          );
        });
        return undefined;
      },
    );
    const statuses: Array<StatusMessage | null> = [];
    const { lastFrame, stdin, controls } = renderDetail(manager, (status) =>
      statuses.push(status),
    );

    await selectUpdateNow(stdin, lastFrame);
    await waitFor(() => expect(manager.updateExtension).toHaveBeenCalledOnce());
    expect(lastFrame()).toContain('Updating demo...');

    // Escape must reach the run, not be swallowed: leaving instead would
    // unmount the view while the update keeps running and let a second one
    // start from a fresh mount, so the guard's invariant is that Escape does
    // NOT exit here — it cancels the wait.
    // （訳）Esc は実行中の処理に届かなければならず、握りつぶされてはならない。ここで画面を抜けると、
    // 更新が走り続けたままビューがアンマウントされ、新しいマウントから 2 回目の更新が始められてしまう。
    // したがってガードの不変条件は「ここで Esc は画面を抜けない — 待機をキャンセルする」こと。
    // 【推測】300ms 待つのは、キー入力の処理（Esc 単独押しかの判定待ちを含む）を確実に終わらせるため。
    stdin.write('\x1b');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(signal?.aborted).toBe(true);
    expect(controls.onExit).not.toHaveBeenCalled();

    // The cancellation settles the operation, so the guard lifts: the busy line
    // goes away, the status line reports the failure, and the extension is
    // still offered as updatable (an aborted run must not read as success).
    // （訳）キャンセルで処理が決着するのでガードが外れる: 処理中の行が消え、ステータス行に失敗が
    // 表示され、拡張は引き続き更新可能として提示される（中断された実行を成功と見なしてはならない）。
    await waitFor(() => expect(lastFrame()).not.toContain('Updating demo...'));
    expect(statuses).toContainEqual({
      type: 'error',
      text: 'This operation was aborted',
    });
    expect(lastFrame()).toContain('Update Now');

    // Control: with nothing in flight, Escape does reach the view and leaves
    // the detail — so the assertion above is about the in-flight guard, not
    // about a keypress that never arrived.
    // （訳）対照確認: 実行中の処理が無ければ Esc はビューに届き、詳細画面を抜ける。つまり上の
    // アサーションは実行中ガードについてのものであり、キー入力がそもそも届いていなかったわけではない。
    stdin.write('\x1b');
    await waitFor(() => expect(controls.onExit).toHaveBeenCalledOnce());
  });

  // 【補足】it.each でパラメータ化したテスト（JUnit の @ParameterizedTest に相当）。
  // マネージャーが最終状態として UPDATED_WITH_WARNINGS（警告付き更新）や
  // UPDATED_NEEDS_RESTART（再起動が必要）を通知した場合、ビューは固定値の UPDATED ではなく
  // その状態をそのまま親（onAdopt / 親マップ）へ伝え、warning ステータスを出すこと。
  // タイトルの %s には各ケースの第 1 要素（状態名）が入る。
  it.each([
    [
      ExtensionUpdateState.UPDATED_WITH_WARNINGS,
      'Updated "demo" with warnings: extension_reload_failed: boom.',
    ],
    [
      ExtensionUpdateState.UPDATED_NEEDS_RESTART,
      'Updated "demo" with warnings: extension_reload_failed: boom.',
    ],
  ])(
    'adopts %s — the state the manager settled on — not a constant',
    async (settledState, expectedStatus) => {
      const manager = createManager();
      manager.updateExtension.mockImplementation(
        async (
          ext: Extension,
          _state: ExtensionUpdateState,
          callback: (name: string, state: ExtensionUpdateState) => void,
        ) => {
          callback(ext.name, ExtensionUpdateState.UPDATING);
          callback(ext.name, settledState);
          return {
            name: ext.name,
            originalVersion: '1.0.0',
            updatedVersion: '1.0.1',
            warnings: [
              { code: 'extension_reload_failed', error: 'boom' },
            ] as unknown[],
          };
        },
      );
      const statuses: Array<StatusMessage | null> = [];
      const adopted: Array<[string, string]> = [];
      const { lastFrame, stdin } = renderDetail(
        manager,
        (status) => statuses.push(status),
        (name, state) => adopted.push([name, state]),
      );

      await selectUpdateNow(stdin, lastFrame);

      // The app-level map (and the parent) must record the manager's terminal
      // state, not "updated": a restart/warning outcome that got flattened to
      // "updated" would be rendered as a success and never flagged as needing
      // attention.
      // （訳）アプリ全体のマップ（と親）は "updated" ではなく、マネージャーが確定した最終状態を
      // 記録しなければならない。再起動が必要／警告ありという結果が "updated" に平坦化されると、
      // 成功として表示され、対応が必要だと示されなくなってしまう。
      await waitFor(() => expect(adopted).toEqual([['demo', settledState]]));
      expect(statuses).toContainEqual({
        type: 'warning',
        text: expectedStatus,
      });
      await waitFor(() => expect(lastFrame()).not.toContain('Update Now'));
    },
  );
});
