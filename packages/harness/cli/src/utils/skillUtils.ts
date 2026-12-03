/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingScope } from '../config/settings.js';
import type { SkillActionResult } from './skillSettings.js';
import {
  Storage,
  loadSkillsFromDir,
  Downloader,
  copyContainedTree,
  assertContainedSymlinks,
  assertInside,
  extractArchiveSafely,
  type SkillDefinition,
  type SkillSource,
} from '@qwen-code/core';
import { cloneFromGit } from './gitClone.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';

// 【補足】このファイルの役割: スキル（SKILL.md で定義されるエージェント拡張）のインストール・リンク・アンインストールと、
// 有効化/無効化結果のメッセージ生成を行う共通ロジック。
// 主な呼び出し元: commands/skills/install.ts・link.ts・uninstall.ts・enable.ts・disable.ts（`qwen skills ...` サブコマンド）、
// ui/commands/skillsCommand.tsx（TUI の /skills コマンド）。
// 外部から取得したファイルを扱うため、パストラバーサルや危険なシンボリックリンクを防ぐ検査が多く入っている。

/** Canonical display labels for each skill source, shared across CLI and UI. */
// CLI と UI が共有する、スキルの取得元ごとの標準表示名。
export const SKILL_SOURCE_LABELS: Record<SkillSource, string> = {
  'built-in': 'Built-in',
  user: 'User',
  project: 'Project',
  plugin: 'Plugin',
};

/**
 * Shared logic for building the core skill action message while allowing the
 * caller to control how each scope and its path are rendered (e.g., bolding or
 * dimming).
 *
 * This function ONLY returns the description of what happened. It is up to the
 * caller to append any interface-specific guidance (like "Use /skills reload"
 * or "Restart required").
 */
// スキルへの操作で何が起きたかを説明するメッセージを組み立てる共通処理。
// 適用範囲やそのパスを太字や薄い色で表示するかなどは呼び出し側が指定する。
// ここでは結果の説明だけを返し、/skills reload の利用や再起動の案内など、各画面固有の指示は呼び出し側で追加する。
export function renderSkillActionFeedback(
  result: SkillActionResult,
  formatScope: (label: string, path: string) => string,
): string {
  const { skillName, action, status, error } = result;

  if (status === 'error') {
    return (
      error ||
      `An error occurred while attempting to ${action} skill "${skillName}".`
    );
  }

  if (status === 'no-op') {
    return `Skill "${skillName}" is already ${action === 'enable' ? 'enabled' : 'disabled'}.`;
  }

  const isEnable = action === 'enable';
  const actionVerb = isEnable ? 'enabled' : 'disabled';
  const preposition = isEnable
    ? 'by removing it from the disabled list in'
    : 'by adding it to the disabled list in';

  const formatScopeItem = (s: { scope: SettingScope; path: string }) => {
    const label = s.scope.toLowerCase();
    return formatScope(label, s.path);
  };

  const totalAffectedScopes = [
    ...result.modifiedScopes,
    ...result.alreadyInStateScopes,
  ];

  if (totalAffectedScopes.length === 2) {
    const s1 = formatScopeItem(totalAffectedScopes[0]);
    const s2 = formatScopeItem(totalAffectedScopes[1]);

    if (isEnable) {
      return `Skill "${skillName}" ${actionVerb} ${preposition} ${s1} and ${s2} settings.`;
    } else {
      return `Skill "${skillName}" is now disabled in both ${s1} and ${s2} settings.`;
    }
  }

  const s = formatScopeItem(totalAffectedScopes[0]);
  return `Skill "${skillName}" ${actionVerb} ${preposition} ${s} settings.`;
}

/** Hard cap for remote skill zip downloads (100 MB). */
// リモートのスキル ZIP のダウンロード上限（100 MB）。
const MAX_REMOTE_SKILL_ZIP_BYTES = 100 * 1024 * 1024;

