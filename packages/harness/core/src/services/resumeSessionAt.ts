/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message, UserMessage } from '../protocol/transcript/message.js';
import { isSyntheticPromptText } from '../protocol/transcript/message-utils.js';
import { isValidSessionIdUuid } from '../utils/sessionIdValidation.js';

// 【補足】このファイルの役割: 「過去の時点からセッションを再開（resume）/ 分岐（fork）するとき、
// 切り捨てられる会話の範囲が、呼び出し側が宣言した 1 ターン分だけであるか」を検証する。
// - CLI オプション `--resume-drops-turn <turnId>` に対応する安全装置。たとえば UI 側で
//   「直前のターンをやり直す」操作をした際、UI が見ていた状態が古いと、その後に届いた
//   別のプロンプトやキュー投入されたコマンドまで黙って消してしまう恐れがある。それを検知して拒否する。
// - 主な呼び出し元: ./sessionResumeData.ts、./fork-session-service.ts、./transcript/repository.ts。
// - 拒否時は RESUME_DROPS_TURN_REJECTION_PREFIX で始まる Error を投げる（呼び出し側はこの接頭辞で判別できる）。

// 【補足】拒否エラーメッセージの接頭辞。

export const RESUME_DROPS_TURN_REJECTION_PREFIX =
  'Resume rejected by --resume-drops-turn:';

// 【補足】「ターンの付属物（furniture）」とみなす添付（attachment）の種類。
// タスクのリマインダーやスキル/エージェント/MCP ツール一覧の差分など、システムが自動で挟む
// 管理用の情報なので、捨てる範囲に含まれていても問題ない（ユーザーの作業ではない）。
const RESUME_TURN_FURNITURE_ATTACHMENT_TYPES = new Set([
  'task_reminder',
  'skill_listing',
  'agent_listing_delta',
  'mcp_lazy_tools_delta',
]);

/**
 * Validates that a historical resume only drops the caller-declared turn.
 *
 * The discarded range may contain model output and internal bookkeeping owned
 * by that turn. A second prompt, queued command, task notification, or other
 * externally sourced input means the caller's view is stale and must be
 * rejected instead of silently deleting newly arrived work.
 *
 * 日本語
 * 過去の時点からの再開（historical resume）で捨てられるのが、呼び出し側が宣言したターンだけで
 * あることを検証する。
 *
 * 捨てられる範囲には、そのターンに属するモデル出力や内部の管理用記録が含まれてよい。
 * しかし 2 つ目のプロンプト、キューに積まれたコマンド、タスク通知、その他外部から来た入力が
 * 含まれている場合は、呼び出し側の見ている状態が古い（stale）ということなので、新しく届いた
 * 作業を黙って消すのではなく拒否しなければならない。
 *
 * 【補足】引数:
 * - discardedEntries: 再開によって切り捨てられるトランスクリプトのエントリ列（古い順）
 * - resumeDropsTurn: 捨ててよいと宣言されたターン（ユーザープロンプト）の UUID。undefined なら検証しない
 * 検証に失敗すると Error を throw する（戻り値は無い）。
 */
export function assertResumeDropsTurn(
  discardedEntries: readonly Message[],
  resumeDropsTurn: string | undefined,
): void {
  if (resumeDropsTurn === undefined) {
    return;
  }

  const validation = validateResumeDropsTurn(
    discardedEntries,
    resumeDropsTurn,
  );
  if (!validation.ok) {
    throw new Error(
      `${RESUME_DROPS_TURN_REJECTION_PREFIX} ${validation.reason}`,
    );
  }
}

