/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface VerifyPrCoordinates {
  assetsRepo?: string | undefined;
  assetsBranch?: string | undefined;
}

/**
 * The variables the `verify-pr` skill reads for its publishing coordinates.
 * `applyVerifyPrCoordinateEnv` is the only writer: the skill resolves
 * `--assets-repo`/`--assets-branch`, then these variables, then its own
 * defaults.
 *
 * 日本語
 * `verify-pr` スキルが公開先の情報として読む変数。`applyVerifyPrCoordinateEnv` だけが書き込み、スキルは `--assets-repo` および `--assets-branch`、これらの変数、自身の既定値の順に参照する。
 */
export const VERIFY_PR_COORDINATE_ENV = {
  assetsRepo: 'QWEN_VERIFY_ASSETS_REPO',
  assetsBranch: 'QWEN_VERIFY_ASSETS_BRANCH',
} as const;

/**
 * The names this function itself wrote into each environment object. A value
 * the operator exported is never in the set, so it survives a settings change
 * or a deletion; a value we wrote is replaced when the setting changes and
 * dropped when it disappears. Without this the bridge was add-only, and a
 * long-lived process kept publishing to a host the operator had since changed.
 *
 * 日本語
 * この関数が各環境オブジェクトに書いた変数名の集合。運用者がエクスポートした値は含まれないため、設定を変更または削除しても残る。この関数が書いた値は設定が変われば置き換え、消えれば除去する。以前は追加だけだったため、運用者の設定変更後も、長時間動くプロセスは古いホストに公開し続けた。
 */
const writtenByBridge = new WeakMap<NodeJS.ProcessEnv, Set<string>>();

/**
 * Fills the coordinate variables that settings.json can supply. An exported
 * variable wins, and stays winning through later calls; a value this function
 * wrote earlier is refreshed or removed on the next call. An empty value counts
 * as unset, matching how the environment loader treats an empty export.
 *
 * Callers pass operator-scope settings only. These values decide where a
 * maintainer's verification evidence is published, which is not a decision a
 * cloned repository's settings file may make.
 *
 * 日本語
 * settings.json から供給できる公開先の変数を設定する。エクスポート済みの変数は後続の呼び出しでも優先する。この関数が以前書いた値は、次回の呼び出しで更新または削除する。環境ローダーが空のエクスポートに適用する扱いと同じく、空値は未設定とみなす。
 * 呼び出し元が渡せるのは運用者スコープの設定だけ。これらの値はメンテナーの検証結果の公開先を決めるもので、クローンしたリポジトリの設定ファイルからは決定させない。
 */
export function applyVerifyPrCoordinateEnv(
  coordinates: VerifyPrCoordinates | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const applied: string[] = [];
  let ours = writtenByBridge.get(env);
  if (!ours) {
    ours = new Set<string>();
    writtenByBridge.set(env, ours);
  }
  for (const [field, name] of Object.entries(VERIFY_PR_COORDINATE_ENV) as Array<
    [keyof VerifyPrCoordinates, string]
  >) {
    const value = coordinates?.[field];
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (trimmed === '') {
      if (ours.delete(name)) delete env[name];
      continue;
    }
    const existing = env[name];
    if (existing !== undefined && existing !== '' && !ours.has(name)) continue;
    if (existing !== trimmed) {
      env[name] = trimmed;
      applied.push(name);
    }
    ours.add(name);
  }
  return applied;
}
