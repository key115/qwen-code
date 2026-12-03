/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { notificationExcerpt } from './notification-text';
import { getTranslator, loadLanguage, type WebShellLanguage } from './i18n';
import {
  BrowserNotificationSettingsContext,
  useBrowserNotificationSettings,
  type BrowserNotificationPermissionState as Permission,
} from './browser-notification-settings-context';
import {
  createTurnNotificationObserver,
  TurnNotificationContext,
  TurnNotificationNavigationContext,
  type TurnNotification,
} from './daemon/session/turn-notification-context';

// 【補足】このファイルの役割:
// AI のターン（プロンプト 1 回分の処理）が完了・失敗した、または承認待ち・回答待ちになったときに、
// ページがバックグラウンド／非フォーカスであればブラウザのデスクトップ通知（Notification API）を出す。
// - client/main.tsx と client/index.tsx が <BrowserTurnNotifications> でアプリ全体を包む。
// - ターンの発生は daemon/session/turn-notification-context.ts の observer 経由で受け取る。
// - 通知の ON/OFF・許可状態は BrowserNotificationSettingsContext で設定 UI に公開する。
// - 複数タブで同じターンの通知が重複しないよう、localStorage と Web Locks API で「通知済み」を共有する。
// - 通知クリックで該当セッションを開くため、'qwen:open-session' イベントを発行する。

// 【補足】設定 UI 側の import 経路を互換に保つための再エクスポート
// （SettingsMessage.tsx / App.tsx はこのファイルから import している）。
export { useBrowserNotificationSettings };

// 【補足】localStorage のキー群。
// - BROWSER_NOTIFICATIONS_STORAGE_KEY: 通知 ON/OFF の保存先（'true' / 'false'）。
// - CLAIMS_STORAGE_KEY: 通知済みターンのタグ一覧（タブ間の重複通知防止）。Web Locks のロック名にも使う。
// - AUTH_ATTEMPT_STORAGE_KEY: 許可ダイアログを自動で 1 回出したかどうか（何度も出さないため）。
// - MAX_CLAIMS: 通知済みタグを保持する上限件数（古いものから捨てる）。
// NOTIFICATION_ICON_URL は `new URL(相対パス, import.meta.url)` でバンドルされた画像の URL を解決する
// ESM 流の書き方（Vite がビルド時にアセットとして扱う）。
export const BROWSER_NOTIFICATIONS_STORAGE_KEY =
  'qwen-code-web-shell-browser-notifications';
const CLAIMS_STORAGE_KEY = 'qwen-code-web-shell-notification-claims';
const AUTH_ATTEMPT_STORAGE_KEY =
  'qwen-code-web-shell-notification-authorization-attempted';
const MAX_CLAIMS = 1024;
const NOTIFICATION_ICON_URL = new URL(
  './assets/qwen-code-notification.png',
  import.meta.url,
).href;

export interface WebShellBrowserNotificationsOptions {
  /** Initial preference when none is saved. Defaults to false; mounting alone never requests permission. （保存済みの設定が無いときの初期値。既定は false。マウントしただけで許可を求めることはない） */
  defaultEnabled?: boolean;
  /** Application name prefixed to notification titles. Defaults to QwenCode. （通知タイトルの先頭に付けるアプリ名。既定は QwenCode） */
  appName?: string;
  /** Image URL, including HTTPS CDN URLs. Defaults to the bundled Qwen Code icon. （アイコン画像の URL。HTTPS の CDN URL も可。既定は同梱の Qwen Code アイコン） */
  iconUrl?: string;
}

interface BrowserTurnNotificationsProps {
  children: ReactNode;
  language: WebShellLanguage;
  options?: WebShellBrowserNotificationsOptions;
  active?: boolean;
}

// 【補足】現在の通知許可状態を返す。Notification API は HTTPS 等のセキュアコンテキストでしか使えないため、
// その条件を満たさなければ 'unavailable'。
function permission(): Permission {
  return window.isSecureContext && typeof window.Notification === 'function'
    ? window.Notification.permission
    : 'unavailable';
}

// 【補足】保存済みの設定値を読む。戻り値は 3 通り:
// 文字列（保存済み）／ null（未保存）／ undefined（localStorage 自体が使えない＝プライベートモード等で例外）。
function readStoredPreference(): string | null | undefined {
  try {
    return window.localStorage.getItem(BROWSER_NOTIFICATIONS_STORAGE_KEY);
  } catch {
    return undefined;
  }
}

