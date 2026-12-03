// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';

// The route with its real wiring; only the daemon behind it is stubbed.
// ルートは本物の配線（コンポーネント間の結線）のまま使い、その裏にあるデーモンだけをスタブにする。
//
// 【補足】このファイルの役割: Agents ページ（./agents-route.tsx の AgentsRoute）全体を描画し、
// 「ランタイムを追加」ダイアログから送った参加/接続が処理中の間は、ページ外へ移動する操作
// （New agent / Role templates）を無効化し、ダイアログを閉じても理由をページ上に表示することを検証する。
// 処理中にページを離れるとダイアログがアンマウントされ、結果を受け取れなくなるため。
// api はデーモンの HTTP API（./threads-api の createThreadsHttpApi が返すもの）の代役で、
// joinCoordinator / connectRemoteHost は既定で「永遠に終わらない Promise」を返す。
// 以下の vi.mock では、デーモン可用性・接続情報・ワークスペース設定・エージェント作成ページを固定値に差し替えている。
const api = vi.hoisted(() => ({
  listAgents: async () => ({ agents: [], runtimes: [] }),
  createJoinToken: async () => ({
    token: 'join-token',
    workspaceId: 'ws_1',
    expiresAt: Date.now() + 10 * 60_000,
  }),
  joinCoordinator: (_input: unknown): Promise<unknown> => new Promise(() => {}),
  connectRemoteHost: (_input: unknown): Promise<unknown> =>
    new Promise(() => {}),
  createAgent: async () => ({}),
  deleteAgent: async () => ({}),
  setAgentEnabled: async () => ({}),
  updateAgent: async () => ({}),
}));

vi.mock('./threads-api', () => ({ createThreadsHttpApi: () => api }));
vi.mock('../../daemon/availability-context.js', () => ({
  useDaemonAvailability: () => 'available',
  useDaemonAvailabilityController: () => undefined,
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({ workspaceCwd: '/ws' }),
  useWorkspace: () => ({ baseUrl: 'https://hub.example:4170' }),
}));
vi.mock('../../utils/workspace', () => ({
  isAgentCollaborationEnabledForWorkspace: () => true,
}));
vi.mock('../agents/AgentCreatePage', () => ({ AgentCreatePage: () => null }));

const { AgentsRoute } = await import('./agents-route');

// 【補足】モック適用後に読み込むため、トップレベル await の動的 import を使う。
// 以下は描画用コンテナの準備・後片付けと、ボタン/タブ/入力/送信の操作ヘルパー
// （add-runtime-dialog-save.test.tsx と同じ手法。type() は React 制御 input の値を本来のセッター経由で設定する）。
// showAgents() はページ上部の切り替え（role="radio"）で Agents 一覧ビューに移る。
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function button(label: string) {
  return Array.from(document.querySelectorAll('button')).find(
    (item) => item.textContent?.trim() === label,
  );
}

async function click(label: string) {
  const target = button(label);
  expect(target).toBeDefined();
  await act(async () => target!.click());
}

async function chooseTab(label: string) {
  const tab = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
  ).find((item) => item.textContent?.trim() === label);
  expect(tab).toBeDefined();
  await act(async () => tab!.click());
}

async function type(name: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(
    `input[name="${name}"]`,
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submit(formId: string) {
  const form = document.getElementById(formId) as HTMLFormElement;
  await act(async () => {
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
  });
}

async function showAgents() {
  const item = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
  ).find((entry) => entry.textContent?.trim() === 'Agents');
  expect(item).toBeDefined();
  await act(async () => item!.click());
}

// 【補足】「参加」と「リモート接続」それぞれについて:
// 1) vi.spyOn で該当 API を、解決を手動制御できる Promise に差し替える。
// 2) ダイアログから送信 → ダイアログを閉じる → Agents ビューへ移動。
// 3) 処理中は New agent / Role templates が disabled で、「Connecting a runtime…」の説明が出る。
// 4) settle() で完了させると、ボタンが有効に戻り説明も消える。最後に mockRestore() で元に戻す。
it.each([
  [
    'a join',
    async () => {
      await chooseTab('Join a coordinator');
      await type('joinLink', 'https://hub.example:4170/join/ws_1');
      await type('enrollmentToken', 'join-token');
      await submit('join-coordinator');
    },
    'joinCoordinator',
  ],
  [
    'a remote connect',
    async () => {
      await chooseTab('I have its address and token');
      await type('remoteUrl', 'https://worker.example');
      await type('remoteToken', 'remote-token');
      await type('remoteCwd', '/remote');
      await submit('connect-existing-runtime');
    },
    'connectRemoteHost',
  ],
] as const)(
  'holds the page while %s from the dialog is in flight',
  async (_label, send, call) => {
    let settle!: (answer: unknown) => void;
    const spy = vi
      .spyOn(api, call)
      .mockImplementation(() => new Promise((resolve) => (settle = resolve)));
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <AgentsRoute initialView="runtime" onOpenDefinitions={vi.fn()} />
        </I18nProvider>,
      );
    });
    await click('Add a runtime');
    await send();
    expect(spy).toHaveBeenCalledOnce();
    await click('Close');
    await showAgents();

    expect(button('New agent')?.disabled).toBe(true);
    expect(button('Role templates')?.disabled).toBe(true);
    // The dialog is closed, so the page says why.
    // ダイアログは閉じているので、（ボタンが押せない）理由はページ側が表示する。
    expect(document.body.textContent).toContain(
      'Connecting a runtime… Actions that leave this page wait until it finishes.',
    );

    await act(async () => settle({ connected: true, saved: true }));

    expect(button('New agent')?.disabled).toBe(false);
    expect(button('Role templates')?.disabled).toBe(false);
    expect(document.body.textContent).not.toContain('Connecting a runtime…');
    spy.mockRestore();
  },
);
