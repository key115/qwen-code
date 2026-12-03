/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Keep the sessions entry point on Core's config-root resolution, validation
 * and cache. Import the utility directly to avoid loading the Core barrel.
 *
 * 日本語
 * sessions モジュールの入口でも、Core と同じ設定ルート（config root）の
 * 解決・検証・キャッシュをそのまま使う。Core のバレル（index.ts で全部を
 * re-export するファイル）を読み込まないよう、ユーティリティを直接 import する。
 *
 * 【補足】このファイルの役割:
 * - `utils/paths.ts` の設定ディレクトリ関連関数を、sessions 向けの名前で再公開（re-export）するだけ。
 * - 呼び出し元: `sessions/domain/impl/manager/standard-session-manager.ts`（getConfigHomeDir）、
 *   `sessions/utils/session-utils.ts`、`sessions/index.ts`（外部公開）。
 * - `export { a as b } from '...'` は ESM の「別名を付けて再エクスポート」構文。
 *   Java には直接対応する構文がなく、委譲メソッドを書く代わりと考えるとよい。
 * - `_resetConfigHomeDirCache` は主にテスト用で、キャッシュされた設定ディレクトリをリセットする。
 */
export {
  getConfigHomeDir,
  getConfigHomeDirOverride,
  getUserConfigDisplayPath,
  setConfigHomeDirOverride as setConfigHomeDir,
  _resetConfigHomeDirCache as resetConfigHomeDirCache,
} from '../../utils/paths.js';
