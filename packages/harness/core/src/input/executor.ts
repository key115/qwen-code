/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Batch command executor.
 *
 * `executeUserInput()` orchestrates the execution of one or more `QueuedCommand`
 * entries through `processUserInput()`, then triggers the API call via `onQuery`.
 *
 * Key invariants:
 *   - Only the **first** command in a batch carries `pastedContents`.
 *   - The 2nd+ commands set `skipAttachments: true` to avoid duplicate injection.
 *   - `origin` from `task-notification` commands is stamped onto resulting `UserMessage`s.
 *   - If `shouldQuery` is `false` for the first command (local command), no API call is made.
 *
 * 日本語
 * バッチ（複数コマンドのまとまり）の実行器。
 *
 * `executeUserInput()` は 1 件以上の `QueuedCommand` を `processUserInput()` に順に通して処理し、
 * その後 `onQuery` 経由で API 呼び出しを起動する、全体の取りまとめ役。
 *
 * 守るべき不変条件:
 *   - バッチの **先頭** コマンドだけが `pastedContents` を持つ。
 *   - 2 件目以降は `skipAttachments: true` にして、添付の重複注入を避ける。
 *   - `task-notification` コマンドの `origin` は、生成される `UserMessage` に書き込まれる。
 *   - 先頭コマンドの `shouldQuery` が `false`（ローカルコマンド）なら API 呼び出しは行わない。
 */

// 【補足】このファイルの役割: ユーザー入力（キューに溜まったコマンド群）を「会話履歴に足すメッセージ」に変換し、
// 必要なら LLM への問い合わせ（onQuery）を 1 回だけ起動する。
// 主な呼び出し元: packages/harness/cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts
// （SDK/スレッドセッション経路）と、TUI 側のローカルセッション処理（packages/harness/cli/src/ui/hooks/）。
// 1 コマンドごとの詳細な処理（スラッシュコマンド、添付、フック等）は processor.ts の processUserInput() が担う。

import type {
  Message,
  UserMessage,
} from '../protocol/transcript/message.js';
import type {
  MessageOrigin,
  QueuedCommand,
  ProcessInputResult,
} from './types.js';
import type { ProcessInputFullContext } from './processor.js';
import { processUserInput } from './processor.js';
import { noteHumanTurn } from '../messaging/outbound-tracking.js';
import { snapshotAttachmentDeltaState } from '../attachments/transcript-state.js';
import { emitInputPromptReceived } from '../utils/diagnosticInterceptors.js';
import { extractTextFromBlocks } from '../utils/promptTextUtils.js';
import {
  wrapTextByOrigin,
  deriveOrigin,
} from './origin-content-wrapping.js';
import {
  isToolResultUserMessage,
  parseBashInputPromptText,
} from '../protocol/transcript/message-utils.js';
import { SelectedSkillActivationError } from '../skills/selectedSkillActivation.js';

// 【補足】連続する「チームメイトのメールボックス（mailbox）メッセージ」を 1 つのコマンドにまとめる。
// 条件: 直前と今回のコマンドがどちらも peer 由来で、prompt が `<teammate-message ` で始まる文字列であり、
// commandMode が同じ場合。そのときは本文を空行で連結し、今回のコマンドは捨てる。
// 例: [msgA, msgB, 人間の入力] → [msgA+msgB, 人間の入力]
// 目的【推測】: チームメイトから短時間に届いた複数の通知を 1 回のユーザーターンにまとめ、
// それぞれが別メッセージとして処理されたりラップされたりするのを避けるため。
// `{ ...command }` で浅いコピーを作るので、呼び出し元の配列要素（commands）は書き換わらない。
function coalesceFreshPeerCommands(
  commands: readonly QueuedCommand[],
): QueuedCommand[] {
  const coalesced: QueuedCommand[] = [];
  const isMailboxFrame = (command: QueuedCommand) =>
    command.origin?.kind === 'peer' &&
    typeof command.prompt === 'string' &&
    command.prompt.startsWith('<teammate-message ');

  for (const command of commands) {
    const previous = coalesced.at(-1);
    if (
      previous &&
      isMailboxFrame(previous) &&
      isMailboxFrame(command) &&
      previous.commandMode === command.commandMode &&
      typeof previous.prompt === 'string' &&
      typeof command.prompt === 'string'
    ) {
      previous.prompt = `${previous.prompt}\n\n${command.prompt}`;
      continue;
    }
    coalesced.push({ ...command });
  }

  return coalesced;
}

