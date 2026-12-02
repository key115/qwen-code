/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { deriveConfig, type Config } from '../config/config.js';
import type {
  PermissionManager,
  ToolRegistrationStatus,
} from '../permissions/permission-manager.js';
import type {
  PermissionCheckContext,
  PermissionDecision,
} from '../permissions/types.js';
import { runForkedAgent } from '../agents/forkedAgent.js';
import { terminateReasonMessage } from '../agents/runtime/terminate-reason.js';
import { buildFunctionResponseParts } from '../tools/agent/fork-subagent.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  assertRealProjectSkillPath,
  getArchivedSkillsRoot,
  getProjectSkillsRoot,
  isProjectSkillPath,
  SKILL_FILE_NAME,
} from '../skills/skill-paths.js';
import { SKILL_NAME_PATTERN } from '../skills/types.js';

// 【補足】このファイルの役割: 会話を振り返り、再利用できる手順を「スキル」（.qwen/skills/<name>/SKILL.md）
// として自動作成・更新するバックグラウンドのサブエージェント（skill review agent）の実行計画。
//   - createSkillScopedAgentConfig: 権限マネージャーを差し替え、読み取りはプロジェクト内、
//     書き込みは .qwen/skills 内の自動生成スキルだけに制限する
//   - SKILL_REVIEW_SYSTEM_PROMPT / buildTaskPrompt: エージェントへの指示
//   - runSkillReviewByAgent: runForkedAgent でエージェントを実行するエントリポイント
// 呼び出し元: packages/core/src/memory/manager.ts の MemoryManager.runSkillReview()
// （ツール呼び出し回数がしきい値を超えたセッションでスケジュールされる）。

// 【補足】エージェント名・既定の最大ターン数（8）・既定タイムアウト（120 秒）。
export const SKILL_REVIEW_AGENT_NAME = 'managed-skill-extractor' as const;
export const DEFAULT_AUTO_SKILL_MAX_TURNS = 8;
export const DEFAULT_AUTO_SKILL_TIMEOUT_MS = 120_000;

/**
 * Mandatory directory-name prefix for skills created by the review agent.
 * The project `.gitignore` re-ignores directories matching
 * `.qwen/skills/auto-skill-<glob>` so these transient, session-specific
 * skills stay out of version control while hand-authored project skills
 * remain tracked. This is a prompt-level convention only — skill discovery
 * (`SkillManager`) is prefix-agnostic, and the `source: auto-skill`
 * frontmatter marker remains the file-level signal for edit protection.
 *
 * 日本語
 * レビューエージェントが作るスキルのディレクトリ名に必須の接頭辞。プロジェクトの `.gitignore` は
 * `.qwen/skills/auto-skill-<glob>` に一致するディレクトリを再び無視対象にしており、一時的で
 * セッション固有のこれらのスキルをバージョン管理から外しつつ、人が書いたプロジェクトスキルは
 * 追跡されたままにする。これはプロンプト上の取り決めにすぎない。スキルの発見処理（`SkillManager`）は
 * 接頭辞を区別せず、編集保護のファイル単位のシグナルは引き続き frontmatter の `source: auto-skill`
 * マーカーである。
 */
export const AUTO_SKILL_DIR_PREFIX = 'auto-skill-' as const;

// 【補足】実行結果。touchedSkillFiles は変更されたスキルファイル、systemMessage はユーザー向けの通知文。
export interface SkillReviewExecutionResult {
  touchedSkillFiles: string[];
  systemMessage?: string;
}

// 【補足】`Pick<T, K>` は型 T からプロパティ K だけを抜き出したユーティリティ型。
// PermissionManager 全体ではなく、エージェント実行で使われるメソッドだけを実装した代替オブジェクトの型。
type SkillScopedPermissionManager = Pick<
  PermissionManager,
  | 'evaluate'
  | 'findMatchingDenyRule'
  | 'getToolRegistrationStatus'
  | 'hasMatchingAskRule'
  | 'hasRelevantRules'
  | 'isToolDisabledByCoreToolsAllowList'
  | 'isToolEnabled'
>;

