// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceDirectoriesSection } from './WorkspaceDirectoriesSection';

// 【補足】このファイルの役割: ./WorkspaceDirectoriesSection.tsx のテスト。
// このセクションはワークスペース設定画面で「主ディレクトリ（primary）＋追加ディレクトリ」の一覧を表示し、
// 追加・削除を行う UI。デーモンが workspace_directories 機能を広告している、かつ SSH ワークスペースでない
// ときだけ表示される。データ取得・変更はすべて daemon-react-sdk のフック経由なので、そのフックを
// モックに差し替え、表示条件・API 呼び出しの引数・結果の反映・同時操作の抑止を検証する。

// 【補足】React に act() 対応のテスト環境であることを知らせるフラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】モックのフックが返す可変の状態オブジェクト。beforeEach で既定値に戻し、各テストで書き換えて条件を作る。
// - connectionState.capabilities.features: デーモンが広告する機能一覧（表示の可否判定に使われる）。
// - workspaceState: 現在のワークスペース cwd と、ワークスペース一覧（SSH 判定に使われる）。
// - actions: ディレクトリ一覧取得・追加・削除・パス候補・ネイティブのフォルダ選択ダイアログの API モック。
const connectionState: {
  capabilities?: { features?: string[] };
} = {};
const workspaceState: {
  workspaceCwd?: string;
  capabilities?: { workspaces?: Array<Record<string, unknown>> };
} = {};
const actions = {
  listWorkspaceDirectories: vi.fn(),
  addWorkspaceDirectory: vi.fn(),
  removeWorkspaceDirectory: vi.fn(),
  suggestWorkspacePaths: vi.fn(),
  pickWorkspaceDirectory: vi.fn(),
};

// 【補足】daemon-react-sdk のフック 3 つを、上の状態オブジェクトを返すだけの関数に置き換える。
// 本物はデーモンとの接続・Context が必要なので、テストでは単純化している。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connectionState,
  useWorkspace: () => workspaceState,
  useWorkspaceActions: () => actions,
}));

let container: HTMLDivElement;
let root: Root;

