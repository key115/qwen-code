/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BASH_INPUT_TAG,
  COMMAND_ARGS_TAG,
  COMMAND_NAME_TAG,
  LOCAL_COMMAND_CAVEAT_TAG,
  LOCAL_COMMAND_STDOUT_TAG,
} from '../../constants/xmlTags.js';
import { isCommandStyleUserPromptText } from '../../utils/commandStyleText.js';
import type { Message, TranscriptAttachment, UserMessage } from './message.js';

// 【補足】このファイルの役割: 会話履歴の Message を判定・整形する小さなヘルパー群。
// - 合成メッセージ（中断・拒否などの定型文）の定数と判定
// - user メッセージから「人間が実際に入力したプロンプト文」を取り出す処理
//   （system-reminder などの内部タグ、スラッシュコマンド、bash 入力を見分ける）
// - タスク開始のきっかけ判定、AI タイトル生成のタイミング用カウントなど
// 主な呼び出し元: core/src/services/transcript/session-writer.ts、cli/src/utils/sessionUtils.ts、
// cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts、
// core/src/tool-executor/streaming/streaming-tool-executor.ts（formatUserRejection）など。

// ---------------------------------------------------------------------------
// Task lifecycle subtype helpers
// ---------------------------------------------------------------------------
// タスクのライフサイクル（開始・進捗・通知など）を表すサブタイプ用のヘルパー

/** Subtypes of system messages that carry task lifecycle (SDK-only) events. （タスクのライフサイクルイベント（SDK 専用）を運ぶ system メッセージのサブタイプ） */
// 【補足】core/src/services/transcript/session-writer.ts などで、これらのイベントを通常の履歴と別扱いするのに使う【推測】。
export const TASK_LIFECYCLE_SUBTYPES: ReadonlySet<string> = new Set([
  'background_tasks_changed',
  'task_started',
  'task_progress',
  'task_updated',
  'task_notification',
  'permission_denied',
]);

export function isTaskLifecycleSubtype(subtype: string): boolean {
  return TASK_LIFECYCLE_SUBTYPES.has(subtype);
}

/**
 * Validates attachment payloads loaded from a transcript before they enter
 * runtime history. The checks enforce a resume boundary: every
 * payload needs a string discriminator, while attachment types whose
 * normalizers dereference structured fields receive stricter validation.
 *
 * 日本語
 * トランスクリプトから読み込んだ添付（attachment）のペイロードを、実行時の履歴に入れる前に検証する。
 * この検査は再開（resume）時の境界を守るためのもの。すべてのペイロードは文字列の判別子（type）を必要とし、
 * 正規化処理が構造化フィールドを参照する種類の添付には、より厳しい検証を行う。
 *
 * 【補足】ディスク上の JSONL は古いバージョンが書いたものや壊れたものの可能性がある。ここで弾かないと、
 * 後段で `skills.map(...)` のようなアクセスをした瞬間に例外が出て、セッション再開全体が失敗してしまう。
 * 呼び出し元: core/src/services/transcript/resume-projector.ts、core/src/attachments/transcript-conversion.ts など。
 * 未知の type は互換性のため true（通す）。
 */
export function isWellFormedAttachmentPayload(
  value: unknown,
): value is TranscriptAttachment {
  if (value === null || typeof value !== 'object') return false;
  const attachment = value as Record<string, unknown>;
  const { type, skills, content, names, hookEventName, output } = attachment;
  if (typeof type !== 'string') return false;

  switch (type) {
    case 'invoked_skills':
      return (
        Array.isArray(skills) &&
        skills.every((skill) => skill !== null && typeof skill === 'object')
      );
    case 'hook_success':
      return typeof content === 'string';
    case 'skill_listing':
      return (
        names === undefined ||
        (Array.isArray(names) &&
          names.every((name) => typeof name === 'string'))
      );
    case 'hook_output':
      return typeof hookEventName === 'string' && typeof output === 'string';
    default:
      return true;
  }
}

