/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

// 【補足】このファイルの役割: DesktopRelayControl.tsx（サイドバーの「このコンピューターを使う」ボタンと、
// 閲覧者自身の Mac で動くデスクトップリレー経由でそのマシンをセッションに接続するパネル）のテスト。
// 1. DesktopRelayPanel: 状態（phase）ごとに表示される文言・ボタン（接続 / 切断 / 再確認 / コマンドコピー）とローカライズ
// 2. deriveDesktopRelayStatus: ブロッカー・セッション・リレーのプローブ結果などから画面の状態を導く純粋関数
// 3. retainLiveDesktopRelayProbe: プローブが一時的に失敗しても、接続中の相手を切断できる状態を保つ判定
// 4. DesktopRelayControl 全体: トリガーの付け外しや未対応言語でのフォールバック
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as relayClient from '../desktop-relay/desktop-relay-client';
import { I18nProvider } from '../i18n';
import type { WebShellLanguage } from '../i18n';
import {
  DesktopRelayControl,
  DesktopRelayPanel,
  deriveDesktopRelayStatus,
  retainLiveDesktopRelayProbe,
  type DesktopRelayStatus,
} from './DesktopRelayControl';

// 【補足】デーモン接続用の React SDK をモックし、ワークスペース（デーモンの URL と、逆方向 MCP チャネル
// client_mcp_over_ws に対応している能力）と接続中セッション（s1）を固定値で返す。実際のデーモンを起動せずに済ませるため。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    baseUrl: 'https://devbox:4170/',
    capabilities: { features: ['client_mcp_over_ws'] },
  }),
  useConnection: () => ({ sessionId: 's1', workspaceCwd: '/tmp' }),
}));

// 【補足】React に act() を使うテスト環境だと伝えるフラグ（無いと警告が出る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】指定の status で DesktopRelayPanel を描画し、4 つの操作コールバック（vi.fn() モック）を返すヘルパー。
function mount(status: DesktopRelayStatus, language: WebShellLanguage = 'en') {
  const handlers = {
    onConnect: vi.fn(),
    onDisconnect: vi.fn(),
    onCheckAgain: vi.fn(),
    onCopyCommand: vi.fn(),
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <DesktopRelayPanel
          status={status}
          installCommand="npx -y @qwen-code/node-repl-mcp@0.1.7 desktop-relay install"
          copied={false}
          {...handlers}
        />
      </I18nProvider>,
    );
  });
  return handlers;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

// 【補足】text(): 描画結果の全テキスト。button(label): 表示文字列が label と一致するボタンを探す（無ければ undefined）。
const text = () => container?.textContent ?? '';
const button = (label: string) =>
  Array.from(container?.querySelectorAll('button') ?? []).find(
    (candidate) => candidate.textContent?.trim() === label,
  );

describe('DesktopRelayPanel', () => {
  // 【補足】リレー未インストール（missing）ならインストール / 切断コマンドを表示し、コピー・再確認ボタンが動き、
  // 接続ボタンは出ないことを確認する。
  it('shows the one-time setup command when the relay is not installed', () => {
    const handlers = mount({ phase: 'missing' });
    expect(text()).toContain('desktop-relay install');
    expect(text()).toContain('desktop-relay disconnect');
    act(() => button('Copy command')?.click());
    act(() => button('Check again')?.click());
    expect(handlers.onCopyCommand).toHaveBeenCalled();
    expect(handlers.onCheckAgain).toHaveBeenCalled();
    expect(button('Connect this computer')).toBeUndefined();
  });

  // 【補足】idle（未接続）なら接続ボタンのみ、connected なら切断ボタンのみを出すことを確認する。
  it('offers to connect when idle and to disconnect when connected', () => {
    const idle = mount({ phase: 'idle' });
    act(() => button('Connect this computer')?.click());
    expect(idle.onConnect).toHaveBeenCalled();
    expect(button('Disconnect')).toBeUndefined();
    act(() => root?.unmount());
    container?.remove();

    const connected = mount({ phase: 'connected' });
    expect(button('Connect this computer')).toBeUndefined();
    act(() => button('Disconnect')?.click());
    expect(connected.onDisconnect).toHaveBeenCalled();
  });

  // 【補足】承認待ちの間は「このコンピューターで開いたダイアログ」を案内し、接続ボタンを出さないことを確認する。
  it('points at the dialog while waiting for approval', () => {
    mount({ phase: 'awaiting-approval' });
    expect(text()).toContain('dialog that opened on this computer');
    expect(button('Connect this computer')).toBeUndefined();
  });

  // 【補足】ブラウザのローカルネットワークアクセス許可が必要な場合は許可方法を説明し、インストールコマンドは出さないことを確認する。
  it('explains how to grant browser local network access', () => {
    const handlers = mount({ phase: 'permission-required' });
    expect(text()).toContain('Allow local network access');
    act(() => button('Check again')?.click());
    expect(handlers.onCheckAgain).toHaveBeenCalled();
    expect(text()).not.toContain('desktop-relay install');
  });

  // 【補足】デーモンが未対応の場合、有効化に必要な環境変数名を案内することを確認する。
  it('explains why the entry is unavailable', () => {
    mount({ phase: 'unavailable', blocker: 'unsupported-daemon' });
    expect(text()).toContain('QWEN_SERVE_CLIENT_MCP_OVER_WS=1');
  });

  // 【補足】接続失敗時、リレーからメッセージが無くても既定のエラー文を role="alert" で表示し、再接続ボタンを出すことを確認する。
  it('explains a failed connection even when the relay provides no message', () => {
    mount({ phase: 'failed' });
    expect(container?.querySelector('[role="alert"]')?.textContent).toBe(
      'Could not reach the desktop relay on this computer.',
    );
    expect(button('Connect this computer')).toBeDefined();
  });

  // 【補足】UI 言語（簡体字 / 繁体字中国語）に応じたボタン文言になることを確認する。
  it.each([
    ['zh-CN', '连接这台电脑'],
    ['zh-TW', '連線這臺電腦'],
  ] as const)('uses the current Web Shell language (%s)', (language, label) => {
    mount({ phase: 'idle' }, language);
    expect(button(label)).toBeDefined();
  });
});