// 【補足】executeUserInput() の戻り値。フィールドの意味は types.ts の ProcessInputResult と同じで、
// messages 以外の値はバッチの先頭コマンドの結果から取られる（executeCommands() 参照）。
export interface ExecuteInputResult {
  messages: Message[];
  shouldQuery: boolean;
  commandInvocationId?: string;
  allowedTools?: string[];
  model?: string;
  effort?: string;
  resultText?: string;
  resultIsError?: boolean;
  terminalReason?: string;
  errorCode?: number | string;
  hookStop?: { stopReason?: string };
  nextInput?: string;
  submitNextInput?: boolean;
}

// ---------------------------------------------------------------------------
// ExecuteInputContext — extends ProcessInputContext with query callback
// （ProcessInputContext に問い合わせ用コールバックを加えたもの）
// ---------------------------------------------------------------------------

/**
 * Full context required by `executeUserInput()`.
 *
 * Extends `ProcessInputFullContext` with:
 *   - `onQuery` — callback that fires the actual API call after all messages are built.
 *   - `onNextInput` / `enqueueNextInput` — optional handlers for slash command chain prompts.
 *   - `querySource` — diagnostic tag propagated to `processUserInput`.
 *
 * 日本語
 * `executeUserInput()` に必要なコンテキスト一式。
 *
 * `ProcessInputFullContext` に次を加える:
 *   - `onQuery` — 全メッセージの組み立て後に実際の API 呼び出しを起動するコールバック。
 *   - `onNextInput` / `enqueueNextInput` — スラッシュコマンドが次のプロンプトを連鎖させる場合の任意ハンドラー。
 *   - `querySource` — `processUserInput` に引き継がれる診断用タグ。
 * 【補足】`extends` は Java の interface 継承と同じで、親のフィールドをすべて含む。
 */
export interface ExecuteInputContext extends ProcessInputFullContext {
  /** Per-prompt ID shared by processUserInput() and query() hook lifecycle. */
  // processUserInput() と query() のフックのライフサイクルで共有されるプロンプト単位の ID。
  promptId?: string;

  /** Preallocated Task/request-set id stamped onto the human input message. */
  // 人間の入力メッセージに書き込まれる、事前に割り当てられたタスク/リクエストセット ID。
  taskId?: string;

  /**
   * Trigger the API call (`query()`) with the assembled messages.
   * Not called when `shouldQuery === false` (local commands).
   *
   * 日本語
   * 組み立てたメッセージで API 呼び出し（`query()`）を起動する。
   * `shouldQuery === false`（ローカルコマンド）のときは呼ばれない。
   * 【補足】戻り値が Promise<void> なので、呼び出し側は await で LLM 応答の処理完了まで待つ。
   */
  onQuery: (messages: Message[], allowedTools?: string[]) => Promise<void>;

  /**
   * Display (but don't auto-submit) a follow-up prompt in the TUI input box.
   * Called when `result.nextInput` is set and `result.submitNextInput` is falsy.
   *
   * 日本語
   * 続きのプロンプトを TUI の入力欄に表示する（自動送信はしない）。
   * `result.nextInput` が設定され、`result.submitNextInput` が偽のときに呼ばれる。
   */
  onNextInput?: (input: string) => void;

  /**
   * Queue a follow-up prompt for automatic submission on the next turn.
   * Called when `result.nextInput` is set and `result.submitNextInput` is true.
   *
   * 日本語
   * 続きのプロンプトを、次のターンで自動送信するようキューに積む。
   * `result.nextInput` が設定され、`result.submitNextInput` が true のときに呼ばれる。
   */
  enqueueNextInput?: (input: string) => void;