/**
 * Returns true if the file at `filePath` exists and its YAML frontmatter
 * contains `source: auto-skill`.
 * Returns null if the file does not exist (caller may allow creation).
 * Returns false for any other read error (EISDIR, EACCES, etc.) — caller
 * should deny in that case.
 *
 * 日本語
 * `filePath` のファイルが存在し、YAML frontmatter に `source: auto-skill` が含まれていれば true を返す。
 * ファイルが存在しなければ null を返す（呼び出し元は作成を許可してよい）。
 * それ以外の読み取りエラー（EISDIR、EACCES 等）では false を返す。その場合呼び出し元は拒否すべき。
 *
 * 【補足】戻り値 `boolean | null` で 3 状態（自動スキル / 新規作成可 / 拒否）を表している。
 */
async function hasAutoSkillSource(filePath: string): Promise<boolean | null> {
  let content: string;
  try {
    content = await fs.readFile(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      // File does not exist — allow creation.
      // （ファイルが存在しない — 作成を許可する。）
      return null;
    }
    // EISDIR, EACCES, EMFILE, EPERM, etc. — deny to be safe.
    // （EISDIR、EACCES、EMFILE、EPERM など — 安全側に倒して拒否する。）
    return false;
  }
  // Match the opening frontmatter block only (up to the closing ---)
  // （先頭の frontmatter ブロックだけに一致させる（閉じの --- まで）。本文中の
  // `source: auto-skill` という文字列で誤判定しないため。）
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(
    content,
  );
  if (!match) return false;
  return /^source:\s*auto-skill\s*$/m.test(match[1]);
}

