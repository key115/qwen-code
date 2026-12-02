/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import type {
  ChatRecordingService,
  RecordToolResultOptions,
} from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { getLastApiHistoryPromptId } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { LlmClient } from '@qwen-code/qwen-code-core/core/client.js';
import type { LlmChat } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import { getToolCallFingerprint } from '@qwen-code/qwen-code-core/core/toolCallIdUtils.js';
import { canonicalToolName } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  getApiHistoryPromptId,
  markApiHistoryPrompt,
} from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';

// 【補足】このファイルの役割: `/restore` コマンドでチェックポイントを復元した後、
// 「履歴の末尾にある未応答のツール呼び出し（functionCall）」に対して、再実行したツールの結果
// （functionResponse）を安全に紐付けて LLM 履歴へ追加するためのヘルパー群。
// - packages/cli/src/ui/commands/restoreCommand.ts が createRestoreToolResponseBinding() で
//   「どの呼び出しに応答を返すか」を束縛（binding）として作る。
// - packages/cli/src/ui/hooks/use-llm-stream.ts（および opentui/live-session.ts）がツール実行完了時に
//   completeRestoreToolResponse() を呼び、束縛がまだ有効（履歴・セッションが変わっていない）な場合だけ応答を追加する。
// 履歴が途中で差し替わった・別セッションに切り替わった等の競合状態では何もせず false を返し、
// 呼び出し ID の対応が崩れた不正な履歴を作らないことが主目的。

// 【補足】チェックポイント復元をディスク（チャット記録 JSONL）へ永続化するための情報。
// recorder は記録サービス、truncatedCount は復元で切り捨てた記録件数、promptId は API 履歴の
// プロンプト ID（無い場合の代替値として使う）。
export interface RestoreToolResponseDurability {
  readonly recorder: ChatRecordingService;
  readonly truncatedCount: number;
  readonly promptId?: string;
}

// 【補足】ツールの実際の実行結果メタデータ。Parameters<F>[0]['toolCallResult'] は
// 「restoreToolBranch の第 1 引数の toolCallResult プロパティの型」を取り出す TypeScript の
// 型演算（Java にはない、型から型を導出する仕組み）。
export interface RestoreToolResponseCompletion {
  toolCallResult: Parameters<
    ChatRecordingService['restoreToolBranch']
  >[0]['toolCallResult'];
  options?: RecordToolResultOptions;
}

// 【補足】「復元後に返すツール応答」と「束縛した時点の履歴状態」の組。
// - completionStarted: 二重完了を防ぐフラグ（readonly でない数少ない可変フィールドの 1 つ）。
// - executionCallId: 実際に実行したツール呼び出しの ID（後から設定される可変フィールド。
//   設定済みなら ID で照合し、未設定なら executionFingerprint で照合する）。
// - revision / tail / length: 束縛時点の履歴の差し替え回数・末尾エントリ・長さ。
//   これらが変わっていたら履歴が動いたとみなし、応答を追加しない。
// - callId / name / args / fingerprint: 応答先となる元の functionCall の識別情報。
// - executionFingerprint: 再実行したツール（フックで引数が変わり得る）の指紋。
// readonly は Java の final フィールドに近い（コンパイル時のみの制約）。
export interface RestoreToolResponseBinding {
  completionStarted: boolean;
  executionCallId?: string;
  readonly durability?: RestoreToolResponseDurability;
  readonly config: Config;
  readonly client: LlmClient;
  readonly chat: LlmChat;
  readonly sessionId: string;
  readonly revision: number;
  readonly tail: Content;
  readonly length: number;
  readonly callId: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly fingerprint: string;
  readonly executionFingerprint: string;
  readonly promptId: string | undefined;
}

// 【補足】ツール名を正規化（別名を正式名に統一）したうえで、名前＋引数から同一性判定用の
// 指紋（fingerprint）文字列を作る。
const fingerprint = (name: string, args: unknown) =>
  getToolCallFingerprint(canonicalToolName(name), args);