describe('deriveDesktopRelayStatus', () => {
  // 【補足】deriveDesktopRelayStatus に渡す入力の既定値（ブロッカーなし・セッションあり・承認待ちでない・エラーなし）。
  // 各テストではスプレッド構文（...base）でコピーし、一部だけ上書きして使う。
  const base = {
    blocker: undefined,
    sessionId: 's1',
    daemonUrl: 'https://devbox:4170/',
    awaitingApproval: false,
    error: undefined,
  };

  // 【補足】接続をブロックする条件（ワークスペース不適格・解決中・未対応デーモン・セッション無し・URL 無し）があっても、
  // リレーが既に接続中なら切断ボタンは残すことを確認する。接続はできなくても、既存の接続を止める手段を失わないため。
  // %j はパラメータを JSON 形式でテスト名に埋め込む書式。
  it.each([
    { blocker: 'workspace-ineligible' as const },
    { blocker: 'workspace-resolving' as const },
    { blocker: 'unsupported-daemon' as const },
    { sessionId: undefined },
    { daemonUrl: undefined },
  ])(
    'keeps revocation available when connecting is blocked: %j',
    (overrides) => {
      const status = deriveDesktopRelayStatus({
        ...base,
        ...overrides,
        probe: {
          kind: 'ready',
          version: '0.1.6',
          active: {
            sessionId: 's1',
            daemonUrl: base.daemonUrl,
            phase: 'connected',
          },
        },
      });
      const handlers = mount(status);
      expect(button('Connect this computer')).toBeUndefined();
      expect(button('Disconnect')).toBeDefined();
      act(() => button('Disconnect')?.click());
      expect(handlers.onDisconnect).toHaveBeenCalledOnce();
    },
  );

  // 【補足】判定の優先順位: ブロッカー > セッション無し > 承認待ち、の順に状態が決まることを確認する。
  it('prefers blockers, then a missing session, then a pending approval', () => {
    expect(
      deriveDesktopRelayStatus({
        ...base,
        blocker: 'insecure-context',
        probe: undefined,
      }),
    ).toEqual({ phase: 'unavailable', blocker: 'insecure-context' });
    expect(
      deriveDesktopRelayStatus({
        ...base,
        sessionId: undefined,
        probe: undefined,
      }),
    ).toEqual({ phase: 'needs-session' });
    expect(
      deriveDesktopRelayStatus({
        ...base,
        awaitingApproval: true,
        probe: undefined,
      }),
    ).toEqual({ phase: 'awaiting-approval' });
  });

  // 【補足】リレーのプローブ結果の対応付けを確認する: 自セッション(s1)の connected / registering / failed は
  // それぞれ connected / connecting / failed（メッセージ付き）、別セッション(s2)が使用中なら other-session、
  // リレー未検出なら missing、権限必要なら permission-required。
  it('follows the relay for this session and flags one held by another', () => {
    const probe = (
      sessionId: string,
      phase: 'connected' | 'registering' | 'failed',
    ) => ({
      kind: 'ready' as const,
      version: '0.1.5',
      active: {
        sessionId,
        daemonUrl: 'https://devbox:4170',
        phase,
        message: 'why',
      },
    });
    expect(
      deriveDesktopRelayStatus({ ...base, probe: probe('s1', 'connected') }),
    ).toEqual({
      phase: 'connected',
    });
    expect(
      deriveDesktopRelayStatus({ ...base, probe: probe('s1', 'registering') }),
    ).toEqual({
      phase: 'connecting',
    });
    expect(
      deriveDesktopRelayStatus({ ...base, probe: probe('s1', 'failed') }),
    ).toEqual({
      phase: 'failed',
      message: 'why',
    });
    expect(
      deriveDesktopRelayStatus({ ...base, probe: probe('s2', 'connected') }),
    ).toEqual({
      phase: 'other-session',
    });
    expect(
      deriveDesktopRelayStatus({ ...base, probe: { kind: 'missing' } }),
    ).toEqual({
      phase: 'missing',
    });
    expect(
      deriveDesktopRelayStatus({
        ...base,
        probe: { kind: 'permission-required' },
      }),
    ).toEqual({ phase: 'permission-required' });
  });

  // 【補足】接続エラーがあれば failed として表示しつつ、リレーが生きている（どのセッションでも）なら
  // canDisconnect: true で切断ボタンを残すことを確認する。
  it.each(['s1', 's2'])(
    'shows errors and preserves revocation for live session %s',
    (sessionId) => {
      const status = deriveDesktopRelayStatus({
        ...base,
        error: 'connect refused',
        probe: {
          kind: 'ready',
          version: '0.1.5',
          active: {
            sessionId,
            daemonUrl: 'https://devbox:4170',
            phase: 'connected',
          },
        },
      });
      expect(status).toEqual({
        phase: 'failed',
        message: 'connect refused',
        canDisconnect: true,
      });
      mount(status);
      expect(container?.querySelector('[role="alert"]')?.textContent).toBe(
        'connect refused',
      );
      expect(button('Disconnect')).toBeDefined();
    },
  );
});