// 【補足】保存値から { enabled, persistent } を組み立てる。未保存なら defaultEnabled を採用。
// persistent は「localStorage が使える（設定が永続化される）」かどうか。
function readPreference(defaultEnabled: boolean) {
  const stored = readStoredPreference();
  return {
    enabled: stored === 'true' || (stored === null && defaultEnabled),
    persistent: stored !== undefined,
  };
}

export function BrowserTurnNotifications({
  children,
  language,
  options,
  active = true,
}: BrowserTurnNotificationsProps) {
  // 【補足】SSR 等で window が無い場合や、iframe に埋め込まれている場合（window.top !== window.self）は
  // 通知機能を一切有効にせず子要素だけ描画する。埋め込みではホスト側が通知を扱う想定【推測】。
  if (typeof window === 'undefined' || window.top !== window.self)
    return <>{children}</>;
  return (
    <StandaloneNotifications
      language={language}
      options={options}
      active={active}
    >
      {children}
    </StandaloneNotifications>
  );
}

function StandaloneNotifications({
  children,
  language,
  options,
  active = true,
}: BrowserTurnNotificationsProps) {
  // 【補足】状態とミュータブルな参照（useRef）の整理:
  // - activeRef / enabledRef: 非同期処理やイベントハンドラーから「最新値」を読むための参照。
  //   クロージャーが古い state を掴んだままになる問題（stale closure）を避ける。
  // - version: 設定変更の世代番号。非同期の許可要求や通知表示の途中で設定が変わったら、
  //   古い世代の処理の結果を捨てるために使う（楽観的な競合検出）。
  // - mounted: アンマウント後に setState しないためのフラグ。
  // - navigationTarget: 通知クリック時に 'qwen:open-session' を流す EventTarget（Context で配布）。
  // - observer: ターン通知を受け取るオブザーバー。コールバックは notifyRef 経由で常に最新の関数を呼ぶ。
  const activeRef = useRef(active);
  activeRef.current = active;
  const [navigationTarget] = useState(() => new EventTarget());
  const [appLanguage, syncLanguage] = useState<WebShellLanguage>();
  const [defaultEnabled] = useState(options?.defaultEnabled ?? false);
  const [preference, setPreference] = useState(() =>
    readPreference(defaultEnabled),
  );
  const [currentPermission, setPermission] = useState(permission);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const enabledRef = useRef(preference.enabled);
  const version = useRef(0);
  const mounted = useRef(true);
  const authorizationAttempted = useRef(false);
  const notifyRef = useRef<(turn: TurnNotification) => void>(() => {});
  const [observer] = useState(() =>
    createTurnNotificationObserver((turn) => notifyRef.current(turn)),
  );
  const refreshPermission = useCallback(() => setPermission(permission()), []);
  const savePreference = useCallback((enabled: boolean) => {
    enabledRef.current = enabled;
    let persistent = true;
    try {
      window.localStorage.setItem(
        BROWSER_NOTIFICATIONS_STORAGE_KEY,
        String(enabled),
      );
    } catch {
      persistent = false;
    }
    setPreference({ enabled, persistent });
  }, []);

  // 【補足】他タブでの設定変更（storage イベント）とウィンドウフォーカス時に、設定と許可状態を同期する。
  // storage イベントは別タブが localStorage を変更したときだけ発火する（key === null は clear() 時）。
  useEffect(() => {
    mounted.current = true;
    const requestVersion = version;
    const sync = (event: StorageEvent) => {
      if (event.key !== null && event.key !== BROWSER_NOTIFICATIONS_STORAGE_KEY)
        return;
      version.current++;
      const next = readPreference(defaultEnabled);
      enabledRef.current = next.enabled;
      setPreference(next);
      setPending(false);
      refreshPermission();
    };
    window.addEventListener('storage', sync);
    window.addEventListener('focus', refreshPermission);
    return () => {
      mounted.current = false;
      requestVersion.current++;
      window.removeEventListener('storage', sync);
      window.removeEventListener('focus', refreshPermission);
    };
  }, [refreshPermission, defaultEnabled]);

  // 【補足】通知の ON/OFF を切り替える。ON にする手順:
  // 1. 世代番号を進め、許可要求前の保存値を記録する。
  // 2. 許可状態が 'default'（未回答）なら「許可を試みた」ことを記録し、ブラウザの許可ダイアログを出す。
  // 3. 待っている間にアンマウントや別の操作（世代変更）があれば結果を捨てる。
  // 4. 待っている間に他タブが設定を変えていたら、そちらを正として読み直す。
  // 5. 許可されたときだけ ON を保存する（拒否なら OFF のまま）。
  const setEnabled = useCallback(
    async (enabled: boolean) => {
      const request = ++version.current;
      setError(false);
      if (!enabled) {
        setPending(false);
        savePreference(false);
        return;
      }
      const storedBeforeRequest = readStoredPreference();
      let nextPermission = permission();
      if (nextPermission === 'default') {
        authorizationAttempted.current = true;
        try {
          window.localStorage.setItem(AUTH_ATTEMPT_STORAGE_KEY, 'true');
        } catch {
          // The mounted shell still remembers manual authorization attempts.
          // 日本語: 保存できなくても、マウント中のシェルは手動の許可試行を（ref で）覚えている。
        }
        setPending(true);
        try {
          nextPermission = await window.Notification.requestPermission();
        } catch {
          if (mounted.current && request === version.current) setError(true);
        }
      }
      if (!mounted.current || request !== version.current) return;
      setPending(false);
      setPermission(permission());
      if (readStoredPreference() !== storedBeforeRequest) {
        const next = readPreference(defaultEnabled);
        enabledRef.current = next.enabled;
        setPreference(next);
        return;
      }
      if (nextPermission === 'granted') savePreference(true);
    },
    [savePreference, defaultEnabled],
  );

  // 【補足】ユーザー操作をきっかけに、初回だけ自動で通知許可を求める。
  // 非アクティブ・試行済み・許可状態が未回答以外・ユーザーが明示的に OFF にしている、のいずれかなら何もしない。
  // localStorage にも試行済みフラグを残し、リロードや他タブでも 2 回目は出さない。
  const requestPermissionOnce = useCallback(() => {
    if (
      !activeRef.current ||
      authorizationAttempted.current ||
      permission() !== 'default' ||
      readStoredPreference() === 'false'
    )
      return;
    authorizationAttempted.current = true;
    try {
      if (window.localStorage.getItem(AUTH_ATTEMPT_STORAGE_KEY) === 'true')
        return;
      window.localStorage.setItem(AUTH_ATTEMPT_STORAGE_KEY, 'true');
    } catch {
      // Storage restrictions limit one-shot authorization to this mounted shell.
      // 日本語: ストレージが使えない場合、「1 回だけ」の制限はこのマウント中のシェルの範囲に留まる。
    }
    // Wait for Strict Mode's initial effect cleanup/setup before requesting.
    // 日本語: 要求の前に、React Strict Mode が行う初回の effect の cleanup→再 setup を待つ。
    // 【補足】queueMicrotask は現在の同期処理の直後に実行されるキュー。Strict Mode（開発時）は effect を
    // 2 回実行するため、その間に mounted が一時的に false になる状態を避けてから判定する。
    queueMicrotask(() => {
      if (
        mounted.current &&
        activeRef.current &&
        permission() === 'default' &&
        readStoredPreference() !== 'false'
      )
        void setEnabled(true);
    });
  }, [setEnabled]);

  // 【補足】ターン通知を受け取ったときの処理（毎レンダーで最新の関数に差し替える）。
  // 1. canShow(): マウント中・アクティブ・世代が変わっていない・通知 ON・許可済み・
  //    ページが非表示または非フォーカス、のすべてを満たすときだけ表示する（見ている人に通知は不要）。
  // 2. キャンセルされたターンは通知しない。
  // 3. ターンのキーを SHA-256 でハッシュしてタグにする（下の英語コメント参照）。
  // 4. Web Locks API でタブ間の排他を取り、localStorage の「通知済みタグ」一覧に無ければ追加して通知する。
  //    Web Locks が無い／失敗した場合はタブ内だけで重複防止する（同じ tag の通知はブラウザが置き換える）。
  // 5. 通知クリックでウィンドウにフォーカスし、該当セッションを開くイベントを発行して通知を閉じる。
  notifyRef.current = (turn) => {
    const request = version.current;
    const canShow = () =>
      mounted.current &&
      activeRef.current &&
      request === version.current &&
      enabledRef.current &&
      permission() === 'granted' &&
      (document.visibilityState !== 'visible' || !document.hasFocus());
    if (turn.outcome === 'cancelled' || !canShow()) return;
    const show = async () => {
      const notificationLanguage = appLanguage ?? language;
      const localeReady = loadLanguage(notificationLanguage);
      // Hash identities so notification tags and shared storage contain no paths.
      // 日本語: 識別子をハッシュ化し、通知タグや共有ストレージにファイルパスが含まれないようにする。
      const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(turn.key),
      );
      if (localeReady) await localeReady;
      if (!canShow()) return;
      const tag = `qwen-code-turn:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
      let attempted = false;
      const deliver = (shared: boolean) => {
        attempted = true;
        if (!canShow()) return;
        if (shared) {
          try {
            const raw: unknown = JSON.parse(
              window.localStorage.getItem(CLAIMS_STORAGE_KEY) ?? '[]',
            );
            const claims = Array.isArray(raw)
              ? raw
                  .filter((key): key is string => typeof key === 'string')
                  .slice(-MAX_CLAIMS)
              : [];
            if (claims.includes(tag)) return;
            window.localStorage.setItem(
              CLAIMS_STORAGE_KEY,
              JSON.stringify([...claims.slice(-(MAX_CLAIMS - 1)), tag]),
            );
          } catch {
            // Storage restrictions degrade to page-local deduplication and tag replacement.
            // 日本語: ストレージが使えなければ、ページ内での重複排除と（同一 tag による）通知の置き換えに縮退する。
          }
        }
        const t = getTranslator(notificationLanguage);
        const appName = options?.appName?.trim() || 'QwenCode';
        const title = notificationExcerpt(turn.sessionTitle ?? '', 60);
        const prompt = notificationExcerpt(turn.promptText ?? '', 80);
        const excerpt =
          turn.outcome === 'failed'
            ? ''
            : notificationExcerpt(turn.responseText ?? '', 120);
        const status = t(`browserNotifications.${turn.outcome}`);
        // 【補足】本文は「状態」「プロンプト抜粋」「回答抜粋（失敗時は無し）」を改行で連結する。
        // `...{ renotify: false }` は、TypeScript の NotificationOptions 型に renotify が無いため、
        // スプレッド経由で型チェック（余剰プロパティ検査）を回避して渡す書き方【推測】。
        const notification = new window.Notification(
          title ? `${appName} · ${title}` : appName,
          {
            body: [
              status,
              prompt && t('browserNotifications.prompt', { text: prompt }),
              excerpt && t('browserNotifications.reply', { text: excerpt }),
            ]
              .filter(Boolean)
              .join('\n'),
            icon: options?.iconUrl?.trim() || NOTIFICATION_ICON_URL,
            tag,
            ...{ renotify: false },
          },
        );
        notification.onclick = () => {
          try {
            window.focus();
          } catch {
            // Browsers may deny focus even though the page can still navigate.
            // 日本語: ブラウザがフォーカスを拒否しても、ページ内のセッション遷移はまだ可能。
          }
          try {
            if (turn.target) {
              navigationTarget.dispatchEvent(
                new CustomEvent('qwen:open-session', { detail: turn.target }),
              );
            }
          } finally {
            notification.close();
          }
        };
        notification.onerror = () => {
          if (mounted.current) setError(true);
        };
      };
      if (navigator.locks) {
        try {
          await navigator.locks.request(CLAIMS_STORAGE_KEY, () =>
            deliver(true),
          );
        } catch (failure) {
          if (attempted) throw failure;
          deliver(false);
        }
      } else deliver(false);
    };
    void show().catch(() => {
      if (mounted.current) setError(true);
    });
  };

  // 【補足】3 つの Context を供給する。active が false（非アクティブなペイン等）のときはすべて undefined にし、
  // 下位のコンポーネントが通知機能を使えない状態にする。
  return (
    <TurnNotificationNavigationContext.Provider
      value={active ? navigationTarget : undefined}
    >
      <TurnNotificationContext.Provider value={active ? observer : undefined}>
        <BrowserNotificationSettingsContext.Provider
          value={
            active
              ? {
                  ...preference,
                  permission: currentPermission,
                  pending,
                  error,
                  setEnabled,
                  requestPermissionOnce,
                  refreshPermission,
                  syncLanguage,
                }
              : undefined
          }
        >
          {children}
        </BrowserNotificationSettingsContext.Provider>
      </TurnNotificationContext.Provider>
    </TurnNotificationNavigationContext.Provider>
  );
}