// 【補足】履歴の末尾（model ロールのエントリ）から、復元対象のツール呼び出しを 1 つだけ選ぶ。
// 手順:
// 1. 末尾が model 発話なら、その parts から functionCall を全て取り出す（無ければ undefined を返す）。
// 2. ツール名（正規化後）が一致するものに絞り、originalCallId があれば ID でさらに絞る。
// 3. 候補がちょうど 1 件でない、または ID・名前を持たない場合は例外。
// 4. その ID が履歴全体で 1 回だけ現れ、まだ functionResponse と対になっていないことを確認。
// 戻り値は callId / name / args（structuredClone でディープコピー）/ promptId。
// restoreCommand.ts から直接呼ばれるほか、createRestoreToolResponseBinding() の内部でも使われる。
export function selectRestoreCheckpointCall(
  history: readonly Content[],
  toolName: string,
  originalCallId?: string,
) {
  const tail = history.at(-1);
  const calls =
    tail?.role === 'model'
      ? (tail.parts ?? []).flatMap((part) =>
          part.functionCall ? [part.functionCall] : [],
        )
      : [];
  if (calls.length === 0) return;
  const named = calls.filter(
    (call) =>
      typeof call.name === 'string' &&
      canonicalToolName(call.name) === canonicalToolName(toolName),
  );
  // Older checkpoints lack a call ID and can contain hook-modified execution
  // arguments, even matching a sibling. Parameter equality cannot prove identity.
  //
  // 日本語
  // 古いチェックポイントには呼び出し ID が無く、フックで書き換えられた実行時引数を含むことがあり、
  // 兄弟の呼び出しと一致してしまう場合すらある。引数が等しいことは同一性の証明にならない。
  // 【補足】そのため ID が無い場合は名前一致だけで絞り、候補が 2 件以上なら下で例外にする。
  const matches = originalCallId
    ? named.filter((call) => call.id === originalCallId)
    : named;
  if (matches.length !== 1 || !matches[0].id || !matches[0].name)
    throw new Error('Checkpoint does not identify one pending tool call.');
  const call = matches[0];
  const occurrences = history.flatMap((content) =>
    (content.parts ?? []).filter((part) => part.functionCall?.id === call.id),
  );
  if (
    occurrences.length !== 1 ||
    history.some((content) =>
      content.parts?.some((part) => part.functionResponse?.id === call.id),
    )
  )
    throw new Error(
      'Checkpoint tool call identity is already paired or ambiguous.',
    );
  return {
    callId: call.id!,
    name: call.name!,
    args: structuredClone(call.args ?? {}),
    promptId:
      getApiHistoryPromptId(tail!) ?? getLastApiHistoryPromptId(history),
  };
}

// 【補足】現在の LLM クライアント・チャット履歴の状態をスナップショットして束縛を作る。
// 対象の呼び出しが無ければ undefined（応答の差し込みは不要）。promptId は履歴から得られなければ
// durability 側の値で代替する。restoreCommand.ts から呼ばれる。
export function createRestoreToolResponseBinding(
  config: Config,
  toolName: string,
  toolArgs: Record<string, unknown>,
  durability?: RestoreToolResponseDurability,
  originalCallId?: string,
): RestoreToolResponseBinding | undefined {
  const client = config.getLlmClient();
  const chat = client.getChat();
  const selected = selectRestoreCheckpointCall(
    client.getHistoryShallow(),
    toolName,
    originalCallId,
  );
  if (!selected) return;
  const tail = chat.peekLastHistoryEntry()!;
  return {
    config,
    client,
    chat,
    completionStarted: false,
    durability,
    sessionId: config.getSessionId(),
    revision: chat.getHistoryReplacementRevision(),
    tail,
    length: chat.getHistoryLength(),
    callId: selected.callId,
    name: selected.name,
    args: selected.args,
    fingerprint: fingerprint(selected.name, selected.args),
    executionFingerprint: fingerprint(toolName, toolArgs),
    promptId: selected.promptId ?? durability?.promptId,
  };
}

// 【補足】束縛がまだ有効か（作成時から何も変わっていないか）を判定する。
// 末尾エントリ内の対象 functionCall の指紋が一致し、さらに記録サービス・セッション ID・
// クライアント・チャット・履歴差し替え回数・末尾エントリ（参照同一性 ===）・履歴長が全て同じで、
// かつ同じ ID の functionResponse がまだ無い場合のみ true。
// 1 つでも変化していれば、ユーザーが別操作（再送信・セッション切替など）をしたとみなす。
export function isRestoreToolResponseBindingCurrent(
  binding: RestoreToolResponseBinding,
): boolean {
  const { config, client, chat } = binding;
  const calls = (binding.tail.parts ?? [])
    .flatMap((part) => (part.functionCall ? [part.functionCall] : []))
    .filter((call) => call.id === binding.callId);
  if (
    calls.length !== 1 ||
    typeof calls[0].name !== 'string' ||
    fingerprint(calls[0].name, calls[0].args) !== binding.fingerprint
  )
    return false;
  return (
    (!binding.durability ||
      config.getChatRecordingService() === binding.durability.recorder) &&
    config.getSessionId() === binding.sessionId &&
    config.getLlmClient() === client &&
    client.getChat() === chat &&
    chat.getHistoryReplacementRevision() === binding.revision &&
    chat.peekLastHistoryEntry() === binding.tail &&
    chat.getHistoryLength() === binding.length &&
    !client.getHistoryFunctionResponseIds().has(binding.callId)
  );
}

