/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Reading and writing the live rule set from a React tree.
 *
 * The permissions dialog used to be handed a frozen `ToolPermissionContext` plus a
 * setter, and kept its own `useState` copy so that adding or deleting a rule
 * showed up immediately. That copy existed because the prop was a snapshot taken
 * when the dialog's JSX was built.
 *
 * The module is stateful, so there is nothing to copy — but React still has to be
 * told that something changed, and the module has no rule-change notification (it
 * only reports re-checks of *pending* calls). Hence a version counter: the writer
 * bumps it, and every read is derived from it. One owner per dialog, passed down;
 * two owners would each miss the other's writes.
 */
// React の画面から実行中の権限ルールを読み書きする。
// 以前はダイアログの JSX を作った時点の ToolPermissionContext とセッターを渡し、追加や削除をすぐ表示するために useState にもコピーしたものを保持していた。
// 現在はモジュールが状態を持つためコピーは不要だが、変更を React に伝える必要はある。
// 保留中の呼び出しの再判定だけが通知され、ルール変更の通知はないため、書き込み側がバージョンを進め、その値に従って読み直す。
// 管理元はダイアログごとに1つにして子へ渡し、互いの書き込みを見落とさないようにする。

// 【補足】このファイルの役割: /permissions 画面（PermissionRuleList.tsx）が、実行中の権限マネージャー
// （SessionPermissionManager）からルール一覧と追加信頼ディレクトリを読み、変更を書き込むためのカスタムフック。
// 仕組み（バージョンカウンター方式）:
// 1. version という数値の状態を持つ。
// 2. rules / directories は [permission, version] を依存にした useMemo で、権限マネージャーから毎回取り直す。
// 3. apply() で applyUpdatesToModule により権限マネージャーを更新し、version を +1 する。
// 4. version が変わると React が再描画し、useMemo が再計算されて最新のルールが表示される。
// 権限マネージャー自体は React の状態ではないので、こうして「変わった」ことを React に知らせる必要がある。
import { useCallback, useMemo, useState } from 'react';
import {
  applyUpdatesToModule,
  type SessionPermissionManager,
  type PermissionRules,
  type PermissionUpdate,
} from '@qwen-code/core';

export interface PermissionRulesHandle {
  /** The rule set as it stands now. */
  // 現在のルール一式。
  rules: PermissionRules;
  /** The directories trusted beyond the workspace root. */
  // ワークスペースのルート以外で信頼済みのディレクトリ。
  directories: string[];
  /**
   * Apply updates and re-render. A `setMode` update is ignored here — the dialog
   * has no business changing the mode, and doing it without Config's Auto
   * handling would leave the rule set inconsistent.
   */
  // 更新を適用して画面を描き直す。
  // setMode はここでは無視する。
  // この画面はモードを変更する場所ではなく、Config が自動モード用に行う処理を経ずに切り替えるとルールの整合性が崩れるため。
  apply: (...updates: PermissionUpdate[]) => void;
}

export function usePermissionRules(
  permission: SessionPermissionManager,
): PermissionRulesHandle {
  const [version, setVersion] = useState(0);

  const rules = useMemo(
    () => permission.getRules(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- version is the point
    [permission, version],
  );
  const directories = useMemo(
    () => permission.getAdditionalDirectories(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- version is the point
    [permission, version],
  );

  const apply = useCallback(
    (...updates: PermissionUpdate[]) => {
      applyUpdatesToModule(permission, updates);
      setVersion((v) => v + 1);
    },
    [permission],
  );

  return { rules, directories, apply };
}