// 【補足】以下はシステムが自動で挿入する定型メッセージ（合成メッセージ）。モデルに送られる文字列なので英語のまま。
// - INTERRUPT_MESSAGE: ユーザーが応答を中断した
// - INTERRUPT_MESSAGE_FOR_TOOL_USE: ツール使用中にユーザーが中断した
// - CANCEL_MESSAGE: ユーザーはこの操作を今は望んでいない。作業を止めて指示を待て
// - REJECT_MESSAGE: ツール使用が拒否された（ファイル編集なら書き込まれていない）。同じ呼び出しを繰り返さず別の方法を取れ
// - REJECT_MESSAGE_WITH_REASON_PREFIX: 拒否＋ユーザーからの指示文が続く場合の前置き
// - NO_RESPONSE_REQUESTED: 応答は不要
export const INTERRUPT_MESSAGE = '[Request interrupted by user]';
export const INTERRUPT_MESSAGE_FOR_TOOL_USE =
  '[Request interrupted by user for tool use]';
export const CANCEL_MESSAGE =
  "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";
/**
 * A rejection does not end the turn here — the model carries on with the refusal
 * in context — so this must not tell it to stop and wait for the user. It says
 * what did not happen and what to do instead.
 *
 * 日本語
 * ここでの拒否はターンを終わらせない（モデルは拒否された事実を文脈に持ったまま続行する）。そのため、
 * この文言で「止まってユーザーを待て」と指示してはならない。何が行われなかったか、代わりに何をすべきかを伝える。
 */
export const REJECT_MESSAGE =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). Do not repeat this call; take a different approach, or if you cannot proceed without it, tell the user what you were trying to do and why you need it.";
export const REJECT_MESSAGE_WITH_REASON_PREFIX =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\n";
export const NO_RESPONSE_REQUESTED = 'No response requested.';

/** The model-facing text for a call the user rejected, with their feedback if any. （ユーザーが拒否した呼び出しについて、モデルに見せる文言。フィードバックがあれば付ける） */
export function formatUserRejection(feedback?: string): string {
  const trimmed = feedback?.trim();
  return trimmed ? `${REJECT_MESSAGE_WITH_REASON_PREFIX}${trimmed}` : REJECT_MESSAGE;
}

// 【補足】合成メッセージの集合。これと一致するテキストは「人間の入力ではない」と判定する（isSyntheticPromptText）。
// REJECT_MESSAGE_WITH_REASON_PREFIX は後ろに可変の文が付くので完全一致の対象外。
export const SYNTHETIC_MESSAGES = new Set([
  INTERRUPT_MESSAGE,
  INTERRUPT_MESSAGE_FOR_TOOL_USE,
  CANCEL_MESSAGE,
  REJECT_MESSAGE,
  NO_RESPONSE_REQUESTED,
]);

// Pre-compiled regexes for parsing command and bash-input XML tags.
// コマンドや bash 入力の XML タグを解析するための、事前コンパイル済み正規表現。
// 【補足】スラッシュコマンドは `<command-name>/foo</command-name><command-args>...</command-args>` のような
// XML タグで包まれて user メッセージに保存される（タグ名は constants/xmlTags.ts）。`[\s\S]*?` は改行を含む最短一致。
const COMMAND_NAME_RE = new RegExp(
  `<${COMMAND_NAME_TAG}>([\\s\\S]*?)</${COMMAND_NAME_TAG}>`,
);
const COMMAND_ARGS_RE = new RegExp(
  `<${COMMAND_ARGS_TAG}>([\\s\\S]*?)</${COMMAND_ARGS_TAG}>`,
);
const BASH_INPUT_RE = new RegExp(
  `<${BASH_INPUT_TAG}>([\\s\\S]*?)</${BASH_INPUT_TAG}>`,
);
const LOCAL_COMMAND_STDOUT_RE = new RegExp(
  `^<${LOCAL_COMMAND_STDOUT_TAG}>([\\s\\S]*)</${LOCAL_COMMAND_STDOUT_TAG}>$`,
);

/**
 * Scans all user messages for tool_result blocks and builds a map from
 * tool_use_id to its final status ('completed' or 'error').
 *
 * 日本語
 * すべての user メッセージから tool_result ブロックを探し、tool_use_id から最終状態
 * （'completed' か 'error'）への Map を作る。
 */
export function collectToolStatuses(
  messages: readonly Message[],
): Map<string, 'completed' | 'error'> {
  const statuses = new Map<string, 'completed' | 'error'>();

  for (const message of messages) {
    if (message.type !== 'user' || !Array.isArray(message.message.content)) {
      continue;
    }

    for (const block of message.message.content) {
      if (block.type === 'tool_result') {
        statuses.set(block.tool_use_id, block.is_error ? 'error' : 'completed');
      }
    }
  }

  return statuses;
}

