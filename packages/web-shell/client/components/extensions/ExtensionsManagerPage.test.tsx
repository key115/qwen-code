/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

// 【補足】このファイルの役割: 拡張機能（extension）管理画面 ExtensionsManagerPage.tsx のコンポーネントテスト。
// 拡張機能の有効/無効（activation）はユーザー全体の既定（user スコープ）とワークスペース単位
// （workspace スコープ）の 2 段階で設定でき、変更後は daemon 側のセッションに反映させるため
// 「ランタイム再読み込み（refreshExtensionRuntime）」を投げる。このファイルでは主に次を検証する:
//   - activation 変更後の refresh の送り方（待たない・古い daemon には送らない・未信頼ワークスペースでは送らない）
//   - 非同期の refresh 失敗が遅れて届いたときに新しいメッセージを上書きしない（競合状態の制御）
//   - 新しい daemon での詳細情報の遅延読み込み（lazy details）と、古い応答の破棄
//   - 埋め込み表示時の戻る操作、workspaceCwd プロップによるワークスペースの切り替え
// 呼び出し元は App.tsx や plugins/PluginManagerPage.tsx。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】モックの状態をまとめて vi.hoisted() で作る。vi.mock のファクトリはファイル先頭に巻き上げられるため、
// そこから参照する値もこの方法で先に作っておく必要がある。
//   - workspaceHandle: workspaceByCwd(cwd) が返すワークスペース単位の API（拡張一覧・activation 設定・refresh）
//   - client: daemon クライアント（user スコープの既定 activation 設定、操作完了待ち）
//   - signals.extensionsVersion: 拡張機能イベントで増えるカウンタ（変わると画面が再読み込みする）
//   - workspace.capabilities.features: daemon が対応する機能フラグ。古い daemon の挙動をテストで切り替える
// `true as const` はリテラル型 true として扱わせる指定（boolean に広がらない）。
const state = vi.hoisted(() => {
  const activationHandle = { accepted: true as const, operationId: 'activate' };
  const refreshHandle = { accepted: true as const, operationId: 'refresh' };
  const workspaceHandle = {
    workspaceExtensions: vi.fn(),
    setExtensionActivation: vi.fn(),
    clearExtensionActivation: vi.fn(),
    refreshExtensionRuntime: vi.fn(),
  };
  const client = {
    workspaceByCwd: vi.fn(() => workspaceHandle),
    setExtensionDefaultActivation: vi.fn(),
    waitForExtensionOperation: vi.fn(),
  };
  return {
    activationHandle,
    refreshHandle,
    workspaceHandle,
    client,
    signals: { extensionsVersion: 0 },
    actions: {
      loadExtensionSummaries: vi.fn(),
      loadExtensionDetails: vi.fn(),
      loadExtensionsStatus: vi.fn(),
      activeExtensionOperations: vi.fn(),
      extensionOperationStatus: vi.fn(),
    },
    workspace: {
      workspaceCwd: '/work/primary',
      client,
      capabilities: {
        features: ['extension_activation_explicit_refresh'],
      },
    },
  };
});

// 【補足】daemon 接続用の React フック群を、上で作った state を返すモックに置き換える。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({ clientId: 'client-1' }),
  useWorkspace: () => state.workspace,
  useWorkspaceActions: () => state.actions,
  useWorkspaceEventSignals: () => state.signals,
}));

const { ExtensionsManagerPage } = await import('./ExtensionsManagerPage');
const { I18nProvider } = await import('../../i18n');

let container: HTMLDivElement;
let root: Root;

// 【補足】ページを描画し、拡張「Demo」のカードが表示される（初回読み込み完了）まで待つヘルパー。
async function renderPage(): Promise<void> {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <ExtensionsManagerPage onClose={vi.fn()} />
      </I18nProvider>,
    );
  });
  await vi.waitFor(() => {
    expect(container.querySelector('[aria-label="Demo"]')).not.toBeNull();
  });
}

// 【補足】表示テキストが完全一致するボタンを 1 つだけ探す。複数・0 件ならアサーションで失敗させる。
function findButton(label: string): HTMLButtonElement {
  const matches = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button'),
  ).filter((button) => button.textContent?.trim() === label);
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

