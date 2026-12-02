/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: スキルレビュー用エージェント（skill-review agent）が自動生成した
// 「新規スキル」を、ユーザーが承認するまで読み込まれないよう保留（pending / staging）領域へ退避し、
// 承認（accept）なら正式なスキルルートへ戻し、却下（reject）なら削除する。
// - stageSkillDirs: packages/core/src/memory/manager.ts のスキルレビュー完了処理から呼ばれる。
// - acceptPendingSkill / rejectPendingSkill: manager.ts の acceptPendingSkillFromTask() /
//   rejectPendingSkillFromTask() 経由で、CLI の確認ダイアログ
//   （packages/cli/src/ui/components/DialogManager.tsx → AppContainer.tsx）から呼ばれる。
// 移動はディレクトリ単位の fs.rename（同一ファイルシステム内なら原子的な移動）で行う。
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import {
  getProjectSkillsRoot,
  getPendingSkillsRoot,
  isProjectSkillPath,
  SKILL_FILE_NAME,
} from '../skills/skill-paths.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('AUTO_SKILL_PENDING');

// 【補足】承認待ちスキル 1 件の情報。manager.ts がタスクのメタデータ（pendingSkills）として保持し、
// CLI ダイアログの表示（name / description）と、承認・却下時の移動元/移動先の特定に使う。
export interface PendingSkill {
  /** Skill directory name, e.g. `auto-skill-foo`. （スキルのディレクトリ名。例: `auto-skill-foo`） */
  name: string;
  /** One-line description parsed from frontmatter (may be empty). （frontmatter から取り出した 1 行の説明。空の場合あり） */
  description: string;
  /** Absolute path of the SKILL.md while staged under pending root. （保留ルート配下に退避中の SKILL.md の絶対パス） */
  stagedManifestPath: string;
  /** Absolute path the SKILL.md will occupy once accepted (skills root). （承認後に SKILL.md が置かれる絶対パス（スキルルート配下）） */
  finalManifestPath: string;
}

// 【補足】SKILL.md 冒頭の YAML frontmatter（`---` で囲まれたブロック）から description の値を
// 正規表現で簡易的に取り出す（YAML パーサーは使わない）。見つからなければ ''。
// 例: "---\nname: foo\ndescription: \"Do X\"\n---\n..." → 'Do X'
function parseDescription(content: string): string {
  const fm = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(content);
  if (!fm) return '';
  // `[ \t]*` (not `\s*`) so an empty `description:` value doesn't let the
  // capture spill onto the next YAML line; `.*?` keeps it on the same line.
  // （`\s*` ではなく `[ \t]*` を使うのは、`description:` の値が空のときに、キャプチャが改行を越えて
  // 次の YAML 行にはみ出さないようにするため。`.*?` で同じ行の中に収める。）
  const m = /^description:[ \t]*(.*?)[ \t]*$/m.exec(fm[1]);
  let value = m ? m[1].trim() : '';
  // Strip a single matching pair of surrounding quotes (YAML quoted scalar) so
  // the dialog doesn't render literal `"`/`'` characters.
  // （前後が対応する引用符 1 組（YAML の引用符付きスカラー）なら取り除き、ダイアログに
  // `"` や `'` がそのまま表示されないようにする。）
  if (
    value.length >= 2 &&
    (value[0] === '"' || value[0] === "'") &&
    value[value.length - 1] === value[0]
  ) {
    value = value.slice(1, -1);
  }
  return value;
}

/**
 * Move NEWLY CREATED auto-skill directories from the skills root into the
 * pending (staging) root so they are not loaded until the user confirms.
 *
 * `touchedFiles` (from the skill-review agent) mixes freshly-created skills
 * with in-place edits of pre-existing ones. Only directories NOT in
 * `preExistingDirNames` are staged — editing an already-confirmed skill takes
 * effect in place and never enters the confirmation flow, so a later Discard
 * can never delete a skill the user already accepted. A file is staged only
 * when it (a) lives under the skills root, (b) is a `<dir>/SKILL.md`, (c) is a
 * direct child of the skills root, (d) is not pre-existing, and (e) still
 * exists on disk.
 *
 * 日本語
 * 「新規作成された」自動スキルのディレクトリを、スキルルートから保留（ステージング）ルートへ
 * 移動し、ユーザーが確認するまで読み込まれないようにする。
 *
 * `touchedFiles`（スキルレビューエージェントが触ったファイル一覧）には、新規作成のスキルと
 * 既存スキルのその場編集が混在する。`preExistingDirNames` に含まれないディレクトリだけを退避する。
 * 確認済みスキルの編集はその場で反映され確認フローには入らないので、後で「破棄（Discard）」
 * しても、ユーザーが既に承認したスキルが削除されることはない。ファイルが退避されるのは、
 * (a) スキルルート配下にあり、(b) `<dir>/SKILL.md` であり、(c) スキルルートの直下の子であり、
 * (d) 既存ではなく、(e) まだディスク上に存在する — の全条件を満たす場合のみ。
 *
 * 【補足】taskId は退避先を `<pendingRoot>/<taskId>/<dirName>` と名前空間で分けるために使う。
 * 戻り値は実際に退避できたスキルの一覧（PendingSkill[]）。
 */
