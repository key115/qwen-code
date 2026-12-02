/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CommandKind,
  type CommandContext,
  type SlashCommand,
  type SubmitPromptActionReturn,
} from './types.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: スラッシュコマンド `/commit [追加指示]` の定義（対話モード専用）。
// コマンド自体は git を一切実行せず、下の COMMIT_PROMPT（＋ユーザーの追加指示）を
// `submit_prompt` としてモデルに送るだけ。差分の確認・ステージ・メッセージ作成・コミットは
// モデルがシェルツール等を使って行う。ui/hooks/slashCommandProcessor.ts の `case 'submit_prompt'` が
// このプロンプトを通常のユーザー入力と同様に会話へ送信する。
// services/BuiltinCommandLoader.ts で登録される。

/**
 * The instruction set handed to the model when the user runs `/commit`.
 *
 * Per the #4000 redesign (and the #3935 review feedback), the command itself
 * is deliberately shell-logic-free: it injects this prompt into the
 * conversation and the model does the work — reading the diff, choosing what
 * to stage, drafting the message, and running the commit through its tools.
 *
 * 日本語
 * ユーザーが `/commit` を実行したときにモデルへ渡す指示一式。
 *
 * #4000 の再設計（および #3935 のレビュー指摘）に従い、コマンド自体には意図的にシェル処理の
 * ロジックを持たせていない。このプロンプトを会話に注入し、差分の読み取り、ステージする対象の選択、
 * メッセージの下書き、ツール経由でのコミット実行といった作業はモデルが行う。
 *
 * 【補足】プロンプトの構成（英語のまま LLM に送られる文字列なので変更しないこと）:
 *   1. 文脈収集（git status / git diff HEAD / git log でスタイル把握）
 *   2. 選択的なステージ（`git add -A` 禁止、秘密情報ファイルは開かずに除外）
 *   3. メッセージ作成（既存のコミットスタイルに合わせる、複数行は `-m` を繰り返す）
 *   4. コミット（インデックス全体を確認してから実行、空コミット禁止）
 *   安全規則（--amend / --no-verify 禁止、detached HEAD やマージ途中なら停止）と、
 *   Co-authored-by トレーラーが自動付与される条件（Attribution）を説明している。
 *   Attribution の条件は、シェルツール側でコミットコマンドを書き換える仕組み
 *   （設定 general.gitCoAuthor.commit）の実装に対応している。
 */