// 【補足】Demo の詳細を開き、user（1 つ目）または workspace（2 つ目）のコンボボックスから
// 指定ラベル（Enabled/Disabled など）の選択肢を選ぶヘルパー。選択肢はポータルで body 直下に
// 描画されるため document.body から探す。
async function chooseActivation(
  scope: 'user' | 'workspace',
  label: string,
): Promise<void> {
  // The detail panel replaces the card list once an extension is selected.
  // 拡張機能を選択すると、カード一覧は詳細パネルに置き換わる。
  // 【補足】既に詳細表示中ならカードは存在しないので、クリックを省略する。
  const card = container.querySelector<HTMLElement>('[aria-label="Demo"]');
  if (card) {
    await act(async () => {
      card.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }
  const triggers = container.querySelectorAll<HTMLElement>('[role="combobox"]');
  expect(triggers).toHaveLength(2);
  await act(async () => triggers[scope === 'user' ? 0 : 1]!.click());
  const option = Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="option"]'),
  ).find((candidate) => candidate.textContent?.trim() === label);
  expect(option).toBeDefined();
  await act(async () => {
    option!.click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

// 【補足】各テスト前にモックを初期状態（拡張 demo が 1 つ、信頼済みワークスペース、操作は成功）にリセットする。
// mockReset() は呼び出し履歴と実装の両方を消し、mockClear() は履歴だけを消す。
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  state.signals.extensionsVersion = 0;
  state.actions.loadExtensionSummaries.mockReset();
  state.actions.loadExtensionDetails.mockReset();
  state.workspace.capabilities.features = [
    'extension_activation_explicit_refresh',
  ];
  state.workspaceHandle.workspaceExtensions.mockReset().mockResolvedValue({
    v: 1,
    workspaceId: 'primary',
    workspaceCwd: '/work/primary',
    trusted: true,
    desiredGeneration: 1,
    appliedGeneration: 1,
    extensions: [
      {
        extensionId: 'a'.repeat(64),
        name: 'demo',
        version: '1.0.0',
        defaultActivation: 'enabled',
        workspaceActivation: null,
        effectiveActivation: 'enabled',
        activationSource: 'default',
      },
    ],
  });
  state.workspaceHandle.setExtensionActivation
    .mockReset()
    .mockResolvedValue(state.activationHandle);
  state.workspaceHandle.clearExtensionActivation.mockReset();
  state.workspaceHandle.refreshExtensionRuntime
    .mockReset()
    .mockResolvedValue(state.refreshHandle);
  state.client.workspaceByCwd.mockClear();
  state.client.setExtensionDefaultActivation
    .mockReset()
    .mockResolvedValue(state.activationHandle);
  state.client.waitForExtensionOperation.mockReset().mockResolvedValue({
    v: 1,
    operationId: 'activate',
    operation: 'activation',
    status: 'succeeded',
    createdAt: 1,
    updatedAt: 2,
    result: { status: 'disabled', name: 'demo' },
  });
  state.actions.loadExtensionsStatus.mockReset().mockResolvedValue({
    v: 1,
    workspaceCwd: '/work/primary',
    initialized: true,
    extensions: [
      {
        kind: 'extension',
        id: 'a'.repeat(64),
        name: 'demo',
        displayName: 'Demo',
        version: '1.0.0',
        isActive: true,
        path: '/extensions/demo',
        capabilities: {
          mcpServerCount: 0,
          skillCount: 0,
          agentCount: 0,
          hookCount: 0,
          commandCount: 0,
          contextFileCount: 0,
          channelCount: 0,
          hasSettings: false,
        },
      },
    ],
  });
  state.actions.activeExtensionOperations.mockReset().mockResolvedValue({
    v: 1,
    operations: [],
  });
  state.actions.extensionOperationStatus.mockReset();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

// 【補足】activation 変更後のセッション refresh の送信条件と、失敗メッセージの表示・競合制御を検証するグループ。
describe('ExtensionsManagerPage activation refresh', () => {
  // 【補足】refresh は投げっぱなし（完了を待たない）で、ページ操作（コンボボックス）がブロックされないことを検証。
  it('submits a workspace refresh without polling or blocking the page', async () => {
    // A refresh that never settles keeps the page busy if it is awaited.
    // 決して完了しない refresh を await してしまうと、ページがビジー状態のままになる。
    state.workspaceHandle.refreshExtensionRuntime.mockReturnValue(
      new Promise(() => {}),
    );
    await renderPage();
    await chooseActivation('workspace', 'Disabled');

    // No client id: the workspace-qualified route validates a supplied id
    // against only the targeted runtime, then discards it.
    // クライアント id は渡さない: ワークスペース指定のルートは、渡された id を対象の
    // ランタイムに対してのみ検証し、その後は捨ててしまうため。
    await vi.waitFor(() => {
      expect(
        state.workspaceHandle.refreshExtensionRuntime,
      ).toHaveBeenCalledWith();
    });
    expect(state.client.waitForExtensionOperation).toHaveBeenCalledOnce();
    expect(state.client.waitForExtensionOperation).toHaveBeenCalledWith(
      state.activationHandle,
    );
    expect(
      container.querySelectorAll<HTMLButtonElement>('[role="combobox"]')[1]!
        .disabled,
    ).toBe(false);
  });

  // 【補足】user スコープ（全体既定）を変更した場合でも、refresh は現在のワークスペースにだけ送ることを検証。
  it('refreshes only the current workspace after a global activation', async () => {
    await renderPage();
    await chooseActivation('user', 'Disabled');

    expect(state.client.setExtensionDefaultActivation).toHaveBeenCalledWith(
      'a'.repeat(64),
      'disabled',
    );
    expect(state.client.workspaceByCwd).toHaveBeenLastCalledWith(
      '/work/primary',
    );
    expect(
      state.workspaceHandle.refreshExtensionRuntime,
    ).toHaveBeenCalledWith();
  });

  // 【補足】機能フラグ extension_activation_explicit_refresh を持たない古い daemon には refresh を送らないことを検証
  // （古い daemon は activation 時に自前で反映するため、と思われる【推測】）。
  it('does not submit an extra refresh to an older daemon', async () => {
    state.workspace.capabilities.features = [];
    await renderPage();
    await chooseActivation('workspace', 'Disabled');

    expect(
      state.workspaceHandle.refreshExtensionRuntime,
    ).not.toHaveBeenCalled();
  });

  // 【補足】先の refresh が遅れて失敗しても、後から行った変更の結果メッセージを上書きしない
  // （refresh 失敗は追記として表示される）ことを検証。手動で reject できる Promise で順序を制御する。
  it('keeps the newer mutation message when an earlier refresh rejects late', async () => {
    let rejectRefresh: ((error: Error) => void) | undefined;
    state.workspaceHandle.refreshExtensionRuntime.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectRefresh = reject;
      }),
    );
    await renderPage();
    await chooseActivation('workspace', 'Disabled');
    await vi.waitFor(() => {
      expect(state.workspaceHandle.refreshExtensionRuntime).toHaveBeenCalled();
    });

    state.client.waitForExtensionOperation.mockResolvedValue({
      v: 1,
      operationId: 'activate',
      operation: 'activation',
      status: 'failed',
      createdAt: 1,
      updatedAt: 2,
      error: 'boom-later-mutation',
    });
    await chooseActivation('workspace', 'Enabled');
    await vi.waitFor(() => {
      expect(container.textContent).toContain('boom-later-mutation');
    });

    await act(async () => {
      rejectRefresh!(new Error('boom-stale-refresh'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('boom-later-mutation');
    expect(container.textContent).toContain('session refresh failed');
  });

  // 【補足】実行中の refresh 操作を「キュー済みの変更操作」と誤認して画面をロックしないことを検証。
  it('does not adopt an in-flight refresh as a pending mutation', async () => {
    const running = {
      v: 1 as const,
      operationId: 'refresh-1',
      operation: 'refresh',
      status: 'running' as const,
      phase: 'reconciling' as const,
      createdAt: 1,
      updatedAt: 2,
    };
    state.actions.activeExtensionOperations.mockResolvedValue({
      v: 1,
      operations: [running],
    });
    state.actions.extensionOperationStatus.mockResolvedValue(running);
    await renderPage();

    expect(container.textContent).not.toContain('Extension action queued');
    expect(findButton('Add').disabled).toBe(false);

    await chooseActivation('workspace', 'Disabled');
    expect(state.workspaceHandle.setExtensionActivation).toHaveBeenCalledOnce();
  });

  // 【補足】古い refresh の失敗が遅れて届いても、拡張一覧（カタログ）の読み込みエラー表示を消さないことを検証。
  it('keeps the catalog load error when a stale refresh rejects', async () => {
    let rejectRefresh: ((error: Error) => void) | undefined;
    state.workspaceHandle.refreshExtensionRuntime.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectRefresh = reject;
      }),
    );
    await renderPage();
    await chooseActivation('workspace', 'Disabled');
    await vi.waitFor(() => {
      expect(state.workspaceHandle.refreshExtensionRuntime).toHaveBeenCalled();
    });

    // The catalog error banner only renders in the list view.
    // カタログのエラーバナーは一覧画面でのみ表示される。
    await act(async () => {
      findButton('Manage Extensions').click();
    });
    state.actions.loadExtensionsStatus.mockRejectedValue(
      new Error('catalog-reload-failed'),
    );
    await act(async () => {
      findButton('Refresh').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain('catalog-reload-failed');
    });

    await act(async () => {
      rejectRefresh!(new Error('boom-stale-refresh'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('catalog-reload-failed');
    expect(container.textContent).toContain('session refresh failed');
  });

  // 【補足】refresh 失敗のバナーは、別の操作（一覧の Refresh）や新たな activation の開始で消えることを検証。
  it('clears a stale refresh failure when a new activation starts', async () => {
    state.workspaceHandle.refreshExtensionRuntime.mockRejectedValueOnce(
      new Error('refresh unavailable'),
    );
    await renderPage();
    await chooseActivation('workspace', 'Disabled');
    await vi.waitFor(() => {
      expect(container.textContent).toContain('session refresh failed');
    });

    // A non-activation action retires the banner as well.
    // activation 以外の操作でもバナーは片付けられる。
    await act(async () => {
      findButton('Manage Extensions').click();
    });
    await act(async () => {
      findButton('Refresh').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('session refresh failed');

    state.workspaceHandle.refreshExtensionRuntime.mockReturnValue(
      new Promise(() => {}),
    );
    await chooseActivation('workspace', 'Enabled');
    expect(container.textContent).not.toContain('session refresh failed');
  });

  // 【補足】refresh の送信が失敗しても activation 自体は成功扱いとし、「成功したが refresh に失敗」と表示することを検証。
  it('keeps activation successful when refresh submission fails', async () => {
    state.workspaceHandle.refreshExtensionRuntime.mockRejectedValue(
      new Error('refresh unavailable'),
    );
    await renderPage();
    await chooseActivation('workspace', 'Disabled');

    await vi.waitFor(() => {
      expect(container.textContent).toContain(
        'Extension action succeeded, but session refresh failed: refresh unavailable',
      );
    });
    expect(state.workspaceHandle.setExtensionActivation).toHaveBeenCalledOnce();
    expect(state.client.waitForExtensionOperation).toHaveBeenCalledOnce();
  });

  // 【補足】未信頼（trusted: false）のワークスペースではセッション refresh を送らないことを検証
  // （未信頼ワークスペースでは拡張のランタイムを読み込まないため【推測】）。
  it('skips the session refresh when the workspace is not trusted', async () => {
    state.workspaceHandle.workspaceExtensions.mockResolvedValue({
      v: 1,
      workspaceId: 'primary',
      workspaceCwd: '/work/primary',
      trusted: false,
      desiredGeneration: 1,
      appliedGeneration: 1,
      extensions: [
        {
          extensionId: 'a'.repeat(64),
          name: 'demo',
          version: '1.0.0',
          defaultActivation: 'enabled',
          workspaceActivation: null,
          effectiveActivation: 'enabled',
          activationSource: 'default',
        },
      ],
    });
    await renderPage();
    await chooseActivation('user', 'Disabled');

    // The success message renders only after the refresh call site, so a
    // refresh that would happen could not arrive after this assertion.
    // 成功メッセージは refresh の呼び出し箇所より後でしか表示されないので、
    // もし refresh が行われるなら、このアサーションより後に届くことはありえない。
    // 【補足】つまり成功表示を待ってから「refresh が呼ばれていない」ことを確認すれば、取りこぼしなく検証できる。
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Extension "demo" disabled.');
    });
    expect(state.client.setExtensionDefaultActivation).toHaveBeenCalledWith(
      'a'.repeat(64),
      'disabled',
    );
    expect(
      state.workspaceHandle.refreshExtensionRuntime,
    ).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('session refresh failed');
  });

  // 【補足】refresh 失敗バナーは失敗を起こした拡張（demo）の詳細にのみ表示し、別の拡張（other）では出さないことを検証。
  it('confines the refresh failure banner to the extension that triggered it', async () => {
    state.actions.loadExtensionsStatus.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/primary',
      initialized: true,
      extensions: [
        {
          kind: 'extension',
          id: 'a'.repeat(64),
          name: 'demo',
          displayName: 'Demo',
          version: '1.0.0',
          isActive: true,
          path: '/extensions/demo',
          capabilities: {
            mcpServerCount: 0,
            skillCount: 0,
            agentCount: 0,
            hookCount: 0,
            commandCount: 0,
            contextFileCount: 0,
            channelCount: 0,
            hasSettings: false,
          },
        },
        {
          kind: 'extension',
          id: 'b'.repeat(64),
          name: 'other',
          displayName: 'Other',
          version: '2.0.0',
          isActive: true,
          path: '/extensions/other',
          capabilities: {
            mcpServerCount: 0,
            skillCount: 0,
            agentCount: 0,
            hookCount: 0,
            commandCount: 0,
            contextFileCount: 0,
            channelCount: 0,
            hasSettings: false,
          },
        },
      ],
    });
    state.workspaceHandle.workspaceExtensions.mockResolvedValue({
      v: 1,
      workspaceId: 'primary',
      workspaceCwd: '/work/primary',
      trusted: true,
      desiredGeneration: 1,
      appliedGeneration: 1,
      extensions: [
        {
          extensionId: 'a'.repeat(64),
          name: 'demo',
          version: '1.0.0',
          defaultActivation: 'enabled',
          workspaceActivation: null,
          effectiveActivation: 'enabled',
          activationSource: 'default',
        },
        {
          extensionId: 'b'.repeat(64),
          name: 'other',
          version: '2.0.0',
          defaultActivation: 'enabled',
          workspaceActivation: null,
          effectiveActivation: 'enabled',
          activationSource: 'default',
        },
      ],
    });
    state.workspaceHandle.refreshExtensionRuntime.mockRejectedValueOnce(
      new Error('refresh unavailable'),
    );
    await renderPage();
    await chooseActivation('workspace', 'Disabled');
    await vi.waitFor(() => {
      expect(container.textContent).toContain('session refresh failed');
    });

    await act(async () => {
      findButton('Manage Extensions').click();
    });
    const otherCard = container.querySelector<HTMLElement>(
      '[aria-label="Other"]',
    );
    expect(otherCard).not.toBeNull();
    await act(async () => {
      otherCard!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(container.querySelectorAll('[role="combobox"]')).toHaveLength(2);
    });
    expect(container.textContent).not.toContain('session refresh failed');
  });

  // 【補足】refresh を送るかどうかは、マウント時ではなく activation 後の再読み込みで得た最新の信頼状態で決めることを検証。
  it('decides the refresh on the trust the reload observes', async () => {
    await renderPage();

    // Trust is revoked out of band after the page mounted; the reload the
    // activation performs observes it before the refresh decision.
    // ページのマウント後に、画面外の経路で信頼が取り消される。activation が行う
    // 再読み込みは、refresh の判断より前にその変化を観測する。
    state.workspaceHandle.workspaceExtensions.mockResolvedValue({
      v: 1,
      workspaceId: 'primary',
      workspaceCwd: '/work/primary',
      trusted: false,
      desiredGeneration: 1,
      appliedGeneration: 1,
      extensions: [
        {
          extensionId: 'a'.repeat(64),
          name: 'demo',
          version: '1.0.0',
          defaultActivation: 'enabled',
          workspaceActivation: null,
          effectiveActivation: 'enabled',
          activationSource: 'default',
        },
      ],
    });
    await chooseActivation('user', 'Disabled');

    // The success message renders only after the refresh call site, so a
    // refresh that would happen could not arrive after this assertion.
    // 成功メッセージは refresh の呼び出し箇所より後でしか表示されないので、
    // もし refresh が行われるなら、このアサーションより後に届くことはありえない。
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Extension "demo" disabled.');
    });
    expect(state.client.setExtensionDefaultActivation).toHaveBeenCalledWith(
      'a'.repeat(64),
      'disabled',
    );
    expect(
      state.workspaceHandle.refreshExtensionRuntime,
    ).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('session refresh failed');
  });

  // 【補足】activation 後の再読み込みが失敗した場合、信頼状態を「信頼済み」と仮定せず、直前に把握していた値
  // （ここでは未信頼）を使い続けることを検証（安全側に倒す設計）。
  it('keeps the last known trust when the reload loses the activation projection', async () => {
    state.workspaceHandle.workspaceExtensions.mockResolvedValue({
      v: 1,
      workspaceId: 'primary',
      workspaceCwd: '/work/primary',
      trusted: false,
      desiredGeneration: 1,
      appliedGeneration: 1,
      extensions: [
        {
          extensionId: 'a'.repeat(64),
          name: 'demo',
          version: '1.0.0',
          defaultActivation: 'enabled',
          workspaceActivation: null,
          effectiveActivation: 'enabled',
          activationSource: 'default',
        },
      ],
    });
    await renderPage();

    // The post-activation reload loses the projection entirely; the refresh
    // decision must fall back to the remembered trust, not default to
    // trusted.
    // activation 後の再読み込みでプロジェクション（ワークスペースの拡張状態）がまったく得られない。
    // refresh の判断は、既定で信頼済みとみなすのではなく、記憶している信頼状態に戻らなければならない。
    state.workspaceHandle.workspaceExtensions.mockRejectedValue(
      new Error('projection-unavailable'),
    );
    await chooseActivation('user', 'Disabled');

    // The success message renders only after the refresh call site, so a
    // refresh that would happen could not arrive after this assertion.
    // 成功メッセージは refresh の呼び出し箇所より後でしか表示されないので、
    // もし refresh が行われるなら、このアサーションより後に届くことはありえない。
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Extension "demo" disabled.');
    });
    expect(state.client.setExtensionDefaultActivation).toHaveBeenCalledWith(
      'a'.repeat(64),
      'disabled',
    );
    expect(
      state.workspaceHandle.refreshExtensionRuntime,
    ).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('session refresh failed');
  });

  // 【補足】2 つの refresh が逆順に失敗したとき、新しい方の失敗バナーが古い方の失敗で上書きされないことを検証。
  it('keeps the newer refresh failure when a superseded refresh rejects late', async () => {
    state.actions.loadExtensionsStatus.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/primary',
      initialized: true,
      extensions: [
        {
          kind: 'extension',
          id: 'a'.repeat(64),
          name: 'demo',
          displayName: 'Demo',
          version: '1.0.0',
          isActive: true,
          path: '/extensions/demo',
          capabilities: {
            mcpServerCount: 0,
            skillCount: 0,
            agentCount: 0,
            hookCount: 0,
            commandCount: 0,
            contextFileCount: 0,
            channelCount: 0,
            hasSettings: false,
          },
        },
        {
          kind: 'extension',
          id: 'b'.repeat(64),
          name: 'other',
          displayName: 'Other',
          version: '2.0.0',
          isActive: true,
          path: '/extensions/other',
          capabilities: {
            mcpServerCount: 0,
            skillCount: 0,
            agentCount: 0,
            hookCount: 0,
            commandCount: 0,
            contextFileCount: 0,
            channelCount: 0,
            hasSettings: false,
          },
        },
      ],
    });
    state.workspaceHandle.workspaceExtensions.mockResolvedValue({
      v: 1,
      workspaceId: 'primary',
      workspaceCwd: '/work/primary',
      trusted: true,
      desiredGeneration: 1,
      appliedGeneration: 1,
      extensions: [
        {
          extensionId: 'a'.repeat(64),
          name: 'demo',
          version: '1.0.0',
          defaultActivation: 'enabled',
          workspaceActivation: null,
          effectiveActivation: 'enabled',
          activationSource: 'default',
        },
        {
          extensionId: 'b'.repeat(64),
          name: 'other',
          version: '2.0.0',
          defaultActivation: 'enabled',
          workspaceActivation: null,
          effectiveActivation: 'enabled',
          activationSource: 'default',
        },
      ],
    });
    // Each submission gets its own promise so the two refreshes can fail
    // independently and out of order.
    // 送信ごとに別の Promise を返し、2 つの refresh が独立に、しかも順不同で失敗できるようにする。
    const rejections: Array<(error: Error) => void> = [];
    state.workspaceHandle.refreshExtensionRuntime.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejections.push(reject);
        }),
    );
    await renderPage();
    await chooseActivation('workspace', 'Disabled');
    await vi.waitFor(() => {
      expect(
        state.workspaceHandle.refreshExtensionRuntime,
      ).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      findButton('Manage Extensions').click();
    });
    const otherCard = container.querySelector<HTMLElement>(
      '[aria-label="Other"]',
    );
    expect(otherCard).not.toBeNull();
    await act(async () => {
      otherCard!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(container.querySelectorAll('[role="combobox"]')).toHaveLength(2);
    });
    await chooseActivation('workspace', 'Disabled');
    await vi.waitFor(() => {
      expect(
        state.workspaceHandle.refreshExtensionRuntime,
      ).toHaveBeenCalledTimes(2);
    });

    // The newer refresh fails first and owns the banner.
    // 新しい refresh が先に失敗し、バナーの持ち主になる。
    await act(async () => {
      rejections[1]!(new Error('boom-newer-refresh'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain(
        'session refresh failed: boom-newer-refresh',
      );
    });

    // A rejection from the superseded refresh must not evict it.
    // 置き換えられた（古い）refresh の reject が、そのバナーを追い出してはならない。
    await act(async () => {
      rejections[0]!(new Error('boom-superseded-refresh'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain(
      'session refresh failed: boom-newer-refresh',
    );
    expect(container.textContent).not.toContain('boom-superseded-refresh');
  });
});

// 【補足】新しい daemon（機能フラグ extension_list_details）では、一覧は軽量なサマリーだけ取得し、
// 拡張を選択したときに詳細（スキル・コマンド等）を遅延読み込みする。その挙動を検証するグループ。
describe('ExtensionsManagerPage lazy details', () => {
  const summary = {
    kind: 'extension',
    id: 'a'.repeat(64),
    name: 'demo',
    displayName: 'Demo',
    version: '1.0.0',
    isActive: true,
    path: '/extensions/demo',
  };
  const details = {
    ...summary,
    details: {
      commands: [],
      skills: ['review'],
      agents: [],
      mcpServers: [],
      contextFiles: [],
      settings: [],
    },
  };

  // 【補足】機能フラグを追加してサマリー/詳細 API を使う新しい daemon を模擬する。
  function enableSummaries() {
    state.workspace.capabilities.features.push('extension_list_details');
    state.actions.loadExtensionSummaries.mockResolvedValue({
      extensions: [summary],
    });
    state.actions.loadExtensionDetails.mockResolvedValue(details);
  }

  async function selectDemo() {
    await act(async () =>
      container.querySelector<HTMLElement>('[aria-label="Demo"]')!.click(),
    );
  }

  // 【補足】古い daemon では従来の全情報 API（loadExtensionsStatus）だけを使い、サマリー/詳細 API は呼ばないことを検証。
  it('uses the full status on older daemons without requesting details', async () => {
    await renderPage();
    await selectDemo();
    expect(state.actions.loadExtensionsStatus).toHaveBeenCalledOnce();
    expect(state.actions.loadExtensionSummaries).not.toHaveBeenCalled();
    expect(state.actions.loadExtensionDetails).not.toHaveBeenCalled();
  });

  // 【補足】初回はサマリーのみ取得し、選択時に詳細を要求、到着までは読み込み中表示、到着後にタブを表示することを検証。
  it('loads metadata first and shows a loading state until selected resources arrive', async () => {
    enableSummaries();
    let resolveDetails!: (value: typeof details) => void;
    state.actions.loadExtensionDetails.mockReturnValue(
      new Promise((resolve) => {
        resolveDetails = resolve;
      }),
    );
    await renderPage();
    expect(state.actions.loadExtensionsStatus).not.toHaveBeenCalled();
    expect(state.actions.loadExtensionDetails).not.toHaveBeenCalled();
    await selectDemo();
    expect(state.actions.loadExtensionDetails).toHaveBeenCalledWith('demo');
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      'Loading',
    );
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    await act(async () => resolveDetails(details));
    expect(container.querySelector('[role="tablist"]')?.textContent).toContain(
      'Skills 1',
    );
  });

  // 【補足】詳細取得の失敗時にエラーを表示し、「Try again」で再取得できる（一覧は破棄しない）ことを検証。
  it('shows detail failures and retries without discarding the list', async () => {
    enableSummaries();
    state.actions.loadExtensionDetails.mockRejectedValueOnce(
      new Error('Details unavailable'),
    );
    await renderPage();
    await selectDemo();
    expect(container.textContent).toContain('Details unavailable');
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    await act(async () => findButton('Try again').click());
    expect(state.actions.loadExtensionDetails).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="tablist"]')?.textContent).toContain(
      'Skills 1',
    );
  });

  // 【補足】demo の詳細取得が遅れて完了しても、その間に選び直した other の詳細表示を上書きしないことを検証（古い応答の破棄）。
  it('ignores details that complete after returning to the list and selecting another extension', async () => {
    enableSummaries();
    state.actions.loadExtensionSummaries.mockResolvedValue({
      extensions: [
        summary,
        { ...summary, id: 'b', name: 'other', displayName: 'Other' },
      ],
    });
    let resolveDetails!: (value: typeof details) => void;
    state.actions.loadExtensionDetails.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveDetails = resolve;
      }),
    );
    state.actions.loadExtensionDetails.mockResolvedValue({
      ...details,
      name: 'other',
      details: { ...details.details, skills: ['first', 'second'] },
    });
    await renderPage();
    await selectDemo();
    await act(async () => findButton('Manage Extensions').click());
    await act(async () =>
      container.querySelector<HTMLElement>('[aria-label="Other"]')!.click(),
    );
    await act(async () => resolveDetails(details));
    expect(container.querySelector('[role="tablist"]')?.textContent).toContain(
      'Skills 2',
    );
  });

  // 【補足】拡張機能イベント（extensionsVersion の増加）が来たら、選択中の拡張の詳細を再取得することを検証。
  it('reloads the selected details when an extension event refreshes the same name', async () => {
    enableSummaries();
    await renderPage();
    await selectDemo();
    state.actions.loadExtensionDetails.mockResolvedValue({
      ...details,
      details: { ...details.details, skills: ['first', 'second'] },
    });
    state.signals.extensionsVersion += 1;
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <ExtensionsManagerPage onClose={vi.fn()} />
        </I18nProvider>,
      ),
    );
    await vi.waitFor(() =>
      expect(state.actions.loadExtensionDetails).toHaveBeenCalledTimes(2),
    );
    expect(container.querySelector('[role="tablist"]')?.textContent).toContain(
      'Skills 2',
    );
  });
});