// 【補足】検証本体。戻り値は判別可能なユニオン型（discriminated union）で、ok が true なら成功、
// false なら reason に理由が入る（Java なら Result 型のようなもの。例外を使わず結果を返す）。
// 手順:
// 1. 宣言されたターン ID が UUID 形式か確認する
// 2. 先頭にある「宣言ターンより前に挟まっていてもよい」記録（システムメッセージ等）を読み飛ばす
// 3. 最初の実質的なエントリが「宣言されたターンのユーザープロンプト」本人であることを確認する
// 4. それ以降のエントリが、そのターンに属するもの（モデル出力・ツール結果・付属物など）だけであることを確認する
function validateResumeDropsTurn(
  entries: readonly Message[],
  declaredTurnId: string,
): { ok: true } | { ok: false; reason: string } {
  if (!isValidSessionIdUuid(declaredTurnId)) {
    return {
      ok: false,
      reason: `declared turn id is not a UUID: ${declaredTurnId}`,
    };
  }

  // 【補足】手順 2: 読み飛ばしてよい先頭エントリをスキップ。全部スキップできたなら捨てるものは実質無いので OK。
  let firstIndex = 0;
  while (
    firstIndex < entries.length &&
    isSkippableBeforeDeclaredTurn(entries[firstIndex])
  ) {
    firstIndex += 1;
  }
  if (firstIndex === entries.length) {
    return { ok: true };
  }

  // 【補足】手順 3: 先頭は宣言されたターンのユーザープロンプトでなければならない。
  // メタ情報・圧縮サマリー・合成プロンプト・ツール結果の運び役などは「本物のプロンプト」ではないので拒否。
  const firstEntry = entries[firstIndex];
  if (firstEntry.type !== 'user' || firstEntry.uuid !== declaredTurnId) {
    return {
      ok: false,
      reason:
        'range does not start with the declared turn prompt; first discarded ' +
        describeEntry(firstEntry, firstIndex),
    };
  }
  if (
    firstEntry.isMeta === true ||
    firstEntry.isCompactSummary === true ||
    isSyntheticUserEntry(firstEntry) ||
    isToolResultCarrier(firstEntry)
  ) {
    return {
      ok: false,
      reason:
        'declared turn id names a non-prompt user entry; ' +
        describeEntry(firstEntry, firstIndex),
    };
  }
  if (!isLocallySourcedUserEntry(firstEntry)) {
    return {
      ok: false,
      reason:
        'declared turn id names an externally-sourced entry; ' +
        describeEntry(firstEntry, firstIndex),
    };
  }

  // 【補足】手順 4: 残りのエントリを種類ごとに検査する。
  // - assistant / progress / system: そのターンの出力・進捗なので許可
  // - attachment: キュー投入コマンドの取り込み（queued_command）は新しい作業なので拒否、付属物のみ許可
  // - user: 圧縮サマリーや外部由来の入力は拒否。合成メッセージ・ツール結果・メタ情報は許可。
  //   それ以外（＝別のユーザープロンプト）が出てきたら、宣言ターン以外の作業が混じっているので拒否
  // - 未知の種類: 安全側に倒して拒否
  for (let index = firstIndex + 1; index < entries.length; index++) {
    const entry = entries[index];
    switch (entry.type) {
      case 'assistant':
      case 'progress':
      case 'system':
        continue;
      case 'attachment':
        if (entry.attachment.type === 'queued_command') {
          return {
            ok: false,
            reason:
              'range contains absorbed queued content; ' +
              describeEntry(entry, index),
          };
        }
        if (
          !RESUME_TURN_FURNITURE_ATTACHMENT_TYPES.has(entry.attachment.type)
        ) {
          return {
            ok: false,
            reason:
              'range contains a non-furniture attachment; ' +
              describeEntry(entry, index),
          };
        }
        continue;
      case 'user':
        if (entry.uuid === declaredTurnId) {
          continue;
        }
        if (entry.isCompactSummary === true) {
          return {
            ok: false,
            reason:
              'range contains a compaction summary; ' +
              describeEntry(entry, index),
          };
        }
        if (!isLocallySourcedUserEntry(entry)) {
          return {
            ok: false,
            reason:
              'range contains an externally-sourced user entry; ' +
              describeEntry(entry, index),
          };
        }
        if (
          isSyntheticUserEntry(entry) ||
          isToolResultCarrier(entry) ||
          entry.isMeta === true
        ) {
          continue;
        }
        return {
          ok: false,
          reason:
            'range contains a user entry not attributable to the declared turn; ' +
            describeEntry(entry, index),
        };
      default:
        return {
          ok: false,
          reason:
            'range contains an unrecognized entry; ' +
            describeEntry(entry, index),
        };
    }
  }

  return { ok: true };
}

// 【補足】宣言ターンのプロンプトより前に現れても無視してよいエントリか（システム記録、進捗、
// 付属物の添付、ローカル由来の合成/ツール結果/メタなユーザーエントリ、メタな assistant エントリ）。
function isSkippableBeforeDeclaredTurn(entry: Message): boolean {
  if (entry.type === 'user') {
    return (
      isLocallySourcedUserEntry(entry) &&
      entry.isCompactSummary !== true &&
      (isSyntheticUserEntry(entry) ||
        isToolResultCarrier(entry) ||
        entry.isMeta === true)
    );
  }
  if (entry.type === 'assistant') {
    return entry.isMeta === true;
  }
  return (
    entry.type === 'system' ||
    entry.type === 'progress' ||
    (entry.type === 'attachment' &&
      RESUME_TURN_FURNITURE_ATTACHMENT_TYPES.has(entry.attachment.type))
  );
}

// 【補足】ユーザーエントリがローカル（人間の入力または自動継続 auto-continuation）由来か。
// origin が無い古い形式の記録もローカル扱いにする。他エージェントからの通知などは外部由来。
function isLocallySourcedUserEntry(entry: UserMessage): boolean {
  return (
    entry.origin === undefined ||
    entry.origin.kind === 'human' ||
    entry.origin.kind === 'auto-continuation'
  );
}

// 【補足】ツール実行結果（tool_result）だけを運ぶユーザーエントリか。LLM API の仕様上、
// ツール結果は「user ロールのメッセージ」として返すため、人間の入力ではない user エントリが存在する。
function isToolResultCarrier(entry: UserMessage): boolean {
  const content = entry.message.content;
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((block) => block.type === 'tool_result')
  );
}

// 【補足】システムが自動生成した合成プロンプト（isSyntheticPromptText で判定）だけを含むユーザーエントリか。
function isSyntheticUserEntry(entry: UserMessage): boolean {
  const content = entry.message.content;
  if (typeof content === 'string') {
    return isSyntheticPromptText(content);
  }
  return (
    content.length === 1 &&
    content[0]?.type === 'text' &&
    isSyntheticPromptText(content[0].text)
  );
}

// 【補足】エラーメッセージ用に、エントリの位置・種類・UUID を人が読める文字列にする。
function describeEntry(entry: Message, index: number): string {
  const attachment =
    entry.type === 'attachment' ? ` (${entry.attachment.type})` : '';
  return `entry ${index} [type=${entry.type}${attachment}, uuid=${entry.uuid}]`;
}
