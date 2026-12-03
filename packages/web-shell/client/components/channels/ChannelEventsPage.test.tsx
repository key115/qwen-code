/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: ChannelEventsPage.tsx（チャネルのイベントジャーナル閲覧ページ。App.tsx の
// activePanel === 'channel-events' で表示）の単体テスト。
// - daemon-react-sdk のフック（useChannelEvents / useChannels / useWorkspace）を vi.mock で差し替え、
//   テストごとに eventsState / channelsState / workspaceState の中身を書き換えて画面を検証する。
// - 主な観点: 行の描画（新しい順）、GitHub PR/Issue へのリンク生成（GHES・安全でない URL・非 GitHub の扱い）、
//   デスクトップシェル（Tauri）でのリンクの開き方、セッションへのジャンプ（'qwen:open-session' イベント）、
//   種別フィルタとワークスペース選択、エラー・空状態、outcome ラベルと英中の翻訳カタログの整合性。
// 【補足】IS_REACT_ACT_ENVIRONMENT は React に「テストの act() 環境である」と知らせるフラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】Tauri（デスクトップアプリ用フレームワーク）が window に注入するオブジェクトの最小限の型。
// デスクトップシェルでのリンククリックを再現するために使う。
type TauriWindow = { __TAURI__?: { core?: { invoke?: unknown } } };

// jsdom lacks PointerEvent and pointer capture; radix Select needs both to
// open from a pointerdown (mirrors the sidebar and overview panel tests).
// jsdom には PointerEvent もポインターキャプチャも無いが、radix の Select は pointerdown で開くために
// その両方を必要とする（サイドバーや概要パネルのテストと同じ対処）。
if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

