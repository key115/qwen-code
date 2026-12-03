/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Focused-daemon controller for the multi-daemon Web Shell (#13727).
 *
 * One daemon is "focused": it owns the interactive `DaemonWorkspaceProvider`
 * subtree (chat, composer, terminals). Every saved host stays connected for
 * reads through the fan-out pool (`host-fanout.ts`). Switching the focused
 * host inside the CSP-covered set is a React state change plus a
 * `history.replaceState` — the document never reloads, so there is no flash.
 *
 * The served CSP only covers origins named in `?daemon=`/`?fanout=` at
 * document load; connecting a host outside that set must still navigate once
 * to re-serve the shell with a widened policy. `coversOrigin` answers which
 * case a target is.
 *
 * 日本語
 * マルチ daemon 対応 Web Shell（#13727）における「フォーカス中 daemon」のコントローラー。
 *
 * daemon のうち 1 つが「フォーカス中」で、対話的な `DaemonWorkspaceProvider` サブツリー
 * （チャット、入力欄（composer）、ターミナル）を所有する。保存済みの他のホストもすべて、
 * ファンアウトプール（`host-fanout.ts`）を通じて読み取り用に接続されたままになる。CSP で
 * カバーされた集合の中でフォーカス先ホストを切り替えるのは、React の state 変更と
 * `history.replaceState` だけ — ドキュメントは再読み込みされないので画面のちらつきが無い。
 *
 * 配信される CSP は、ドキュメント読み込み時に `?daemon=`/`?fanout=` で指定されたオリジンしか
 * カバーしない。その集合の外にあるホストへ接続するには、ポリシーを広げたシェルを再配信して
 * もらうために一度ページ遷移しなければならない。対象がどちらのケースかは `coversOrigin` が答える。
 *
 * 【補足】このファイルの役割（まとめ）:
 * - DaemonTargetProvider: client/main.tsx がアプリ全体を包む React コンテキストプロバイダー。
 * - useDaemonTarget / useDaemonTargetOptional: フォーカス中ホストの取得・切り替え API を子孫に提供。
 * - useInterceptHostLinks: client/App.tsx から呼ばれ、別ホストを指すリンクのクリックをアプリ内切り替えに変換。
 * - useFanoutUrlSync: client/main.tsx から呼ばれ、URL の `?fanout=` を保存済みホスト一覧と同期。
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import {
  getAllowedDaemonOrigin,
  getDaemonBaseUrl,
  getDaemonToken,
  getFanoutOrigins,
  syncFanoutParams,
} from './daemon';
import {
  readRemoteConnections,
  REMOTE_CONNECTIONS_CHANGE_EVENT,
} from './remote-connections';
import {
  readWorkspaceHosts,
  WORKSPACE_HOSTS_CHANGE_EVENT,
} from './workspace-hosts';

// 【補足】フォーカス切り替え先の指定。`workspaceId?:` の `?` は省略可能なプロパティ
// （Java の Optional に近いが、値は `string | undefined` になる）。
export interface FocusHostTarget {
  origin: string;
  /** Preselect this workspace on the new host (by id), or clear otherwise. （新しいホストでこのワークスペースを ID で事前選択する。省略時は選択をクリア） */
  workspaceId?: string;
}

/**
 * One-shot intent carried across a focused-host switch: the remounted app
 * performs it against the NEW host's provider (composer create on a picked
 * workspace, or open an existing session). Kept here because this provider
 * sits outside the interactive provider's remount boundary.
 *
 * 日本語
 * フォーカス中ホストの切り替えをまたいで運ばれる一度きりの意図（intent）: 再マウントされたアプリが
 * 「新しい」ホストのプロバイダーに対してそれを実行する（選んだワークスペースで入力欄からセッションを
 * 作成する、または既存セッションを開く）。このプロバイダーは対話用プロバイダーの再マウント境界の
 * 外側にあるので、ここで保持する。
 * 【補足】`kind: 'create' | 'open'` は文字列リテラルのユニオン型（Java の enum に近い使い方）。
 */
export interface HostHandoff {
  kind: 'create' | 'open';
  /** The focused host this intent belongs to — stale intents are dropped. （この意図が属するフォーカス先ホスト。古くなった意図は破棄される） */
  origin: string;
  workspaceCwd?: string;
  sessionId?: string;
  /** Composer text to restore on the new host (attachments cannot carry). （新しいホストで復元する入力欄のテキスト。添付ファイルは引き継げない） */
  draftText?: string;
}

// 【補足】DaemonTargetProvider がコンテキスト経由で提供する API の型。
export interface DaemonTargetController {
  /** The focused daemon origin (page origin when no `?daemon=` is active). （フォーカス中 daemon のオリジン。`?daemon=` が無ければページのオリジン） */
  activeOrigin: string;
  /** Origins the current document may open network connections to. （現在のドキュメントがネットワーク接続を開いてよいオリジン群） */
  coveredOrigins: ReadonlySet<string>;
  coversOrigin(origin: string): boolean;
  /**
   * Focus another CSP-covered host: remounts the interactive provider at the
   * new origin and rewrites `?daemon=` (+ optional `?workspace=`) in place.
   * Never navigates; throws on an uncovered origin — callers must route those
   * through the navigation-based connect flow instead.
   *
   * 日本語
   * CSP でカバーされた別のホストにフォーカスする: 対話用プロバイダーを新しいオリジンで再マウントし、
   * `?daemon=`（と任意で `?workspace=`）をその場で書き換える。ページ遷移は決してしない。カバー外の
   * オリジンに対しては例外を投げる — 呼び出し側はそれらをページ遷移ベースの接続フローに回すこと。
   */
  focusHost(target: FocusHostTarget): void;
  /** Token for the focused host, refreshed when the focused origin (or any
   * controller dependency) changes; a token edit alone does not re-key it.
   * 日本語: フォーカス中ホストのトークン。フォーカス先オリジン（またはコントローラーの依存値）が
   * 変わったときに更新される。トークンを編集しただけでは再計算されない。 */
  activeToken: string | undefined;
  /**
   * Focus another host and hand an intent to the remounted app. The app
   * drains it via `takePendingHandoff` once the new provider is connected
   * (create a session in that workspace / open that session there).
   *
   * 日本語
   * 別のホストにフォーカスし、再マウントされたアプリに意図を引き渡す。アプリは新しいプロバイダーが
   * 接続された後に `takePendingHandoff` でそれを取り出す（そのワークスペースでセッションを作成する /
   * そのセッションをそこで開く）。
   */
  focusHostWithHandoff(target: FocusHostTarget, handoff: HostHandoff): void;
  /** Pending intent from the latest focus switch; consumed exactly once. （直近のフォーカス切り替えで保留中の意図。ちょうど一度だけ消費される） */
  pendingHandoff: HostHandoff | undefined;
  takePendingHandoff(): HostHandoff | undefined;
}

const DaemonTargetContext = createContext<DaemonTargetController | undefined>(
  undefined,
);

function pageOrigin(): string {
  return window.location.origin;
}

function activeUrlOrigin(): string {
  return getDaemonBaseUrl() || pageOrigin();
}

// 【補足】フォーカス切り替えを URL に反映する（ページ遷移なしの replaceState）。
// `?daemon=` の更新、セッション固有パラメータの削除、`/session/<id>` パスのルートへの戻しを行う。
function applyFocusToUrl(target: FocusHostTarget): void {
  const url = new URL(window.location.href);
  // The previous host's session surface dies here: keeping /session/<id>
  // (or a workspace param) from another daemon loads a session that does
  // not exist on the new host ("workspace not found", 400s).
  //
  // 日本語
  // 前のホストのセッション画面はここで破棄される: 別 daemon の /session/<id>（やワークスペース
  // パラメータ）を残すと、新しいホストに存在しないセッションを読み込もうとしてしまう
  // （"workspace not found" や 400 エラー）。
  url.searchParams.delete('workspace');
  url.searchParams.delete('context');
  if (target.origin === pageOrigin()) {
    url.searchParams.delete('daemon');
  } else {
    url.searchParams.set('daemon', target.origin);
  }
  if (target.workspaceId) {
    url.searchParams.set('workspace', target.workspaceId);
  }
  if (url.pathname.startsWith('/session/')) {
    url.pathname = '/';
  }
  window.history.replaceState(window.history.state, '', url);
}

export function DaemonTargetProvider({
  children,
}: {
  children: ReactNode;
}): ReactNode {
  // Boot freezes the first focused origin; the document's CSP was served for
  // exactly the boot daemon + fanout set, so `coveredOrigins` is stable for
  // the document's lifetime.
  //
  // 日本語
  // 起動時に最初のフォーカス先オリジンが固定される。ドキュメントの CSP はちょうど起動時の
  // daemon + fanout 集合に対して配信されたので、`coveredOrigins` はドキュメントの寿命の間ずっと不変。
  // 【補足】useState に関数（activeUrlOrigin）を渡すと初回レンダー時だけ呼ばれる（遅延初期化）。
  // useMemo の依存配列が `[]` なので coveredOrigins は初回に一度だけ計算される。
  const [activeOrigin, setActiveOrigin] = useState(activeUrlOrigin);
  const coveredOrigins = useMemo<ReadonlySet<string>>(
    () => new Set([pageOrigin(), activeUrlOrigin(), ...getFanoutOrigins()]),
    [],
  );
  const [pendingHandoffState, setPendingHandoffState] = useState<
    HostHandoff | undefined
  >(undefined);
  // Reads must be synchronous: state updaters run at commit time, so a
  // take-then-read through setState would always see the pre-take value.
  //
  // 日本語
  // 読み取りは同期的でなければならない: state の更新関数はコミット時に実行されるので、setState を
  // 介して「取り出してから読む」と、常に取り出す前の値が見えてしまう。
  // 【補足】そのため state と同じ値を useRef にも保持し、takePendingHandoff() は ref から即座に読む。
  // state 側は再レンダーを起こして pendingHandoff を UI に反映するために使う。
  const pendingHandoffRef = useRef(pendingHandoffState);
  pendingHandoffRef.current = pendingHandoffState;
  const setPendingHandoff = useCallback((handoff: HostHandoff | undefined) => {
    pendingHandoffRef.current = handoff;
    setPendingHandoffState(handoff);
  }, []);
  const pendingHandoff = pendingHandoffState;
  const focusHost = useCallback(
    (target: FocusHostTarget) => {
      const origin = getAllowedDaemonOrigin(target.origin);
      if (!origin || !coveredOrigins.has(origin)) {
        throw new Error(
          `Refusing to focus an origin the current document cannot reach: ${target.origin}`,
        );
      }
      // Clicking the already-focused host must not touch anything: applying
      // the URL rewrite would still delete workspace/context params of the
      // CURRENT session and visibly refresh the shell for nothing.
      //
      // 日本語
      // 既にフォーカス中のホストをクリックしても何も変えてはいけない: URL の書き換えを適用すると
      // 「現在の」セッションの workspace/context パラメータが消え、意味もなくシェルが目に見えて
      // リフレッシュされてしまう。
      if (origin === activeOrigin && !target.workspaceId) return;
      applyFocusToUrl({ ...target, origin });
      setActiveOrigin(origin);
    },
    [activeOrigin, coveredOrigins],
  );
  const focusHostWithHandoff = useCallback(
    (target: FocusHostTarget, handoff: HostHandoff) => {
      setPendingHandoff(handoff);
      focusHost(target);
    },
    [focusHost, setPendingHandoff],
  );
  const takePendingHandoff = useCallback(() => {
    const taken = pendingHandoffRef.current;
    setPendingHandoff(undefined);
    return taken;
  }, [setPendingHandoff]);
  const value = useMemo<DaemonTargetController>(
    () => ({
      activeOrigin,
      coveredOrigins,
      coversOrigin: (origin) =>
        coveredOrigins.has(getAllowedDaemonOrigin(origin) || ''),
      focusHost,
      activeToken: getDaemonToken(activeOrigin),
      focusHostWithHandoff,
      pendingHandoff,
      takePendingHandoff,
    }),
    [
      activeOrigin,
      coveredOrigins,
      focusHost,
      focusHostWithHandoff,
      pendingHandoff,
      takePendingHandoff,
    ],
  );
  return (
    <DaemonTargetContext.Provider value={value}>
      {children}
    </DaemonTargetContext.Provider>
  );
}

// 【補足】DaemonTargetProvider 配下でのみ使えるフック。プロバイダーが無ければ例外を投げる
// （スタンドアロンシェル専用の機能であることを強制する）。
export function useDaemonTarget(): DaemonTargetController {
  const controller = useContext(DaemonTargetContext);
  if (!controller) {
    throw new Error(
      'useDaemonTarget requires DaemonTargetProvider (standalone shell)',
    );
  }
  return controller;
}

/** Optional-context variant for components rendered both inside and outside
 * the standalone tree (tests, embedded shells without the provider).
 * 日本語: スタンドアロンのツリーの内側と外側（テストや、プロバイダーを持たない埋め込みシェル）の
 * 両方で描画されるコンポーネント向けの、コンテキスト任意版。プロバイダーが無ければ undefined を返す。 */
export function useDaemonTargetOptional(): DaemonTargetController | undefined {
  return useContext(DaemonTargetContext);
}

/**
 * Intercept same-origin anchor clicks that point at another connected host
 * (#13727): a transcript/session link with `?daemon=B` would otherwise
 * hard-reload the document, losing all sidebar and composer state. When the
 * target is inside the CSP-covered set the click becomes an in-app focus
 * switch (open that session there); anything uncovered keeps the default
 * navigation, which still re-serves the shell widened for the host.
 *
 * 日本語
 * 別の接続済みホストを指す同一オリジンのアンカーのクリックを横取りする（#13727）: `?daemon=B` 付きの
 * トランスクリプト/セッションへのリンクは、そのままだとドキュメントをハードリロードし、サイドバーや
 * 入力欄の状態がすべて失われる。対象が CSP でカバーされた集合内であれば、クリックはアプリ内の
 * フォーカス切り替え（そのセッションをそこで開く）になる。カバー外のものは既定のページ遷移のまま
 * にする（その場合もそのホスト向けに広げたシェルが再配信される）。
 * 【補足】addEventListener の第 3 引数 true はキャプチャフェーズで受け取る指定。リンク自身の
 * ハンドラーより先に処理するため。修飾キー付き・中クリック・既に処理済みのクリックは対象外にして、
 * 「新しいタブで開く」等のブラウザ標準動作を壊さない。
 */
export function useInterceptHostLinks(): void {
  const controller = useDaemonTargetOptional();
  useEffect(() => {
    if (!controller) return undefined;
    const handler = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const anchor = (event.target as Element | null)?.closest?.('a[href]');
      if (!anchor) return;
      let url: URL;
      try {
        url = new URL(anchor.getAttribute('href') ?? '', window.location.href);
      } catch {
        return;
      }
      if (url.origin !== window.location.origin) return;
      const raw = url.searchParams.get('daemon');
      if (!raw) return; // Same-daemon links: the SPA router already owns them. （同じ daemon へのリンクは SPA ルーターがすでに扱う）
      const daemon = getAllowedDaemonOrigin(raw);
      if (!daemon || daemon === controller.activeOrigin) return;
      if (!controller.coversOrigin(daemon)) return;
      event.preventDefault();
      const sessionMatch = url.pathname.match(/\/session\/([^/]+)/);
      const sessionId = sessionMatch?.[1]
        ? decodeURIComponent(sessionMatch[1])
        : undefined;
      controller.focusHostWithHandoff(
        { origin: daemon },
        sessionId
          ? { kind: 'open', origin: daemon, sessionId }
          : { kind: 'create', origin: daemon },
      );
    };
    document.addEventListener('click', handler, true);
    return () => document.removeEventListener('click', handler, true);
  }, [controller]);
}

