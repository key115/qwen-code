// @vitest-environment jsdom

// 【補足】このファイルの役割:
// browser-turn-notifications.tsx（AI のターン完了・失敗・承認待ち・回答待ちを、ページが非フォーカスの
// ときにブラウザのデスクトップ通知で知らせる仕組み）のテスト。
// 主な観点:
// - 通知許可（Notification.requestPermission）を「最初のパネル表示時に 1 回だけ」自動で求め、
//   以後はユーザーの明示操作でのみ再要求すること
// - 通知の ON/OFF 設定の既定値・localStorage への保存・他タブとの同期・ストレージが使えない場合の代替
// - 通知タイトル／本文の整形（ブランド名、Markdown 除去、制御文字除去、長さ制限、多言語化）
// - フォアグラウンド時・キャンセル時は通知しない、エラー詳細を漏らさない
// - 複数タブ間で Web Locks と localStorage の「通知済み（claim）」を共有して重複通知を防ぐ
// - 通知クリックで該当セッションを開くイベント（'qwen:open-session'）を発行する
// テスト基盤: ブラウザの Notification を FakeNotification に差し替え、localStorage・crypto・
// isSecureContext・navigator.locks を vi.stubGlobal で偽装している。
import { webcrypto } from 'node:crypto';
import { act, StrictMode, useContext, useEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserTurnNotifications,
  BROWSER_NOTIFICATIONS_STORAGE_KEY,
  useBrowserNotificationSettings,
} from './browser-turn-notifications';
import {
  TurnNotificationContext,
  TurnNotificationNavigationContext,
  type TurnNotificationObserver,
} from './daemon/session/turn-notification-context';