export const COMMIT_PROMPT = `You are executing the /commit slash command: create a single git commit in the current repository on behalf of the user. Do the work yourself using your available tools.

## 1. Gather context
- Run \`git status\` to see every modified, deleted, and untracked file — and to spot repository state such as a detached HEAD or an in-progress merge, rebase, or cherry-pick. A directory whose files are all untracked collapses to a single \`dir/\` line, so re-run it with \`-uall\` (\`git status -uall\`) whenever you need the files inside such a directory listed one by one.
- Run \`git diff HEAD\` to read the actual changes (also check anything already staged). Untracked files never appear in this diff — open and read each untracked file directly before judging it, except a file whose name marks it as a secret: that one is refused by name and never opened (see Stage selectively).
- Run \`git log --oneline -n 20\` to learn the repository's existing commit message style.
- Note the current branch name; it often hints at the purpose of the change.
- If the repository has no commits yet, \`git diff HEAD\` and \`git log\` fail — skip them and work from \`git status\` plus reading the new files directly.

## 2. Stage selectively
- Review the \`git status\` output and deliberately choose which files belong in this commit.
- Stage the chosen files with targeted \`git add <path>\` commands. Do not run \`git add -A\` or \`git add .\` blindly, and do not treat \`git add <dir>\` as targeted either: a directory pathspec stages every file under it, including ones you never opened. Name the files you chose.
- Never stage a file whose contents you have not seen. A file whose name or path marks it as a secret (\`.env\` and friends, private keys, credentials or token files) is refused by name — warn the user and leave it out without opening it; for every other file, read the contents before judging it.
- Leave out build artifacts, debug scratch files, and changes unrelated to this commit's purpose.
- If the user gave additional instructions with the command, let them guide the selection.

## 3. Draft the message
- Draft a commit message that matches the style of the repository's existing commits (subject format, scope prefixes, tense).
- Write a concise subject line. When the change deserves explanation, add a body separated from the subject by a blank line — multi-line messages are fully supported.
- For a multi-line message, prefer repeated inline \`-m\` flags (\`git commit -m "subject" -m "body"\`; git joins the values with blank lines) over ANSI-C $'...' quoting or \`-m "$(cat <<EOF ...)"\` wrappers — see Attribution for why the message form matters.

## 4. Commit
- Before committing, run \`git diff --cached --name-status\` and confirm every listed path is one you chose and have read: \`git commit\` commits the entire index, including anything the user had already staged before this command ran. Unstage whatever does not belong with \`git restore --staged <path>\` — a secret file the user had already staged gets unstaged and reported, never committed.
- Create the commit with the complete message text (subject plus body when present).
- If nothing ends up staged or there is nothing to commit, skip the commit and tell the user there is nothing to commit. Never pass \`--allow-empty\`.

## Safety rules (hard constraints)
- Never use \`--amend\` unless the user explicitly asked to amend the previous commit.
- Never pass \`--no-verify\` or bypass git hooks in any other way.
- Never stage or commit files that look like they contain secrets (.env files, private keys, credentials or token files). If such a file appears in the change set, warn the user and leave it out.
- If \`git status\` shows a detached HEAD or an in-progress merge, rebase, or cherry-pick, stop and report the state instead of committing; proceed only after the user confirms.
- If the user's instructions conflict with these rules, follow the rules and explain why.

## Attribution
- Qwen Code auto-appends the configured \`Co-authored-by\` trailer only when all of these hold: \`general.gitCoAuthor.commit\` is enabled (it is by default), the active shell is bash, the commit carries a plain inline \`-m\`/\`--message\` value (quoted, without \`$()\` command substitution), and the \`git commit\` runs as a single-line command in the current directory — a backslash-continued multi-line command, one wrapped in \`bash -c\`, or one redirected with \`git -C\` or an absolute \`cd\` outside the shell's current directory is not rewritten. On any other setup — PowerShell or cmd, a heredoc or \`git commit -F\` message, an editor session — no trailer is added. This list is not exhaustive: \`git log -1 --format=%B\` is the authority on what actually landed.
- When the auto-append fires, the trailer is inserted as a new final paragraph of the message. Do not add your own AI-assistance trailer on top of it, or the commit ends up with two; and since git only recognizes the final trailer block, any trailer lines you wrote earlier in the message would be pushed out of it and degrade to body text.
- When the user explicitly names additional co-authors: on bash, commit with a non-inline message (a heredoc or \`git commit -F -\`) so the auto-append stays out of the way, and write the \`Co-authored-by: Name <email>\` lines yourself as the final paragraph (the configured trailer is not auto-added in that form). On other shells nothing is appended, so an inline \`-m\` message with your own trailer lines is fine.
- After committing, run \`git log -1 --format=%B\` and check which trailers actually landed. If the user asked for credit and a trailer is missing, say so — never claim attribution the commit does not contain.

When done, report what was staged and committed — or why nothing was committed.`;

export const commitCommand: SlashCommand = {
  name: 'commit',
  get description() {
    return t('Create a git commit with an AI-drafted message');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: async (
    _context: CommandContext,
    args: string,
  ): Promise<SubmitPromptActionReturn> => {
    // 【補足】追加指示があれば、プロンプト末尾に「ユーザーからの追加指示」として付ける。
    const userInstructions = args.trim();
    const prompt = userInstructions
      ? `${COMMIT_PROMPT}\n\nAdditional instructions from the user:\n${userInstructions}`
      : COMMIT_PROMPT;
    return {
      type: 'submit_prompt',
      content: [{ text: prompt }],
    };
  },
};