/**
 * Extracts text blocks from an assistant message, returning them trimmed and
 * with empty entries filtered out.
 *
 * 日本語
 * アシスタントメッセージからテキストブロックを取り出し、前後の空白を除き、空のものを除外して返す。
 * 【補足】`Extract<U, X>` はユニオン U から X に当てはまる型だけを抜き出す型。filter に型述語
 * `(block): block is ...` を渡すと、filter 後の配列の型も絞り込まれる。`.filter(Boolean)` は空文字の除外。
 */
export function getAssistantTextBlocks(
  message: Extract<Message, { type: 'assistant' }>,
): string[] {
  return message.message.content
    .filter(
      (
        block,
      ): block is Extract<
        (typeof message.message.content)[number],
        { type: 'text' }
      > => block.type === 'text' && typeof block.text === 'string',
    )
    .map((block) => block.text.trim())
    .filter(Boolean);
}

// 【補足】user メッセージのテキスト部分を配列で返す。content が文字列ならそれ 1 つ、配列なら text ブロックだけ。
export function getUserTextBlocks(
  message: Pick<UserMessage, 'message'>,
): string[] {
  const content = message.message.content;
  if (typeof content === 'string') {
    const text = content.trim();
    return text ? [text] : [];
  }

  // Runtime content can be null (e.g. a user message assembled from a
  // non-command slash input, or a malformed persisted entry). Degrade to no
  // text instead of throwing and taking down every transcript consumer
  // (writer prompt extraction, rewind, catalog scans) with it.
  // 実行時の content は null のことがある（例: コマンドではないスラッシュ入力から組み立てた user メッセージや、
  // 壊れた永続化エントリー）。例外を投げてトランスクリプトの利用側すべて（書き込み時のプロンプト抽出、
  // 巻き戻し、カタログ走査）を巻き添えで落とすのではなく、「テキストなし」として扱う。
  if (!Array.isArray(content)) {
    return [];
  }

  return content
    .filter(
      (block): block is Extract<(typeof content)[number], { type: 'text' }> =>
        block.type === 'text' && typeof block.text === 'string',
    )
    .map((block) => block.text.trim())
    .filter(Boolean);
}

export function isSyntheticPromptText(text: string): boolean {
  return SYNTHETIC_MESSAGES.has(text.trim());
}

// 【補足】user/assistant メッセージの先頭ブロックが合成メッセージ（中断・拒否などの定型文）かを判定する。
export function isSyntheticMessage(message: Message): boolean {
  if (message.type !== 'user' && message.type !== 'assistant') {
    return false;
  }

  const content = message.message.content;
  if (!Array.isArray(content)) {
    return false;
  }

  const firstBlock = content[0];
  return firstBlock?.type === 'text' && isSyntheticPromptText(firstBlock.text);
}

/**
 * Returns whether a processed user message may be projected as an SDK replay.
 *
 * Model-only metadata, transcript-only entries, tool results, compact summaries,
 * and internal synthetic markers remain in conversation state but are not
 * replayed as user input. This replayable-user-message selection is used
 * instead of attaching transport visibility flags to command results.
 *
 * 日本語
 * 処理済みの user メッセージを、SDK 向けの再生（replay）として出力してよいかを返す。
 *
 * モデル専用のメタデータ、トランスクリプト専用のエントリー、ツール結果、圧縮要約、内部の合成マーカーは
 * 会話状態には残るが、ユーザー入力として再生はしない。コマンド結果に「送信時の可視性フラグ」を付ける代わりに、
 * この「再生可能な user メッセージの選別」を使う。
 * 呼び出し元: cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts、core/src/services/sessionTitleText.ts など。
 */
export function isReplayableUserMessage(
  message: Message,
): message is UserMessage {
  if (message.type !== 'user') {
    return false;
  }
  if (
    message.isMeta === true ||
    message.isCompactSummary === true ||
    message.isVisibleInTranscriptOnly === true ||
    message.toolUseResult !== undefined
  ) {
    return false;
  }

  const content = message.message.content;
  if (Array.isArray(content) && content[0]?.type === 'tool_result') {
    return false;
  }

  return !isSyntheticMessage(message);
}

