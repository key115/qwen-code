/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Locate the plugin root inside an extracted plugin archive.
 * （展開済みのプラグインアーカイブの中から、プラグインのルートディレクトリを見つける）
 */

// 【補足】このファイルの役割: GitHub の「Download ZIP」などで得たアーカイブは、中身が
// `repo-main/` のようなラッパーディレクトリに包まれていることが多い。そのラッパーを外して本当の
// プラグインルートを返す。呼び出し元: management/pluginArchiveFetch.ts（アーカイブ取得・展開後）。
// 似た処理が management/pluginZipUtils.ts の resolveExtractedPluginRoot にもある（あちらは Finder の
// メタデータを自前で無視する）。

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { looksLikePluginRoot } from './pluginLoader.js';

/**
 * Returns the directory whose contents should become the plugin root.
 *
 * Strategy — uses "looks like a plugin" (manifest OR convention content) as
 * the signal, not just "exactly one entry". This handles three failure
 * modes the naive single-entry check has:
 *
 *   1. A minimal plugin whose only top-level item is `commands/` (or any
 *      single convention dir) is NOT a wrapper — it's the plugin itself.
 *   2. A GitHub-style wrapper (`repo-main/<plugin-meta-dir>/...`) with sibling
 *      junk at the top still gets stripped because the inner dir wins on
 *      the convention check, not on entry count.
 *   3. A wrapper whose inner dir has no plugin content (empty / wrong
 *      shape) is NOT stripped — we leave it to fail in the loader where
 *      the error surface is clearer.
 *
 * `extractZipToDirectory` already filters macOS junk (`__MACOSX/`, `._*`),
 * so we don't have to ignore them here.
 *
 * 日本語
 * 中身をプラグインルートとして扱うべきディレクトリを返す。
 *
 * 方針 —「エントリがちょうど 1 つ」かどうかだけでなく、「プラグインらしく見えるか」（マニフェスト、
 * または慣例的な構成要素がある）を判断材料にする。これにより、単純な 1 エントリ判定が抱える
 * 3 つの失敗パターンに対処できる:
 *
 *   1. 最上位に `commands/`（あるいは慣例ディレクトリ 1 つ）しかない最小構成のプラグインは、
 *      ラッパーではなくプラグインそのもの。
 *   2. GitHub 形式のラッパー（`repo-main/<プラグインのメタ情報ディレクトリ>/...`）は、最上位に
 *      余計なものが並んでいても、エントリ数ではなく慣例チェックで内側が勝つので外される。
 *   3. 内側のディレクトリにプラグインの中身が無い（空・形が違う）ラッパーは外さない。
 *      エラー内容が分かりやすいローダー側で失敗させるため。
 *
 * `extractZipToDirectory` がすでに macOS のゴミファイル（`__MACOSX/`、`._*`）を除外しているので、
 * ここでそれらを無視する必要はない。
 *
 * 【補足】【注意: 実装との差異】上の 2 番目は「最上位に余計なものがあっても外す」と読めるが、
 * 実装（Step 2）はファイルが 1 つでもあるか、ディレクトリが 2 つ以上あれば即座に dir を返すため、
 * 兄弟が存在する場合はラッパーを外さない。
 */
export async function detectSingleWrapperDir(dir: string): Promise<string> {
  // Step 1: if the top level already looks like a plugin, never strip.
  // 手順 1: 最上位がすでにプラグインらしく見えるなら、決して外さない。
  if (await looksLikePluginRoot(dir)) return dir;

  // Step 2: look for exactly one directory child (no file siblings) that
  // itself looks like a plugin — the classic GitHub `repo-branch/` wrapper.
  // 手順 2: 子がディレクトリ 1 つだけ（兄弟ファイルなし）で、それ自体がプラグインらしく見えるものを探す
  // — 典型的な GitHub の `repo-branch/` ラッパー。
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return dir;
  }

  let onlyDir: string | null = null;
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (onlyDir !== null) return dir; // multiple dirs → not a wrapper shape （ディレクトリが複数 → ラッパーの形ではない）
      onlyDir = entry.name;
    } else {
      return dir; // any sibling file → not a wrapper shape （兄弟ファイルがある → ラッパーの形ではない）
    }
  }
  if (onlyDir === null) return dir;

  const child = join(dir, onlyDir);
  if (await looksLikePluginRoot(child)) return child;
  return dir;
}