// 【補足】再実行したツールの応答を、復元した functionCall への応答として履歴へ追加する。
// 手順:
// 1. 既に完了処理中／呼び出し元の isCurrent() が false／ツール名不一致／実行 ID（または指紋）
//    不一致／束縛が古い、のいずれかなら false。
// 2. responseParts 中の functionResponse がちょうど 1 件で、ID・名前が実行と一致することを確認。
// 3. completionStarted を立てて二重実行を防ぐ。
// 4. durability があれば recorder.restoreToolBranch() でディスクへ永続化（await の間に状態が
//    変わり得るので、完了後に再度有効性を確認）。
// 5. functionResponse の id/name を元の呼び出しのものに付け替えた user ロールの Content を作り、
//    promptId を付与して client.addHistory() で履歴に追加し true を返す。
// use-llm-stream.ts と opentui/live-session.ts のツール完了処理から呼ばれる。
export async function completeRestoreToolResponse(
  binding: RestoreToolResponseBinding,
  execution: Pick<ToolCallRequestInfo, 'callId' | 'name' | 'args'>,
  responseParts: readonly Part[],
  isCurrent: () => boolean,
  completion?: RestoreToolResponseCompletion,
): Promise<boolean> {
  const { client } = binding;
  if (
    binding.completionStarted ||
    !isCurrent() ||
    canonicalToolName(execution.name) !== canonicalToolName(binding.name) ||
    (binding.executionCallId !== undefined
      ? execution.callId !== binding.executionCallId
      : fingerprint(execution.name, execution.args) !==
        binding.executionFingerprint) ||
    !isRestoreToolResponseBindingCurrent(binding)
  )
    return false;
  const responses = responseParts.filter((part) => part.functionResponse);
  if (
    responses.length !== 1 ||
    responses[0].functionResponse?.id !== execution.callId ||
    typeof responses[0].functionResponse.name !== 'string' ||
    canonicalToolName(responses[0].functionResponse.name) !==
      canonicalToolName(binding.name)
  )
    return false;
  binding.completionStarted = true;
  if (binding.durability) {
    if (!completion)
      throw new Error('Restore completion is missing real execution metadata.');
    const { recorder, truncatedCount } = binding.durability;
    const survivingFileHistorySnapshots = structuredClone(
      binding.config.getFileHistoryService().getSnapshots(),
    );
    const published = await recorder.restoreToolBranch({
      sessionId: binding.sessionId,
      originalCallId: binding.callId,
      name: binding.name,
      args: binding.args,
      promptId: binding.promptId,
      execution,
      responseParts,
      toolCallResult: completion.toolCallResult,
      options: completion.options,
      truncatedCount,
      survivingFileHistorySnapshots,
      isCurrent: () =>
        isCurrent() && isRestoreToolResponseBindingCurrent(binding),
    });
    if (
      !published ||
      !isCurrent() ||
      !isRestoreToolResponseBindingCurrent(binding)
    )
      return false;
  }
  const content: Content = {
    role: 'user',
    parts: responseParts.map((part) =>
      part.functionResponse
        ? {
            ...part,
            functionResponse: {
              ...part.functionResponse,
              id: binding.callId,
              name: binding.name,
            },
          }
        : { ...part },
    ),
  };
  markApiHistoryPrompt(content, binding.promptId);
  // addHistory appends synchronously, before its Promise is returned.
  // addHistory は Promise を返す前に同期的に履歴へ追加する。
  // 【補足】つまり await の完了を待つ前の時点で履歴には反映済み。【推測】直前の有効性チェックと
  // 追加の間に他の処理が割り込む余地をなくす意図。
  await client.addHistory(content);
  return true;
}
