/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { CommandKind, type SlashCommand } from './types.js';

// 【補足】このファイルの役割: ユーザーが入力した `/...` 文字列を解析するユーティリティ群。
//   - parseSlashCommand(): `/memory add foo` を「実行するコマンド」「引数」「正式なパス」に分解する。
//     呼び出し元: ui/hooks/slashCommandProcessor.ts（コマンド実行時）、ui/components/InputPrompt.tsx（入力判定）。
//   - parseStackedSlashCommands(): `/skillA /skillB 本文` のように複数のスキルを重ねて指定する
//     「スタックされたスキル」を検出する。呼び出し元: slashCommandProcessor.ts。
//   - isValidStackedSkillPrefix() など: 入力補完（ui/hooks/useCommandCompletion.tsx 等）で
//     2 つ目以降のスキル候補を出してよいかの判定に使う。

/** Maximum number of stacked skill commands that can be loaded in one prompt. （1 つのプロンプトで読み込める、重ねて指定するスキルコマンドの最大数。） */
export const MAX_STACKED_SKILLS = 5;

// 【補足】parseSlashCommand() の戻り値の型。canonicalPath は別名（altNames）ではなく
// 正式名で表したコマンドの経路（例: `/arena choose` → ['arena', 'select']。choose は select の別名）。
export type ParsedSlashCommand = {
  commandToExecute: SlashCommand | undefined;
  args: string;
  canonicalPath: string[];
};

export type ParsedStackedSkillCommands = {
  /** All matched skill commands (up to MAX_STACKED_SKILLS). （一致したすべてのスキルコマンド。最大 MAX_STACKED_SKILLS 個。） */
  skills: SlashCommand[];
  /** Text remaining after the last matched skill token. （最後に一致したスキルのトークンより後ろに残ったテキスト。） */
  remainingText: string;
  /** True when more than MAX_STACKED_SKILLS leading tokens were found. （先頭に MAX_STACKED_SKILLS を超える数のスキルトークンが見つかったとき true。） */
  exceededMax: boolean;
};

/**
 * Returns whether a command can be offered in a stacked skill completion.
 *
 * 日本語
 * コマンドを、重ねたスキルの補完候補として提示できるかどうかを返す。
 * 【補足】条件: 種類がスキルであり、ユーザーが直接呼び出せる（userInvocable が false でない）こと、
 * かつ非表示（hidden）でないこと。
 */
export const isStackedSkillCompletableCommand = (
  command: SlashCommand,
): boolean =>
  command.kind === CommandKind.SKILL &&
  command.userInvocable !== false &&
  !command.hidden;

/**
 * Returns whether the text before a partial slash token is a valid stacked
 * skill prefix. A further skill can only be completed while the existing
 * leading tokens are user-invocable skills and the stack is below its limit.
 *
 * 日本語
 * 入力途中のスラッシュトークンより前のテキストが、重ねたスキルの前置部分として有効かを返す。
 * 既存の先頭トークンがすべてユーザーが呼び出せるスキルで、かつ個数が上限未満のときに限り、
 * さらにスキルを補完できる。
 */
export const isValidStackedSkillPrefix = (
  prefix: string,
  commands: readonly SlashCommand[],
): boolean => {
  const trimmed = prefix.trim();
  if (!trimmed) return false;

  const tokens = trimmed.split(/\s+/);
  if (tokens.length >= MAX_STACKED_SKILLS) return false;

  return tokens.every((token) => {
    if (!token.startsWith('/')) return false;
    const command = findCommandByName(token.slice(1), commands);
    return command !== undefined && isStackedSkillCompletableCommand(command);
  });
};