  /** Diagnostic source tag. */
  // 診断用の発生元タグ。
  querySource?: string;
}

// ---------------------------------------------------------------------------
// executeUserInput
// （ユーザー入力の実行）
// ---------------------------------------------------------------------------

/**
 * Process and execute a batch of `QueuedCommand` entries.
 *
 * For a typical single-command flow (the common case), this:
 *   1. Calls `processUserInput()` for the command.
 *   2. Appends its `messages` to the batch accumulator.
 *   3. Calls `context.onQuery(allMessages)` to trigger the API call.
 *
 * For a multi-command batch (queued while a query was in progress):
 *   - First command brings `pastedContents`.
 *   - Subsequent commands skip attachment extraction (`skipAttachments: true`).
 *   - All resulting messages are concatenated before a single `onQuery` call.
 *
 *
 * 日本語
 * `QueuedCommand` のバッチを処理・実行する。
 *
 * 典型的な 1 コマンドの流れ（最も一般的なケース）:
 *   1. そのコマンドについて `processUserInput()` を呼ぶ。
 *   2. 得られた `messages` をバッチ全体の蓄積用配列に追加する。
 *   3. `context.onQuery(allMessages)` を呼んで API 呼び出しを起動する。
 *
 * 複数コマンドのバッチ（クエリ実行中にキューに溜まったもの）の場合:
 *   - 先頭コマンドが `pastedContents` を持ち込む。
 *   - 後続コマンドは添付の抽出をスキップする（`skipAttachments: true`）。
 *   - 生成されたメッセージをすべて連結してから、`onQuery` を 1 回だけ呼ぶ。
 *
 * 【補足】前段の検証と後片付け:
 * - ピアのメールボックスメッセージを coalesceFreshPeerCommands() でまとめる
 * - selectedSkills（選択スキル）は先頭コマンドにしか許されず、2 件目以降にあれば例外を投げる
 * - 途中で例外が起きたら、添付の差分状態を処理前のスナップショットに戻してから例外を再送出する
 *
 * @param commands Ordered list of commands to execute (typically 1, may be N).（実行するコマンドの順序付き一覧。通常 1 件だが N 件もありうる）
 * @param context Dependencies and callbacks.（依存オブジェクトとコールバック）
 */
export async function executeUserInput(
  commands: QueuedCommand[],
  context: ExecuteInputContext,
): Promise<ExecuteInputResult> {
  if (commands.length === 0) {
    return { messages: [], shouldQuery: false };
  }

  const executionCommands = coalesceFreshPeerCommands(commands);
  const laterSelectedSkillCommandIndex = executionCommands.findIndex(
    (command, index) => index > 0 && Boolean(command.selectedSkills?.length),
  );
  if (laterSelectedSkillCommandIndex >= 0) {
    throw new SelectedSkillActivationError(
      `selected_skills must belong to the first command in a batch; command ${laterSelectedSkillCommandIndex + 1} contains a selection.`,
    );
  }
  // A failing later command discards the whole batch, including attachments
  // generated by earlier commands.
  //
  // 日本語
  // 後続のコマンドが失敗したら、前のコマンドが生成した添付も含めてバッチ全体を破棄する。
  // 【補足】snapshotAttachmentDeltaState() は「処理前の添付状態に戻す関数」を返す。
  // これがないと、失敗したバッチで「添付済み」と記録されたファイル等が次のターンで再送されなくなる。
  const restoreAttachmentDeltaState = snapshotAttachmentDeltaState(
    context.attachmentCtx,
  );
  try {
    return await executeCommands(executionCommands, context);
  } catch (error) {
    restoreAttachmentDeltaState();
    throw error;
  }
}