// 【補足】user メッセージの先頭に付けられることがある内部用の文脈タグ（システムリマインダー、フックの文脈、
// ローカルコマンドの注意書き、読み込んだコンテキスト）。表示用テキストを得る際は先頭から剥がす。
const LEADING_INTERNAL_CONTEXT_TAGS = new Set([
  'system-reminder',
  'hook_context',
  LOCAL_COMMAND_CAVEAT_TAG,
  'loaded_context',
]);

// 【補足】先頭にある内部タグのブロックを、対象外のタグに当たるか閉じタグが見つからなくなるまで繰り返し取り除く。
// 例: "<system-reminder>…</system-reminder>\n こんにちは" → "こんにちは"
function stripLeadingInternalContextBlocks(text: string): string {
  let remaining = text.trim();

  while (remaining.startsWith('<')) {
    const open = remaining.match(/^<([a-z][\w-]*)(?:\s[^>]*)?>/);
    const tagName = open?.[1];
    if (!tagName || !LEADING_INTERNAL_CONTEXT_TAGS.has(tagName)) {
      break;
    }

    const closeTag = `</${tagName}>`;
    const end = remaining.indexOf(closeTag);
    if (end < 0) {
      break;
    }

    remaining = remaining.slice(end + closeTag.length).trim();
  }

  return remaining;
}

export { isCommandStyleUserPromptText };

// 【補足】XML タグで包まれたスラッシュコマンドを "コマンド名 引数" の表示用文字列に戻す（コマンドでなければ null）。
export function parseCommandPromptText(text: string): string | null {
  const commandNameMatch = text.match(COMMAND_NAME_RE);
  if (!commandNameMatch) {
    return null;
  }

  const commandName = commandNameMatch[1]?.trim();
  if (!commandName) {
    return null;
  }

  const argsMatch = text.match(COMMAND_ARGS_RE);
  const args = argsMatch?.[1]?.trim();
  return args ? `${commandName} ${args}` : commandName;
}

// 【補足】bash 入力タグの中身を "! コマンド" 形式（入力欄で ! を先頭に付けたシェル実行）で返す。
export function parseBashInputPromptText(text: string): string | null {
  const match = text.match(BASH_INPUT_RE);
  const command = match?.[1]?.trim();
  return command ? `! ${command}` : null;
}

// 【補足】テキスト全体がローカルコマンドの標準出力タグで包まれていれば、その中身を返す（空白のみなら null）。
export function parseLocalCommandStdoutText(text: string): string | null {
  const match = text.match(LOCAL_COMMAND_STDOUT_RE);
  if (!match) {
    return null;
  }

  const output = match[1] ?? '';
  return output.trim() ? output : null;
}

const RAW_XML_TAG_RE = /^<[a-z][\w-]*(?:\s|>)/;

/** Tests whether already-stripped text still begins with a raw XML tag. （内部タグを剥がした後のテキストが、まだ生の XML タグで始まっているかを調べる） */
function startsWithRawXmlTag(text: string): boolean {
  return RAW_XML_TAG_RE.test(text);
}

/**
 * Classifies a single text block into one of three categories:
 * - `'real'`: normal human-authored prompt text (with normalized whitespace)
 * - `'fallback'`: command/bash-input displayable text (not a "real" prompt)
 * - `null`: internal/system payload that should not be displayed
 *
 * 日本語
 * 1 つのテキストブロックを 3 つの分類のいずれかに振り分ける:
 * - `'real'`: 人間が書いた通常のプロンプト文（空白を正規化したもの）
 * - `'fallback'`: コマンド/bash 入力など、表示はできるが「本当の」プロンプトではないテキスト
 * - `null`: 表示すべきでない内部/システムのペイロード
 *
 * 【補足】判定順: 内部タグ除去 → スラッシュコマンド → bash 入力 → コマンド風テキスト → 生の XML タグ（null）→ 通常文。
 * 戻り値はオブジェクトのユニオン型で、kind で区別する。
 */