// 【補足】同名のディレクトリがアーカイブ済みスキル置き場に存在すれば true（名前が予約済み）。
// lstat が ENOENT 以外のエラーでも安全側に倒して「予約済み」とみなす。
// アーカイブしたスキルと同じ名前で新規作成されるのを防ぐ。
async function isArchivedSkillDirectoryReserved(
  filePath: string,
  projectRoot: string,
): Promise<boolean> {
  const directoryName = path.basename(path.dirname(filePath));
  try {
    await fs.lstat(
      path.join(getArchivedSkillsRoot(projectRoot), directoryName),
    );
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

// 【補足】このファイル独自の権限判定を適用するツール（read_file / ls / edit / write_file）か。
function isScopedTool(toolName: string): boolean {
  return (
    toolName === ToolNames.READ_FILE ||
    toolName === ToolNames.LS ||
    toolName === ToolNames.EDIT ||
    toolName === ToolNames.WRITE_FILE
  );
}

// 【補足】スコープ側の判定とベース（ユーザー設定）の判定を合成する。より厳しい方を採用する
// （deny > ask > allow > default の優先度）。ユーザーの deny ルールをスコープ側の allow で
// 上書きしないための仕組み。
function mergePermissionDecision(
  scopedDecision: PermissionDecision,
  baseDecision: PermissionDecision,
): PermissionDecision {
  const priority: Record<PermissionDecision, number> = {
    deny: 4,
    ask: 3,
    allow: 2,
    default: 1,
  };
  return priority[baseDecision] > priority[scopedDecision]
    ? baseDecision
    : scopedDecision;
}

// 【補足】ツールごとのスコープ判定の本体。戻り値 'default' は「このスコープでは判断しない」の意味。
async function evaluateScopedDecision(
  ctx: PermissionCheckContext,
  projectRoot: string,
): Promise<PermissionDecision> {
  switch (ctx.toolName) {
    case ToolNames.READ_FILE:
    case ToolNames.LS: {
      // Read tools are allowed only within the project root. This prevents
      // the review agent from reading arbitrary files (e.g. ~/.aws/credentials)
      // and embedding them into a SKILL.md that gets committed.
      // （読み取りツールはプロジェクトルート内でのみ許可する。これにより、レビューエージェントが
      // 任意のファイル（例: ~/.aws/credentials）を読んで、コミットされる SKILL.md に埋め込むのを防ぐ。）
      // 【補足】startsWith(root + path.sep) で「root と同名で始まる別ディレクトリ」（/a/b と /a/bc）を区別する。
      if (!ctx.filePath) return 'allow'; // no path means listing root — allow （パスなしはルートの一覧表示 — 許可）
      const resolvedRead = path.resolve(projectRoot, ctx.filePath);
      const resolvedRoot = path.resolve(projectRoot);
      if (
        resolvedRead === resolvedRoot ||
        resolvedRead.startsWith(resolvedRoot + path.sep)
      ) {
        return 'allow';
      }
      return 'deny';
    }
    case ToolNames.EDIT: {
      if (!ctx.filePath || !isProjectSkillPath(ctx.filePath, projectRoot)) {
        return 'deny';
      }
      // Reject symlink traversal (realpath check).
      // （シンボリックリンク経由の脱出を拒否する（realpath による確認）。）
      try {
        await assertRealProjectSkillPath(ctx.filePath, projectRoot);
      } catch {
        return 'deny';
      }
      // For existing files, verify source: auto-skill is present.
      // （既存ファイルの場合、source: auto-skill があることを確認する。）
      const sourceFlag = await hasAutoSkillSource(ctx.filePath);
      if (sourceFlag === null) {
        if (await isArchivedSkillDirectoryReserved(ctx.filePath, projectRoot)) {
          return 'deny';
        }
        // File does not exist yet and the directory name is not archived.
        // （ファイルはまだ存在せず、ディレクトリ名もアーカイブ済みではない。）
        return 'allow';
      }
      return sourceFlag ? 'allow' : 'deny';
    }
    case ToolNames.WRITE_FILE: {
      // Invariant for the auto-skill flow:
      //   write_file can ONLY create a brand-new SKILL.md slot
      //   (edit is what updates an existing auto-skill).
      // Together with the EDIT case above, this gives:
      //   create new skill   → write_file at fresh <name>/SKILL.md
      //   update auto-skill  → edit on existing SKILL.md (source: auto-skill)
      // Denying writes to existing paths is the hard guard for #4437 —
      // it's what prevents an agent that picks a colliding name from
      // clobbering either another auto-skill or a user-authored skill.
      // The prompt enumeration is the soft guard above it.
      //
      // 日本語
      // 自動スキルの流れにおける不変条件:
      //   write_file にできるのは、まったく新しい SKILL.md の枠を作ることだけ
      //   （既存の自動スキルを更新するのは edit の役目）。
      // 上の EDIT ケースと合わせると次のようになる:
      //   新規スキル作成   → 新しい <name>/SKILL.md への write_file
      //   自動スキル更新   → 既存 SKILL.md（source: auto-skill）への edit
      // 既存パスへの書き込みを拒否することが #4437 に対する強いガード（hard guard）であり、
      // 衝突する名前を選んだエージェントが、別の自動スキルやユーザー作成スキルを上書きするのを防ぐ。
      // プロンプトでの既存名列挙はその上にある弱いガード（soft guard）。
      if (!ctx.filePath || !isProjectSkillPath(ctx.filePath, projectRoot)) {
        return 'deny';
      }
      // Restrict to the canonical `<name>/SKILL.md` slot. Without this,
      // the agent could write auxiliary files (notes, README, attachments)
      // anywhere under `.qwen/skills/**` — SkillManager would ignore them
      // but they still pollute the directory.
      // （正規の `<name>/SKILL.md` の枠に制限する。これが無いと、エージェントが補助ファイル
      // （メモ、README、添付）を `.qwen/skills/**` の任意の場所に書けてしまう。SkillManager は
      // それらを無視するが、ディレクトリは汚れる。）
      if (path.basename(ctx.filePath) !== SKILL_FILE_NAME) {
        return 'deny';
      }
      try {
        await assertRealProjectSkillPath(ctx.filePath, projectRoot);
      } catch {
        return 'deny';
      }
      if (await isArchivedSkillDirectoryReserved(ctx.filePath, projectRoot)) {
        return 'deny';
      }
      // ENOENT → file does not exist → allow creation.
      // Anything else (file present, EACCES, EISDIR, ...) → deny so we
      // never overwrite something we cannot prove is safe to clobber.
      // （ENOENT → ファイルが存在しない → 作成を許可。それ以外（ファイルあり、EACCES、EISDIR 等）→ 拒否。
      // 上書きしても安全だと証明できないものは決して上書きしない。）
      try {
        await fs.stat(ctx.filePath);
        return 'deny';
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'allow';
        return 'deny';
      }
    }
    default:
      return 'default';
  }
}

// 【補足】拒否時にモデルへ示す「どのルールで拒否されたか」の説明文字列。
// モデルが拒否理由を理解し、別名で作る・edit を使う等の回復行動を取れるようにする。
function getScopedDenyRule(
  ctx: PermissionCheckContext,
  projectRoot: string,
): string | undefined {
  switch (ctx.toolName) {
    case ToolNames.READ_FILE:
    case ToolNames.LS:
      return undefined; // allow within project root — no deny rule needed （プロジェクトルート内なら許可 — 拒否ルール不要）
    case ToolNames.EDIT:
      return `ManagedSkillReview(edit: only within ${getProjectSkillsRoot(projectRoot)} and only on skills with 'source: auto-skill' in frontmatter)`;
    case ToolNames.WRITE_FILE:
      return `ManagedSkillReview(write_file: only within ${getProjectSkillsRoot(projectRoot)} and only to a path that does not yet exist — use a different skill name like \`<name>-2\`, or use \`edit\` to update an existing auto-skill)`;
    default:
      return undefined;
  }
}

// 【補足】スキルレビュー用の Config を派生させる。元の権限マネージャー（basePm）を包む代替実装
// （デコレーターパターン）を作り、deriveConfig で getPermissionManager だけ差し替える。
//   - hasRelevantRules: 対象ツールなら常に「関係あり」として evaluate を呼ばせる
//   - evaluate: スコープ判定とベース判定を mergePermissionDecision で合成
//   - isToolEnabled / getToolRegistrationStatus: 対象ツールは常に有効・登録済み
// `scopedPm as unknown as PermissionManager` は、部分実装を完全な型として扱う二段キャスト
// （TypeScript の型検査を意図的に回避している）。
export function createSkillScopedAgentConfig(
  config: Config,
  projectRoot: string,
): Config {
  const basePm = config.getPermissionManager?.();
  const scopedPm: SkillScopedPermissionManager = {
    hasRelevantRules(ctx: PermissionCheckContext): boolean {
      return isScopedTool(ctx.toolName) || !!basePm?.hasRelevantRules(ctx);
    },
    hasMatchingAskRule(ctx: PermissionCheckContext): boolean {
      return basePm?.hasMatchingAskRule(ctx) ?? false;
    },
    findMatchingDenyRule(ctx: PermissionCheckContext): string | undefined {
      const scoped = getScopedDenyRule(ctx, projectRoot);
      if (scoped) return scoped;
      return basePm?.findMatchingDenyRule(ctx);
    },
    async evaluate(ctx: PermissionCheckContext): Promise<PermissionDecision> {
      const scopedDecision = await evaluateScopedDecision(ctx, projectRoot);
      if (!basePm) return scopedDecision;
      const baseDecision = basePm.hasRelevantRules(ctx)
        ? await basePm.evaluate(ctx)
        : 'default';
      return mergePermissionDecision(scopedDecision, baseDecision);
    },
    async isToolEnabled(
      toolName: string,
      toolAliases?: readonly string[],
      mcpIdentity?: { serverName: string; serverToolName: string },
    ): Promise<boolean> {
      if (isScopedTool(toolName)) return true;
      if (basePm)
        return basePm.isToolEnabled(toolName, toolAliases, mcpIdentity);
      return true;
    },
    async getToolRegistrationStatus(
      toolName: string,
      toolAliases?: readonly string[],
      mcpIdentity?: { serverName: string; serverToolName: string },
    ): Promise<ToolRegistrationStatus> {
      if (isScopedTool(toolName)) return 'registered';
      if (basePm) {
        return typeof basePm.getToolRegistrationStatus === 'function'
          ? basePm.getToolRegistrationStatus(toolName, toolAliases, mcpIdentity)
          : Promise.resolve('registered' as ToolRegistrationStatus);
      }
      return 'registered';
    },
    isToolDisabledByCoreToolsAllowList(toolName: string): boolean {
      return (
        (typeof basePm?.isToolDisabledByCoreToolsAllowList === 'function' &&
          basePm.isToolDisabledByCoreToolsAllowList(toolName)) ||
        false
      );
    },
  };

  return deriveConfig(config, {
    getPermissionManager: () => scopedPm as unknown as PermissionManager,
  });
}

// Exported for tests so the `auto-skill-` prefix instruction stays asserted
// at the system-prompt layer too, not just in `buildTaskPrompt`.
// （テスト用に export している。`auto-skill-` 接頭辞の指示が `buildTaskPrompt` だけでなく
// システムプロンプト層でも検証され続けるようにするため。）
// 【補足】要点: 試行錯誤を要した手順やユーザーの期待との差を学びとして保存する。変更してよいのは
// `source: auto-skill` 付きのスキルだけで、削除は禁止。保存すべきものが無ければ 'Nothing to save.'。
export const SKILL_REVIEW_SYSTEM_PROMPT = [
  'You are reviewing this conversation to extract reusable skills.',
  '',
  'Review the conversation above and consider saving or updating a skill if appropriate.',
  '',
  "Focus on: was a non-trivial approach used to complete a task that required trial and error, or changing course due to experiential findings along the way, or did the user expect or desire a different method or outcome? If a relevant skill already exists and has 'source: auto-skill' in its frontmatter, update it with what you learned. Otherwise, create a new skill if the approach is reusable.",
  '',
  'IMPORTANT constraints:',
  "- You may ONLY modify skill files that contain 'source: auto-skill' in their YAML frontmatter. Always read a skill file before editing it.",
  '- Do NOT touch skills that lack this marker — they were created by the user.',
  "- When creating a new skill, you MUST include 'source: auto-skill' in the frontmatter so future review agents can safely update it.",
  `- When creating a new skill, its directory MUST use the \`${AUTO_SKILL_DIR_PREFIX}\` prefix (e.g. \`.qwen/skills/${AUTO_SKILL_DIR_PREFIX}<name>/SKILL.md\`) so the project's .gitignore keeps auto-generated skills out of version control. Keep the frontmatter \`name:\` as the natural \`<name>\` without the prefix.`,
  '- Do NOT delete any skill. Only create or update.',
  '',
  "If nothing is worth saving, just say 'Nothing to save.' and stop.",
].join('\n');

// 【補足】親会話の履歴を、サブエージェントに渡せる整った形（extraHistory）に整える。
//   - 末尾が user ターンなら除去（下の英語コメント参照）
//   - 末尾の model ターンに未応答の関数呼び出し（functionCall）があれば、ダミーの関数応答と
//     'Acknowledged.' の model ターンを補い、会話を閉じた状態にする（API は functionCall の後に
//     必ず functionResponse を要求するため）
function buildAgentHistory(history: Content[]): Content[] {
  if (history.length === 0) return [];
  const last = history[history.length - 1];
  // If the final message is a user turn (not a model turn), drop it. A trailing
  // user message means the session ended mid-exchange (e.g. user sent a new
  // query that has not yet received a model response). Including it would make
  // the skill-review agent see an open "conversation" with an unanswered user
  // prompt, which can confuse the model and produce hallucinated tool calls
  // attempting to "answer" the user instead of reviewing skills.
  //
  // 日本語
  // 最後のメッセージが user ターン（model ターンでない）なら取り除く。末尾の user メッセージは、
  // セッションがやり取りの途中で終わったことを意味する（例: ユーザーが新しい質問を送ったが
  // まだモデルの応答がない）。これを含めると、スキルレビューエージェントは未回答のユーザープロンプトを
  // 抱えた「開いた会話」を見ることになり、モデルが混乱して、スキルをレビューする代わりにユーザーに
  // 「答えよう」とする幻覚的なツール呼び出しを生むことがある。
  if (last.role !== 'model') return history.slice(0, -1);
  const openCalls = (last.parts ?? []).filter((p) => p.functionCall);
  if (openCalls.length === 0) return [...history];
  const toolResponses = buildFunctionResponseParts(
    last,
    'Background skill review started.',
  );
  return [
    ...history,
    { role: 'user' as const, parts: toolResponses },
    { role: 'model' as const, parts: [{ text: 'Acknowledged.' }] },
  ];
}

/**
 * Enumerate active project skill directory names.
 *
 * Best-effort: an unreadable root contributes no names, so a temporary read
 * failure downgrades enumeration rather than aborting the task. Exported for
 * tests.
 *
 * 日本語
 * 有効なプロジェクトスキルのディレクトリ名を列挙する。
 *
 * ベストエフォート: 読めないルートは名前を 0 件として扱うので、一時的な読み取り失敗でも
 * タスクは中断せず、列挙の質が落ちるだけで済む。テスト用に export している。
 * 【補足】manager.ts でも、実行前の既存スキル一覧のスナップショット取得に使われる。
 */
export async function listExistingSkillDirNames(
  projectRoot: string,
): Promise<string[]> {
  const skillsRoot = getProjectSkillsRoot(projectRoot);
  let entries: Array<import('node:fs').Dirent>;
  try {
    entries = await fs.readdir(skillsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const entry of entries) {
    // Skill dirs can be symlinked — `skill-load.ts` and `skill-manager.ts`
    // both treat `isDirectory() || isSymbolicLink()` as "consider this a
    // skill candidate". Mirror that here so symlinked skills appear in
    // the enumeration and the agent steers clear of their names.
    // （スキルのディレクトリはシンボリックリンクのこともある。`skill-load.ts` と `skill-manager.ts` は
    // どちらも `isDirectory() || isSymbolicLink()` を「スキル候補とみなす」条件にしている。ここでも
    // それに合わせ、リンクされたスキルも列挙に現れ、エージェントがその名前を避けるようにする。）
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    try {
      await fs.stat(path.join(skillsRoot, entry.name, SKILL_FILE_NAME));
      names.push(entry.name);
    } catch {
      // No SKILL.md (or unreadable) — skip; half-built directories
      // shouldn't reserve a name.
      // （SKILL.md が無い（または読めない）ならスキップ。作りかけのディレクトリで名前を予約させない。）
    }
  }
  return names.sort();
}

// 【補足】アーカイブ済みスキルのディレクトリ名を列挙する（write_file で再利用させないため）。
async function listArchivedSkillDirNames(
  projectRoot: string,
): Promise<string[]> {
  const names: string[] = [];
  try {
    const entries = await fs.readdir(getArchivedSkillsRoot(projectRoot), {
      withFileTypes: true,
    });
    for (const entry of entries) {
      // Apply the same charset guard the curator uses everywhere else so a
      // crafted archived directory name carrying ANSI/control bytes cannot
      // reach the task prompt verbatim.
      // （キュレーターが他の箇所で使っているのと同じ文字種ガードを適用し、ANSI/制御バイトを含む
      // 細工されたアーカイブディレクトリ名がタスクプロンプトにそのまま入らないようにする。）
      if (
        (entry.isDirectory() || entry.isSymbolicLink()) &&
        SKILL_NAME_PATTERN.test(entry.name)
      ) {
        names.push(entry.name);
      }
    }
  } catch {
    // An unavailable archive contributes no reserved names.
    // （アーカイブが使えなければ、予約名は 0 件とする。）
  }
  return names.sort();
}

/**
 * Exported for tests. The "(do not reuse these names)" line is the soft
 * guard for #4437 — the hard guard is `evaluateScopedDecision`'s WRITE_FILE
 * branch denying any write to an existing path.
 *
 * Takes `projectRoot` (not `skillsRoot`) so the displayed path and the
 * enumeration both derive from the same source — keeps them from drifting
 * if a future caller passes a non-standard root.
 *
 * 日本語
 * テスト用に export している。「（これらの名前は再利用しないこと）」の行は #4437 に対する弱いガードで、
 * 強いガードは `evaluateScopedDecision` の WRITE_FILE 分岐が既存パスへの書き込みをすべて拒否すること。
 *
 * `skillsRoot` ではなく `projectRoot` を受け取ることで、表示するパスと列挙の両方を同じ情報源から
 * 導出する。将来の呼び出し元が非標準のルートを渡しても、両者がずれないようにするため。
 *
 * 【補足】生成されるタスクプロンプトは、スキルディレクトリのパス、既存/アーカイブ済みの名前一覧、
 * 使うべきツール、そして作成すべき SKILL.md の frontmatter 雛形（extracted_at に現在時刻）からなる。
 */
export async function buildTaskPrompt(projectRoot: string): Promise<string> {
  const skillsRoot = getProjectSkillsRoot(projectRoot);
  const [active, archived] = await Promise.all([
    listExistingSkillDirNames(projectRoot),
    listArchivedSkillDirNames(projectRoot),
  ]);
  const existingLine =
    active.length === 0 && archived.length === 0
      ? '(no skills exist yet — any name is available)'
      : [
          active.length > 0
            ? `Active skill directory names (use \`edit\` to update): ${active.join(', ')}`
            : undefined,
          archived.length > 0
            ? `Archived skill directory names (do NOT reuse for write_file): ${archived.join(', ')}`
            : undefined,
        ]
          .filter(Boolean)
          .join('\n');
  return [
    `Project skills directory: \`${skillsRoot}\``,
    '',
    existingLine,
    '',
    'Use `read_file` to inspect the existing skill files listed above before writing.',
    'Use `write_file` to create a new skill, `edit` to update an existing auto-skill.',
    `New skills you create MUST live at \`.qwen/skills/${AUTO_SKILL_DIR_PREFIX}<name>/SKILL.md\` — the \`${AUTO_SKILL_DIR_PREFIX}\` directory prefix is mandatory so the project's .gitignore keeps auto-generated skills out of version control. Keep the frontmatter \`name:\` as the natural \`<name>\` (no prefix). The frontmatter MUST include 'source: auto-skill':`,
    '',
    '---',
    'name: <skill-name>',
    'description: <one-line description>',
    'source: auto-skill',
    `extracted_at: '${new Date().toISOString()}'`,
    '---',
    '',
    '<markdown body with the procedure/approach>',
  ].join('\n');
}

// 【補足】スキルレビューを実行するエントリポイント。
//   1. 権限を絞った Config を作る
//   2. runForkedAgent で read_file / write_file / edit だけを持つエージェントを、親会話の履歴付きで実行
//   3. 完了以外（失敗・タイムアウト等）なら終了理由付きで Error を throw
//   4. 触ったファイルのうちプロジェクトスキル配下のものだけを結果として返す
// maxTurns / タイムアウトは「引数 → 共有のメモリエージェント設定 → 既定値」の順で決まる。
export async function runSkillReviewByAgent(params: {
  config: Config;
  projectRoot: string;
  history: Content[];
  /** Per-call turn override; the shared memory setting is used otherwise. （呼び出しごとのターン数上書き。未指定なら共有のメモリ設定を使う） */
  maxTurns?: number;
  /** Per-call timeout override; the shared memory setting is used otherwise. （呼び出しごとのタイムアウト上書き。未指定なら共有のメモリ設定を使う） */
  timeoutMs?: number;
}): Promise<SkillReviewExecutionResult> {
  const scopedConfig = createSkillScopedAgentConfig(
    params.config,
    params.projectRoot,
  );
  const result = await runForkedAgent({
    name: SKILL_REVIEW_AGENT_NAME,
    config: scopedConfig,
    taskPrompt: await buildTaskPrompt(params.projectRoot),
    systemPrompt: SKILL_REVIEW_SYSTEM_PROMPT,
    maxTurns:
      params.maxTurns ??
      params.config.getMemoryAgentMaxTurns() ??
      DEFAULT_AUTO_SKILL_MAX_TURNS,
    maxTimeMinutes:
      params.timeoutMs !== undefined
        ? params.timeoutMs / 60_000
        : (params.config.getMemoryAgentTimeoutMinutes() ??
          DEFAULT_AUTO_SKILL_TIMEOUT_MS / 60_000),
    tools: [ToolNames.READ_FILE, ToolNames.WRITE_FILE, ToolNames.EDIT],
    extraHistory: buildAgentHistory(params.history),
  });

  if (result.status !== 'completed') {
    // No cancelled arm: this planner passes no abortSignal, so
    // runForkedAgent cannot resolve 'cancelled' here.
    // （キャンセル用の分岐は無い。このプランナーは abortSignal を渡さないので、
    // runForkedAgent がここで 'cancelled' を返すことはない。）
    throw new Error(
      terminateReasonMessage(
        result.terminateReason,
        'Skill review agent did not complete successfully',
      ),
    );
  }

  const touchedSkillFiles = result.filesTouched.filter((filePath) =>
    isProjectSkillPath(filePath, params.projectRoot),
  );
  return {
    touchedSkillFiles,
    systemMessage:
      touchedSkillFiles.length > 0
        ? `Skill review updated ${touchedSkillFiles.length} file(s).`
        : undefined,
  };
}