// 【補足】別画面に埋め込まれた場合（embedded プロップ）のナビゲーションと、workspaceCwd プロップの扱いを検証するグループ。
describe('ExtensionsManagerPage embedded navigation', () => {
  // 【補足】embedded.onBack が渡されたとき、詳細画面に戻るボタンが表示され、押すと onBack が呼ばれることを検証。
  it('renders the detail back control when embedded.onBack is provided', async () => {
    const onBack = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ExtensionsManagerPage
            onClose={vi.fn()}
            embedded={{ onRoot: vi.fn(), onDetailChange: vi.fn(), onBack }}
          />
        </I18nProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[aria-label="Demo"]')).not.toBeNull();
    });

    const card = container.querySelector<HTMLElement>('[aria-label="Demo"]')!;
    await act(async () => {
      card.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const back = container.querySelector<HTMLButtonElement>(
      'button[aria-label="back"]',
    );
    expect(back).not.toBeNull();
    await act(async () => back!.click());
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  // 【補足】workspaceCwd プロップを渡すと、一覧取得と activation 変更がそのワークスペース（/work/secondary）宛てになることを検証。
  it('routes workspace projection and activation mutations through the workspaceCwd prop', async () => {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ExtensionsManagerPage
            onClose={vi.fn()}
            workspaceCwd="/work/secondary"
          />
        </I18nProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(state.client.workspaceByCwd).toHaveBeenCalledWith(
        '/work/secondary',
      );
    });
    await chooseActivation('workspace', 'Disabled');
    expect(state.client.workspaceByCwd).toHaveBeenLastCalledWith(
      '/work/secondary',
    );
    expect(state.workspaceHandle.setExtensionActivation).toHaveBeenCalledWith(
      'a'.repeat(64),
      'disabled',
    );
  });
});