// 【補足】インストール元の種類（文字列リテラルのユニオン型。Java の enum に近い使い方）。
type SourceKind = 'remote-zip' | 'git' | 'local-archive' | 'local-dir';

/**
 * Classifies an install source. Remote zips are detected by parsing the URL
 * and inspecting the pathname (so query strings like `?sig=...` don't defeat
 * the `.zip` check), and must be matched before git URLs — otherwise a
 * `https://host/skill.zip` would be misrouted to `git clone`.
 */
// インストール元を分類する。
// リモートの ZIP は URL のパスで判定し、`?sig=...` などのクエリがあっても `.zip` を認識する。
// Git の URL より先に判定しないと、`https://host/skill.zip` を `git clone` に渡してしまう。
function classifySource(source: string): SourceKind {
  const isHttpUrl =
    source.startsWith('http://') || source.startsWith('https://');

  if (isHttpUrl) {
    let pathname = '';
    try {
      pathname = new URL(source).pathname.toLowerCase();
    } catch {
      pathname = '';
    }
    if (pathname.endsWith('.zip')) {
      return 'remote-zip';
    }
  }

  if (isHttpUrl || source.startsWith('git@')) {
    return 'git';
  }

  const lower = source.toLowerCase();
  if (lower.endsWith('.skill') || lower.endsWith('.zip')) {
    return 'local-archive';
  }

  return 'local-dir';
}

/**
 * Central logic for installing a skill from a remote URL or local path.
 */
