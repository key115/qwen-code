/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { buildSessionPathname } from './sessionPath';

/**
 * URL helpers for opening the split view (2+ sessions side by side) in its own
 * browser tab. A `?split=<id>,<id>` query tells the app to enter the split view
 * with those sessions on load; the overview opens such a URL with `_blank` so
 * the split lands in a new tab instead of replacing the current one.
 *
 * 日本語
 * 分割ビュー（2 つ以上のセッションを並べて表示する画面）を別のブラウザタブで開くための URL ヘルパー。
 * `?split=<id>,<id>` というクエリがあると、アプリは読み込み時にそれらのセッションで分割ビューに入る。
 * 一覧画面（overview）はこの URL を `_blank` で開くので、分割ビューは現在のタブを置き換えずに新しいタブで開く。
 *
 * 【補足】このファイルの役割（続き）: 加えて、同じタブ内で開いた分割ビューのセッション集合を
 * sessionStorage に保存・復元・削除する関数も持つ（リロードしても分割ビューを復元するため）。
 * 呼び出し元: App.tsx（保存/復元/URL 解析）、components/SessionOverviewPanel.tsx（buildSplitUrl）、
 * config/daemon.ts（デーモン切り替え時の clearSplitSessions）、SplitView.tsx 等（MAX_SPLIT_PANES）。
 */

const SPLIT_PARAM = 'split';

/**
 * Max sessions shown side by side in the split view. Each pane is a full
 * session (its own SSE + transcript), so this bounds live connections and keeps
 * panes readable. Shared so the overview caps a selection to the same limit
 * before it ever builds a `?split=` URL or opens the in-window split.
 *
 * 日本語
 * 分割ビューで並べて表示できるセッションの最大数。各ペインは完全なセッション（それぞれ独自の
 * SSE 接続と transcript を持つ）なので、この上限がライブ接続数を抑え、ペインを読みやすく保つ。
 * 共有定数にしてあるのは、一覧画面が `?split=` URL を組み立てたりウィンドウ内分割を開いたりする
 * 前に、選択数を同じ上限で切り詰められるようにするため。
 */
export const MAX_SPLIT_PANES = 6;

/**
 * Build an absolute URL that opens the app straight into the split view for the
 * given sessions. Derived from the current location so it inherits the origin
 * and any `?daemon=`/`?token=` query a dev deployment relies on; the trailing
 * `/session/<id>` deep-link is stripped while preserving any deployment base
 * path, so no single session competes with the split.
 *
 * 日本語
 * 指定したセッション群の分割ビューにアプリを直接開く絶対 URL を組み立てる。現在の location から
 * 派生させるので、オリジン（origin）や、開発用デプロイが依存する `?daemon=` / `?token=` クエリを
 * 引き継ぐ。末尾の `/session/<id>` ディープリンクはデプロイのベースパスを保ったまま取り除くので、
 * 単一セッションの表示が分割ビューと競合しない。
 */
export function buildSplitUrl(
  sessionIds: string[],
  currentHref: string,
  token?: string,
): string {
  const url = new URL(currentHref);
  url.pathname = buildSessionPathname(url.pathname, undefined);
  url.searchParams.set(SPLIT_PARAM, sessionIds.join(','));
  // The current tab already stripped the daemon token from its URL, so carry it
  // into the new tab's fragment (never sent to the server / logs) — otherwise a
  // token-auth (`serve --open`) deployment opens the split tab unauthenticated.
  // （訳）現在のタブは自分の URL からデーモンのトークンをすでに取り除いているので、新しいタブの
  // フラグメント（`#` 以降。サーバーやログには送られない）にトークンを載せて引き継ぐ。そうしないと、
  // トークン認証（`serve --open`）のデプロイでは分割タブが未認証で開いてしまう。
  if (token) {
    url.hash = new URLSearchParams({ token }).toString();
  }
  return url.toString();
}

