/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell の画面遷移（チャット画面 ⇔ 設定等の各ページ、
// セッション切替）をブラウザの URL と履歴（History API: pushState/replaceState/popstate）に
// 同期させる「ナビゲーション境界」コンポーネント。
// - components/WorkspaceSessionProvider.tsx が WebShellNavigationBoundary で子ツリーを包み、
//   URL から復元したセッション（target）を下へ渡す。
// - App.tsx や WorkspaceSessionProvider.tsx は useWebShellNavigation() で openPage 等を呼ぶ。
// options（URL ナビゲーション設定）が渡されない埋め込み利用では URL を一切触らず、
// ホストから渡された externalTarget をそのまま使う。URL の組み立て/解析は utils/navigationUrl.ts。
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { DaemonProductSessionContext } from '@qwen-code/web-shell/daemon-react-sdk';
import type { WebShellProps } from './App';
import {
  buildNavigationUrl,
  normalizeNavigationBasePath,
  readNavigationUrl,
  type SessionUrlTarget,
  type WebShellPage,
  type WebShellRoute,
} from './utils/navigationUrl';

export type { WebShellPage } from './utils/navigationUrl';
export interface WebShellUrlNavigationOptions {
  /** URL pathname containing the shell, e.g. /agentic-code. Defaults to root. （Web Shell を配置している URL パス。例: /agentic-code。既定はルート） */
  basePath?: string;
}
// 【補足】表示対象のセッションを特定する情報（セッション ID・ワークスペース ID/作業ディレクトリ・
// セッションの種類）。すべて省略可能で、全部 undefined なら「新規チャット」を意味する。
export interface NavigationSessionProps {
  sessionId?: string;
  workspaceId?: string;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
}
// 【補足】内部状態。
// - route: URL に対応する現在の画面（chat か各ページ）
// - target: 実際に表示しているセッション（ページ表示中も「戻り先」のセッションとして保持される）
// - revision: ページ種別の変化や履歴復元のたびに増える番号。利用側が「画面遷移が起きた」ことを
//   検知してスクロール位置やフォーカスをリセットするのに使う【推測】
// - historyRevision: ブラウザの戻る/進む（replay）で遷移したときの revision
interface NavigationState {
  route: WebShellRoute;
  target: NavigationSessionProps;
  revision: number;
  historyRevision?: number;
}
// 【補足】useWebShellNavigation() が返す操作群。
// - openPage: 指定ページを開く（履歴に push）
// - returnToChat: ページを閉じて、開く前のチャット（history.state に保存した戻り先）へ戻る
// - reconcilePage: 実際に表示されたページと URL がずれたとき URL 側を合わせる（replace）
// - beginSessionNavigation: ユーザー操作によるセッション切替を開始（URL を先に更新し、
//   実際の切替完了は onSessionIdChange で受け取る）
// - cancelSessionNavigation: 切替の取り消し
// - finishNewChat: 「新規チャット」への切替を確定する
interface NavigationController {
  route: WebShellRoute;
  revision: number;
  historyRevision?: number;
  openPage: (page: WebShellPage) => void;
  returnToChat: () => void;
  reconcilePage: (page: WebShellPage | undefined) => void;
  beginSessionNavigation: (
    sessionId?: string,
    workspaceId?: string,
    sessionContext?: DaemonProductSessionContext,
  ) => void;
  cancelSessionNavigation: () => void;
  finishNewChat: (context?: DaemonProductSessionContext) => void;
}
const NavigationContext = createContext<NavigationController | undefined>(
  undefined,
);
// 【補足】URL ナビゲーション無効時は undefined が返るので、利用側は `navigation?.openPage(...)` の
// ように扱う。
export const useWebShellNavigation = () => useContext(NavigationContext);
// 【補足】history.state 内で Web Shell が使う領域のキー。ホストページが自分の history.state を
// 持っていても衝突しないよう、独自の名前空間に「ページを開く前のチャット URL（source）」を保存する。
const STATE_KEY = '__qwenWebShellNavigation';