// リモート URL またはローカルパスからスキルをインストールする共通処理。
export async function installSkill(
  source: string,
  scope: 'user' | 'workspace',
  subpath: string | undefined,
  onLog: (msg: string) => void,
  requestConsent: (
    skills: SkillDefinition[],
    targetDir: string,
  ) => Promise<boolean> = () => Promise.resolve(true),
): Promise<Array<{ name: string; location: string }>> {
  // 【補足】全体の流れ:
  //   1. 取得元の種類に応じて一時ディレクトリへダウンロード/クローン/展開する（ローカルディレクトリはそのまま使う）
  //   2. subpath を解決し、一時ディレクトリの外を指していないか検査する
  //   3. スキルを探索し、各スキルがルート内に収まり危険な symlink がないか検査する
  //   4. requestConsent でユーザーの同意を得る
  //   5. スキルごとに一時名へコピー → 既存を退避 → rename で入れ替え（原子的な置き換え）
  //   6. finally で一時ディレクトリを必ず削除する
  // scope が 'workspace' ならプロジェクトのスキルディレクトリ、'user' ならユーザー共通のディレクトリへ入れる。
  let sourcePath = source;
  let tempDirToClean: string | undefined = undefined;

  const kind = classifySource(source);

  try {
    if (kind === 'remote-zip') {
      // 【補足】改ざん防止のため、ZIP の直接ダウンロードは HTTPS のみ許可する。
      if (source.startsWith('http://')) {
        throw new Error('Remote skill install requires an HTTPS URL.');
      }

      tempDirToClean = await fs.mkdtemp(
        path.join(os.tmpdir(), 'gemini-skill-'),
      );
      const zipPath = path.join(tempDirToClean, 'download.zip');
      const extractDir = path.join(tempDirToClean, 'extracted');

      onLog(`Downloading skill from ${source}...`);
      await new Downloader({ maxSize: MAX_REMOTE_SKILL_ZIP_BYTES }).download(
        source,
        zipPath,
      );

      onLog(`Extracting skill from ${source}...`);
      // 【補足】symlinkPolicy 'allow-contained': 展開先の内側を指すシンボリックリンクだけを許可する（外部ファイル参照を防ぐ）。
      await extractArchiveSafely(zipPath, extractDir, {
        symlinkPolicy: 'allow-contained',
      });
      sourcePath = extractDir;
    } else if (kind === 'git') {
      tempDirToClean = await fs.mkdtemp(
        path.join(os.tmpdir(), 'gemini-skill-'),
      );
      sourcePath = tempDirToClean;

      onLog(`Cloning skill from ${source}...`);
      // Clone into the temporary directory before discovering skills.
      // スキルを探索する前に一時ディレクトリへクローンする。
      await cloneFromGit(
        {
          source,
          type: 'git',
        },
        tempDirToClean,
      );
    } else if (kind === 'local-archive') {
      tempDirToClean = await fs.mkdtemp(
        path.join(os.tmpdir(), 'gemini-skill-'),
      );
      sourcePath = tempDirToClean;

      onLog(`Extracting skill from ${source}...`);
      await extractArchiveSafely(path.resolve(source), tempDirToClean, {
        symlinkPolicy: 'allow-contained',
      });
    }

    // If a subpath is provided, resolve it against the cloned/extracted root.
    // サブパスがあれば、クローンまたは展開したルートを基準に解決する。
    if (subpath) {
      sourcePath = path.join(sourcePath, subpath);
    }

    sourcePath = path.resolve(sourcePath);

    // Prevent directory traversal out of the temp root (e.g. via subpath).
    // サブパスなどを通じて一時ディレクトリの外側を参照するのを防ぐ。
    // 【補足】文字列上のパスと、symlink を解決した実パス（realpath）の両方で検査し、リンク経由の脱出も防ぐ。
    if (tempDirToClean) {
      assertInside(tempDirToClean, sourcePath);
      assertInside(
        await fs.realpath(tempDirToClean),
        await fs.realpath(sourcePath),
      );
    }

    onLog(`Searching for skills in ${sourcePath}...`);
    // A cloned / extracted root may itself be the skill package, so this
    // caller opts into direct-skill semantics.
    // クローンまたは展開したルート自体がスキルパッケージの場合もあるため、この呼び出し元では単独スキルとしての扱いを許す。
    const skills = await loadSkillsFromDir(sourcePath, {
      allowDirectSkill: true,
    });

    if (skills.length === 0) {
      throw new Error(
        `No valid skills found in ${source}${subpath ? ` at path "${subpath}"` : ''}. Ensure a SKILL.md file exists with valid frontmatter.`,
      );
    }

    const canonicalSourceRoot = await fs.realpath(sourcePath);
    for (const skill of skills) {
      const skillDir = path.dirname(skill.location);
      // Installation is a copy boundary: unlike linkSkill, installed Skills
      // may not retain dependencies outside the selected Skill root.
      // インストールではコピー時に境界を設ける。
      // linkSkill と異なり、インストール後のスキルには選択したスキルルート外への依存を残さない。
      assertInside(canonicalSourceRoot, await fs.realpath(skillDir));
      await assertContainedSymlinks(skillDir);
    }

    // 【補足】インストール先: 'workspace' は現在のプロジェクト配下、'user' はホームディレクトリ配下のスキルディレクトリ。
    const workspaceDir = process.cwd();
    const storage = new Storage(workspaceDir);
    const targetDir =
      scope === 'workspace'
        ? storage.getProjectSkillsDir()
        : Storage.getUserSkillsDir();

    if (!(await requestConsent(skills, targetDir))) {
      throw new Error('Skill installation cancelled by user.');
    }

    await fs.mkdir(targetDir, { recursive: true });

    const installedSkills: Array<{ name: string; location: string }> = [];

    for (const skill of skills) {
      const skillName = skill.name;
      const skillDir = path.dirname(skill.location);
      const destPath = path.join(targetDir, skillName);

      // Stage into a unique temp sibling first, then swap. A failed copy
      // therefore never destroys the previously installed skill, and a
      // per-process staging name keeps concurrent installs from colliding.
      // 同じ親ディレクトリ内の一意な一時パスに準備してから入れ替える。
      // コピー失敗で以前のスキルを失わず、プロセス別の一時名によって並行インストールの競合を避ける。
      const stagingPath = path.join(
        targetDir,
        `.${skillName}.installing.${process.pid}.${randomUUID()}`,
      );
      let backupPath: string | undefined;
      try {
        // 【補足】ルート外を指す symlink はコピー時にスキップされる。1 つでもあれば安全でないとしてインストールを拒否する。
        const copyResult = await copyContainedTree(skillDir, stagingPath);
        if (copyResult.skippedSymlinks > 0) {
          throw new Error(
            `Refusing to install Skill "${skillName}": source contains ${copyResult.skippedSymlinks} unsafe symlink(s).`,
          );
        }

        const exists = await fs.stat(destPath).catch(() => null);
        if (exists) {
          onLog(`Skill "${skillName}" already exists. Overwriting...`);
          // Move the old install aside instead of deleting it, so a failed
          // swap can be rolled back without data loss.
          // 入れ替えに失敗してもデータを失わず戻せるよう、以前のインストール先は削除せず退避する。
          backupPath = `${stagingPath}.backup`;
          await fs.rename(destPath, backupPath);
        }

        try {
          await fs.rename(stagingPath, destPath);
        } catch (err) {
          if (backupPath) {
            try {
              await fs.rename(backupPath, destPath);
              // Rollback succeeded: backup is back in place as destPath.
              // 復元に成功し、バックアップは destPath に戻っている。
              backupPath = undefined;
            } catch {
              // Rollback failed: keep backupPath so finally cleans it up.
              // 復元に失敗した場合は backupPath を残し、finally の後片付けに任せる。
            }
          }
          throw err;
        }
      } finally {
        // 【補足】成功時は stagingPath は rename 済みで存在しないため、force: true により rm は何もしない。
        await fs.rm(stagingPath, { recursive: true, force: true });
        if (backupPath) {
          await fs.rm(backupPath, { recursive: true, force: true });
        }
      }

      installedSkills.push({ name: skillName, location: destPath });
    }

    return installedSkills;
  } finally {
    if (tempDirToClean) {
      await fs.rm(tempDirToClean, { recursive: true, force: true });
    }
  }
}

