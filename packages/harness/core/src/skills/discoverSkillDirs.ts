/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Monorepo subdirectory auto-discovery for skills.
 *
 * When file operations (Read/Edit/Write) touch files deep inside a monorepo,
 * this module walks up from the file's directory toward the workspace root,
 * checking for `${CONFIG_DIR}/skills/` directories at each level. Discovered
 * skill directories are loaded on-demand as "dynamic skills" that persist
 * across the session.
 *
 * 日本語
 * モノレポ（monorepo）のサブディレクトリにある skill を自動発見するモジュール。
 *
 * ファイル操作（Read/Edit/Write）がモノレポの深い階層のファイルに触れたとき、
 * そのファイルのディレクトリからワークスペースのルートに向かって 1 階層ずつ上へ辿り、
 * 各階層に `${CONFIG_DIR}/skills/` ディレクトリがあるかを調べる。見つかった skill
 * ディレクトリは「動的 skill（dynamic skills）」としてオンデマンドで読み込まれ、
 * セッション中ずっと有効になる。
 */

// 【補足】このファイルの役割: 「アクセスされたファイルパス → 祖先ディレクトリにある
// skills ディレクトリの一覧」を求める純粋な探索処理だけを担う（読み込み・登録はしない）。
// 主な呼び出し元は同じディレクトリの dynamicSkillDiscovery.ts の
// discoverAndRegisterDynamicSkills()。さらにその上流は packages/harness/core/src/tools/jit-context.ts
// （ツールがファイルに触れたタイミングで JIT にコンテキストを足す仕組み）。
// 例: cwd=/repo、アクセス先=/repo/packages/a/src/x.ts のとき、
// /repo/packages/a/src/.qwen/skills → /repo/packages/a/.qwen/skills → /repo/packages/.qwen/skills
// の順に存在確認し、/repo 自身（ワークスペースのルート）は対象外（通常の起動時読み込みで扱うため）。
// （CONFIG_DIR は通常 `.qwen`【推測】）

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { CONFIG_DIR } from '../utils/paths.js';
import { isPathGitignored } from '../utils/gitignore.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】旧来（legacy）の skill 置き場 `.agents/skills/` 用のディレクトリ名。
const AGENTS_DIR = '.agents';

// 【補足】探索オプション。
// - loadFromAgentsDirectory: true なら `.agents/skills/` も探索候補に含める。
// - checkedDirs: 「既に存在確認したディレクトリ」の集合。呼び出し側が持ち回すことで、
//   同じディレクトリを何度も fs.stat しないようにする（キャッシュ）。
// - signal: 中断シグナル（AbortSignal）。キャンセルされたら throwIfAborted() で例外を投げて探索を打ち切る。
export interface DiscoverSkillDirsOptions {
  loadFromAgentsDirectory?: boolean;
  /** 由消费方持有；不同会话不能共享“已检查”状态。 （呼び出し側が保持する。別々のセッション間で「確認済み」状態を共有してはならない。） */
  checkedDirs?: Set<string>;
  signal?: AbortSignal;
}

/**
 * Given a set of file paths being accessed, discovers configured skill
 * directories in ancestors between each file's location and the workspace
 * root (exclusive). Legacy `.agents/skills/` directories are included only
 * when `loadFromAgentsDirectory` is enabled.
 *
 * This implements the "walk-up" pattern: for each file, starting from its
 * parent directory and moving upward toward (but not including) `cwd`, we
 * check whether `<dir>/${CONFIG_DIR}/skills/` exists, and optionally whether
 * `<dir>/.agents/skills/` exists. We skip already-checked paths and gitignored
 * paths.
 *
 * 日本語
 * アクセスされたファイルパスの集合を受け取り、各ファイルの位置からワークスペースのルート
 * （ルート自身は含まない）までの祖先ディレクトリにある、設定済みの skill ディレクトリを発見する。
 * 旧来の `.agents/skills/` は `loadFromAgentsDirectory` が有効なときだけ対象になる。
 *
 * これは「walk-up（上方向への探索）」パターンの実装である。各ファイルについて親ディレクトリから
 * 始めて `cwd` に向かって（`cwd` 自身は含まずに）上へ移動しながら、`<dir>/${CONFIG_DIR}/skills/`
 * が存在するか、必要なら `<dir>/.agents/skills/` が存在するかを確認する。既に確認済みのパスと
 * gitignore されたパスはスキップする。
 *
 * 【補足】処理の流れ:
 *  1. 各ファイルの親ディレクトリから開始し、cwd 配下である間ループする。
 *  2. その階層の候補ディレクトリ（.qwen/skills と、任意で .agents/skills）のうち未確認のものを
 *     確認済みに登録してから、Promise.all で並行に fs.stat する。
 *  3. ディレクトリとして存在し、かつ gitignore 対象でなければ採用する。シンボリックリンク経由で
 *     同じ実体を二重登録しないよう realpath（実パス）で重複排除する。
 *  4. 最後に「深い（パスの区切りが多い）順」に並べて返す。深い階層の skill を優先させるため【推測】。
 *
 * @param filePaths - Absolute paths of files being accessed.（アクセスされたファイルの絶対パス）
 * @param cwd - The workspace root directory (exclusive upper bound).（ワークスペースのルート。探索の上限で、自身は含まない）
 * @returns Array of new skill directory paths (deepest first).（新たに見つかった skill ディレクトリのパス配列。深い順）
 */