// 【補足】バッチ内のコマンドを 1 件ずつ processUserInput() で処理し、結果を集約する本体。
// 各コマンドについて:
// 1. 診断イベント（入力プロンプト受信）を発行
// 2. 人間の入力ならピアへの返信ループ回数をリセット（noteHumanTurn）
// 3. ProcessInputRequest を組み立てて processUserInput() を呼ぶ
// 4. 送信元（origin）があれば、生成された user メッセージに origin を記録し本文をラップ
// 5. 人間の入力なら、元の入力テキストを humanInput としてアンカーとなるメッセージに記録
// 6. 先頭コマンドの結果（shouldQuery 等）をバッチ全体の結果として保持
// 最後に、メッセージがあり shouldQuery が true なら onQuery() を 1 回呼ぶ。
async function executeCommands(
  executionCommands: QueuedCommand[],
  context: ExecuteInputContext,
): Promise<ExecuteInputResult> {
  const allMessages: Message[] = [];
  let shouldQuery = false;
  let allowedTools: string[] | undefined;
  let model: string | undefined;
  let effort: string | undefined;
  let commandInvocationId: string | undefined;
  let resultText: string | undefined;
  let resultIsError: boolean | undefined;
  let terminalReason: string | undefined;
  let errorCode: number | string | undefined;
  let hookStop: { stopReason?: string } | undefined;
  let nextInput: string | undefined;
  let submitNextInput: boolean | undefined;

  for (let i = 0; i < executionCommands.length; i++) {
    const cmd = executionCommands[i];
    const isFirst = i === 0;
    if (context.promptId) {
      emitInputPromptReceived({
        sessionId: context.sessionId,
        turnId: context.promptId,
        prompt:
          typeof cmd.prompt === 'string'
            ? cmd.prompt
            : extractTextFromBlocks(cmd.prompt),
        commandMode: cmd.commandMode,
        querySource: context.querySource,
        bridgeOrigin: cmd.bridgeOrigin,
        skipSlashCommands: cmd.skipSlashCommands,
      });
    }

    // Before processing: a peer @-mention in this prompt is recorded while it
    // is processed, and the user's message is what resets the reply-loop count.
    //
    // 日本語
    // 処理の前に行う: このプロンプト内のピアへの @メンションは処理中に記録されるため、
    // 返信ループの回数をリセットするのは（処理後ではなく）ユーザーのメッセージ到着時点でなければならない。
    // 【補足】noteHumanTurn() は packages/harness/core/src/messaging/outbound-tracking.ts にあり、
    // 人間のメッセージ間でピアに送れる回数（MAX_PEER_SENDS_WITHOUT_HUMAN）のカウントを 0 に戻す。
    // エージェント同士が人間抜きで延々とやり取りするのを防ぐ仕組み。
    if (isHumanCommand(cmd, deriveOrigin(cmd))) noteHumanTurn();

    // Build per-command ProcessInputRequest
    // コマンドごとの ProcessInputRequest を組み立てる
    const request = {
      input: cmd.prompt,
      preExpansionInput: cmd.preExpansionPrompt,
      suppressWorkflowKeyword: cmd.suppressWorkflowKeyword,
      commandMode: cmd.commandMode,
      // Only first command carries clipboard images
      // クリップボード画像を持つのは先頭コマンドだけ
      pastedContents: isFirst ? cmd.pastedContents : undefined,
      // Skip attachment extraction for 2nd+ commands to avoid re-injection
      // 2 件目以降は添付の抽出をスキップし、再注入を避ける
      skipAttachments: !isFirst,
      skipSlashCommands: cmd.skipSlashCommands,
      selectedSkills: cmd.selectedSkills,
      bridgeOrigin: cmd.bridgeOrigin,
      isMeta: cmd.isMeta,
      isVisibleInTranscriptOnly: cmd.isVisibleInTranscriptOnly,
      uuid: cmd.uuid,
      promptId: context.promptId,
      requestSetId: context.taskId,
      querySource: context.querySource,
    };

    const result: ProcessInputResult = await processUserInput(request, context);

    const origin = deriveOrigin(cmd);

    // 【補足】送信元があるコマンド（タスク通知、ピア、コーディネーター等）の場合、生成された user メッセージに
    // origin を記録し、本文をラップしてモデルが「ユーザー本人の発言」と誤解しないようにする。
    // タスク通知は isMeta 未指定なら true にし、ユーザーには表示せずモデルにだけ見せる。
    // `msg.message.content` を直接書き換えている（processUserInput が返したばかりのオブジェクトなので安全）。
    if (origin) {
      for (const msg of result.messages) {
        if (msg.type !== 'user') continue;
        const content = msg.message.content;
        // 工具结果归属于调用，不接收提示词的来源标记或文本包装。
        // （中国語コメントの訳）ツール結果（tool_result）はツール呼び出し側に属するものなので、
        // プロンプトの送信元マークやテキストのラップは付けない。
        if (typeof content !== 'string' && content.length > 0 &&
            content.every((block) => block.type === 'tool_result')) continue;
        msg.origin = origin;
        if (origin.kind === 'task-notification' && msg.isMeta === undefined) {
          msg.isMeta = true;
        }
        if (typeof content === 'string') {
          msg.message.content = wrapTextByOrigin(content, origin, { midTurn: false });
        } else {
          const firstTextIndex = content.findIndex((block) => block.type === 'text');
          msg.message.content = content.map((block, index) =>
            index === firstTextIndex && block.type === 'text'
              ? { ...block, text: wrapTextByOrigin(block.text, origin, { midTurn: false }) }
              : block,
          );
        }
      }
    }

    // 【補足】ホスト UI でのユーザーの判断を伝えるメタテキストなら、user メッセージにその印を付ける
    // （自動モードのレビューがユーザー本人の言葉として扱うため。types.ts の isUserDecision 参照）。
    if (cmd.isUserDecision) {
      for (const msg of result.messages) {
        if (msg.type === 'user') msg.isUserDecision = true;
      }
    }

    // 【補足】モデルに問い合わせる場合だけ、元の入力テキストを humanInput として記録する。
    if (result.shouldQuery) {
      stampHumanInput(result.messages, cmd, origin, context.taskId);
    }

    allMessages.push(...result.messages);

    // First command's shouldQuery / allowedTools determine whether to call the API
    // API を呼ぶかどうかは先頭コマンドの shouldQuery / allowedTools で決まる
    if (isFirst) {
      shouldQuery = result.shouldQuery;
      allowedTools = result.allowedTools;
      model = result.model;
      effort = result.effort;
      commandInvocationId = result.commandInvocationId;
      resultText = result.resultText;
      resultIsError = result.resultIsError;
      terminalReason = result.terminalReason;
      errorCode = result.errorCode;
      hookStop = result.hookStop;
      nextInput = result.nextInput;
      submitNextInput = result.submitNextInput;
    }

    // Handle chain prompts from slash commands (e.g. /discover filling the next prompt)
    // スラッシュコマンドによる連鎖プロンプトを処理する（例: /discover が次のプロンプトを埋める）
    // 【補足】`?.()` はオプショナル呼び出し。ハンドラーが未設定（undefined）なら何もしない。
    if (result.nextInput) {
      if (result.submitNextInput) {
        context.enqueueNextInput?.(result.nextInput);
      } else {
        context.onNextInput?.(result.nextInput);
      }
    }
  }

  // Fire the API call if any command produced queryable messages
  // 問い合わせ可能なメッセージが生成されていれば API 呼び出しを起動する
  if (allMessages.length > 0 && shouldQuery) {
    await context.onQuery(allMessages, allowedTools);
  }
  // else: local command (e.g. /model, /theme) — no API call needed
  // それ以外はローカルコマンド（例: /model, /theme）なので API 呼び出しは不要

  return {
    messages: allMessages,
    shouldQuery,
    allowedTools,
    model,
    effort,
    commandInvocationId,
    resultText,
    resultIsError,
    terminalReason,
    errorCode,
    hookStop,
    nextInput,
    submitNextInput,
  };
}