// 【補足】既定の状態: 機能あり、cwd は /ws、一覧は primary=/ws ＋ 追加 /extra。
// pickWorkspaceDirectory（ネイティブ選択）は機能広告に含めていないので Browse ボタンは出ない前提。
beforeEach(() => {
  connectionState.capabilities = { features: ['workspace_directories'] };
  workspaceState.workspaceCwd = '/ws';
  actions.listWorkspaceDirectories.mockReset();
  actions.addWorkspaceDirectory.mockReset();
  actions.removeWorkspaceDirectory.mockReset();
  actions.suggestWorkspacePaths.mockReset();
  actions.pickWorkspaceDirectory.mockReset();
  actions.listWorkspaceDirectories.mockResolvedValue({
    v: 1,
    primaryDirectory: '/ws',
    directories: ['/extra'],
  });
  // The dialog debounces a suggestion fetch once it mounts; the mock must stay
  // a promise even when the timer fires before the test closes the dialog.
  //
  // 日本語
  // ダイアログはマウント後にデバウンス（debounce）してパス候補を取得する。テストがダイアログを閉じる前に
  // タイマーが発火しても、このモックは Promise を返し続けなければならない（undefined だと .then で落ちる）。
  actions.suggestWorkspacePaths.mockResolvedValue({
    dir: '/ws',
    sep: '/',
    suggestions: [],
    truncated: false,
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

// 【補足】英語ロケールでセクションを描画する。async act で包み、初回の一覧取得（Promise）の解決まで待つ。
async function render(): Promise<void> {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <WorkspaceDirectoriesSection />
      </I18nProvider>,
    );
  });
}

describe('WorkspaceDirectoriesSection', () => {
  // 【補足】現在の cwd（/ws）で一覧を取得し、主ディレクトリ（Primary の印付き）と追加ディレクトリを表示する。
  it('lists the primary and extra directories', async () => {
    await render();
    expect(actions.listWorkspaceDirectories).toHaveBeenCalledWith('/ws');
    expect(container.textContent).toContain('/ws');
    expect(container.textContent).toContain('/extra');
    expect(container.textContent).toContain('Primary');
  });

  // 【補足】古いデーモンなど workspace_directories 機能が無い場合は何も描画せず、API も呼ばない（404 を避ける）。
  it('renders nothing when the daemon does not advertise the feature', async () => {
    connectionState.capabilities = { features: [] };
    await render();
    expect(container.textContent).toBe('');
    expect(actions.listWorkspaceDirectories).not.toHaveBeenCalled();
  });

  it('renders nothing for an SSH workspace', async () => {
    // Registration rewrites an `ssh://` URL to a local mirror directory, so a
    // production SSH workspace reaches the section with a plain local cwd and
    // only the workspace entry's SSH marker distinguishes it.
    //
    // 日本語
    // 登録時に `ssh://` URL はローカルのミラーディレクトリに書き換えられるため、本番の SSH ワークスペースは
    // 普通のローカル cwd を持ってこのセクションに来る。区別できるのはワークスペース項目の SSH 印（ssh フィールド）だけ。
    // 【補足】cwd 文字列が ssh:// で始まるかでは判定できない、という点がこのテストの肝。
    workspaceState.workspaceCwd = '/mirror/ws';
    workspaceState.capabilities = {
      workspaces: [
        { cwd: '/mirror/ws', ssh: { host: 'host', directory: '/srv/ws' } },
      ],
    };
    await render();
    expect(container.textContent).toBe('');
  });

  it('hides Browse when the daemon does not advertise the native picker', async () => {
    // The picker is an independent host probe: a headless daemon still serves
    // this section but answers the picker with 501, so Browse must not render.
    //
    // 日本語
    // ネイティブのフォルダ選択ダイアログ（picker）は、ホストごとに独立して調べる機能。画面の無い（headless）デーモンでも
    // このセクションは提供するが、picker には 501 を返すので「参照（Browse）」ボタンを表示してはならない。
    await render();
    const browse = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Browse'));
    expect(browse).toBeUndefined();
  });

  it('disables Add while a removal is in flight', async () => {
    // The mutation is a settings read-modify-write, so an add issued while a
    // remove is pending can overwrite the pending change.
    //
    // 日本語
    // 変更は設定ファイルの「読み込み→変更→書き込み（read-modify-write）」で行われるため、削除の処理中に追加を発行すると
    // 処理中の変更を上書きしてしまう可能性がある。
    // 【補足】削除のモックを手動で resolve する Promise にして「削除中」の状態を作り、その間「ディレクトリを追加」
    // ボタンが無効であることを確認する。
    let resolveRemove: (value: unknown) => void = () => {};
    actions.removeWorkspaceDirectory.mockReturnValue(
      new Promise((resolve) => {
        resolveRemove = resolve;
      }),
    );
    await render();
    const remove = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove directory"]',
    )!;
    await act(async () => remove.click());
    const add = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Add directory'))!;
    expect(add.disabled).toBe(true);
    await act(async () => {
      resolveRemove({
        v: 1,
        primaryDirectory: '/ws',
        directories: [],
        changed: true,
        warnings: [],
      });
    });
    expect(actions.addWorkspaceDirectory).not.toHaveBeenCalled();
  });

  // 【補足】削除ボタンで removeWorkspaceDirectory('/ws', '/extra') が呼ばれ、再取得せずに応答の一覧（空）を
  // そのまま画面に反映することを確認する。
  it('removes a directory and applies the returned list', async () => {
    actions.removeWorkspaceDirectory.mockResolvedValue({
      v: 1,
      primaryDirectory: '/ws',
      directories: [],
      changed: true,
      warnings: [],
    });
    await render();
    const remove = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove directory"]',
    )!;
    await act(async () => remove.click());
    expect(actions.removeWorkspaceDirectory).toHaveBeenCalledWith(
      '/ws',
      '/extra',
    );
    expect(container.textContent).not.toContain('/extra');
  });

  // 【補足】「ディレクトリを追加」→ ダイアログで /other を入力 → 送信、の流れで addWorkspaceDirectory('/ws','/other')
  // が呼ばれ、応答の一覧が表示されることを確認する。
  // 入力値の設定に HTMLInputElement.prototype の value セッターを直接呼んでいるのは、React が input.value への
  // 単純な代入を検知しない（内部で値を追跡している）ため。ネイティブのセッター＋input イベントで onChange を発火させる定番の手法。
  it('adds a directory through the dialog', async () => {
    actions.addWorkspaceDirectory.mockResolvedValue({
      v: 1,
      primaryDirectory: '/ws',
      directories: ['/extra', '/other'],
      changed: true,
      warnings: [],
    });
    await render();
    const add = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Add directory'))!;
    await act(async () => add.click());
    const input = document.querySelector<HTMLInputElement>(
      '#add-workspace-path',
    )!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(input, '/other');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const submit = document.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    await act(async () => {
      submit.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {});
    expect(actions.addWorkspaceDirectory).toHaveBeenCalledWith('/ws', '/other');
    expect(container.textContent).toContain('/other');
  });
});