/**
 * Parses a raw slash command string into its command, arguments, and canonical path.
 * If no valid command is found, the `commandToExecute` property will be `undefined`.
 *
 *
 * 日本語
 * 生のスラッシュコマンド文字列を、コマンド・引数・正式なパスに分解する。
 * 有効なコマンドが見つからなければ `commandToExecute` は `undefined` になる。
 *
 * 【補足】処理の流れ:
 *   1. 先頭の `/` を除き、空白で区切ってトークン列にする。
 *   2. 先頭から順に、現在の階層のコマンド一覧で名前（なければ別名）が一致するものを探す。
 *   3. 一致したらそのコマンドを実行候補にし、サブコマンドがあれば次の階層へ進む。
 *      一致しない、またはサブコマンドが無ければそこで打ち切る。
 *   4. 最後に一致したトークンより後ろの元テキストを引数とする（空白の並びをそのまま保つため
 *      indexOf で元の位置を求めている）。
 *   例: `/arena start --models a,b タスク` → commandToExecute=start サブコマンド,
 *       args='--models a,b タスク', canonicalPath=['arena', 'start']。
 *   【注意: 実装との差異】英語コメントの例 ['memory', 'add'] は説明用で、現在の /memory には
 *   add サブコマンドは無い。
 *
 * @param query The raw input string, e.g., "/config set theme dark" or "/help".（生の入力文字列）
 * @param commands The list of available top-level slash commands.（利用可能なトップレベルのスラッシュコマンド一覧）
 * @returns An object containing the resolved command, its arguments, and its canonical path.（解決したコマンド・引数・正式なパスを持つオブジェクト）
 */
export const parseSlashCommand = (
  query: string,
  commands: readonly SlashCommand[],
): ParsedSlashCommand => {
  const trimmed = query.trim();

  const commandText = trimmed.substring(1).trim();
  const parts = commandText.split(/\s+/);
  const commandPath = parts.filter((p) => p); // The parts of the command, e.g., ['memory', 'add'] （コマンドの各部分。例: ['memory', 'add']）

  let currentCommands = commands;
  let commandToExecute: SlashCommand | undefined;
  let pathIndex = 0;
  const canonicalPath: string[] = [];
  let argsStart = 0;

  for (const part of commandPath) {
    // TODO: For better performance and architectural clarity, this two-pass
    // search could be replaced. A more optimal approach would be to
    // pre-compute a single lookup map in `CommandService.ts` that resolves
    // all name and alias conflicts during the initial loading phase. The
    // processor would then perform a single, fast lookup on that map.
    //
    // 日本語
    // TODO: 性能と設計の明快さのため、この 2 段階の検索は置き換えられる。より良い方法は、
    // `CommandService.ts` で初回読み込み時にすべての名前と別名の衝突を解決した単一の
    // 検索用マップを事前に作っておくこと。そうすればプロセッサーはそのマップを 1 回引くだけで済む。

    // First pass: check for an exact match on the primary command name.
    // 1 段目: 正式なコマンド名との完全一致を調べる。
    let foundCommand = currentCommands.find((cmd) => cmd.name === part);

    // Second pass: if no primary name matches, check for an alias.
    // 2 段目: 正式名で一致しなければ、別名（エイリアス）を調べる。
    if (!foundCommand) {
      foundCommand = currentCommands.find((cmd) =>
        cmd.altNames?.includes(part),
      );
    }

    if (foundCommand) {
      commandToExecute = foundCommand;
      canonicalPath.push(foundCommand.name);
      pathIndex++;
      const partIndex = commandText.indexOf(part, argsStart);
      argsStart = partIndex + part.length;
      if (foundCommand.subCommands) {
        currentCommands = foundCommand.subCommands;
      } else {
        break;
      }
    } else {
      break;
    }
  }

  // 【補足】コマンドが見つからなかった場合は、トークンを単純に空白で連結したものを引数とする。
  const args = commandToExecute
    ? commandText.slice(argsStart).trim()
    : parts.slice(pathIndex).join(' ');

  return { commandToExecute, args, canonicalPath };
};