// 【補足】リレーへのプローブ（状態問い合わせ）は一時的に失敗することがある。接続中（live）と分かっている
// 観測結果を、決定的でない失敗（missing / permission-required）が来ただけで捨てないための関数のテスト。
describe('retainLiveDesktopRelayProbe', () => {
  const live = {
    kind: 'ready' as const,
    version: '0.1.6',
    active: {
      sessionId: 's1',
      daemonUrl: 'https://devbox:4170/',
      phase: 'connected' as const,
    },
  };

  // 【補足】接続中の観測があるとき、決定的でないプローブ結果が来ても前回の live な観測を保持することを確認する。
  // $kind はパラメータオブジェクトの kind プロパティをテスト名に埋め込む書式。
  it.each([
    { kind: 'missing' as const },
    { kind: 'permission-required' as const },
  ])(
    'keeps a live revocation target across an inconclusive $kind probe',
    (next) => {
      expect(retainLiveDesktopRelayProbe(live, next)).toBe(live);
    },
  );

  // 【補足】ready（リレーが応答し、接続中のものは無いと明言）なら、それは決定的なので新しい結果を採用することを確認する。
  it('accepts a conclusive ready probe that reports no active relay', () => {
    const idle = { kind: 'ready' as const, version: '0.1.6' };
    expect(retainLiveDesktopRelayProbe(live, idle)).toBe(idle);
  });

  // 【補足】決定的でない失敗が続いた場合の挙動を確認する:
  // 1. 連続 2 回までは live な観測を保持する
  // 2. 3 回目（MAX_INCONCLUSIVE_PROBES）で { kind: 'unknown' } に切り替え、「接続中」とは主張しなくなる
  // 3. unknown の後も失敗が続く限り unknown のまま
  // 4. unknown 状態でも「状態不明」と表示しつつ切断ボタン・切断コマンドは出し、接続ボタン・インストールコマンドは出さない
  // 5. ready（決定的な結果）が来たらそれを採用する
  it('keeps revocation available without claiming a connection after sustained probe failures', () => {
    const gone = { kind: 'missing' as const };
    expect(retainLiveDesktopRelayProbe(live, gone, 2)).toBe(live);
    const unknown = retainLiveDesktopRelayProbe(live, gone, 3);
    expect(unknown).toEqual({ kind: 'unknown' });
    expect(retainLiveDesktopRelayProbe(unknown, gone, 20)).toEqual(unknown);
    const handlers = mount(
      deriveDesktopRelayStatus({
        probe: unknown,
        sessionId: 's1',
        daemonUrl: live.active.daemonUrl,
        blocker: undefined,
        awaitingApproval: false,
        error: undefined,
      }),
    );
    expect(text()).toContain('Connection status unknown');
    expect(text()).toContain('desktop-relay disconnect');
    expect(text()).not.toContain('desktop-relay install');
    expect(button('Connect this computer')).toBeUndefined();
    act(() => button('Disconnect')?.click());
    expect(handlers.onDisconnect).toHaveBeenCalledOnce();
    const idle = { kind: 'ready' as const, version: '0.1.7' };
    expect(retainLiveDesktopRelayProbe(unknown, idle, 21)).toBe(idle);
  });
});