// 【補足】コマンドが「人間のユーザーが直接入力したもの」かどうかを判定する。
// 1. タスク通知・取り残された権限確認・ブリッジ経由・サブエージェント宛・メタメッセージは人間ではない
// 2. origin が明示されていれば、その kind が 'human' のときだけ人間
// 3. origin から導出した値が human 以外なら人間ではない
// 4. 残りは commandMode が 'prompt' か 'bash' なら人間の入力とみなす
// 結果は noteHumanTurn()（返信ループのリセット）と stampHumanInput() の判断に使われる。
function isHumanCommand(
  command: QueuedCommand,
  origin: MessageOrigin | undefined,
): boolean {
  if (
    command.commandMode === 'task-notification' ||
    command.commandMode === 'orphaned-permission' ||
    command.bridgeOrigin ||
    command.targetAgentId !== undefined ||
    command.isMeta === true
  ) {
    return false;
  }
  if (command.origin !== undefined) {
    return origin?.kind === 'human';
  }
  if (origin && origin.kind !== 'human') {
    return false;
  }
  return command.commandMode === 'prompt' || command.commandMode === 'bash';
}

// 【補足】人間の入力について、元の入力テキスト（展開前）を 1 つの user メッセージの humanInput に記録する。
// 記録先（アンカー）の選び方（`??` で順に候補を試す）:
// 1. コマンドの uuid と一致し、ツール結果ではない user メッセージ
// 2. bash モードなら、bash 入力のプロンプトテキストを含むメッセージ
// 3. それもなければ、ツール結果でない最初の user メッセージ
// アンカー以外のメッセージからは humanInput を削除し、記録が 1 か所だけになるようにする。
// taskId があればアンカーに requestSetId として記録する。
// 【推測】humanInput はトランスクリプト表示や履歴検索で「ユーザーが実際に打った文字列」を示すために使われる。
function stampHumanInput(
  messages: Message[],
  command: QueuedCommand,
  origin: MessageOrigin | undefined,
  taskId: string | undefined,
): void {
  if (!isHumanCommand(command, origin)) {
    return;
  }
  const text = getOriginalInputText(command);
  const userMessages = messages.filter(
    // 【補足】`message is UserMessage` は型ガード（type guard）。filter 後の配列の型が UserMessage[] に絞られる。
    (message): message is UserMessage => message.type === 'user',
  );
  const anchor =
    userMessages.find((message) =>
      message.uuid === command.uuid && !isToolResultUserMessage(message),
    ) ??
    (command.commandMode === 'bash'
      ? userMessages.find(isBashInputMessage)
      : undefined) ??
    userMessages.find((message) => !isToolResultUserMessage(message));
  if (!anchor) {
    return;
  }
  for (const message of userMessages) {
    if (message !== anchor) {
      delete message.humanInput;
    }
  }
  anchor.humanInput = {
    text,
    mode: command.commandMode === 'bash' ? 'bash' : 'prompt',
  };
  if (taskId) {
    anchor.requestSetId = taskId;
  }
}

// 【補足】記録用の元の入力テキストを得る。貼り付け展開前のテキスト（preExpansionPrompt）が空でなければそれを優先し、
// なければ prompt（文字列ならそのまま、ブロック配列ならテキスト部分を抽出）を使う。
function getOriginalInputText(command: QueuedCommand): string {
  if (command.preExpansionPrompt?.trim()) {
    return command.preExpansionPrompt;
  }
  return typeof command.prompt === 'string'
    ? command.prompt
    : extractTextFromBlocks(command.prompt);
}

// 【補足】メッセージが bash モード入力（シェルコマンド）のプロンプトテキストを含むかどうかを判定する。
function isBashInputMessage(message: UserMessage): boolean {
  const content = message.message.content;
  if (typeof content === 'string') {
    return parseBashInputPromptText(content) !== null;
  }
  return content.some(
    (block) =>
      block.type === 'text' && parseBashInputPromptText(block.text) !== null,
  );
}