// 【補足】useBrowserNotificationSettings() の戻り値（undefined を除いた型）。NonNullable<ReturnType<...>> は
// 「関数の戻り値型から null/undefined を取り除いた型」を作る TypeScript のユーティリティ型。
type Settings = NonNullable<ReturnType<typeof useBrowserNotificationSettings>>;
// 【補足】Probe コンポーネントがフックやコンテキストから取り出した値を、テスト本体へ渡すための入れ物。
// settings: 設定 API、observer: ターンイベントを流し込む口、navigationTarget: 'qwen:open-session' の発行先。
interface Capture {
  settings?: Settings;
  observer?: TurnNotificationObserver;
  navigationTarget?: EventTarget;
}
// 【補足】FakeNotification が生成されるたびにここへ積まれる。「何件通知されたか・中身は何か」の検証に使う。
const notifications: FakeNotification[] = [];
// 【補足】ブラウザの Notification API の偽物。permission（許可状態）と requestPermission（許可ダイアログ）を
// テストから操作でき、onclick/onerror を直接呼んでクリックや表示失敗を再現できる。
class FakeNotification {
  static permission: NotificationPermission = 'granted';
  static requestPermission = vi.fn(
    async (): Promise<NotificationPermission> => {
      FakeNotification.permission = 'granted';
      return 'granted';
    },
  );
  onclick?: () => void;
  onerror?: () => void;
  close = vi.fn();
  constructor(
    public title: string,
    public options: NotificationOptions,
  ) {
    notifications.push(this);
  }
}
// 【補足】afterEach でまとめて unmount するため、作成した React ルートを記録しておく。
const roots: Root[] = [];
// 【補足】中身を描画しない「探針」コンポーネント。Provider 配下でフック／コンテキストの現在値を capture に書き出す。
function Probe({ capture }: { capture: Capture }) {
  capture.settings = useBrowserNotificationSettings();
  capture.observer = useContext(TurnNotificationContext);
  capture.navigationTarget = useContext(TurnNotificationNavigationContext);
  return null;
}
// 【補足】Probe を BrowserTurnNotifications（言語 en）で包んで描画する。wrapper を渡すと
// Provider の options や StrictMode などの包み方をテストごとに変えられる。
function render(capture: Capture, wrapper?: (node: ReactNode) => ReactNode) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      wrapper ? (
        wrapper(<Probe capture={capture} />)
      ) : (
        <BrowserTurnNotifications language="en">
          <Probe capture={capture} />
        </BrowserTurnNotifications>
      ),
    ),
  );
  return root;
}
// 【補足】ターン完了イベント（turn_complete, stopReason=end_turn）を observer に流し込み、
// 非同期の通知処理（ハッシュ計算・ロック取得など）が終わるまで少し待つ。
// promptId を変えると「別のターン」として扱われる（同じ promptId は重複として抑止される）。
async function settle(capture: Capture, promptId = 'prompt') {
  await act(async () => {
    capture.observer!.observe('scope', 'session', {
      type: 'turn_complete',
      data: { sessionId: 'session', promptId, stopReason: 'end_turn' },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}
// 【補足】scope（接続先単位の識別子）を retain（参照カウント的に保持）し、そのスコープのイベントを
// 通知対象にする。戻り値は解放関数。
function attach(capture: Capture) {
  return capture.observer!.retain('scope');
}

// 【補足】各テスト前の共通準備:
// 1. React の act() 環境を有効化し、通知記録をリセット
// 2. localStorage を Map ベースの偽物に差し替え（テスト間で状態が漏れないように）
// 3. 通知許可を granted、requestPermission は「許可される」実装に戻す
// 4. Notification / crypto（通知済みタグの SHA-256 計算用）/ isSecureContext / navigator.locks を偽装
// 5. ページは「表示中だがフォーカスなし」＝通知を出すべき状態にしておく
beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  notifications.length = 0;
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
    clear: () => values.clear(),
  });
  FakeNotification.permission = 'granted';
  FakeNotification.requestPermission
    .mockReset()
    .mockImplementation(async () => {
      FakeNotification.permission = 'granted';
      return 'granted';
    });
  vi.stubGlobal('Notification', FakeNotification);
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('navigator', { locks: undefined });
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
});
// 【補足】描画した React ルートを全て unmount し、モックとグローバル差し替えを元に戻す。
afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// 【補足】ブラウザ通知機能全体のテスト群。
describe('browser task notifications', () => {
  // 【補足】StrictMode（開発時に effect を 2 回実行する React のモード）でも、初回パネル表示時の
  // 許可要求が 1 回だけ行われ、許可後に pending 解除・通知 ON になることを検証。
  it('settles a first-panel grant when the panel mounts under Strict Mode', async () => {
    FakeNotification.permission = 'default';
    function FirstPanel() {
      const request = useBrowserNotificationSettings()?.requestPermissionOnce;
      useEffect(() => request?.(), [request]);
      return null;
    }
    const capture: Capture = {};
    render(capture, (node) => (
      <StrictMode>
        <BrowserTurnNotifications language="en">
          <FirstPanel />
          {node}
        </BrowserTurnNotifications>
      </StrictMode>
    ));
    await act(async () => {});
    expect(FakeNotification.requestPermission).toHaveBeenCalledOnce();
    expect(capture.settings!.pending).toBe(false);
    expect(capture.settings!.enabled).toBe(true);
    expect(capture.settings!.permission).toBe('granted');
  });

  // 【補足】自動の許可要求は「パネルをまたいでも、再マウントしても」1 回きり（ユーザーを煩わせないため）。
  // ただしユーザーが設定で明示的に ON にした場合（setEnabled(true)）は再要求できることを検証。
  it('attempts first-panel authorization once across panels and remounts, with manual retry', async () => {
    FakeNotification.permission = 'default';
    FakeNotification.requestPermission.mockResolvedValue('default');
    const first: Capture = {};
    const root = render(first);
    await act(async () => {
      first.settings!.requestPermissionOnce();
      first.settings!.requestPermissionOnce();
    });
    expect(FakeNotification.requestPermission).toHaveBeenCalledOnce();
    expect(first.settings!.pending).toBe(false);
    expect(first.settings!.enabled).toBe(false);
    act(() => root.unmount());
    const next: Capture = {};
    render(next);
    await act(async () => next.settings!.requestPermissionOnce());
    expect(FakeNotification.requestPermission).toHaveBeenCalledOnce();
    FakeNotification.requestPermission.mockImplementation(async () => {
      FakeNotification.permission = 'granted';
      return 'granted';
    });
    await act(async () => next.settings!.setEnabled(true));
    expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(2);
    expect(next.settings!.enabled).toBe(true);
    expect(next.settings!.permission).toBe('granted');
  });

  // 【補足】ユーザー操作による許可ダイアログが表示中（未回答）の間にパネルが現れても自動要求を重ねず、
  // ダイアログが閉じられた（default のまま）後も自動要求しないことを検証。
  it('does not auto-request after an in-flight manual prompt is dismissed', async () => {
    FakeNotification.permission = 'default';
    let dismiss!: (permission: NotificationPermission) => void;
    FakeNotification.requestPermission.mockImplementation(
      () =>
        new Promise((resolve) => {
          dismiss = resolve;
        }),
    );
    const capture: Capture = {};
    const root = render(capture);
    act(() => {
      void capture.settings!.setEnabled(true);
    });
    function Panel() {
      const request = useBrowserNotificationSettings()?.requestPermissionOnce;
      useEffect(() => request?.(), [request]);
      return null;
    }
    act(() =>
      root.render(
        <BrowserTurnNotifications language="en">
          <Panel />
          <Probe capture={capture} />
        </BrowserTurnNotifications>,
      ),
    );
    expect(capture.settings!.pending).toBe(true);
    await act(async () => dismiss('default'));
    expect(FakeNotification.requestPermission).toHaveBeenCalledOnce();
    expect(capture.settings!.pending).toBe(false);
  });

  // 【補足】it.each は同じテストを引数を変えて複数回実行する（JUnit の @ParameterizedTest に相当）。
  // 明示的に OFF・拒否済み・許可済み・非セキュアコンテキスト（通知 API 使用不可）のいずれでも、
  // 自動の許可要求をしないことを検証。
  it.each(['off', 'denied', 'granted', 'unavailable'] as const)(
    'does not auto-request notification authorization when %s',
    async (reason) => {
      FakeNotification.permission = reason === 'denied' ? 'denied' : 'default';
      if (reason === 'granted') FakeNotification.permission = 'granted';
      if (reason === 'off')
        localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'false');
      if (reason === 'unavailable') vi.stubGlobal('isSecureContext', false);
      const capture: Capture = {};
      render(capture);
      await act(async () => capture.settings!.requestPermissionOnce());
      expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
      expect(capture.settings!.enabled).toBe(false);
    },
  );

  // 【補足】localStorage への書き込みが失敗する環境でも、初回許可で通知が ON になり（persistent=false＝保存されない）、
  // 連続呼び出しでも許可要求が 1 回に抑えられることを検証。
  it('enables notifications after a first-panel grant and deduplicates without storage', async () => {
    FakeNotification.permission = 'default';
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    const capture: Capture = {};
    render(capture);
    await act(async () => {
      capture.settings!.requestPermissionOnce();
      capture.settings!.requestPermissionOnce();
    });
    expect(FakeNotification.requestPermission).toHaveBeenCalledOnce();
    expect(capture.settings!.enabled).toBe(true);
    expect(capture.settings!.permission).toBe('granted');
    expect(capture.settings!.persistent).toBe(false);
  });

  // 【補足】承認待ち（approval）・回答待ち（question）のリマインダー通知のテスト。
  // 1. 通知のタイトルにセッション名、本文に種類ごとの文言が入る
  // 2. クリックでウィンドウにフォーカスし、捕捉しておいたセッション（target）を開くイベントを発行して通知を閉じる
  // 3. リマインダーはターン完了通知の「通知済み」枠を消費しない（同じ promptId の完了通知が別タグで届く）
  it.each([
    [
      'approval',
      'This session needs your approval. Return to review the request.',
    ],
    ['question', 'This session is waiting for your answer. Return to respond.'],
  ] as const)(
    'delivers a %s reminder and opens its captured session without consuming completion',
    async (attention, body) => {
      window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'true');
      const capture: Capture = {};
      render(capture);
      attach(capture);
      const target = {
        sessionId: 'session',
        sessionContext: { kind: 'workspace' as const, cwd: '/workspace' },
      };
      const open = vi.fn();
      capture.navigationTarget!.addEventListener('qwen:open-session', open);
      const event = {
        type: 'permission_request',
        data: { sessionId: 'session', requestId: 'prompt' },
      };
      await act(async () => {
        capture.observer!.observe('scope', 'session', event, false, {
          attention,
          sessionTitle: 'Review changes',
          target,
        });
        await vi.waitFor(() => expect(notifications).toHaveLength(1));
      });
      expect(notifications[0]?.title).toBe('QwenCode · Review changes');
      expect(notifications[0]?.options.body).toBe(body);
      const focus = vi.spyOn(window, 'focus').mockImplementation(() => {});
      notifications[0]?.onclick?.();
      expect(focus).toHaveBeenCalledOnce();
      expect((open.mock.calls[0]![0] as CustomEvent).detail).toEqual(target);
      expect(notifications[0]?.close).toHaveBeenCalledOnce();
      await settle(capture);
      expect(notifications).toHaveLength(2);
      expect(notifications[1]?.options.tag).not.toBe(
        notifications[0]?.options.tag,
      );
    },
  );

  // 【補足】フォアグラウンド・通知 OFF・許可拒否・履歴再生（過去イベントの再送）のときは承認/回答待ちを
  // 通知しないこと、また後で条件が整っても過去のリクエストを遡って通知（backfill）しないことを検証。
  // 最後に通常のターン完了通知だけが 1 件届くことで、抑止がリマインダーに限られることも確かめている。
  it.each(['foreground', 'disabled', 'denied', 'history'] as const)(
    'keeps an action request silent when %s, without later backfill',
    async (reason) => {
      if (reason !== 'disabled')
        window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'true');
      if (reason === 'denied') FakeNotification.permission = 'denied';
      if (reason === 'foreground')
        vi.mocked(document.hasFocus).mockReturnValue(true);
      const capture: Capture = {};
      render(capture);
      attach(capture);
      const event = {
        type: 'permission_request',
        data: { sessionId: 'session', requestId: 'quiet' },
      };
      await act(async () => {
        capture.observer!.observe(
          'scope',
          'session',
          event,
          reason === 'history',
          { attention: 'question' },
        );
      });
      expect(notifications).toHaveLength(0);
      if (reason === 'history') return;
      FakeNotification.permission = 'granted';
      vi.mocked(document.hasFocus).mockReturnValue(false);
      await act(() => capture.settings!.setEnabled(true));
      await act(async () => {
        capture.observer!.observe('scope', 'session', event, false, {
          attention: 'question',
        });
      });
      await settle(capture, 'quiet-marker');
      expect(notifications).toHaveLength(1);
      expect(notifications[0]?.options.body).toBe('This turn has completed.');
    },
  );

  // 【補足】language="zh-CN" のとき、承認待ち・回答待ちの本文が中国語になることを検証。
  it('localizes action reminders in Chinese', async () => {
    window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'true');
    const capture: Capture = {};
    render(capture, (node) => (
      <BrowserTurnNotifications language="zh-CN">
        {node}
      </BrowserTurnNotifications>
    ));
    attach(capture);
    await act(async () => {
      for (const attention of ['approval', 'question'] as const) {
        capture.observer!.observe(
          'scope',
          'session',
          {
            type: 'permission_request',
            data: { sessionId: 'session', requestId: attention },
          },
          false,
          { attention },
        );
      }
      await vi.waitFor(() => expect(notifications).toHaveLength(2));
    });
    expect(
      notifications.map((notification) => notification.options.body),
    ).toEqual([
      '此会话需要你的审批，请返回查看请求。',
      '此会话正在等待你的回答，请返回处理。',
    ]);
  });

  // 【補足】埋め込み側の options.defaultEnabled=true のときだけ既定で ON になる（保存値は書かない）こと、
  // ユーザーが明示的に OFF にした選択は再マウント（リロード相当）後も維持されることを検証。
  it('defaults on only when configured and preserves an explicit off choice after remount', async () => {
    const capture: Capture = {};
    const wrapper = (node: ReactNode) => (
      <BrowserTurnNotifications
        language="en"
        options={{ defaultEnabled: true }}
      >
        {node}
      </BrowserTurnNotifications>
    );
    const root = render(capture, wrapper);
    attach(capture);
    expect(capture.settings!.enabled).toBe(true);
    expect(
      window.localStorage.getItem(BROWSER_NOTIFICATIONS_STORAGE_KEY),
    ).toBeNull();
    await settle(capture);
    expect(notifications).toHaveLength(1);
    await act(() => capture.settings!.setEnabled(false));
    act(() => root.render(null));
    render(capture, wrapper);
    attach(capture);
    expect(capture.settings!.enabled).toBe(false);
    await settle(capture, 'after-reload');
    expect(notifications).toHaveLength(1);
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
  });

  // 【補足】既定 ON でも、ブラウザの許可が未決定（default）や拒否（denied）なら自動で許可要求も通知もしない。
  // 未決定の場合は、ユーザーが ON 操作をしたときに初めて許可を求め、その後は通知されることを検証。
  it.each(['default', 'denied'] as const)(
    'does not request permission or deliver automatically with default on and permission %s',
    async (permission) => {
      FakeNotification.permission = permission;
      const capture: Capture = {};
      render(capture, (node) => (
        <BrowserTurnNotifications
          language="en"
          options={{ defaultEnabled: true }}
        >
          {node}
        </BrowserTurnNotifications>
      ));
      attach(capture);
      expect(capture.settings!.enabled).toBe(true);
      await settle(capture);
      expect(notifications).toHaveLength(0);
      expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
      if (permission === 'default') {
        await act(() => capture.settings!.setEnabled(true));
        expect(FakeNotification.requestPermission).toHaveBeenCalledOnce();
        await settle(capture, 'authorized');
        expect(notifications).toHaveLength(1);
      }
    },
  );

  // 【補足】他タブ等で保存値が削除された（storage イベント）とき、最初にマウントされた時点の既定値（true）に
  // 戻ることを検証。途中で props の defaultEnabled が変わっても「ユーザーの選択」とはみなさない。
  it('restores its initial default after storage deletion without treating prop changes as user choices', async () => {
    window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'false');
    const capture: Capture = {};
    const root = render(capture, (node) => (
      <BrowserTurnNotifications
        language="en"
        options={{ defaultEnabled: true }}
      >
        {node}
      </BrowserTurnNotifications>
    ));
    act(() =>
      root.render(
        <BrowserTurnNotifications
          language="en"
          options={{ defaultEnabled: false }}
        >
          <Probe capture={capture} />
        </BrowserTurnNotifications>,
      ),
    );
    expect(capture.settings!.enabled).toBe(false);
    act(() => {
      window.localStorage.removeItem(BROWSER_NOTIFICATIONS_STORAGE_KEY);
      window.dispatchEvent(
        new StorageEvent('storage', { key: BROWSER_NOTIFICATIONS_STORAGE_KEY }),
      );
    });
    expect(capture.settings!.enabled).toBe(true);
    await act(() => capture.settings!.setEnabled(false));
    act(() => {
      window.localStorage.clear();
      window.dispatchEvent(new StorageEvent('storage', { key: null }));
    });
    expect(capture.settings!.enabled).toBe(true);
  });

  // 【補足】localStorage が読めない（例外を投げる）環境では、既定 ON 指定があっても OFF で始め、
  // ユーザーの明示的な選択はそのページ内だけ（persistent=false）で有効になることを検証。
  it('starts off with unreadable storage and allows an explicit temporary choice', async () => {
    vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const capture: Capture = {};
    render(capture, (node) => (
      <BrowserTurnNotifications
        language="en"
        options={{ defaultEnabled: true }}
      >
        {node}
      </BrowserTurnNotifications>
    ));
    expect(capture.settings!.enabled).toBe(false);
    expect(capture.settings!.persistent).toBe(false);
    await act(() => capture.settings!.setEnabled(true));
    expect(capture.settings!.enabled).toBe(true);
    await act(() => capture.settings!.setEnabled(false));
    expect(capture.settings!.enabled).toBe(false);
  });

  // 【補足】アプリ側の言語設定変更（syncLanguage）が通知文言に反映されることを検証。
  it('uses the synchronized App language after preference updates', async () => {
    const capture: Capture = {};
    render(capture);
    attach(capture);
    act(() => capture.settings!.syncLanguage('zh-CN'));
    await act(() => capture.settings!.setEnabled(true));
    await settle(capture);
    expect(notifications[0]?.options.body).toBe('本轮已完成。');
  });

  // 【補足】ブランド設定（appName, iconUrl）の既定値と正規化のテスト。空白だけの値は未指定扱いになり、
  // 前後の空白は取り除かれ、未指定ならアイコンは同梱の qwen-code-notification*.png になる。
  it.each([
    [{}, 'QwenCode', undefined],
    [{ appName: '  ', iconUrl: '\n' }, 'QwenCode', undefined],
    [{ appName: '  DataAgent  ' }, 'DataAgent', undefined],
    [
      { iconUrl: 'https://cdn.example.com/icon.png' },
      'QwenCode',
      'https://cdn.example.com/icon.png',
    ],
    [
      { appName: 'DataAgent', iconUrl: ' https://cdn.example.com/icon.png ' },
      'DataAgent',
      'https://cdn.example.com/icon.png',
    ],
  ] as const)(
    'uses independent branding defaults for %j',
    async (options, name, icon) => {
      window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'true');
      const capture: Capture = {};
      render(capture, (node) => (
        <BrowserTurnNotifications language="en" options={options}>
          {node}
        </BrowserTurnNotifications>
      ));
      attach(capture);
      await settle(capture);
      expect(notifications[0]?.title).toBe(name);
      if (icon) expect(notifications[0]?.options.icon).toBe(icon);
      else
        expect(notifications[0]?.options.icon).toMatch(
          /qwen-code-notification[^/]*\.png$/,
        );
    },
  );

  // 【補足】ブランド設定を途中で変えても observer や ON/OFF 設定がリセットされず、
  // 以降の通知にだけ新しいブランド名・アイコンが使われることを検証。
  it('updates branding for new notifications without resetting the observer or preference', async () => {
    const capture: Capture = {};
    const root = render(capture, (node) => (
      <BrowserTurnNotifications
        language="en"
        options={{ appName: 'DataAgent' }}
      >
        {node}
      </BrowserTurnNotifications>
    ));
    attach(capture);
    const observer = capture.observer;
    await act(() => capture.settings!.setEnabled(true));
    const notify = async (promptId: string) => {
      await act(async () => {
        capture.observer!.observe(
          'scope',
          'session',
          {
            type: 'turn_complete',
            data: { sessionId: 'session', promptId, stopReason: 'end_turn' },
          },
          false,
          { sessionTitle: 'Build result' },
        );
        await vi.waitFor(() =>
          expect(notifications).toHaveLength(promptId === 'first' ? 1 : 2),
        );
      });
    };
    await notify('first');
    act(() =>
      root.render(
        <BrowserTurnNotifications
          language="en"
          options={{
            appName: 'Other App',
            iconUrl: 'https://cdn.example.com/new.png',
          }}
        >
          <Probe capture={capture} />
        </BrowserTurnNotifications>,
      ),
    );
    expect(capture.observer).toBe(observer);
    expect(capture.settings!.enabled).toBe(true);
    await notify('second');
    expect(notifications[0]?.title).toBe('DataAgent · Build result');
    expect(notifications[1]?.title).toBe('Other App · Build result');
    expect(notifications[1]?.options.icon).toBe(
      'https://cdn.example.com/new.png',
    );
  });

  // 【補足】許可済みでも既定は OFF。OFF の間に完了したターンは「処理済み」として消費され、後で ON にしても
  // 遡って通知されないこと、ON の選択は localStorage に保存され、通知タグにスコープ文字列が含まれないことを検証。
  it('defaults off despite permission, consumes disabled terminals and persists an explicit choice', async () => {
    const capture: Capture = {};
    render(capture);
    attach(capture);
    expect(capture.settings!.enabled).toBe(false);
    await settle(capture);
    await act(() => capture.settings!.setEnabled(true));
    expect(window.localStorage.getItem(BROWSER_NOTIFICATIONS_STORAGE_KEY)).toBe(
      'true',
    );
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
    await settle(capture);
    expect(notifications).toHaveLength(0);
    await settle(capture, 'new');
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.options.body).toBe('This turn has completed.');
    expect(notifications[0]?.options.tag).not.toContain('scope');
  });

  // 【補足】通知のタイトル・本文の整形とプライバシーを検証:
  // - Markdown（**強調**、リンク、見出し、箇条書き、`コード`）を取り除いた簡潔な抜粋にする
  // - localStorage の「通知済み」には SHA-256 ハッシュのタグだけを保存し、プロンプトや応答の文字列・パスは残さない
  it('shows a compact title, prompt and reply excerpts without storing them', async () => {
    vi.stubGlobal('navigator', {
      locks: { request: async (_name: string, action: () => void) => action() },
    });
    window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'true');
    const capture: Capture = {};
    render(capture);
    const scope = JSON.stringify([
      'https://daemon.example.com',
      '',
      'workspace',
      '/home/alice/project',
      'session',
    ]);
    capture.observer!.retain(scope);
    await act(async () => {
      capture.observer!.observe(
        scope,
        'session',
        {
          type: 'turn_complete',
          data: {
            sessionId: 'session',
            promptId: 'content',
            stopReason: 'end_turn',
          },
        },
        false,
        {
          target: {
            sessionId: 'session',
            sessionContext: { kind: 'workspace', cwd: '/home/alice/project' },
          },
          sessionTitle: '  Fix **notifications**\n in Chrome ',
          promptText: '**Please** fix\n[alerts](https://example.com/private)',
          responseText:
            '# Result\n**Fixed** the [notification](https://example.com/private).\n- Added `tests`.',
        },
      );
      await vi.waitFor(() => expect(notifications).toHaveLength(1));
    });
    expect(notifications[0]?.title).toBe(
      'QwenCode · Fix notifications in Chrome',
    );
    expect(notifications[0]?.options.icon).toMatch(
      /qwen-code-notification[^/]*\.png$/,
    );
    expect(notifications[0]?.options.body).toBe(
      'This turn has completed.\nPrompt: Please fix alerts\nReply: Result Fixed the notification. Added tests.',
    );
    expect(
      JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-notification-claims')!,
      ),
    ).toEqual([expect.stringMatching(/^qwen-code-turn:[0-9a-f]{64}$/)]);
    expect(
      window.localStorage.getItem('qwen-code-web-shell-notification-claims'),
    ).not.toMatch(/Fix|Result|private|Please|alerts/);
  });

  // 【補足】コードや比較演算子（<, >）は残しつつ、方向制御文字（‮ など）や NUL 等の不可視制御文字を
  // 除去することを検証（通知の表示を偽装されないため）。
  it('preserves code and comparisons while removing invisible controls', async () => {
    window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'true');
    const capture: Capture = {};
    render(capture);
    attach(capture);
    await act(async () => {
      capture.observer!.observe(
        'scope',
        'session',
        {
          type: 'turn_complete',
          data: {
            sessionId: 'session',
            promptId: 'code',
            stopReason: 'end_turn',
          },
        },
        false,
        {
          sessionTitle: 'Build\u202E passed',
          promptText: 'Use `Map<string, number>`; is 3 < 5 and 7 > 2 correct?',
          responseText:
            '```html\n<div>Hello<br>world</div>\n```\ndone\u0000 tail\u0085\u2066',
        },
      );
      await vi.waitFor(() => expect(notifications).toHaveLength(1));
    });
    expect(notifications[0]?.title).toBe('QwenCode · Build passed');
    expect(notifications[0]?.options.body).toBe(
      'This turn has completed.\nPrompt: Use Map<string, number>; is 3 < 5 and 7 > 2 correct?\nReply: <div>Hello<br>world</div> done tail',
    );
  });

  // 【補足】タイトル・抜粋の長さ制限が絵文字などのサロゲートペアを壊さずに「…」で切ること、
  // 空白だけの内容では状態文だけ表示すること、失敗ターンでは応答の抜粋を出さないことを検証。
  it('bounds Unicode titles and excerpts, and keeps status-only fallbacks', async () => {
    window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'true');
    const capture: Capture = {};
    render(capture);
    attach(capture);
    await act(async () => {
      for (const [promptId, type, content] of [
        [
          'long',
          'turn_complete',
          {
            sessionTitle: '🔔'.repeat(80),
            promptText: '问'.repeat(80),
            responseText: '😀'.repeat(160),
          },
        ],
        [
          'empty',
          'turn_complete',
          { sessionTitle: '  ', promptText: '  ', responseText: '  ' },
        ],
        [
          'failure',
          'turn_error',
          { sessionTitle: 'Failed task', responseText: 'partial answer' },
        ],
      ] as const) {
        capture.observer!.observe(
          'scope',
          'session',
          {
            type,
            data: { sessionId: 'session', promptId, stopReason: 'end_turn' },
          },
          false,
          content,
        );
      }
      await vi.waitFor(() => expect(notifications).toHaveLength(3));
    });
    const long = notifications.find((n) =>
      n.title.startsWith('QwenCode · 🔔'),
    )!;
    expect(long.title).toBe('QwenCode · ' + '🔔'.repeat(59) + '…');
    expect(long.options.body).toBe(
      'This turn has completed.\nPrompt: ' +
        '问'.repeat(80) +
        '\nReply: ' +
        '😀'.repeat(119) +
        '…',
    );
    expect(
      notifications.find((n) => n.title === 'QwenCode')?.options.body,
    ).toBe('This turn has completed.');
    expect(
      notifications.find((n) => n.title === 'QwenCode · Failed task')?.options
        .body,
    ).toBe('This turn failed. Return to view the details.');
  });

  // 【補足】中国語で、失敗ターンでもプロンプト抜粋は（独自の上限で）表示され、応答（部分的な回答）は出さないことを検証。
  it('localizes and bounds prompts independently, including failed turns', async () => {
    window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'true');
    const capture: Capture = {};
    render(capture, (node) => (
      <BrowserTurnNotifications language="zh-CN">
        {node}
      </BrowserTurnNotifications>
    ));
    attach(capture);
    await act(async () => {
      capture.observer!.observe(
        'scope',
        'session',
        {
          type: 'turn_error',
          data: { sessionId: 'session', promptId: 'failed' },
        },
        false,
        { promptText: '😀'.repeat(81), responseText: 'partial private answer' },
      );
      capture.observer!.observe(
        'scope',
        'session',
        {
          type: 'turn_complete',
          data: {
            sessionId: 'session',
            promptId: 'done',
            stopReason: 'end_turn',
          },
        },
        false,
        { promptText: '第二轮问题', responseText: '**完成**' },
      );
      await vi.waitFor(() => expect(notifications).toHaveLength(2));
    });
    expect(notifications.map((n) => n.options.body)).toEqual(
      expect.arrayContaining([
        '本轮执行失败，请返回查看。\n提问：' + '😀'.repeat(79) + '…',
        '本轮已完成。\n提问：第二轮问题\n回复：完成',
      ]),
    );
  });

  // 【補足】許可要求はユーザーが ON にしたときだけ行い、拒否されたら OFF のままで、再度 ON にしても
  // 拒否済みのためダイアログを出し直さないことを検証。
  it('requests permission only when the user enables and keeps a denied preference off', async () => {
    FakeNotification.permission = 'default';
    FakeNotification.requestPermission.mockImplementation(async () => {
      FakeNotification.permission = 'denied';
      return 'denied';
    });
    const capture: Capture = {};
    render(capture);
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
    await act(() => capture.settings!.setEnabled(true));
    expect(FakeNotification.requestPermission).toHaveBeenCalledOnce();
    expect(capture.settings!.permission).toBe('denied');
    expect(capture.settings!.enabled).toBe(false);
    await act(() => capture.settings!.setEnabled(true));
    expect(FakeNotification.requestPermission).toHaveBeenCalledOnce();
  });

  // 【補足】ページにフォーカスがある（ユーザーが見ている）ときやキャンセルされたターンは通知しない。
  // 失敗時は汎用文言のみで、エラーメッセージ内のパス等の機密情報を通知に含めないことを検証。
  it('suppresses foreground and cancelled turns, and uses generic failure text', async () => {
    window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'true');
    const capture: Capture = {};
    render(capture);
    attach(capture);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    await settle(capture);
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await settle(capture);
    await act(async () => {
      capture.observer!.observe('scope', 'session', {
        type: 'turn_complete',
        data: {
          sessionId: 'session',
          promptId: 'cancel',
          stopReason: 'cancelled',
        },
      });
      capture.observer!.observe('scope', 'session', {
        type: 'turn_error',
        data: {
          sessionId: 'session',
          promptId: 'error',
          message: 'secret /workspace/path',
        },
      });
      await vi.waitFor(() => expect(notifications).toHaveLength(1));
    });
    expect(notifications[0]?.options.body).toBe(
      'This turn failed. Return to view the details.',
    );
    expect(JSON.stringify(notifications)).not.toContain('secret');
    const focus = vi.spyOn(window, 'focus').mockImplementation(() => {});
    notifications[0]?.onclick?.();
    expect(focus).toHaveBeenCalledOnce();
    expect(notifications[0]?.close).toHaveBeenCalledOnce();
  });

  // 【補足】window.focus() が失敗しても、通知クリックで捕捉済みのセッションを開くイベントを
  // Provider の navigationTarget に発行すること（window 全体には発行しない）を検証。
  // スコープ解放後でも、通知生成時に捕捉した target が使われる点も確認している。
  it.each([false, true])(
    'opens the captured target even if focus fails (%s)',
    async (focusFails) => {
      window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'true');
      const capture: Capture = {};
      render(capture);
      const releaseScope = attach(capture);
      const target = {
        sessionId: 'session',
        sessionContext: {
          kind: 'workspace' as const,
          cwd: '/original/workspace',
        },
      };
      const open = vi.fn();
      const globalOpen = vi.fn();
      capture.navigationTarget!.addEventListener('qwen:open-session', open);
      window.addEventListener('qwen:open-session', globalOpen);
      try {
        await act(async () => {
          capture.observer!.observe(
            'scope',
            'session',
            {
              type: 'turn_complete',
              data: {
                sessionId: 'session',
                promptId: 'click',
                stopReason: 'end_turn',
              },
            },
            false,
            { target },
          );
          await vi.waitFor(() => expect(notifications).toHaveLength(1));
        });
        expect(open).not.toHaveBeenCalled();
        releaseScope();
        await Promise.resolve();
        const focus = vi.spyOn(window, 'focus').mockImplementation(() => {
          if (focusFails) throw new Error('focus denied');
        });
        notifications[0]?.onclick?.();
        expect(focus).toHaveBeenCalledOnce();
        expect(open).toHaveBeenCalledOnce();
        expect(globalOpen).not.toHaveBeenCalled();
        expect((open.mock.calls[0]![0] as CustomEvent).detail).toEqual(target);
        expect(notifications[0]?.close).toHaveBeenCalledOnce();
      } finally {
        capture.navigationTarget!.removeEventListener(
          'qwen:open-session',
          open,
        );
        window.removeEventListener('qwen:open-session', globalOpen);
      }
    },
  );

  // 【補足】ブラウザ側で許可が取り消された場合、ON の設定は保持したまま送信だけを止めることを検証。
  // （focus イベントで許可状態を再確認する）
  it('keeps preference but stops sending after permission is revoked', async () => {
    window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'true');
    const capture: Capture = {};
    render(capture);
    attach(capture);
    FakeNotification.permission = 'denied';
    act(() => window.dispatchEvent(new Event('focus')));
    expect(capture.settings).toMatchObject({
      enabled: true,
      permission: 'denied',
    });
    await settle(capture);
    expect(notifications).toHaveLength(0);
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
  });

  // 【補足】許可ダイアログの応答待ちの間に別タブで OFF にされた場合、遅れて届いた「許可」で
  // OFF を上書きしないこと（競合状態の防止）を検証。
  it('does not let late permission overwrite another tab disabling notifications', async () => {
    window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'true');
    FakeNotification.permission = 'default';
    let resolve!: (permission: NotificationPermission) => void;
    FakeNotification.requestPermission.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const capture: Capture = {};
    render(capture);
    let enabling!: Promise<void>;
    act(() => {
      enabling = capture.settings!.setEnabled(true);
    });
    act(() => {
      window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'false');
    });
    await act(async () => {
      FakeNotification.permission = 'granted';
      resolve('granted');
      await enabling;
    });
    act(() =>
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: BROWSER_NOTIFICATIONS_STORAGE_KEY,
          newValue: 'false',
        }),
      ),
    );
    expect(capture.settings!.enabled).toBe(false);
    expect(window.localStorage.getItem(BROWSER_NOTIFICATIONS_STORAGE_KEY)).toBe(
      'false',
    );
  });

  // 【補足】同じターンを 2 つのページ（タブ相当）が受け取っても、Web Locks で直列化した localStorage の
  // 「通知済み」記録を共有することで、通知が 1 件だけになることを検証。
  it('coordinates two page instances with Web Locks and a shared claim', async () => {
    let queue = Promise.resolve();
    vi.stubGlobal('navigator', {
      locks: {
        request: (_name: string, action: () => void) => {
          queue = queue.then(action);
          return queue;
        },
      },
    });
    window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'true');
    const a: Capture = {},
      b: Capture = {};
    render(a);
    render(b);
    attach(a);
    attach(b);
    await settle(a);
    await settle(b);
    expect(notifications).toHaveLength(1);
  });

  // 【補足】localStorage へ保存できない場合でも、ページ内だけの選択として通知を ON にでき、実際に通知されることを検証。
  it('falls back to a page-local choice when storage is blocked', async () => {
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const capture: Capture = {};
    render(capture);
    attach(capture);
    await act(() => capture.settings!.setEnabled(true));
    expect(capture.settings).toMatchObject({
      enabled: true,
      persistent: false,
    });
    await settle(capture);
    expect(notifications).toHaveLength(1);
  });

  // 【補足】通知の非同期表示失敗（onerror）とコンストラクタの例外の両方で、設定 UI にエラー状態を出すことを検証。
  it('handles Notification construction and asynchronous display failures', async () => {
    window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'true');
    const capture: Capture = {};
    render(capture);
    attach(capture);
    await settle(capture);
    act(() => notifications[0]?.onerror?.());
    expect(capture.settings!.error).toBe(true);
    class BrokenNotification extends FakeNotification {
      constructor(title: string, opts: NotificationOptions) {
        super(title, opts);
        throw new Error('display blocked');
      }
    }
    vi.stubGlobal('Notification', BrokenNotification);
    await settle(capture, 'broken');
    expect(capture.settings!.error).toBe(true);
  });

  // 【補足】Provider が無い（ホストに埋め込まれた）場合は設定も observer も公開しないこと、
  // 非セキュアコンテキスト（http など）では unavailable となり許可要求もしないことを検証。
  it('exposes no controls to embedded hosts and does not request permission in an insecure context', async () => {
    const embedded: Capture = {};
    render(embedded, (node) => node);
    expect(embedded.settings).toBeUndefined();
    expect(embedded.observer).toBeUndefined();
    vi.stubGlobal('isSecureContext', false);
    const standalone: Capture = {};
    render(standalone);
    expect(standalone.settings!.permission).toBe('unavailable');
    await act(() => standalone.settings!.setEnabled(true));
    expect(standalone.settings!.enabled).toBe(false);
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
  });
});