// 【補足】URL から読み取ったチャット経路 → セッション指定への変換（sessionRoute の逆変換）。
function sessionTarget(route: SessionUrlTarget): NavigationSessionProps {
  return {
    sessionId: route.sessionId,
    workspaceId: route.workspaceId,
    sessionContext: route.context ? { kind: route.context } : undefined,
  };
}
// 【補足】セッション指定 → URL に書くチャット経路への変換。URL に載せる context は
// 'standalone' と 'live' の種類だけ（それ以外の種類は URL では表現しない）。
// workspaceCwd は URL に含めない点に注意。
function sessionRoute(target: NavigationSessionProps): WebShellRoute {
  const kind = target.sessionContext?.kind;
  return {
    page: 'chat',
    sessionId: target.sessionId,
    workspaceId: target.workspaceId,
    context: kind === 'standalone' || kind === 'live' ? kind : undefined,
  };
}
// 【補足】現在の履歴エントリに保存された「戻り先チャット」を取り出す。安全のため:
// 1. 自分の名前空間の値がオブジェクトでなければ無視
// 2. 保存時と basePath が違う、source が文字列でない場合は無視
// 3. source を URL として解析し、別オリジン（他サイト）の URL なら無視（オープンリダイレクト対策）
// 4. チャット経路として読めた場合だけセッション指定に変換して返す
// history.state はユーザーや他スクリプトが書き換えうる信頼できない値なので、unknown として検証している。
function returnTarget(basePath: string): NavigationSessionProps | undefined {
  const value: unknown = window.history.state?.[STATE_KEY];
  if (!value || typeof value !== 'object') return undefined;
  const entry = value as { basePath?: unknown; source?: unknown };
  if (entry.basePath !== basePath || typeof entry.source !== 'string') {
    return undefined;
  }
  try {
    const source = new URL(entry.source, window.location.origin);
    if (source.origin !== window.location.origin) return undefined;
    const route = readNavigationUrl(source, basePath);
    return route?.page === 'chat' ? sessionTarget(route) : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】ナビゲーション境界コンポーネント本体。children は「関数」で受け取る
// （render props パターン）。現在の表示対象 target と、セッション変更通知用のコールバックを渡して
// 子ツリーを描画させる。onSessionIdChange はホストへの通知用（URL 同期の後に呼ぶ）。
export function WebShellNavigationBoundary({
  options,
  externalTarget,
  onSessionIdChange,
  children,
}: {
  options?: WebShellUrlNavigationOptions;
  externalTarget: NavigationSessionProps;
  onSessionIdChange?: WebShellProps['onSessionIdChange'];
  children: (
    target: NavigationSessionProps,
    onChange: NonNullable<WebShellProps['onSessionIdChange']>,
  ) => ReactNode;
}) {
  const enabled = options !== undefined;
  const basePath = normalizeNavigationBasePath(options?.basePath);
  // 【補足】初期状態の決定（useState に関数を渡すと初回描画時に 1 回だけ実行される）。優先順位:
  // 1. ホストが明示的にセッション/ワークスペースを指定した（explicit）→ それを使う。
  //    sessionContext だけの指定は、URL がセッション ID 付きチャットを指していない場合に限り明示扱い
  // 2. URL がチャット経路 → URL のセッション
  // 3. URL がページ経路（例: 設定ページで再読み込み）→ history.state の戻り先チャット
  // 4. URL ナビゲーション無効 → ホスト指定をそのまま
  const [state, setState] = useState<NavigationState>(() => {
    const urlRoute = enabled
      ? readNavigationUrl(new URL(window.location.href), basePath)
      : undefined;
    const explicitTarget =
      externalTarget.sessionId !== undefined ||
      externalTarget.workspaceId !== undefined ||
      externalTarget.workspaceCwd !== undefined;
    const explicit =
      explicitTarget ||
      (externalTarget.sessionContext !== undefined &&
        !(urlRoute?.page === 'chat' && urlRoute.sessionId));
    const target = explicit
      ? externalTarget
      : urlRoute?.page === 'chat'
        ? sessionTarget(urlRoute)
        : enabled
          ? (returnTarget(basePath) ?? {})
          : externalTarget;
    return {
      route: explicit ? sessionRoute(target) : (urlRoute ?? { page: 'chat' }),
      target,
      revision: 0,
    };
  });
  // 【補足】useRef は再描画をまたいで値を保持する可変の箱（変更しても再描画は起きない）。
  // - current: 最新の state。コールバック内で古い state（クロージャの捕捉値）を読まないため
  // - pendingSession: 切替を要求して、まだ onSessionIdChange で確定していないセッション。
  //   別 ID の通知（切替前の古いセッションからの遅延通知）を無視するのに使う
  // - userSessionNavigation: ユーザー操作によるセッション切替の途中か
  // - restoringHistory: ブラウザの戻る/進むによる復元の途中か（その場合 URL は書き換えない）
  // - externalKey/previousExternalKey: ホスト指定 externalTarget の変化検出用（JSON 文字列で比較）
  const current = useRef(state);
  current.current = state;
  const pendingSession = useRef<{ sessionId?: string } | undefined>({
    sessionId: state.target.sessionId,
  });
  const userSessionNavigation = useRef(false);
  const restoringHistory = useRef(false);
  const externalKey = JSON.stringify(externalTarget);
  const previousExternalKey = useRef(externalKey);

  // 【補足】ナビゲーション状態を確定する中心関数。mode の意味:
  // - 'push': 新しい履歴エントリを積む（ユーザーの遷移操作。戻るボタンで戻れる）
  // - 'replace': 現在の履歴エントリを書き換える（URL の補正・初期化）
  // - 'replay': ブラウザの戻る/進むで既に URL が変わっているので、URL は触らず状態だけ合わせる
  // 手順:
  // 1. 無効、または現在のパスが basePath 配下でなければ何もしない（ホストの他ページを壊さない）
  // 2. replay 以外なら新 URL を組み立てる。ページ表示時は view=cockpit パラメータを除去し、
  //    history.state に「戻り先チャット URL（source）」を保存。URL が変わるときだけ push/replace
  // 3. revision を、replay またはページ種別が変わったときだけ 1 増やし、state を更新
  const commit = useCallback(
    (
      route: WebShellRoute,
      target: NavigationSessionProps,
      mode: 'push' | 'replace' | 'replay',
    ) => {
      if (!enabled) return;
      const pathname = window.location.pathname;
      if (pathname !== basePath && !pathname.startsWith(`${basePath}/`)) return;
      if (mode !== 'replay') {
        const before = new URL(window.location.href);
        const url = buildNavigationUrl(before, route, basePath);
        if (route.page !== 'chat') {
          if (url.searchParams.get('view') === 'cockpit') {
            url.searchParams.delete('view');
          }
        }
        const existing = window.history.state;
        const historyState = {
          ...(existing && typeof existing === 'object' ? existing : {}),
          [STATE_KEY]: {
            basePath,
            source:
              route.page !== 'chat'
                ? buildNavigationUrl(
                    before,
                    current.current.route.page === 'chat'
                      ? current.current.route
                      : sessionRoute(returnTarget(basePath) ?? {}),
                    basePath,
                  ).href
                : undefined,
          },
        };
        if (url.href !== before.href) {
          window.history[mode === 'push' ? 'pushState' : 'replaceState'](
            historyState,
            '',
            url,
          );
        }
      }
      const next: NavigationState = {
        route,
        target,
        revision:
          current.current.revision +
          (mode === 'replay' || route.page !== current.current.route.page
            ? 1
            : 0),
      };
      const historyRevision =
        mode === 'replay' ? next.revision : current.current.historyRevision;
      next.historyRevision = historyRevision;
      current.current = next;
      setState(next);
    },
    [basePath, enabled],
  );

  // 【補足】マウント時に、初期状態を URL へ反映する（replace なので履歴は増えない）。
  useEffect(() => {
    if (!enabled) return;
    commit(current.current.route, current.current.target, 'replace');
  }, [commit, enabled]);

  // 【補足】ホストが externalTarget を変えたとき、それに追従する。ただし現在の表示と同じ経路
  // （かつ workspaceCwd も矛盾しない）なら何もしない。追従する場合は replace で URL を書き換え、
  // そのセッションの確定通知を待つ（pendingSession）。
  useEffect(() => {
    if (!enabled) return;
    if (previousExternalKey.current !== externalKey) {
      previousExternalKey.current = externalKey;
      if (
        JSON.stringify(sessionRoute(externalTarget)) ===
          JSON.stringify(sessionRoute(current.current.target)) &&
        (externalTarget.workspaceCwd === undefined ||
          externalTarget.workspaceCwd === current.current.target.workspaceCwd)
      )
        return;
      pendingSession.current = { sessionId: externalTarget.sessionId };
      commit(sessionRoute(externalTarget), externalTarget, 'replace');
    }
  }, [commit, enabled, externalKey, externalTarget]);

  // 【補足】ブラウザの戻る/進む（popstate イベント）への対応。URL から経路を読み直し、
  // セッションが変わる場合は restoringHistory を立てて、後続の onSessionIdChange でも
  // URL を書き換えない（replay）ようにする。クリーンアップ関数でリスナーを解除する。
  useEffect(() => {
    if (!enabled) return;
    const handlePopState = () => {
      const route = readNavigationUrl(new URL(window.location.href), basePath);
      userSessionNavigation.current = false;
      restoringHistory.current = true;
      if (!route) return;
      const target =
        route.page === 'chat'
          ? sessionTarget(route)
          : (returnTarget(basePath) ?? {});
      const changed =
        JSON.stringify(sessionRoute(target)) !==
        JSON.stringify(sessionRoute(current.current.target));
      pendingSession.current = changed
        ? { sessionId: target.sessionId }
        : undefined;
      restoringHistory.current = changed;
      commit(route, target, 'replay');
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [basePath, commit, enabled]);

  // 【補足】子ツリー（セッション管理側）から「実際に表示セッションが変わった」と通知されたときの処理。
  // 1. 確定待ちのセッションと違う ID の通知は無視（切替途中の古い通知で URL を戻さない）
  // 2. チャット表示中またはユーザー操作による切替中なら URL を更新。モードは
  //    履歴復元中→replay / 確定待ちだった・同一セッションの更新→replace / それ以外→push
  // 3. ページ表示中（設定画面など）なら URL は変えず、戻り先 target だけ更新
  // 4. 最後にホストの onSessionIdChange へ通知（sessionContext の有無で引数の数を変える）
  const handleSessionChange = useCallback<
    NonNullable<WebShellProps['onSessionIdChange']>
  >(
    (sessionId, workspaceId, workspaceCwd, sessionContext) => {
      if (enabled) {
        if (
          pendingSession.current &&
          pendingSession.current.sessionId !== sessionId
        ) {
          return;
        }
        const wasPending = pendingSession.current !== undefined;
        pendingSession.current = undefined;
        const target = { sessionId, workspaceId, workspaceCwd, sessionContext };
        if (
          current.current.route.page === 'chat' ||
          userSessionNavigation.current
        ) {
          const nextRoute = sessionRoute(target);
          const before = current.current.route;
          const sameSession =
            before.page === 'chat' && before.sessionId === sessionId;
          commit(
            nextRoute,
            target,
            restoringHistory.current
              ? 'replay'
              : wasPending || (sameSession && !userSessionNavigation.current)
                ? 'replace'
                : 'push',
          );
        } else {
          current.current = { ...current.current, target };
          setState(current.current);
        }
      }
      userSessionNavigation.current = false;
      restoringHistory.current = false;
      if (sessionContext)
        onSessionIdChange?.(
          sessionId,
          workspaceId,
          workspaceCwd,
          sessionContext,
        );
      else onSessionIdChange?.(sessionId, workspaceId, workspaceCwd);
    },
    [commit, enabled, onSessionIdChange],
  );
  // 【補足】子孫へ配る操作オブジェクト。useMemo で、依存値が変わらない限り同じ参照を返し、
  // Context 利用側の無駄な再描画を防ぐ。URL ナビゲーション無効時は undefined。
  const controller = useMemo<NavigationController | undefined>(
    () =>
      enabled
        ? {
            route: state.route,
            revision: state.revision,
            historyRevision: state.historyRevision,
            openPage: (page) => {
              restoringHistory.current = false;
              userSessionNavigation.current = false;
              if (current.current.route.page === page) return;
              commit({ page }, current.current.target, 'push');
            },
            returnToChat: () => {
              restoringHistory.current = false;
              userSessionNavigation.current = false;
              const target = returnTarget(basePath) ?? {};
              pendingSession.current =
                JSON.stringify(sessionRoute(target)) !==
                JSON.stringify(sessionRoute(current.current.target))
                  ? { sessionId: target.sessionId }
                  : undefined;
              commit(sessionRoute(target), target, 'push');
            },
            reconcilePage: (page) => {
              if (userSessionNavigation.current) return;
              if (
                current.current.route.page === 'chat' ||
                (page ?? 'chat') === current.current.route.page
              )
                return;
              commit(
                page ? { page } : sessionRoute(current.current.target),
                current.current.target,
                'replace',
              );
            },
            cancelSessionNavigation: () => {
              userSessionNavigation.current = false;
              pendingSession.current = undefined;
            },
            finishNewChat: (sessionContext) => {
              if (!userSessionNavigation.current) return;
              userSessionNavigation.current = false;
              pendingSession.current = undefined;
              const target = {
                sessionId: undefined,
                workspaceId: undefined,
                workspaceCwd: undefined,
                sessionContext,
              };
              commit(sessionRoute(target), target, 'push');
            },
            beginSessionNavigation: (
              sessionId,
              workspaceId,
              sessionContext,
            ) => {
              restoringHistory.current = false;
              userSessionNavigation.current = true;
              pendingSession.current = { sessionId };
              commit(
                sessionRoute({ sessionId, workspaceId, sessionContext }),
                current.current.target,
                'push',
              );
            },
          }
        : undefined,
    [
      basePath,
      commit,
      enabled,
      state.revision,
      state.route,
      state.historyRevision,
    ],
  );
  // 【補足】無効時はホスト指定 externalTarget を、有効時は URL 同期済みの state.target を子へ渡す。
  return (
    <NavigationContext.Provider value={controller}>
      {children(enabled ? state.target : externalTarget, handleSessionChange)}
    </NavigationContext.Provider>
  );
}
