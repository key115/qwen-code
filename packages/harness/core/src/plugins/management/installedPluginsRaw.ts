/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: installed_plugins_v2.json（インストール済みプラグインの記録）を、
// キャッシュを通さずにディスクから直接読む関数を 1 つだけ提供する。
// installedPluginsManager.ts の読み込み（モジュール内キャッシュ・旧形式からの移行を伴う）とは独立している。
// plugins/index.ts から外部へ公開されている。

import * as fs from 'node:fs';

import { getInstalledPluginsV2Path } from '../pluginDirectories.js';
import {
  InstalledPluginsFileSchemaV2,
  type PluginInstallationEntry,
} from '../schemas.js';
import { runLogger } from '../../utils/runLogger.js';

/**
 * Raw, cache-bypassing read of `installed_plugins_v2.json`.
 *
 * Used by guards that need a fresh view of the on-disk state without
 * polluting `installedPluginsManager`'s module-level `cachedState`. Returns
 * `null` for any unreadable / malformed / missing case so callers default
 * to the "no entry" branch — never throws, never triggers legacy migration.
 *
 * 日本語
 * `installed_plugins_v2.json` を、キャッシュを経由せず生のまま読む。
 *
 * `installedPluginsManager` のモジュールレベルのキャッシュ（`cachedState`）を汚さずに、
 * ディスク上の最新状態を見る必要があるガード処理で使う。読めない・形式不正・存在しない場合は
 * すべて `null` を返し、呼び出し側が「エントリなし」の分岐に進むようにする — 例外は決して投げず、
 * 旧形式からの移行処理も決して起動しない。
 * 【補足】JSON.parse 後に zod スキーマ（InstalledPluginsFileSchemaV2）で検証し、合格した場合だけデータを返す。
 * ENOENT（ファイルなし）は正常なケースなのでログを出さず、それ以外の失敗は debug ログに残す。
 */
export function readInstalledPluginsV2Raw(): {
  version: 2;
  plugins: Record<string, PluginInstallationEntry[]>;
} | null {
  try {
    const text = fs.readFileSync(getInstalledPluginsV2Path(), 'utf-8');
    const parsed = InstalledPluginsFileSchemaV2.safeParse(JSON.parse(text));
    if (!parsed.success) {
      runLogger.debug(
        `[installedPluginsRaw] V2 schema parse failed: ${parsed.error.message}`,
      );
      return null;
    }
    return parsed.data;
  } catch (err) {
    const code =
      err instanceof Error && 'code' in err
        ? (err as NodeJS.ErrnoException).code
        : undefined;
    if (code !== 'ENOENT') {
      runLogger.debug(
        `[installedPluginsRaw] raw read failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    return null;
  }
}