function classifyTextBlock(
  text: string,
): { kind: 'real'; text: string } | { kind: 'fallback'; text: string } | null {
  const visibleText = stripLeadingInternalContextBlocks(text);
  if (!visibleText) {
    return null;
  }

  const command = parseCommandPromptText(visibleText);
  if (command) {
    return { kind: 'fallback', text: command };
  }

  const bashInput = parseBashInputPromptText(visibleText);
  if (bashInput) {
    return { kind: 'fallback', text: bashInput };
  }

  if (isCommandStyleUserPromptText(visibleText)) {
    return {
      kind: 'fallback',
      text: visibleText.replace(/\s+/g, ' ').trim(),
    };
  }

  if (startsWithRawXmlTag(visibleText)) {
    return null;
  }

  const normalized = visibleText.replace(/\s+/g, ' ').trim();
  if (normalized) {
    return { kind: 'real', text: normalized };
  }

  return null;
}

// 【補足】人間（origin.kind === 'human' または origin 未設定）が実際に入力したプロンプト文を返す。
// 最初に見つかった 'real' 分類のテキストを使う。セッション一覧の表示やタイトル生成に使われる
// （cli/src/utils/sessionUtils.ts、core/src/services/transcript/session-writer.ts）。
export function getRealUserPromptText(message: Message): string | null {
  if (!isMeaningfulUserPromptMessage(message)) {
    return null;
  }

  if (message.origin && message.origin.kind !== 'human') {
    return null;
  }

  for (const text of getUserTextBlocks(message)) {
    const classified = classifyTextBlock(text);
    if (classified?.kind === 'real') {
      return classified.text;
    }
  }

  return null;
}

// 【補足】'real' なテキストが無いときの代替として、コマンド/bash 入力などの 'fallback' 分類のテキストを返す。
export function getUserPromptFallbackText(message: Message): string | null {
  if (!isMeaningfulUserPromptMessage(message)) {
    return null;
  }

  for (const text of getUserTextBlocks(message)) {
    const classified = classifyTextBlock(text);
    if (classified?.kind === 'fallback') {
      return classified.text;
    }
  }

  return null;
}

/**
 * Converts a stored prompt string into a displayable form. Returns `undefined`
 * for internal payloads that should not be shown.
 *
 * 日本語
 * 保存されたプロンプト文字列を表示できる形に変換する。表示すべきでない内部ペイロードには `undefined` を返す。
 * 【補足】このコメントは直後のオプション型ではなく、その下の getDisplayablePromptText 関数の説明。
 * preservePlainTextWhitespace が true なら、通常文の改行・空白を 1 つに潰さずに残す。
 * 呼び出し元: cli/src/ui/utils/userMessageContent.ts、cli/src/ui/commands/branchCommand.ts など。
 */
interface DisplayablePromptTextOptions {
  preservePlainTextWhitespace?: boolean;
}

export function getDisplayablePromptText(
  prompt: string | undefined,
  options: DisplayablePromptTextOptions = {},
): string | undefined {
  if (!prompt) {
    return undefined;
  }

  const visiblePrompt = stripLeadingInternalContextBlocks(prompt);
  if (!visiblePrompt) {
    return undefined;
  }

  if (isSyntheticPromptText(visiblePrompt)) {
    return undefined;
  }

  const command = parseCommandPromptText(visiblePrompt);
  if (command) {
    return command;
  }

  const bashInput = parseBashInputPromptText(visiblePrompt);
  if (bashInput) {
    return bashInput;
  }

  const localCommandOutput = parseLocalCommandStdoutText(visiblePrompt);
  if (localCommandOutput) {
    return localCommandOutput;
  }

  if (startsWithRawXmlTag(visiblePrompt)) {
    return undefined;
  }

  const normalized = options.preservePlainTextWhitespace
    ? visiblePrompt.trim()
    : visiblePrompt.replace(/\s+/g, ' ').trim();
  return normalized || undefined;
}

// 【補足】user メッセージの各テキストブロックを表示用に変換し、改行でつないで返す（何も残らなければ undefined）。
export function getDisplayableUserText(
  message: Pick<UserMessage, 'message'>,
): string | undefined {
  const text = getUserTextBlocks(message)
    .map((block) =>
      getDisplayablePromptText(block, {
        preservePlainTextWhitespace: true,
      }),
    )
    .filter((block): block is string => block !== undefined)
    .join('\n');
  return text.trim() ? text : undefined;
}

