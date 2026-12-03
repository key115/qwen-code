/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Returns the description for `Skill`.
 *
 * 日本語
 * `Skill`（スキル呼び出しツール）の説明文を返す。
 * 【補足】このファイルの役割:
 * スキルとは、ユーザー・プロジェクト・プラグインが用意した「特定作業向けの手順書パッケージ」。
 * 利用可能なスキル一覧は system-reminder で LLM に知らされ、LLM は該当するタスクでこのツールを呼んで
 * 手順を読み込む。説明文では、一覧にない名前を推測で呼ばないこと、/help などの組み込み CLI コマンドは
 * スキルではないこと、<command-name> ブロックが既にあれば読み込み済みなので再度呼ばないことを伝えている。
 * 呼び出し元: dynamic-declaration-helpers.ts の ACTIVATE_SKILL_DECLARATION。
 */
export function getActivateSkillDescription(): string {
  return `Invoke a skill.

A skill is a packaged set of instructions configured by the user, project, or a plugin for a particular kind of task. Available skills appear in system-reminder messages with one-line descriptions. When the current task is covered by a listed skill, call this tool first so the skill's instructions can be loaded and followed in place of the default approach. Some skills run in an isolated subagent and return the completed result. Users may also request a skill by name (\`/<name>\`, or "slash command").

- \`skill\`: exact name from the available skill listing, without a leading slash. Plugin skills use the fully qualified \`plugin:skill\` name.
- \`args\`: optional arguments to pass through.

Only invoke skills from the available listing. Built-in CLI commands (\`/help\`, \`/clear\`, etc.) are not skills. If a \`<command-name>\` block is already present in the current turn, the skill has already been loaded; follow its instructions directly instead of invoking it again.`;
}
