/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import * as fs from 'node:fs/promises';

// 【補足】このファイルの役割: プロジェクトレベルのスキル関連ディレクトリ（.qwen/skills、
// .qwen/archived-skills、.qwen/pending-skills）のパス定義と、スキルへの書き込みを
// `.qwen/skills` 配下に限定するための安全チェック（パストラバーサル／シンボリックリンク対策）を提供する。
// 主な利用元: packages/core/src/memory/pending-skills.ts、memory/skillReviewAgentPlanner.ts
// （自動スキル生成・レビュー機能）、skills/index.ts 経由の再エクスポート。
export const PROJECT_SKILLS_RELATIVE_DIR = path.join('.qwen', 'skills');
export const ARCHIVED_SKILLS_RELATIVE_DIR = path.join(
  '.qwen',
  'archived-skills',
);
export const SKILL_FILE_NAME = 'SKILL.md';

export function getProjectSkillsRoot(projectRoot: string): string {
  return path.join(projectRoot, PROJECT_SKILLS_RELATIVE_DIR);
}

export function getArchivedSkillsRoot(projectRoot: string): string {
  return path.join(projectRoot, ARCHIVED_SKILLS_RELATIVE_DIR);
}

export const PENDING_SKILLS_RELATIVE_DIR = path.join('.qwen', 'pending-skills');

/**
 * Staging root for auto-skills awaiting user confirmation. Deliberately a
 * SIBLING of `.qwen/skills/` so `loadSkillsFromDir` never discovers
 * unconfirmed skills (it scans the skills root only).
 *
 * 日本語
 * ユーザーの確認待ちの自動生成スキル（auto-skills）を置くステージング用ルート。
 * `loadSkillsFromDir` が未確認のスキルを決して発見しないよう、意図的に `.qwen/skills/` の
 * 「兄弟」ディレクトリにしている（loadSkillsFromDir はスキルのルートしか走査しないため）。
 */
export function getPendingSkillsRoot(projectRoot: string): string {
  return path.join(projectRoot, PENDING_SKILLS_RELATIVE_DIR);
}

// 【補足】filePath（相対ならプロジェクトルート基準）が `.qwen/skills` 自体またはその配下かどうかを
// 字句的（lexical）に判定する。`+ path.sep` を付けて比較するのは、`.qwen/skills-evil` のような
// 前方一致だけの別ディレクトリを誤って許可しないため。
export function isProjectSkillPath(
  filePath: string,
  projectRoot: string,
): boolean {
  const skillsRoot = path.resolve(getProjectSkillsRoot(projectRoot));
  const resolved = path.resolve(projectRoot, filePath);
  return resolved === skillsRoot || resolved.startsWith(skillsRoot + path.sep);
}

// 【補足】isProjectSkillPath() が false なら例外を投げるガード関数。シンボリックリンクは考慮しないので、
// 実際のファイル操作の前には下の assertRealProjectSkillPath() を使う。
export function assertProjectSkillPath(
  targetPath: string,
  projectRoot: string,
): void {
  if (!isProjectSkillPath(targetPath, projectRoot)) {
    throw new Error(
      `Skills writes are restricted to ${getProjectSkillsRoot(projectRoot)}. ` +
        'Use the Skills UI to manage user or bundled skills.',
    );
  }
}

/**
 * Async variant that also rejects symlink traversal.
 *
 * `path.resolve()` is a purely lexical operation and does not dereference
 * symlinks. If any component of `targetPath` (or its parent chain) is a
 * symlink pointing outside the skills directory, the lexical check passes
 * but `fs.writeFile/readFile/rm` will follow the link and mutate the real
 * target. This function resolves the nearest existing ancestor to its real
 * filesystem path and verifies it still sits under the real skills root.
 *
 * 日本語
 * シンボリックリンクを辿った脱出（symlink traversal）も拒否する非同期版。
 *
 * `path.resolve()` は純粋に字句的な操作で、シンボリックリンクを辿らない。`targetPath`
 * （またはその親の連なり）のどこかがスキルディレクトリ外を指すシンボリックリンクだと、字句チェックは
 * 通ってしまうが `fs.writeFile/readFile/rm` はリンクを辿って本当のリンク先を変更してしまう。
 * この関数は「存在する最も近い祖先」を実際のファイルシステム上のパス（realpath）に解決し、
 * それが本物のスキルルート配下にあることを確認する。
 *
 * 【補足】具体例: `.qwen/skills/foo` が `/etc` へのリンクで、targetPath が `.qwen/skills/foo/new.md`
 * （未作成）なら、new.md は ENOENT → 親 foo の realpath が `/etc` となりルート外なのでブロックされる。
 */