export async function discoverSkillDirsForPaths(
  filePaths: string[],
  cwd: string,
  options: DiscoverSkillDirsOptions = {},
): Promise<string[]> {
  const checkedSkillDirs = options.checkedDirs ?? new Set<string>();
  const normalizedCwd = path.resolve(cwd);
  const newSkillDirs: string[] = [];
  const discoveredRealDirs = new Set<string>();

  for (const filePath of filePaths) {
    const absolutePath = path.resolve(filePath);
    let currentDir = path.dirname(absolutePath);

    // Walk up from the file's directory toward cwd (exclusive).
    // Stop when we reach or pass beyond cwd.
    // ファイルのディレクトリから cwd に向かって（cwd 自身は含まず）上へ辿る。
    // cwd に到達するか、cwd の外に出たら止まる。
    // 【補足】`normalizedCwd + path.sep` で前方一致を見るのは、/repo と /repo2 のような
    // 「文字列としては前方一致するが別ディレクトリ」を誤判定しないため。
    while (currentDir.startsWith(normalizedCwd + path.sep)) {
      options.signal?.throwIfAborted();
      const skillsDir = path.join(currentDir, CONFIG_DIR, 'skills');

      const candidateDirs = [
        skillsDir,
        ...(options.loadFromAgentsDirectory
          ? [path.join(currentDir, AGENTS_DIR, 'skills')]
          : []),
      ];
      const dirsToCheck = [...new Set(candidateDirs)].filter(
        (dir) => !checkedSkillDirs.has(dir),
      );

      // 【補足】stat の結果を待つ前に「確認済み」に登録する。複数ファイルが同じ祖先を共有しても
      // 2 回目以降はスキップされる。キャンセル時にこの登録が残る問題は、呼び出し側
      // （dynamicSkillDiscovery.ts）が一時コピーの Set を渡すことで回避している。
      for (const dir of dirsToCheck) {
        checkedSkillDirs.add(dir);
      }

      const results = await Promise.all(
        dirsToCheck.map(async (dir) => {
          try {
            const stats = await fs.stat(dir);
            options.signal?.throwIfAborted();
            if (stats.isDirectory()) {
              const isIgnored = await isPathGitignored(
                currentDir,
                normalizedCwd,
              );
              if (!isIgnored) {
                runLogger.debug(`Discovered subdirectory skill dir: ${dir}`);
                return { dir, realDir: await fs.realpath(dir) };
              } else {
                runLogger.debug(`Skipping gitignored skill dir: ${dir}`);
              }
            }
          } catch {
            // Directory doesn't exist — this is the common case, not an error.
            // ディレクトリが存在しない — これはよくあるケースでありエラーではない。
          }
          return null;
        }),
      );

      options.signal?.throwIfAborted();
      for (const result of results) {
        if (result && !discoveredRealDirs.has(result.realDir)) {
          discoveredRealDirs.add(result.realDir);
          newSkillDirs.push(result.dir);
        }
      }

      const parentDir = path.dirname(currentDir);
      if (parentDir === currentDir) {
        break; // Reached filesystem root （ファイルシステムのルートに到達）
      }
      currentDir = parentDir;
    }
  }

  // Return deepest directories first (longer paths first)
  // 深いディレクトリから順に返す（パスの階層数が多いものが先）
  return newSkillDirs.sort(
    (a, b) => b.split(path.sep).length - a.split(path.sep).length,
  );
}