// 【補足】通常の履歴表示で隠すべき user メッセージか（メタ、トランスクリプト専用、合成メッセージで始まるもの）。
export function isHiddenUserMessageInDefaultHistory(
  message: Pick<UserMessage, 'isMeta' | 'isVisibleInTranscriptOnly'> &
    Partial<Pick<UserMessage, 'message'>>,
): boolean {
  if (message.isMeta === true || message.isVisibleInTranscriptOnly === true) {
    return true;
  }

  if (message.message !== undefined) {
    const content = message.message.content;
    return (
      Array.isArray(content) &&
      content[0]?.type === 'text' &&
      isSyntheticPromptText(content[0].text)
    );
  }

  return false;
}

// 【補足】content が空でなく、すべて tool_result ブロックである user メッセージ（＝ツール結果を返すだけのメッセージ）か。
export function isToolResultUserMessage(
  message: Message,
): message is UserMessage {
  return (
    message.type === 'user' &&
    Array.isArray(message.message.content) &&
    message.message.content.length > 0 &&
    message.message.content.every((block) => block.type === 'tool_result')
  );
}

/**
 * A human-typed prompt that starts a task: not a meta message, not a tool
 * result, and entered as a prompt rather than a bash/command input mode.
 *
 * 日本語
 * タスクを開始させる、人間が入力したプロンプト。メタメッセージでもツール結果でもなく、
 * bash/コマンド入力モードではなく通常のプロンプトとして入力されたもの。
 */
export function isHumanTaskInputMessage(
  message: Message,
): message is UserMessage {
  return (
    message.type === 'user' &&
    message.origin?.kind === 'human' &&
    message.isMeta !== true &&
    message.humanInput?.mode === 'prompt' &&
    !isToolResultUserMessage(message)
  );
}

/**
 * Whether `userMessageUuid` names a human-typed prompt in `messages` — the one
 * rule that decides `user_prompt` vs `continuation` for `task_started.trigger`.
 * Every host must derive it the same way or the same situation reports a
 * different trigger per surface. Scans from the tail: the message in question
 * was just appended.
 *
 * 日本語
 * `userMessageUuid` が `messages` 内の「人間が入力したプロンプト」を指しているか。これが
 * `task_started.trigger` を `user_prompt` にするか `continuation`（継続）にするかを決める唯一のルールである。
 * すべてのホスト（TUI・SDK 等）が同じ方法で導出しなければ、同じ状況でも画面ごとに異なる trigger が報告されてしまう。
 * 対象のメッセージは直前に追加されたばかりなので、末尾から走査する。
 * 呼び出し元: cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts、
 * cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts。
 */
export function isTaskTriggeringPrompt(
  messages: readonly Message[],
  userMessageUuid: string | undefined,
): boolean {
  if (!userMessageUuid) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.uuid === userMessageUuid) {
      return isHumanTaskInputMessage(message);
    }
  }
  return false;
}

// 【補足】表示する意味のある user プロンプトか（隠しメッセージ・圧縮要約・ツール結果を除き、表示可能なテキストがある）。
export function isMeaningfulUserPromptMessage(
  message: Message,
): message is UserMessage {
  if (message.type !== 'user') {
    return false;
  }

  if (
    isHiddenUserMessageInDefaultHistory(message) ||
    message.isCompactSummary === true ||
    isToolResultUserMessage(message)
  ) {
    return false;
  }

  return getDisplayableUserText(message) !== undefined;
}

// 【補足】humanInput.mode が 'prompt' の user メッセージ数（人間が通常プロンプトを入力した回数）を数える。
export function countHumanPromptMessages(messages: readonly Message[]): number {
  return messages.filter(
    (message) =>
      message.type === 'user' && message.humanInput?.mode === 'prompt',
  ).length;
}

// 【補足】AI によるセッションタイトル生成の「何回目のプロンプトで生成するか」（cadence＝頻度）を数える際に、
// 1 回として数える人間のプロンプトか。下の count 関数は cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts から使われる。
export function isAiTitleCadenceHumanPromptMessage(
  message: Message,
): message is UserMessage {
  return getRealUserPromptText(message) !== null;
}

export function countAiTitleCadenceHumanPromptMessages(
  messages: readonly Message[],
): number {
  return messages.filter(isAiTitleCadenceHumanPromptMessage).length;
}
