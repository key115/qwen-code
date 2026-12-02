/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: PR 自動修正（`/autofix-pr`）ウォッチ状態を UI 全体で共有する React Context の定義。
// - 値（AutofixPrContextValue）は App.tsx の useMemo で組み立てられ、AutofixPrContext.Provider で配布される。
// - 消費側: AutofixPrActionButton.tsx（useAutofixPrOptional / isAutofixWatchStateReady）など PR 一覧系の UI。
// - React Context は「props のバケツリレー無しで深い子コンポーネントへ値を渡す仕組み」
//   （Java の DI コンテナからのシングルトン注入に近いが、コンポーネントツリー単位でスコープされる）。
import { createContext, useContext } from 'react';
import type { DaemonAutofixPrWatchList } from '@qwen-code/web-shell/daemon-react-sdk';
import type { IndexedAutofixPrWatch } from '../../utils/autofixPrWatches';

// 【補足】新規セッションで `/autofix-pr` 系コマンドを実行する要求。prompt はセッションに送るスラッシュコマンド文字列、
// workspaceCwd は起動先ワークスペース、sessionTitle はセッション一覧に出すタイトル。
export interface AutofixPrStartSessionRequest {
  prompt: string;
  workspaceCwd?: string;
  sessionTitle?: string;
}

export interface AutofixPrContextValue {
  /** Indexed watches across operable workspaces, keyed by canonical PR URL. （操作可能な全ワークスペースのウォッチを、正規化した PR URL をキーに索引化したもの） */
  watchIndex: ReadonlyMap<string, IndexedAutofixPrWatch>;
  /** Per-workspace watch lists, keyed by `autofixPrWatchesKey`. （ワークスペースごとのウォッチ一覧。キーは `autofixPrWatchesKey`） */
  lists: ReadonlyMap<string, DaemonAutofixPrWatchList>;
  error: string | null;
  loaded: boolean;
  reload: () => Promise<void>;
  /**
   * Whether watch state for `workspaceCwd` has been fetched cleanly so absence
   * from `watchIndex` reliably means "not watched". When omitted, defaults to
   * `loaded && error === null`.
   *
   * 日本語
   * `workspaceCwd` のウォッチ状態がエラー無く取得済みで、「`watchIndex` に無い＝未監視」と
   * 信頼してよいかどうか。省略時は `loaded && error === null` と同じ扱いになる。
   */
  isWatchStateReady?: (workspaceCwd?: string) => boolean;
  /** Whether a new `/autofix-pr` session can be started for `workspaceCwd`. （`workspaceCwd` で新しい `/autofix-pr` セッションを開始できるか） */
  canStartInWorkspace: (workspaceCwd?: string) => boolean;
  /** Start `/autofix-pr` (or `resume` / `stop`) in a dedicated session. （専用セッションで `/autofix-pr`（または `resume` / `stop`）を開始する） */
  startInNewSession: (request: AutofixPrStartSessionRequest) => Promise<void>;
  /** Open an active watch's owning Web Shell session, or the PR watches page. （稼働中ウォッチを所有する Web Shell セッション、または PR ウォッチ一覧ページを開く） */
  openWatch: (entry: IndexedAutofixPrWatch) => Promise<void>;
}

/** True only when watch state for `workspaceCwd` is known (loaded without error). （`workspaceCwd` のウォッチ状態が判明している（エラー無く読み込み済み）場合のみ true） */
// 【補足】isWatchStateReady はオプショナルなので、Provider が提供していればワークスペース単位の判定を優先し、
// 無ければ全体のエラー有無で代用する。未準備のまま「未監視」と判断して Autofix ボタンを出すと二重起動の恐れがあるため。
export function isAutofixWatchStateReady(
  ctx: AutofixPrContextValue,
  workspaceCwd?: string,
): boolean {
  if (!ctx.loaded) return false;
  if (ctx.isWatchStateReady) return ctx.isWatchStateReady(workspaceCwd);
  return ctx.error === null;
}

// 【補足】既定値 null は「Provider の外」を表す。消費側は null を見て UI を非表示にする。
export const AutofixPrContext = createContext<AutofixPrContextValue | null>(
  null,
);

// 【補足】Provider が無くても例外を投げない（Optional）取得フック。Provider 外では null を返す。
export function useAutofixPrOptional(): AutofixPrContextValue | null {
  return useContext(AutofixPrContext);
}
