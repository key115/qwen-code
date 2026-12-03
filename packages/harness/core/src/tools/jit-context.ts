/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: JIT（Just-In-Time：必要になった時点で）コンテキスト読み込み。
// エージェントがあるファイルに触れたとき、そのサブディレクトリにあるコンテキストファイル
// （AGENTS.md 等）やスキルを動的に見つけて読み込む。起動時に全ディレクトリを走査すると
// 遅くトークンも無駄になるため、アクセスされた場所の分だけ遅延して読み込む設計。
// 呼び出し元: read-file.ts（discoverJitContext と activateConditionalSkillsForPath）、
// edit.ts / notebook-edit.ts（activateConditionalSkillsForPath）。

import * as path from 'node:path';
import type { Config } from '../config/config.js';
import { discoverAndRegisterDynamicSkills } from '../skills/dynamicSkillDiscovery.js';
import { runLogger } from '../utils/runLogger.js';
import { isSubpath } from '../utils/paths.js';
import { resolveWorktreeResourcePath } from '../services/worktree/pathIdentity.js';

/**
 * Discovers and loads JIT (Just-In-Time) subdirectory context for a given
 * file or directory path. This is used by "high-intent" tools (Read,
 * Write, Edit) to dynamically load GEMINI.md context files from
 * subdirectories when the agent accesses them.
 *
 * The discovered content is stored in MemoryContextManager and delivered
 * to the model via the attachment pipeline (RelevantMemoriesAttachment).
 * Tools only need to call this for the side effect of updating loadedPaths.
 *
 *
 * 日本語
 * 指定されたファイル/ディレクトリパスについて、JIT（Just-In-Time）にサブディレクトリの
 * コンテキストを発見して読み込む。「意図の強い（high-intent）」ツール（Read、Write、Edit）が、
 * エージェントがサブディレクトリにアクセスしたときに、そこにある GEMINI.md コンテキスト
 * ファイルを動的に読み込むために使う。
 * 【注意: 実装との差異】実際のファイル名は設定次第（既定は AGENTS.md。memoryTool.ts 参照）で、
 * GEMINI.md という記述は上流（Gemini CLI）由来の古い表現と思われる。また現状
 * discoverJitContext を呼んでいるのは read-file.ts のみ。
 *
 * 見つかった内容は MemoryContextManager に保存され、アタッチメントパイプライン
 * （RelevantMemoriesAttachment）経由でモデルに届けられる。ツール側は loadedPaths を
 * 更新するという副作用のためだけにこれを呼べばよい（戻り値は無い）。
 *
 * 【補足】処理の流れ:
 * 1. 中断シグナル（AbortSignal）が既に中断済みなら即座に例外を投げる。
 * 2. メモリコンテキストの探索と、動的スキルの探索を Promise.allSettled で並行実行する。
 *    allSettled は片方が失敗してももう片方の結果を待つ（Promise.all と違い reject しない）。
 *    スキル探索は「信頼済みフォルダ」かつ「project ソースのエージェント設定が許可」の場合のみ。
 * 3. 新しいスキルが見つかったら、そのパス向けの条件付きスキルを有効化し、
 *    スラッシュコマンド一覧などの利用側へ変更を通知する。
 *
 * @param config - The runtime configuration. （実行時の設定）
 * @param accessedPath - The absolute path being accessed by the tool. （ツールがアクセスしている絶対パス）
 */
export async function discoverJitContext(
  config: Config,
  accessedPath: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const memoryContextManager = config.getMemoryContextManager();
  const skillDiscoveryAllowed =
    config.isTrustedFolder() && config.isAgentSourceAllowed('project');

  // Run memory context and skill discovery concurrently — both are supplementary.
  // メモリコンテキストとスキルの探索を並行実行する。どちらも補助的なもの（失敗しても本処理は続行）。
  // 【補足】分割代入 `[, skillDiscoveryResult]` で 1 つ目（メモリ側の結果）を捨て、2 つ目だけ受け取る。
  // resolveWorktreeResourcePath() は git worktree 内で作業している場合にパスを対応付けるためのもの。
  const [, skillDiscoveryResult] = await Promise.allSettled([
    memoryContextManager
      ? memoryContextManager.discoverContext(
          accessedPath,
          [...config.getWorkspaceContext().getDirectories()],
          signal,
        )
      : Promise.resolve(),
    skillDiscoveryAllowed
      ? discoverAndRegisterDynamicSkills({
          accessedPaths: [
            resolveWorktreeResourcePath(
              accessedPath,
              config.getWorktreeSettings(),
            ),
          ],
          cwd: resolveWorktreeResourcePath(
            config.getTargetDir(),
            config.getWorktreeSettings(),
          ),
          loadFromAgentsDirectory: config.shouldLoadSkillsFromAgentsDirectory(),
          skillManager: config.getSkillManager(),
          signal,
        })
      : Promise.resolve(),
  ]);

  signal?.throwIfAborted();
  if (
    skillDiscoveryResult.status === 'fulfilled' &&
    skillDiscoveryResult.value
  ) {
    // Newly discovered conditional skills were not present during the
    // pre-operation activation pass. Activate them now for the tool result's
    // continuation, then refresh consumers such as the slash-command catalog.
    // 新たに見つかった条件付きスキルは、操作前の有効化処理の時点では存在しなかった。
    // ツール結果の続き（continuation）で使えるようここで有効化し、その後スラッシュコマンド
    // 一覧などの利用側を更新する。
    activateConditionalSkillsForPath(config, accessedPath);
    config.notifySkillsChanged();
  }
}

/**
 * Activates conditional skills whose `paths` patterns match the accessed
 * file path. This is a lightweight, synchronous-friendly check that should
 * be called **before** a file operation so that newly activated skills are
 * visible to the model in the current turn.
 *
 *
 * 日本語
 * アクセスされたファイルパスに `paths` パターンが一致する条件付きスキルを有効化する。
 * 軽量で同期的に呼べるチェックであり、新しく有効化したスキルを現在のターンでモデルに
 * 見せるため、ファイル操作の**前**に呼ぶべきである。
 * 【補足】条件付きスキル（conditional skill）とは、特定のパス（例: src 配下の .sql ファイル）を
 * 触ったときだけ有効になるスキル。作業ディレクトリ（targetDir）配下のパスのみ対象で、
 * 相対パスに変換してから SkillManager.activateConditionalSkillsForPaths() に渡す。
 *
 * @param config - The runtime configuration. （実行時の設定）
 * @param accessedPath - The absolute path being accessed by the tool. （ツールがアクセスしている絶対パス）
 */
export function activateConditionalSkillsForPath(
  config: Config,
  accessedPath: string,
): void {
  const skillManager = config.getSkillManager();
  const cwd = config.getTargetDir();

  if (isSubpath(cwd, accessedPath)) {
    const relativePath = path.relative(cwd, accessedPath);
    const newlyActivated = skillManager.activateConditionalSkillsForPaths([
      relativePath,
    ]);
    if (newlyActivated.length > 0) {
      runLogger.debug(
        `Activated conditional skills: ${newlyActivated.join(', ')}`,
      );
    }
  }
}