// 【補足】vi.hoisted で、vi.mock のファクトリ（ファイル先頭へ巻き上げられて先に実行される）からも参照できる
// 共有状態を作る。各 *State.current をテストごとに書き換えると、モックしたフックの戻り値が変わる。
// eventsMock / useChannelsMock はフックに渡されたオプション（workspaceCwd、types、enabled 等）を記録する。
const {
  eventsState,
  eventsMock,
  useChannelsMock,
  channelsState,
  workspaceState,
} = vi.hoisted(() => ({
  eventsState: {
    current: {
      data: undefined as
        | {
            events: Array<Record<string, unknown>>;
            truncated: boolean;
            channelLinkMeta?: Record<
              string,
              { type?: string; baseUrl?: string }
            >;
          }
        | undefined,
      loading: false,
      error: undefined as Error | undefined,
      reload: vi.fn(),
    },
  },
  eventsMock: vi.fn(),
  useChannelsMock: vi.fn(),
  channelsState: {
    current: {} as Record<string, { config?: Record<string, unknown> }>,
  },
  workspaceState: {
    current: {
      workspaceCwd: '/workspace/demo',
      capabilities: {
        features: ['channel_management'] as string[],
        workspaces: undefined as
          | Array<{
              id: string;
              cwd: string;
              primary: boolean;
              trusted: boolean;
            }>
          | undefined,
      },
    },
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useChannelEvents: (options: unknown) => {
    eventsMock(options);
    return eventsState.current;
  },
  useChannels: (options: unknown) => {
    useChannelsMock(options);
    return { channels: channelsState.current };
  },
  useWorkspace: () => workspaceState.current,
}));

const { ChannelEventsPage, KNOWN_OUTCOMES } = await import(
  './ChannelEventsPage'
);
const { CHANNEL_EVENTS_MESSAGES_EN, CHANNEL_EVENTS_MESSAGES_ZH } = await import(
  './channel-events-messages'
);
const { I18nProvider } = await import('../../i18n');

let container: HTMLDivElement;
let root: Root;

// 【補足】各テストの前に共有状態を既定値（データ無し、channel_management 機能あり、単一ワークスペース）へ戻す。
beforeEach(() => {
  eventsState.current = {
    data: undefined,
    loading: false,
    error: undefined,
    reload: vi.fn(),
  };
  eventsMock.mockClear();
  useChannelsMock.mockClear();
  channelsState.current = { bot: {}, 'ci-reporter': {} };
  workspaceState.current.capabilities.features = ['channel_management'];
  workspaceState.current.capabilities.workspaces = undefined;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

// 【補足】ページを指定ロケールで描画するヘルパーと、表示テキストでボタンを探してクリックするヘルパー。
async function renderPage(language: 'en' | 'zh-CN' = 'en') {
  await act(async () => {
    root.render(
      <I18nProvider language={language}>
        <ChannelEventsPage onClose={vi.fn()} />
      </I18nProvider>,
    );
  });
}

async function click(label: string) {
  const button = [...container.querySelectorAll('button')].find(
    (candidate) => candidate.textContent === label,
  );
  if (!button) throw new Error(`No button labelled ${label}`);
  await act(async () => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

// Radix Select opens on pointerdown and commits on click; a native click alone
// is not enough in jsdom (mirrors the overview panel's test helper).
// Radix の Select は pointerdown で開き click で確定する。jsdom ではネイティブの click だけでは不十分
// （概要パネルのテスト用ヘルパーと同じ）。
function pointerClick(element: HTMLElement): void {
  element.dispatchEvent(
    new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(
    new MouseEvent('mousedown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

describe('ChannelEventsPage', () => {
  // 【補足】イベント 1 件につき 1 行を新しい順に描画し、チャネル名・種別・結果・対象（owner/repo#番号）・
  // 実行者・理由・通知件数・所要時間を表示すること。値が無いカウンタは表示しないことも確かめる。
  it('renders a row per event with its target and reason', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'inbound',
          outcome: 'skipped',
          reason: 'reason_filter',
          repository: 'owner/repo',
          number: 42,
          actor: 'alice',
        },
        {
          at: '2026-11-02T02:01:00.000Z',
          channel: 'ci-reporter',
          type: 'poll',
          outcome: 'ok',
          durationMs: 12,
          detail: { notifications: 3 },
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('ci-reporter');
    expect(rows[0]?.textContent).toContain('Poll');
    expect(rows[0]?.textContent).toContain('OK');
    expect(rows[0]?.textContent).toContain('3 notifications');
    expect(rows[0]?.textContent).toContain('12 ms');
    expect(rows[1]?.textContent).toContain('Skipped');
    expect(rows[1]?.textContent).toContain('owner/repo#42');
    expect(rows[1]?.textContent).toContain('@alice');
    expect(rows[1]?.textContent).toContain('reason_filter');
    // Absence coverage for the new counters. The catalogs format a missing
    // count as zero, so dropping a `typeof … === 'number'` guard would not
    // leave a blank — it would print a confident wrong number on every poll
    // row, including this healthy one.
    // 新しいカウンタが「無いとき」の検証。カタログは件数が無いと 0 として整形するので、
    // `typeof … === 'number'` のガードを外すと空欄にはならず、この正常な行も含めすべての poll 行に
    // もっともらしい誤った数値が表示されてしまう。
    expect(rows[0]?.textContent).not.toContain('0 binding scans');
    expect(rows[0]?.textContent).not.toContain('binding scan');
    expect(rows[0]?.textContent).not.toContain('sessions listed');
    expect(rows[1]?.textContent).not.toContain('session ');
  });

  // 【補足】GitHub チャネルの PR（thread: 'pr:N'）と Issue（'issue:N'）を github.com の URL にリンクし、
  // 新しいタブで開く（target=_blank）・rel="noopener noreferrer"（開いた先から元ページを操作されない
  // セキュリティ対策）・aria-label を付けること。
  it('links GitHub PR and Issue targets to their web URL', async () => {
    channelsState.current = {
      'gh-bot': { config: { type: 'github' } },
    };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
        {
          at: '2026-11-02T02:01:00.000Z',
          channel: 'gh-bot',
          type: 'outbound',
          outcome: 'posted',
          repository: 'owner/repo',
          thread: 'issue:7',
          number: 7,
        },
      ],
    };

    await renderPage();

    // Rows render newest first.
    // 行は新しい順に描画される。
    const links = container.querySelectorAll<HTMLAnchorElement>(
      'a[href^="https://github.com/"]',
    );
    expect(links).toHaveLength(2);
    expect(links[0]?.getAttribute('href')).toBe(
      'https://github.com/owner/repo/issues/7',
    );
    expect(links[1]?.getAttribute('href')).toBe(
      'https://github.com/owner/repo/pull/42',
    );
    expect(links[1]?.textContent).toBe('owner/repo#42');
    expect(links[1]?.getAttribute('target')).toBe('_blank');
    expect(links[1]?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(links[1]?.getAttribute('aria-label')).toBe(
      'Open owner/repo#42 on GitHub',
    );
  });

  // 【補足】GitHub Enterprise（baseUrl が https://ホスト/api/v3）では、API ルートから Web の URL
  // （/api/v3 を除いたホスト）を組み立ててリンクすること。
  it('links GitHub Enterprise targets using the configured API root', async () => {
    channelsState.current = {
      'gh-bot': {
        config: { type: 'github', baseUrl: 'https://ghe.example.com/api/v3' },
      },
    };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };

    await renderPage();

    const link = container.querySelector<HTMLAnchorElement>('li a');
    expect(link?.getAttribute('href')).toBe(
      'https://ghe.example.com/owner/repo/pull/42',
    );
  });

  // 【補足】セキュリティ: baseUrl が http(s) でない（javascript: 等）場合はリンクにせず、テキストだけ表示すること。
  it('does not linkify a target whose configured base URL is not http(s)', async () => {
    channelsState.current = {
      'gh-bot': {
        config: { type: 'github', baseUrl: 'javascript:alert(1)' },
      },
    };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };

    await renderPage();

    expect(container.querySelectorAll('li a')).toHaveLength(0);
    expect(container.textContent).toContain('owner/repo#42');
  });

  // 【補足】GitHub 以外（dingtalk）のチャネルや、一覧に存在しない（削除済み）チャネルの対象はリンクにしないこと。
  it('keeps targets of non-GitHub or unknown channels as plain text', async () => {
    channelsState.current = {
      'ding-bot': { config: { type: 'dingtalk' } },
    };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'ding-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          number: 42,
        },
        {
          at: '2026-11-02T02:01:00.000Z',
          channel: 'removed-channel',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          number: 43,
        },
      ],
    };

    await renderPage();

    expect(container.querySelectorAll('li a')).toHaveLength(0);
    expect(container.textContent).toContain('owner/repo#42');
    expect(container.textContent).toContain('owner/repo#43');
  });

  it('links a user-scope channel missing from the listing via journal link metadata', async () => {
    // The documented GitHub setup: the channel lives in user settings, so
    // the scope-local management listing has no entry for it.
    // ドキュメント通りの GitHub 設定: チャネルはユーザー設定にあるため、スコープ単位の管理一覧には
    // 項目が無い。
    // 【補足】その場合でも、デーモンがジャーナル応答に添える channelLinkMeta（type / baseUrl）からリンクを作る。
    channelsState.current = {};
    eventsState.current.data = {
      truncated: false,
      channelLinkMeta: {
        'my-github': {
          type: 'github',
          baseUrl: 'https://ghe.example.com/api/v3',
        },
      },
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'my-github',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };

    await renderPage();

    const link = container.querySelector<HTMLAnchorElement>('li a');
    expect(link?.getAttribute('href')).toBe(
      'https://ghe.example.com/owner/repo/pull/42',
    );
    expect(link?.textContent).toBe('owner/repo#42');
  });

  it('prefers journal metadata over the listing when system settings override', async () => {
    // mergeSettings applies system settings last, so the effective baseUrl
    // can differ from the scope-local listing; the merged metadata wins.
    // mergeSettings はシステム設定を最後に適用するので、実効的な baseUrl はスコープ単位の一覧と
    // 異なることがある。マージ済みのメタデータが優先される。
    channelsState.current = {
      'gh-bot': {
        config: { type: 'github', baseUrl: 'https://workspace.example/api/v3' },
      },
    };
    eventsState.current.data = {
      truncated: false,
      channelLinkMeta: {
        'gh-bot': { type: 'github', baseUrl: 'https://system.example/api/v3' },
      },
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };

    await renderPage();

    const link = container.querySelector<HTMLAnchorElement>('li a');
    expect(link?.getAttribute('href')).toBe(
      'https://system.example/owner/repo/pull/42',
    );
  });

  // 【補足】デーモンが channelLinkMeta を送らない（古いデーモン等）場合は、チャネル一覧の設定にフォールバックすること。
  it('falls back to the listing when the daemon sends no journal metadata', async () => {
    channelsState.current = {
      'gh-bot': {
        config: { type: 'github', baseUrl: 'https://ghe.local/api/v3' },
      },
    };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };

    await renderPage();

    const link = container.querySelector<HTMLAnchorElement>('li a');
    expect(link?.getAttribute('href')).toBe(
      'https://ghe.local/owner/repo/pull/42',
    );
  });

  it('shows the thread-derived number on rows journaled without one', async () => {
    // ChannelBase.processPreflightedInbound writes thread but no number.
    // ChannelBase.processPreflightedInbound は thread を書くが number は書かない。
    // 【補足】そのため number が無い行でも thread（'pr:42'）から番号を取り出して表示・リンクすることを検証する。
    channelsState.current = { 'gh-bot': { config: { type: 'github' } } };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          actor: 'alice',
        },
        {
          at: '2026-11-02T02:01:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:43',
          actor: 'bob',
        },
      ],
    };

    await renderPage();

    const links = container.querySelectorAll<HTMLAnchorElement>('li a');
    expect(links).toHaveLength(2);
    expect(links[0]?.textContent).toBe('owner/repo#43');
    expect(links[0]?.getAttribute('href')).toBe(
      'https://github.com/owner/repo/pull/43',
    );
    expect(links[0]?.getAttribute('aria-label')).toBe(
      'Open owner/repo#43 on GitHub',
    );
    expect(links[1]?.textContent).toBe('owner/repo#42');
    expect(links[1]?.getAttribute('href')).toBe(
      'https://github.com/owner/repo/pull/42',
    );
  });

  // 【補足】channelLinkMeta があっても type が GitHub 以外ならリンクにしないこと。
  it('does not linkify journal link metadata of a non-GitHub channel', async () => {
    channelsState.current = {};
    eventsState.current.data = {
      truncated: false,
      channelLinkMeta: { 'ding-bot': { type: 'dingtalk' } },
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'ding-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          number: 42,
        },
      ],
    };

    await renderPage();

    expect(container.querySelectorAll('li a')).toHaveLength(0);
    expect(container.textContent).toContain('owner/repo#42');
  });

  // 【補足】デスクトップシェル（window.__TAURI__ がある環境）では、リンククリックの既定動作を止め、
  // Tauri の opener プラグイン（'plugin:opener|open_url'）経由で OS のブラウザに URL を開かせること。
  // finally で __TAURI__ を必ず削除し、他のテストに影響させない。
  it('opens the target through the desktop opener when clicked in the desktop shell', async () => {
    channelsState.current = { 'gh-bot': { config: { type: 'github' } } };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    try {
      await renderPage();
      const link = container.querySelector<HTMLAnchorElement>('li a');
      expect(link).toBeTruthy();
      let event: MouseEvent | undefined;
      await act(async () => {
        event = new MouseEvent('click', { bubbles: true, cancelable: true });
        link?.dispatchEvent(event);
      });
      expect(event?.defaultPrevented).toBe(true);
      expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
        url: 'https://github.com/owner/repo/pull/42',
      });
    } finally {
      delete (window as TauriWindow).__TAURI__;
    }
  });

  // 【補足】通常のブラウザでは既定動作を止めず、ネイティブのリンクとして新しいタブで開くこと。
  it('keeps the target a native link in plain browsers', async () => {
    channelsState.current = { 'gh-bot': { config: { type: 'github' } } };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };
    await renderPage();
    const link = container.querySelector<HTMLAnchorElement>('li a');
    expect(link?.href).toBe('https://github.com/owner/repo/pull/42');
    expect(link?.target).toBe('_blank');
    let event: MouseEvent | undefined;
    await act(async () => {
      event = new MouseEvent('click', { bubbles: true, cancelable: true });
      link?.dispatchEvent(event);
    });
    expect(event?.defaultPrevented).toBe(false);
  });

  // 【補足】セッション付きのイベントには「Open session」ボタンが出て、押すと window に 'qwen:open-session'
  // の CustomEvent を発行し、detail にイベントが記録したワークスペース（sessionWorkspaceCwd）を入れること。
  // 本番では App.tsx のリスナーがこれを受けて該当セッションへ遷移する。
  it('opens the associated session in the workspace the event names', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'task',
          outcome: 'running',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
          sessionId: 'session-bound',
          sessionWorkspaceCwd: '/work/other',
        },
      ],
    };
    await renderPage();

    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open session"]',
    );
    expect(button).toBeTruthy();
    let detail: unknown;
    const listener = (event: Event) => {
      detail = (event as CustomEvent).detail;
    };
    window.addEventListener('qwen:open-session', listener);
    try {
      await act(async () => {
        button!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    } finally {
      window.removeEventListener('qwen:open-session', listener);
    }
    expect(detail).toEqual({
      sessionId: 'session-bound',
      workspaceCwd: '/work/other',
    });
  });

  it('falls back to the selected workspace for records without an owner', async () => {
    // Outbound rows written before sessionWorkspaceCwd existed carry only
    // the sessionId; the reply session lives in the journal's workspace.
    // sessionWorkspaceCwd が導入される前に書かれた outbound 行は sessionId しか持たない。返信セッションは
    // ジャーナルのワークスペースにある。
    // 【補足】そのため detail.workspaceCwd は選択中のワークスペース（/workspace/demo）になる。
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'outbound',
          outcome: 'posted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
          sessionId: 'session-reply',
        },
      ],
    };
    await renderPage();

    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open session"]',
    );
    expect(button).toBeTruthy();
    let detail: unknown;
    const listener = (event: Event) => {
      detail = (event as CustomEvent).detail;
    };
    window.addEventListener('qwen:open-session', listener);
    try {
      await act(async () => {
        button!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    } finally {
      window.removeEventListener('qwen:open-session', listener);
    }
    expect(detail).toEqual({
      sessionId: 'session-reply',
      workspaceCwd: '/workspace/demo',
    });
  });

  // 【補足】sessionId の無いイベントにはセッションへのジャンプボタンを出さないこと。
  it('does not offer a session jump for events without a session', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };
    await renderPage();

    expect(
      container.querySelector('button[aria-label="Open session"]'),
    ).toBeNull();
  });

  // 【補足】まとめて記録されたスキップ行（detail.filtered）について、「このポーリングでさらに N 件除外」と表示すること。
  it('shows how many further notifications a collapsed skip stands for', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'inbound',
          outcome: 'skipped',
          reason: 'reason_filter',
          detail: { filtered: 280 },
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain('reason_filter');
    expect(rows[0]?.textContent).toContain('280 more filtered this poll');
  });

  // 【補足】種別フィルタ（Outbound）を選ぶと、useChannelEvents に types: ['outbound'] が渡され再取得されること。
  it('refetches with the selected event type', async () => {
    await renderPage();
    eventsMock.mockClear();

    await click('Outbound');

    expect(eventsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ types: ['outbound'] }),
    );
  });

  // 【補足】イベントが 0 件なら空状態（No events yet）を表示すること。
  it('shows the empty state before any event exists', async () => {
    eventsState.current.data = { truncated: false, events: [] };
    await renderPage();
    expect(container.textContent).toContain('No events yet');
  });

  // 【補足】ジャーナルの読み込みエラー時は見出しとエラーの詳細を表示すること。
  it('shows the error detail when the journal cannot be read', async () => {
    eventsState.current.error = new Error('journal unavailable');
    await renderPage();
    expect(container.textContent).toContain('Could not load Channel events');
    expect(container.textContent).toContain('journal unavailable');
  });

  // 【補足】ワークスペースの機能一覧に channel_management が無い場合は理由を説明し、
  // useChannelEvents を enabled: false で呼んでリクエスト自体を発行しないこと。
  it('explains that the workspace has no Channel management', async () => {
    workspaceState.current.capabilities.features = [];
    await renderPage();
    expect(container.textContent).toContain(
      'Channel events need Channel management in this workspace.',
    );
    expect(eventsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false }),
    );
  });

  // 【補足】複数ワークスペースがある場合、最初はプライマリ（/work/alpha）を読み、ワークスペース選択で
  // beta を選ぶとイベントとチャネル一覧の両方がそのワークスペースで再取得されること。
  // Radix Select の選択肢はポータル経由で document.body に描画されるため body から探す。
  it('reads the selected workspace, not only the primary one', async () => {
    workspaceState.current.capabilities.workspaces = [
      { id: 'primary', cwd: '/work/alpha', primary: true, trusted: true },
      { id: 'secondary', cwd: '/work/beta', primary: false, trusted: true },
    ];
    await renderPage();

    expect(eventsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceCwd: '/work/alpha' }),
    );

    const trigger = container.querySelector<HTMLElement>(
      'button[aria-label="Workspace"]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => {
      pointerClick(trigger!);
    });
    const option = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === 'beta');
    expect(option).toBeDefined();
    await act(async () => {
      pointerClick(option!);
    });

    expect(eventsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceCwd: '/work/beta' }),
    );
    expect(useChannelsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceCwd: '/work/beta' }),
    );
  });

  // 【補足】outcome 'failed_ambiguous'（失敗したが実際には投稿されたかもしれない）を生のトークンではなく
  // 「Failed (may have posted)」というラベルで表示し、エラー詳細も併せて出すこと。
  it('labels an ambiguous publication failure instead of showing the token', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'outbound',
          outcome: 'failed_ambiguous',
          repository: 'owner/repo',
          number: 42,
          error: '502 Bad Gateway',
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain('Failed (may have posted)');
    expect(rows[0]?.textContent).not.toContain('failed_ambiguous');
    expect(rows[0]?.textContent).toContain('502 Bad Gateway');
  });

  // 【補足】同じラベルが中国語ロケールでも訳されて表示されること。
  it('labels the ambiguous failure in Chinese too', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'outbound',
          outcome: 'failed_ambiguous',
        },
      ],
    };

    await renderPage('zh-CN');

    expect(container.textContent).toContain('失败（可能已发表）');
    expect(container.textContent).not.toContain('failed_ambiguous');
  });

  // 【補足】delivered（バインド済みセッションへの非公開配信）・retired（dead_letter 等で処理打ち切り）・
  // degraded（スキャンの機能低下）の各 outcome にラベルが付くこと。
  it('labels the private delivery and degraded scan outcomes', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'task',
          outcome: 'delivered',
          repository: 'owner/repo',
          number: 42,
        },
        {
          at: '2026-11-02T02:01:00.000Z',
          channel: 'bot',
          type: 'task',
          outcome: 'retired',
          reason: 'dead_letter',
        },
        {
          at: '2026-11-02T02:02:00.000Z',
          channel: 'bot',
          type: 'poll',
          outcome: 'degraded',
          reason: 'bindings_unreachable',
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    expect(rows).toHaveLength(3);
    // Newest first, like every other row on the page.
    // ページ上の他の行と同じく、新しい順。
    expect(rows[0]?.textContent).toContain('Degraded');
    expect(rows[0]?.textContent).toContain('bindings_unreachable');
    expect(rows[1]?.textContent).toContain('Retired');
    expect(rows[1]?.textContent).toContain('dead_letter');
    expect(rows[2]?.textContent).toContain('Delivered');
  });

  // 【補足】outcome は degraded でも reason が watch_reconcile_recovered（回復を示す）なら、
  // 「Recovered」と表示すること。障害継続中と誤読させないため。
  it('labels the watch-guard recovery edge as recovered, not degraded', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'poll',
          outcome: 'degraded',
          reason: 'watch_reconcile_recovered',
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    // The wire outcome stays `degraded`; the recovery reason names the label,
    // so the row cannot read as an ongoing failure.
    // 通信上の outcome は `degraded` のまま。回復を示す reason がラベルを決めるので、この行が
    // 進行中の障害として読まれることはない。
    expect(rows[0]?.textContent).toContain('Recovered');
    expect(rows[0]?.textContent).not.toContain('Degraded');
    expect(rows[0]?.textContent).toContain('watch_reconcile_recovered');
  });

  // 【補足】watch_budget_recovered（API 予算の回復）でも同様に「Recovered」と表示すること。
  it('labels the watch-budget recovery edge as recovered, not degraded', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'poll',
          outcome: 'degraded',
          reason: 'watch_budget_recovered',
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    expect(rows[0]?.textContent).toContain('Recovered');
    expect(rows[0]?.textContent).not.toContain('Degraded');
    expect(rows[0]?.textContent).toContain('watch_budget_recovered');
  });

  it('renders the low-budget numbers so a near-boundary trip is distinguishable', async () => {
    // 199/200 (another consumer on a shared token) and 12/200 (mentions about
    // to starve) must not look identical, and the reserve shown confirms what
    // is actually in force after an operator edits it.
    // 199/200（共有トークンを別の利用者が使っている）と 12/200（メンション処理が枯渇しかけている）が
    // 同じに見えてはならない。また表示される予備量（reserve）は、オペレーターが編集した後に実際に
    // 有効になっている値を確認する手段になる。
    // 【補足】watch_budget_low = GitHub API の残りレート制限（remaining）が予備量を下回った状態。
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'poll',
          outcome: 'degraded',
          reason: 'watch_budget_low',
          detail: { remaining: 12, reserve: 200 },
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    expect(rows[0]?.textContent).toContain('watch_budget_low');
    expect(rows[0]?.textContent).toContain('12');
    expect(rows[0]?.textContent).toContain('200');
  });

  // 【補足】非公開配信がどのセッションに届いたかを、短縮したセッション ID のチップで表示すること。
  it('shows which session a private delivery reached', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'task',
          outcome: 'delivered',
          repository: 'owner/repo',
          number: 42,
          sessionId: '3f2b8c1e-9d4a-4b7e-8c1f-2a5d9e0b7c31',
        },
      ],
    };

    await renderPage();

    const chip = container.querySelector('li code[title]');
    expect(chip).not.toBeNull();
    // Truncated for the row, full identity on hover: a UUID would otherwise
    // push the reason and the counters out of the column.
    // 行では短縮表示し、ホバー（title 属性）で完全な ID を見せる。UUID をそのまま出すと、理由や
    // カウンタが列からはみ出してしまう。
    expect(chip?.textContent).toBe('session 3f2b8c1e');
    expect(chip?.getAttribute('title')).toBe(
      '3f2b8c1e-9d4a-4b7e-8c1f-2a5d9e0b7c31',
    );
  });

  // 【補足】バインディングスキャンの機能低下行で、連続回数（streak）と列挙されたセッション数を表示すること
  // （単数形 "1 session" の扱いも含む）。
  it('shows the degraded binding scan counters', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'poll',
          outcome: 'degraded',
          reason: 'bindings_partial',
          detail: { streak: 10, sessions: 1 },
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    expect(rows[0]?.textContent).toContain('bindings_partial');
    expect(rows[0]?.textContent).toContain('10 consecutive binding scans');
    expect(rows[0]?.textContent).toContain('1 session listed');
  });

  it('has an English and a Chinese label for every known outcome', async () => {
    // The translator falls back to English and then to the key, so a missing
    // Chinese label renders English rather than failing loudly. Check the
    // catalogs directly.
    // 翻訳関数は英語、次にキーへとフォールバックするので、中国語ラベルが欠けていても大きな失敗には
    // ならず英語が表示されるだけ。そのためカタログを直接確認する。
    // 【補足】KNOWN_OUTCOMES の全 outcome にキーがあり、英中のキー集合が完全一致することを検証する。
    expect(KNOWN_OUTCOMES.size).toBeGreaterThan(0);
    const enKeys = Object.keys(CHANNEL_EVENTS_MESSAGES_EN);
    const zhKeys = Object.keys(CHANNEL_EVENTS_MESSAGES_ZH);
    for (const outcome of KNOWN_OUTCOMES) {
      const key = `channelEvents.outcome.${outcome}`;
      expect(enKeys).toContain(key);
      expect(zhKeys).toContain(key);
    }
    expect(enKeys.sort()).toEqual(zhKeys.sort());
  });

  it('keeps the interpolating labels as functions in both catalogs', async () => {
    // The translator ignores vars for a plain string, so turning one of these
    // into a string — or keeping the arrow but dropping the interpolation —
    // renders a bare "列出" / "连续 次绑定扫描" / "会话 " on every row. A key
    // comparison cannot see that; the shape can.
    // 翻訳関数は素の文字列に対しては変数を無視するので、これらのどれかを文字列に変えたり、アロー関数の
    // まま補間を落としたりすると、すべての行に中身の無い「列出」/「连续 次绑定扫描」/「会话 」が描画される。
    // キーの比較ではそれを検出できないが、形（関数かどうか）なら検出できる。
    const interpolating = [
      'channelEvents.session',
      'channelEvents.streak',
      'channelEvents.sessions',
      'channelEvents.notifications',
      'channelEvents.moreFiltered',
      'channelEvents.duration',
      'channelEvents.openTarget',
    ];
    // Collected rather than asserted per key so the failure names the offenders.
    // キーごとにアサートせず集めてから比較するので、失敗時に違反したキーの名前が分かる。
    const notFunctions = interpolating.filter(
      (key) =>
        typeof CHANNEL_EVENTS_MESSAGES_EN[key] !== 'function' ||
        typeof CHANNEL_EVENTS_MESSAGES_ZH[key] !== 'function',
    );
    expect(notFunctions).toEqual([]);
  });

  // 【補足】中国語ロケールでカウンタとセッションチップが値を補間した状態で描画されること（実描画での確認）。
  it('renders the Chinese counters and session chip with their values', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'task',
          outcome: 'delivered',
          repository: 'owner/repo',
          number: 42,
          sessionId: '3f2b8c1e-9d4a-4b7e-8c1f-2a5d9e0b7c31',
        },
        {
          at: '2026-11-02T02:01:00.000Z',
          channel: 'bot',
          type: 'poll',
          outcome: 'degraded',
          reason: 'bindings_partial',
          detail: { streak: 10, sessions: 1 },
        },
      ],
    };

    await renderPage('zh-CN');

    const rows = container.querySelectorAll('li');
    expect(rows).toHaveLength(2);
    // Newest first: the degraded poll, then the delivery.
    // 新しい順: 機能低下の poll、その次に配信。
    expect(rows[0]?.textContent).toContain('连续 10 次绑定扫描');
    expect(rows[0]?.textContent).toContain('列出 1 个会话');
    expect(rows[1]?.textContent).toContain('已投递');
    expect(rows[1]?.textContent).toContain('会话 3f2b8c1e');
    // A dropped interpolation leaves the counter's frame with a hole in it.
    // The shape test alone would not catch that, and the render alone would
    // not catch a plain-string label until a row happens to carry the var.
    // 補間が抜けると、カウンタの枠に穴が空いた文字列になる。形のテストだけではそれを検出できず、
    // 描画テストだけでは、変数を持つ行がたまたま現れるまで素の文字列ラベルを検出できない。
    expect(rows[0]?.textContent).not.toContain('连续  次');
    expect(rows[0]?.textContent).not.toContain('列出  个');
  });

  // 【補足】中国語ロケールで degraded / retired / recovered の各ラベルが英語のまま残っていないこと。
  it('renders the Chinese degraded, retired and recovered outcome labels', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'poll',
          outcome: 'degraded',
          reason: 'bindings_partial',
          detail: { streak: 10, sessions: 1 },
        },
        {
          at: '2026-11-02T02:01:00.000Z',
          channel: 'bot',
          type: 'task',
          outcome: 'retired',
          reason: 'dead_letter',
        },
        {
          at: '2026-11-02T02:02:00.000Z',
          channel: 'bot',
          type: 'poll',
          outcome: 'degraded',
          reason: 'watch_reconcile_recovered',
        },
      ],
    };

    await renderPage('zh-CN');

    const rows = container.querySelectorAll('li');
    expect(rows).toHaveLength(3);
    // Newest first: recovered, retired, degraded. A translator round that set
    // any of these back to the English word would otherwise ship green — the
    // parity test only checks key presence, not the rendered value.
    // 新しい順: recovered、retired、degraded。翻訳作業でこれらのどれかが英単語に戻されても、このテストが
    // 無ければ緑のまま出荷されてしまう。パリティテストはキーの存在しか見ず、描画された値は見ないため。
    expect(rows[0]?.textContent).toContain('已恢复');
    expect(rows[0]?.textContent).not.toContain('Recovered');
    expect(rows[1]?.textContent).toContain('已终止');
    expect(rows[1]?.textContent).not.toContain('Retired');
    expect(rows[2]?.textContent).toContain('降级');
    expect(rows[2]?.textContent).not.toContain('Degraded');
  });

  // 【補足】中国語ロケールでリンクの aria-label（「在 GitHub 上打开 …」）に対象が補間されていること。
  it('renders the Chinese open-target label with its repository and number', async () => {
    channelsState.current = {
      'gh-bot': { config: { type: 'github' } },
    };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };

    await renderPage('zh-CN');

    // The shape guard catches a plain-string openTarget, but only a render
    // assertion catches a function that dropped its interpolation: every ZH
    // row would otherwise read "在 GitHub 上打开" with no target.
    // 形のガードは素の文字列の openTarget を検出するが、補間を落とした関数を検出できるのは描画の
    // アサーションだけ。さもないと中国語のすべての行が対象無しの「在 GitHub 上打开」になってしまう。
    const link = container.querySelector('li a[target="_blank"]');
    expect(link?.getAttribute('aria-label')).toBe(
      '在 GitHub 上打开 owner/repo#42',
    );
  });
});