/**
 * Central logic for linking a skill from a local path via symlink.
 */
// ローカルパスのスキルをシンボリックリンクで接続する共通処理。
export async function linkSkill(
  source: string,
  scope: 'user' | 'workspace',
  onLog: (msg: string) => void,
  requestConsent: (
    skills: SkillDefinition[],
    targetDir: string,
  ) => Promise<boolean> = () => Promise.resolve(true),
): Promise<Array<{ name: string; location: string }>> {
  // 【補足】installSkill() と異なりコピーせず、インストール先にシンボリックリンクを作る（開発中のスキルを即時反映させる用途）。
  // そのためリンク元の外側への依存も許容され、ルート内検査は行わない。
  const sourcePath = path.resolve(source);

  onLog(`Searching for skills in ${sourcePath}...`);
  // The linked path may itself be the skill package, so this caller opts into
  // direct-skill semantics.
  // リンクするパス自体がスキルパッケージの場合もあるため、この呼び出し元では単独スキルとしての扱いを許す。
  const skills = await loadSkillsFromDir(sourcePath, {
    allowDirectSkill: true,
  });

  if (skills.length === 0) {
    throw new Error(
      `No valid skills found in "${sourcePath}". Ensure a SKILL.md file exists with valid frontmatter.`,
    );
  }

  // Check for internal name collisions
  // 内部で名前が競合していないか調べる。
  const seenNames = new Map<string, string>();
  for (const skill of skills) {
    if (seenNames.has(skill.name)) {
      throw new Error(
        `Duplicate skill name "${skill.name}" found at multiple locations:\n  - ${seenNames.get(skill.name)}\n  - ${skill.location}`,
      );
    }
    seenNames.set(skill.name, skill.location);
  }

  const workspaceDir = process.cwd();
  const storage = new Storage(workspaceDir);
  const targetDir =
    scope === 'workspace'
      ? storage.getProjectSkillsDir()
      : Storage.getUserSkillsDir();

  if (!(await requestConsent(skills, targetDir))) {
    throw new Error('Skill linking cancelled by user.');
  }

  await fs.mkdir(targetDir, { recursive: true });

  const linkedSkills: Array<{ name: string; location: string }> = [];

  for (const skill of skills) {
    const skillName = skill.name;
    const skillSourceDir = path.dirname(skill.location);
    const destPath = path.join(targetDir, skillName);

    const exists = await fs.lstat(destPath).catch(() => null);
    if (exists) {
      onLog(
        `Skill "${skillName}" already exists at destination. Overwriting...`,
      );
      await fs.rm(destPath, { recursive: true, force: true });
    }

    // Use 'junction' on Windows to avoid EPERM errors — junctions don't
    // require elevated privileges or Developer Mode (fixes #24816)
    // Windows では権限昇格や開発者モードがなくても作成できる 'junction' を使い、EPERM を避ける（#24816 を修正）。
    await fs.symlink(
      skillSourceDir,
      destPath,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    linkedSkills.push({ name: skillName, location: destPath });
  }

  return linkedSkills;
}

/**
 * SKILL.md means a dedicated subdirectory — delete the whole directory.
 * Bare .md files share a parent with siblings — only delete the file itself.
 */
// SKILL.md なら専用のサブディレクトリなので、ディレクトリ全体を削除する。
// 単体の .md ファイルはほかの項目と同じ親に置かれているため、そのファイルだけを削除する。
export async function safeDeleteSkill(skillLocation: string): Promise<string> {
  if (/^skill\.md$/i.test(path.basename(skillLocation))) {
    const skillDir = path.dirname(skillLocation);
    await fs.rm(skillDir, { recursive: true, force: true });
    return skillDir;
  }
  await fs.rm(skillLocation, { force: true });
  return skillLocation;
}

/**
 * Central logic for uninstalling a skill by name.
 */
// スキルを名前でアンインストールする共通処理。
export async function uninstallSkill(
  name: string,
  scope: 'user' | 'workspace',
): Promise<{ location: string } | null> {
  const workspaceDir = process.cwd();
  const storage = new Storage(workspaceDir);
  const targetDir =
    scope === 'workspace'
      ? storage.getProjectSkillsDir()
      : Storage.getUserSkillsDir();

  // Load all skills in the target directory to find the one with the matching
  // name. Container semantics are deliberate: targetDir is the skills *root*,
  // so a stray SKILL.md there must not be matched — deleting it would take the
  // whole root with it (see safeDeleteSkill).
  // 対象ディレクトリ内のスキルをすべて読み込み、名前が一致するものを探す。
  // targetDir は各スキルを格納するルートとして扱う。
  // 直下に紛れた SKILL.md を一致対象にすると、削除でルート全体を失うため（safeDeleteSkill を参照）。
  const discoveredSkills = await loadSkillsFromDir(targetDir);
  const skillToUninstall = discoveredSkills.find((s) => s.name === name);

  if (!skillToUninstall) {
    // Fallback: Check if a directory with the given name exists.
    // This maintains backward compatibility for cases where the metadata might be missing or corrupted
    // but the directory name matches the user's request.
    // 代替手段として、指定名のディレクトリが存在するかを調べる。
    // メタデータがないか壊れていても、ディレクトリ名がユーザーの指定と一致する従来のケースに対応する。
    const skillPath = path.resolve(targetDir, name);

    // Security check: ensure the resolved path is within the target directory to prevent path traversal
    // 解決したパスが対象ディレクトリ内に収まることを確認し、その外側へのパス参照を防ぐ。
    if (!skillPath.startsWith(path.resolve(targetDir))) {
      return null;
    }

    const exists = await fs.lstat(skillPath).catch(() => null);

    if (!exists) {
      return null;
    }

    await fs.rm(skillPath, { recursive: true, force: true });
    return { location: skillPath };
  }

  const deletedPath = await safeDeleteSkill(skillToUninstall.location);
  return { location: deletedPath };
}