export async function stageSkillDirs(
  touchedFiles: string[],
  projectRoot: string,
  preExistingDirNames: ReadonlySet<string> = new Set(),
  taskId = '',
): Promise<PendingSkill[]> {
  const skillsRoot = getProjectSkillsRoot(projectRoot);
  const pendingRoot = getPendingSkillsRoot(projectRoot);
  const seen = new Set<string>();
  const result: PendingSkill[] = [];

  for (const file of touchedFiles) {
    if (!isProjectSkillPath(file, projectRoot)) continue;
    if (path.basename(file) !== SKILL_FILE_NAME) continue;
    const skillDir = path.dirname(path.resolve(projectRoot, file));
    if (path.dirname(skillDir) !== path.resolve(skillsRoot)) continue; // direct child only （直下の子のみ）
    const dirName = path.basename(skillDir);
    if (seen.has(dirName)) continue;
    seen.add(dirName);

    if (preExistingDirNames.has(dirName)) {
      // The agent edited a skill that existed before this review run — leave it
      // live in the skills root (already-confirmed skills don't need re-review).
      // （このレビュー実行の前から存在したスキルをエージェントが編集した場合 — スキルルートに
      // 有効なまま残す（確認済みスキルは再レビュー不要）。）
      debugLogger.debug(
        `Not staging "${dirName}": pre-existing skill edited in place.`,
      );
      continue;
    }

    const finalManifestPath = path.join(skillsRoot, dirName, SKILL_FILE_NAME);
    let content: string;
    try {
      content = await fs.readFile(finalManifestPath, 'utf-8');
    } catch (err) {
      // The touched path no longer exists on disk — nothing to stage.
      // （触られたパスがもうディスク上に無い — 退避するものが無い。）
      debugLogger.debug(
        `Not staging "${dirName}": ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    // Namespace the staged copy under the task id so a later review run that
    // creates a same-named skill can't clobber a still-deferred earlier batch.
    // （退避コピーをタスク ID の名前空間に置くことで、後のレビュー実行が同名スキルを作っても、
    // まだ判断保留中の以前のバッチを上書きしないようにする。）
    // 【補足】手順: 親ディレクトリ作成 → 同名の古い退避先を削除 → rename で移動。
    const stagedDir = path.join(pendingRoot, taskId, dirName);
    await fs.mkdir(path.dirname(stagedDir), { recursive: true });
    await fs.rm(stagedDir, { recursive: true, force: true });
    await fs.rename(skillDir, stagedDir);
    debugLogger.debug(`Staged "${dirName}" for confirmation.`);

    result.push({
      name: dirName,
      description: parseDescription(content),
      stagedManifestPath: path.join(stagedDir, SKILL_FILE_NAME),
      finalManifestPath,
    });
  }
  return result;
}

/**
 * Promote a staged skill back into the skills root. A missing staged dir is
 * treated as already-handled (no throw). A genuine fs failure throws so the
 * caller can surface it instead of silently losing the skill.
 *
 * 日本語
 * 退避中のスキルをスキルルートへ戻す（昇格させる）。退避ディレクトリが無い場合は処理済みとみなす
 * （例外を投げない）。本当のファイルシステム障害は例外として投げ、呼び出し元がスキルを黙って
 * 失うのではなく問題を表面化できるようにする。
 * 【補足】【注意: 実装との差異】退避ディレクトリが無く、かつスキルルートにも無い場合は
 * 実装上は例外を投げる（下の catch 内のコメント参照）。「no throw」は既にスキルルートへ
 * 移動済みのケースに限られる。
 */
export async function acceptPendingSkill(pending: PendingSkill): Promise<void> {
  const stagedDir = path.dirname(pending.stagedManifestPath);
  const finalDir = path.dirname(pending.finalManifestPath);
  try {
    await fs.access(stagedDir);
  } catch {
    // Staged dir is gone. If the skill already landed in the skills root this
    // is a harmless re-accept; otherwise the staged copy was lost — throw so
    // the caller keeps it in pendingSkills and logs, rather than silently
    // dropping it from metadata (which would make the skill vanish without a
    // trace).
    //
    // 日本語
    // 退避ディレクトリが無い。スキルが既にスキルルートにあるなら、これは無害な再承認。
    // そうでなければ退避コピーが失われたので例外を投げる。これにより呼び出し元はそのスキルを
    // pendingSkills に残してログを出す。メタデータから黙って消してしまうと、スキルが跡形もなく
    // 消えることになるため。
    try {
      await fs.access(finalDir);
      debugLogger.debug(
        `Accept no-op "${pending.name}": already in the skills library.`,
      );
      return;
    } catch {
      throw new Error(
        `Cannot accept "${pending.name}": staged directory is missing and it is not in the skills root.`,
      );
    }
  }
  await fs.mkdir(path.dirname(finalDir), { recursive: true });
  await fs.rm(finalDir, { recursive: true, force: true });
  await fs.rename(stagedDir, finalDir);
  debugLogger.debug(`Accepted "${pending.name}" into the skills library.`);
}

/** Delete a staged skill. Never touches the skills root. （退避中のスキルを削除する。スキルルートには一切触れない。） */
export async function rejectPendingSkill(pending: PendingSkill): Promise<void> {
  const stagedDir = path.dirname(pending.stagedManifestPath);
  await fs.rm(stagedDir, { recursive: true, force: true });
  debugLogger.debug(`Discarded staged skill "${pending.name}".`);
}