/**
 * Detects multiple leading `/skill-name` tokens in user input.
 *
 * For input like `/feat-dev /e2e-testing implement X`, returns all matched
 * skill commands (up to MAX_STACKED_SKILLS) and the remaining text.
 *
 * Only matches commands with `kind === CommandKind.SKILL`. Stops at the first
 * non-skill token or unmatched `/token`.
 *
 *
 * 日本語
 * ユーザー入力の先頭に並ぶ複数の `/skill-name` トークンを検出する。
 *
 * `/feat-dev /e2e-testing implement X` のような入力に対し、一致したすべてのスキルコマンド
 * （最大 MAX_STACKED_SKILLS 個）と残りのテキストを返す。
 *
 * `kind === CommandKind.SKILL` のコマンドだけに一致する。スキル以外のトークン、
 * または一致しない `/token` に出会った時点で止まる。
 *
 * 【補足】一致したスキルが 2 個未満なら「重ねた指定ではない」とみなし、skills を空配列、
 * remainingText を入力全体として返す（1 個だけの場合は通常の parseSlashCommand() で処理される）。
 * 上限を超えた場合は exceededMax=true とし、呼び出し側（slashCommandProcessor.ts）で警告に使う。
 *
 * @param query The raw input string starting with `/`.（`/` で始まる生の入力文字列）
 * @param commands The list of available slash commands.（利用可能なスラッシュコマンド一覧）
 * @returns Matched skill commands and the remaining text after them.（一致したスキルコマンドと、その後ろの残りテキスト）
 */
export const parseStackedSlashCommands = (
  query: string,
  commands: readonly SlashCommand[],
): ParsedStackedSkillCommands => {
  const trimmed = query.trim();
  if (!trimmed.startsWith('/')) {
    return { skills: [], remainingText: trimmed, exceededMax: false };
  }

  const commandText = trimmed.substring(1);
  const skills: SlashCommand[] = [];
  let pos = 0;
  let restPos = 0;
  let exceededMax = false;

  while (pos < commandText.length) {
    // Skip whitespace between tokens (matches spaces, tabs, etc.).
    // トークン間の空白を読み飛ばす（スペース、タブなどに一致）。
    while (pos < commandText.length && /\s/.test(commandText[pos]!)) pos++;
    if (pos >= commandText.length) {
      restPos = pos;
      break;
    }

    const tokenStart = pos;
    while (pos < commandText.length && !/\s/.test(commandText[pos]!)) pos++;
    const token = commandText.slice(tokenStart, pos);

    // 【補足】1 つ目のトークンは、先頭の `/` を既に取り除いた状態で名前そのものになっている。
    // 2 つ目以降は `/` で始まる必要がある。
    if (skills.length === 0) {
      if (token.startsWith('/')) break;
      const cmd = findCommandByName(token, commands);
      if (!cmd || cmd.kind !== CommandKind.SKILL) break;
      skills.push(cmd);
      restPos = pos;
      continue;
    }

    if (!token.startsWith('/')) break;
    const name = token.substring(1);
    if (!name) break;

    const cmd = findCommandByName(name, commands);
    if (!cmd || cmd.kind !== CommandKind.SKILL) break;

    if (skills.length >= MAX_STACKED_SKILLS) {
      exceededMax = true;
      break;
    }

    skills.push(cmd);
    restPos = pos;
  }

  if (skills.length < 2) {
    return { skills: [], remainingText: trimmed, exceededMax: false };
  }

  const afterSkills = commandText.slice(restPos).trim();
  return { skills, remainingText: afterSkills, exceededMax };
};

// 【補足】名前の完全一致を優先し、なければ別名で探す。`??` は左辺が undefined のときだけ右辺を評価する。
function findCommandByName(
  name: string,
  commands: readonly SlashCommand[],
): SlashCommand | undefined {
  return (
    commands.find((cmd) => cmd.name === name) ??
    commands.find((cmd) => cmd.altNames?.includes(name))
  );
}