// 【補足】トリガーボタンを描画する場所（portalContainer）が一度消えて（null）また戻っても、
// リレーの観測状態が保持され、勝手に切断（disconnectDesktopRelay）が呼ばれないことを確認する。
// probeDesktopRelay / disconnectDesktopRelay は spyOn でモックし、実際のローカルソケットには接続しない。
// isSecureContext を true にするのは、リレー機能が安全なコンテキスト（HTTPS など）でしか有効にならないため。
// 最初の描画ではまだプローブせず（パネルを開いたときに初めてプローブする）、開いたら Connected と表示されることも見ている。
it('retains relay observation when its More trigger is removed and restored', async () => {
  vi.stubGlobal('isSecureContext', true);
  const probe = vi.spyOn(relayClient, 'probeDesktopRelay').mockResolvedValue({
    kind: 'ready',
    version: '0.1.6',
    active: {
      sessionId: 's1',
      daemonUrl: 'https://devbox:4170/',
      phase: 'connected',
    },
  });
  const disconnect = vi.spyOn(relayClient, 'disconnectDesktopRelay');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  const render = (target: HTMLElement | null) =>
    root!.render(
      <I18nProvider language="en">
        <DesktopRelayControl triggerClassName="" portalContainer={target} />
      </I18nProvider>,
    );
  try {
    await act(async () => render(slot));
    expect(probe).not.toHaveBeenCalled();
    await act(async () =>
      slot.querySelector<HTMLButtonElement>('button')!.click(),
    );
    expect(
      document.querySelector('[data-web-shell-desktop-relay-panel]')
        ?.textContent,
    ).toContain('Connected');
    await act(async () => render(null));
    expect(slot.querySelector('button')).toBeNull();
    expect(
      document.querySelector('[data-web-shell-desktop-relay-panel]'),
    ).toBeNull();
    await act(async () => render(slot));
    expect(slot.querySelector('button span')).not.toBeNull();
    expect(disconnect).not.toHaveBeenCalled();
  } finally {
    act(() => root?.unmount());
    root = null;
    slot.remove();
    probe.mockRestore();
    disconnect.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('falls back to English when the UI language has no relay dictionary', async () => {
  // A locale outside the shipped languages union: the provider is typed to
  // the known languages, but the runtime value is not checked, so the
  // missing-dictionary fallback arm has to run.
  // 日本語
  // 同梱の言語ユニオン型に含まれないロケール: プロバイダーの型は既知の言語に限定されているが、
  // 実行時の値はチェックされないので、辞書が無い場合のフォールバック分岐が実行される必要がある。
  // 【補足】`as unknown as WebShellLanguage` は型チェックを意図的にすり抜ける二段キャスト（Java の強制キャストに近い）。
  // 英語の文言（Use this computer / Relay not detected）で表示されることを確認している。
  const fr = 'fr' as unknown as WebShellLanguage;
  vi.stubGlobal('isSecureContext', true);
  const probe = vi.spyOn(relayClient, 'probeDesktopRelay').mockResolvedValue({
    kind: 'missing',
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  try {
    await act(async () => {
      root!.render(
        <I18nProvider language={fr}>
          <DesktopRelayControl triggerClassName="" portalContainer={slot} />
        </I18nProvider>,
      );
    });
    const trigger = slot.querySelector<HTMLButtonElement>('button');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('aria-label')).toBe('Use this computer');
    expect(trigger?.getAttribute('title')).toBe('Use this computer');
    await act(async () => trigger!.click());
    expect(
      document.querySelector('[data-web-shell-desktop-relay-panel]')
        ?.textContent,
    ).toContain('Relay not detected');
  } finally {
    act(() => root?.unmount());
    root = null;
    slot.remove();
    container?.remove();
    container = null;
    probe.mockRestore();
    vi.unstubAllGlobals();
  }
});