/**
 * Keep the URL's `fanout` params equal to the saved-host set minus the
 * focused daemon (which `?daemon=` already covers). Runs on mount, on host
 * catalog changes, on focus switches, on cross-tab storage writes, and when
 * the tab regains focus (settings flows that edited catalogs in place).
 * `replaceState` only — the current document's CSP is unaffected.
 *
 * 日本語
 * URL の `fanout` パラメータを「保存済みホストの集合からフォーカス中 daemon（`?daemon=` が
 * カバー済み）を除いたもの」と等しく保つ。マウント時、ホスト一覧の変更時、フォーカス切り替え時、
 * 他タブによるストレージ書き込み時、タブがフォーカスを取り戻したとき（一覧をその場で編集する
 * 設定フローの後）に実行される。`replaceState` のみ — 現在のドキュメントの CSP には影響しない。
 * 【補足】保存済みホストはワークスペースホスト（workspace-hosts.ts）とリモート接続
 * （remote-connections.ts）の 2 系統を合わせたもの。useEffect の戻り値の関数はアンマウント時や
 * activeOrigin 変更時に呼ばれるクリーンアップ（イベントリスナーの解除）。
 */
export function useFanoutUrlSync(): void {
  const { activeOrigin } = useDaemonTarget();
  useEffect(() => {
    const sync = () => {
      const hosts = new Set([
        ...readWorkspaceHosts().map((host) => host.origin),
        ...readRemoteConnections(),
      ]);
      hosts.delete(activeOrigin);
      syncFanoutParams([...hosts]);
    };
    sync();
    window.addEventListener(WORKSPACE_HOSTS_CHANGE_EVENT, sync);
    window.addEventListener(REMOTE_CONNECTIONS_CHANGE_EVENT, sync);
    window.addEventListener('storage', sync);
    window.addEventListener('focus', sync);
    return () => {
      window.removeEventListener(WORKSPACE_HOSTS_CHANGE_EVENT, sync);
      window.removeEventListener(REMOTE_CONNECTIONS_CHANGE_EVENT, sync);
      window.removeEventListener('storage', sync);
      window.removeEventListener('focus', sync);
    };
  }, [activeOrigin]);
}