/** Read the session ids from a `?split=a,b,c` query string (empty when absent). （`?split=a,b,c` のクエリ文字列からセッション ID 群を読む。無ければ空配列） */
export function parseSplitSessionIds(search: string): string[] {
  const raw = new URLSearchParams(search).get(SPLIT_PARAM);
  if (!raw) return [];
  return raw
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

// 【補足】sessionStorage のキー。前者が保存したセッション ID の配列（JSON）、後者がその保存時の
// デーモン接続先（所有者タグ）。2 つを組で読み書きし、所有者が一致する時だけ復元する。
const SPLIT_STORAGE_KEY = 'qwen-webshell-split-sessions';
const SPLIT_OWNER_KEY = 'qwen-webshell-split-sessions-for';

/**
 * The daemon target this document is pointed at.
 *
 * `sessionStorage` is partitioned by the PAGE origin, and a `?daemon=` switch
 * changes only the query — so one storage is shared by every target this tab
 * has visited. Tagging the saved set with the target it belongs to is what
 * stops a target change that never passes through `navigateToDaemon` (history
 * Back/Forward, a bookmark, an address-bar edit, a hand-built link) from
 * restoring the previous daemon's session ids into the next one.
 *
 * Deliberately a plain parse rather than `getAllowedDaemonOrigin`: this tags
 * state ownership, it does not decide what to connect to, and importing
 * `config/daemon` here would be circular (it imports `clearSplitSessions`). A
 * tag that does not match the live target drops the set, which is the safe
 * direction — the operator loses a restored split, never gains a foreign one.
 *
 * 日本語
 * このドキュメント（ページ）が接続先としているデーモン。
 *
 * `sessionStorage` はページのオリジン単位で分けられ、`?daemon=` による切り替えはクエリしか変えない —
 * そのため 1 つのストレージが、このタブで訪れたすべての接続先で共有される。保存した集合に
 * 所属先のタグを付けておくことで、`navigateToDaemon` を経由しない接続先の変更（履歴の戻る/進む、
 * ブックマーク、アドレスバーの編集、手で作ったリンク）で、前のデーモンのセッション ID が次のデーモンに
 * 復元されてしまうのを防いでいる。
 *
 * `getAllowedDaemonOrigin` を使わず意図的に単純な解析にしている: これは状態の所有者を示すタグであって
 * 接続先を決めるものではないし、ここで `config/daemon` を import すると循環参照になる
 * （そちらが `clearSplitSessions` を import している）。タグが現在の接続先と一致しなければ集合を捨てるが、
 * それは安全側の挙動 — 利用者は復元された分割ビューを失うだけで、他の接続先の分割ビューを得ることはない。
 * 【補足】戻り値は `?daemon=` があればそのオリジン（例: 'http://localhost:4242'）、無ければページ自身のオリジン。
 */
function splitOwner(): string {
  try {
    const raw = new URLSearchParams(window.location.search).get('daemon');
    return raw
      ? new URL(raw, window.location.origin).origin
      : window.location.origin;
  } catch {
    return window.location.origin;
  }
}

/**
 * Persist the in-window split's session set so a refresh restores it. Uses
 * `sessionStorage` (not `localStorage`) on purpose: it is scoped per browser
 * tab, so a split opened in its own tab (via {@link buildSplitUrl}) and the
 * in-window split never clobber each other, and a fresh unrelated tab restores
 * nothing. It still survives a refresh of the same tab — the case this fixes.
 *
 * 日本語
 * ウィンドウ内の分割ビューのセッション集合を保存し、リロード時に復元できるようにする。
 * 意図的に（`localStorage` ではなく）`sessionStorage` を使う: これはブラウザのタブ単位なので、
 * 専用タブで開いた分割ビュー（{@link buildSplitUrl} 経由）とウィンドウ内の分割ビューが互いに
 * 上書きし合わず、無関係な新しいタブは何も復元しない。それでも同じタブのリロードでは残る —
 * まさにこれが解決したいケース。
 * 【補足】保存前に空文字除去・重複除去・最大 MAX_SPLIT_PANES 件への切り詰めを行う。
 */
export function saveSplitSessions(sessions: readonly string[]): void {
  const ids = Array.from(new Set(sessions.filter(Boolean))).slice(
    0,
    MAX_SPLIT_PANES,
  );
  try {
    sessionStorage.setItem(SPLIT_STORAGE_KEY, JSON.stringify(ids));
    sessionStorage.setItem(SPLIT_OWNER_KEY, splitOwner());
  } catch {
    // Private mode / quota / SSR — persistence is best-effort.
    // （訳）プライベートモード、容量超過、SSR（window が無い）など — 永続化はベストエフォート（失敗しても無視）。
  }
}

/**
 * The persisted split session set, or `[]` when absent/unavailable/malformed —
 * and when it was saved for a different daemon target than the live one.
 *
 * 日本語
 * 保存済みの分割ビューのセッション集合。無い・使えない・形式が壊れている場合、
 * そして現在とは別のデーモン接続先向けに保存されたものである場合は `[]` を返す。
 * 【補足】sessionStorage はユーザーが改ざん可能な外部データなので、配列か・各要素が空でない文字列かを
 * 検査し、重複除去と件数上限も再適用する。`(id): id is string` は filter 用の型ガードで、
 * 結果の型を unknown[] から string[] に絞り込む。
 */
export function loadSplitSessions(): string[] {
  try {
    if (sessionStorage.getItem(SPLIT_OWNER_KEY) !== splitOwner()) return [];
    const raw = sessionStorage.getItem(SPLIT_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(
        parsed.filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        ),
      ),
    ).slice(0, MAX_SPLIT_PANES);
  } catch {
    return [];
  }
}

/** Forget the persisted split (e.g. when the user leaves the split view). （保存済みの分割ビューを消す。例: ユーザーが分割ビューを抜けたとき） */
export function clearSplitSessions(): void {
  try {
    sessionStorage.removeItem(SPLIT_STORAGE_KEY);
    sessionStorage.removeItem(SPLIT_OWNER_KEY);
  } catch {
    // best-effort
    // （訳）ベストエフォート（失敗しても無視）
  }
}