export async function assertRealProjectSkillPath(
  targetPath: string,
  projectRoot: string,
): Promise<void> {
  // First do the cheap lexical check.
  // まず安価な字句チェックを行う。
  assertProjectSkillPath(targetPath, projectRoot);

  const skillsRoot = getProjectSkillsRoot(projectRoot);

  // Resolve the real path of the skills root (it may itself be a symlink).
  // スキルルート自体の実パスを解決する（ルート自体がシンボリックリンクの場合もある）。
  let realSkillsRoot: string;
  try {
    realSkillsRoot = await fs.realpath(skillsRoot);
  } catch {
    // Skills root does not exist yet — nothing to traverse.
    // スキルルートがまだ存在しない — 辿るべきものが無い。
    return;
  }

  // Walk up from targetPath to find the nearest existing ancestor, then
  // resolve it to its real path and verify containment.
  // targetPath から上に辿って存在する最も近い祖先を見つけ、その実パスを解決して
  // 包含関係（ルート配下にあるか）を確認する。
  let check = targetPath;
  for (;;) {
    try {
      const real = await fs.realpath(check);
      // Found an existing node — verify it is inside the real skills root.
      // 存在するノードが見つかった — 本物のスキルルート配下にあるかを確認する。
      if (
        real !== realSkillsRoot &&
        !real.startsWith(realSkillsRoot + path.sep)
      ) {
        throw new Error(
          `Skills write blocked: symlink traversal detected — resolved path "${real}" ` +
            `is outside the project skills directory "${realSkillsRoot}".`,
        );
      }
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        // Before treating a missing path as safe, check whether the path
        // itself exists as a dangling symlink (lstat succeeds but realpath
        // fails with ENOENT because the link target is missing). A dangling
        // symlink could be used to pre-aim a write at an arbitrary location.
        //
        // 日本語
        // 存在しないパスを安全とみなす前に、そのパス自体が「宙ぶらりんの（dangling）シンボリックリンク」
        // として存在していないかを確認する（リンク先が無いため lstat は成功するが realpath は ENOENT で失敗する）。
        // dangling なシンボリックリンクは、書き込み先を任意の場所にあらかじめ向けておくのに悪用されうる。
        try {
          const lstatResult = await fs.lstat(check);
          if (lstatResult.isSymbolicLink()) {
            throw new Error(
              `Skills write blocked: dangling symlink detected at "${check}".`,
            );
          }
        } catch (lstatErr) {
          // lstat itself threw — re-throw only if it's not ENOENT (path truly
          // doesn't exist at all, which is safe to walk up from).
          // lstat 自体が例外を投げた — ENOENT（パスがまったく存在しない＝上に辿っても安全）以外なら投げ直す。
          // 【補足】上の try で投げた「dangling symlink detected」エラーもここに来るが、
          // code を持たないので ENOENT ではなく、そのまま再スローされる。
          if ((lstatErr as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw lstatErr;
          }
        }
        const parent = path.dirname(check);
        if (parent === check) {
          // Reached filesystem root without finding an existing node.
          // 存在するノードが見つからないままファイルシステムのルートに達した。
          return;
        }
        check = parent;
        continue;
      }
      throw err;
    }
  }
}

// 【補足】スキル名をディレクトリ名として安全な形（小文字英数字とハイフンのみ）に正規化する。
// 例: ' My Skill_v2 ' → 'my-skill-v2'
export function sanitizeSkillName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
}
