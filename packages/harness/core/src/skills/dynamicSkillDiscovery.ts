/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Dynamic skill discovery for monorepo subdirectories.
 *
 * This module owns the skill-domain workflow that discovers ancestor skill
 * directories, loads their definitions, and registers them with SkillManager.
 * Tool-layer JIT context only decides whether project skill discovery is
 * allowed and supplies the runtime inputs.
 *
 * 日本語
 * モノレポのサブディレクトリ向けの動的 skill 発見。
 *
 * このモジュールは skill ドメイン側のワークフロー、つまり祖先の skill ディレクトリを発見し、
 * その定義を読み込み、SkillManager に登録するまでを担当する。ツール層の JIT コンテキスト
 * （tools/jit-context.ts）は「プロジェクト skill の発見を許可するか」の判断と、
 * 実行時の入力（アクセスされたパスや cwd など）の供給だけを行う。
 */

// 【補足】このファイルの役割: discoverSkillDirs.ts で「場所」を見つけ、
// @qwen-code/resource の loadSkillsFromDir() で SKILL.md などから skill 定義を読み込み、
// SkillManager.addDynamicSkills() で登録する、という 3 段階をつなぐ調停役。
// 呼び出し元は packages/harness/core/src/tools/jit-context.ts（Read/Write/Edit などがファイルに
// 触れた時点で呼ばれる）。登録された skill は以降のターンでモデルに提示される skill 一覧に加わる。

import * as path from 'node:path';
import { CONFIG_DIR } from '../utils/paths.js';
import { discoverSkillDirsForPaths } from './discoverSkillDirs.js';
import { loadSkillsFromDir } from '@qwen-code/resource';
import type { SkillManager } from './skillManager.js';

// 【補足】Pick<T, K> は「型 T から K のメンバーだけを取り出した型」を作る TypeScript のユーティリティ型。
// SkillManager 全体ではなく必要な 2 メソッドだけに依存させることで、テストでモックしやすくしている。
type DynamicSkillManager = Pick<
  SkillManager,
  'hasDynamicSkillDir' | 'addDynamicSkills'
>;

// 发现缓存与已加载 Skill 使用同一生命周期，Config 重建及 ACP 多会话互不干扰。
// 発見キャッシュ（確認済みディレクトリ）を、読み込み済み skill と同じライフサイクルにする。
// これにより Config の再構築や ACP の複数セッションが互いに干渉しない。
// 【補足】WeakMap はキー（ここでは SkillManager インスタンス）への参照を弱く持つ Map。
// SkillManager が GC されれば対応する Set も自動的に解放されるので、明示的な掃除が不要。
// Java の WeakHashMap に近い。
const checkedDirsByManager = new WeakMap<DynamicSkillManager, Set<string>>();

// 【補足】discoverAndRegisterDynamicSkills() の引数。accessedPaths はツールが触れたファイル、
// cwd はワークスペースのルート（worktree 使用時は解決済みのパス）。
export interface DynamicSkillDiscoveryRequest {
  accessedPaths: string[];
  cwd: string;
  loadFromAgentsDirectory?: boolean;
  skillManager: DynamicSkillManager;
  signal?: AbortSignal;
}

/**
 * Discovers and registers skills from monorepo subdirectories touched by file
 * operations. Already-loaded dynamic skill directories are skipped.
 *
 *
 * 日本語
 * ファイル操作で触れられたモノレポのサブディレクトリから skill を発見・登録する。
 * 既に読み込み済みの動的 skill ディレクトリはスキップする。
 *
 * 【補足】処理の流れ:
 *  1. SkillManager ごとの「確認済みディレクトリ」Set を取得（なければ作成）。
 *  2. discoverSkillDirsForPaths() で祖先の skill ディレクトリを探索。
 *  3. 未登録のディレクトリだけ loadSkillsFromDir() で並行読み込み。
 *     resourceOrigin.base は、親ディレクトリ名が CONFIG_DIR なら 'project_config'、
 *     そうでなければ（.agents）'project_agents' として出所を記録する。
 *  4. 中断されていなければ確認済み Set を確定反映し、skill が 1 件以上あるディレクトリを
 *     ancestorDepth（cwd から見た深さ）と source 付きで addDynamicSkills() に登録する。
 *
 * @returns Whether at least one new skill directory was registered.（新しい skill ディレクトリを 1 つ以上登録したかどうか）
 */
export async function discoverAndRegisterDynamicSkills({
  accessedPaths,
  cwd,
  loadFromAgentsDirectory,
  skillManager,
  signal,
}: DynamicSkillDiscoveryRequest): Promise<boolean> {
  signal?.throwIfAborted();
  let checkedDirs = checkedDirsByManager.get(skillManager);
  if (!checkedDirs) {
    checkedDirs = new Set();
    checkedDirsByManager.set(skillManager, checkedDirs);
  }
  // 可取消的发现先使用局部缓存，避免失败后把未完成目录标记为已检查。
  // キャンセル可能な発見では、まずローカルのキャッシュ（コピー）を使う。失敗（中断）したときに
  // 確認が終わっていないディレクトリを「確認済み」としてしまわないため。
  // 【補足】signal がない場合はキャンセルされ得ないので、本物の Set をそのまま渡して直接更新する。
  const pendingCheckedDirs = signal ? new Set(checkedDirs) : checkedDirs;
  const newDirs = await discoverSkillDirsForPaths(accessedPaths, cwd, {
    loadFromAgentsDirectory,
    checkedDirs: pendingCheckedDirs,
    signal,
  });
  signal?.throwIfAborted();

  const dirsToLoad = newDirs.filter(
    (dir) => !skillManager.hasDynamicSkillDir(dir),
  );
  const loadResults = await Promise.all(
    dirsToLoad.map(async (dir) => ({
      dir,
      skills: await loadSkillsFromDir(
        dir,
        {
          resourceOrigin: {
            root: path.dirname(dir),
            base:
              path.basename(path.dirname(dir)) === CONFIG_DIR
                ? 'project_config'
                : 'project_agents',
            isFile: true,
          },
        }
      ),
    })),
  );

  // 【補足】ここまで中断されずに到達したら、一時 Set の内容を本物のキャッシュへ確定反映する。
  signal?.throwIfAborted();
  for (const dir of pendingCheckedDirs) checkedDirs.add(dir);
  let registeredAny = false;
  for (const { dir, skills } of loadResults) {
    if (skills.length === 0) continue;

    // 【補足】dir は `<ancestor>/.qwen/skills` 形式なので、dirname を 2 回で <ancestor> を得る。
    // ancestorDepth は cwd からの階層数（例: packages/a なら 2）。
    // source はどちらの置き場から来たか（設定ディレクトリ or 旧来の .agents）。
    const ancestorDir = path.dirname(path.dirname(dir));
    const relativeAncestor = path.relative(cwd, ancestorDir);
    const ancestorDepth = relativeAncestor.split(path.sep).filter(Boolean).length;
    const source =
      path.basename(path.dirname(dir)) === CONFIG_DIR
        ? 'configured'
        : 'legacy-agents';

    skillManager.addDynamicSkills(dir, skills, { ancestorDepth, source });
    registeredAny = true;
  }

  return registeredAny;
}
