/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 上下文注入机制
 *
 * - prependUserContext()   : 将 context files / currentDate 注入为第一条用户消息
 *
 * 参考：system-prompts/system-prompt-assembly.md §9
 *
 * 日本語
 * コンテキスト注入の仕組み
 *
 * - prependUserContext()   : コンテキストファイルや currentDate（今日の日付）を、最初のユーザーメッセージとして注入する
 *
 * 参考: system-prompts/system-prompt-assembly.md §9
 *
 * 【補足】このファイルの役割: メモリ（QWEN.md などのコンテキストファイル、自動メモリ）や日付といった
 * 「会話の前提情報」を、システムプロンプトではなく会話の先頭のユーザーメッセージとして
 * `<system-reminder>` タグで包んで渡す。システムプロンプトを固定に保てるので、プロンプト
 * キャッシュが効きやすくなる。
 * 呼び出し元: event-bus/llm/request-preparation.ts、event-bus/query/query-stream.ts。
 */

import type { Message } from '../protocol/transcript/message.js';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import type { Config } from '../config/config.js';

// 【補足】起動時点のメモリコンテキスト（キー → 本文のマップ）を作る。
// 1. ネイティブのメモリ管理（MemoryContextManager）からユーザーコンテキストを取得。
// 2. SDK 側が自動メモリを管理する設定なら、重複を避けるため 'autoMemory' キーを除外。
// 3. SDK から渡されたメモリコンテキストを後ろから重ねる（同じキーは SDK 側が優先）。
// どちらもなければ undefined（＝注入しない）。
// `config.getMemoryContextManager?.()` の `?.()` は「メソッドが存在すれば呼ぶ」オプショナル呼び出し。
export function createStartupMemoryContext(
  config: Config,
): Readonly<Record<string, string>> | undefined {
  const loadedNativeMemoryContext = config
    .getMemoryContextManager?.()
    ?.getUserContext();
  const nativeMemoryContext = config.shouldSuppressNativeAutoMemoryForSdk?.()
    ? Object.fromEntries(
        Object.entries(loadedNativeMemoryContext ?? {}).filter(
          ([key]) => key !== 'autoMemory',
        ),
      )
    : loadedNativeMemoryContext;
  const sdkMemoryContext = config.getSdkMemoryContext?.();
  if (!nativeMemoryContext && !sdkMemoryContext) return undefined;
  return Object.freeze({ ...nativeMemoryContext, ...sdkMemoryContext });
}

// ---------------------------------------------------------------------------
// User context（注入为第一条用户消息）
// ---------------------------------------------------------------------------
// （ユーザーコンテキスト: 最初のユーザーメッセージとして注入する）

/**
 * 将 userContext（如上下文文件、currentDate）注入为第一条用户消息。
 *
 * 格式：
 * ```
 * <system-reminder>
 * As you answer the user's questions, you can use the following context:
 * # currentDate
 * Today's date is 2026-04-14.
 *
 *       IMPORTANT: this context may or may not be relevant to your tasks...
 * </system-reminder>
 * ```
 *
 * 注入发生在 runtime Message[] 层，之后统一交给 normalizeMessagesForAPI()
 * 处理相邻 user message 合并，与 reference 的 prependUserContext 路径一致。
 *
 * 日本語
 * userContext（コンテキストファイルや currentDate など）を最初のユーザーメッセージとして注入する。
 *
 * 形式は上のとおり（`<system-reminder>` タグで包み、各キーを `# キー名` 見出しにする）。
 *
 * 注入は実行時の Message[] 層で行い、その後 normalizeMessagesForAPI() が隣接する user メッセージの
 * 結合をまとめて処理する。参照実装（reference）の prependUserContext と同じ経路。
 * 【補足】isMeta: true は「ユーザーが入力したものではない内部メッセージ」の印で、UI 表示などで区別される。
 */
export function prependUserContext(
  messages: readonly Message[],
  context: Readonly<Record<string, string>>,
): Message[] {
  const entries = Object.entries(context);
  if (entries.length === 0) return Array.from(messages);

  return [
    createUserMessage(renderUserContextText(context), { isMeta: true }),
    ...messages,
  ];
}

/**
 * Materialize the exact ephemeral runtime prefix used for startup memory.
 *
 * Keep this prefix as messages, rather than rebuilding it from Config inside
 * forked consumers, so the parent request and every cache-sharing fork project
 * the same bytes through normalizeMessagesForAPI().
 *
 * 日本語
 * 起動時メモリ用の、一時的（ephemeral）な実行時プレフィックスを正確な形で実体化する。
 *
 * fork した側（サブエージェントなど）で Config から作り直すのではなく、このプレフィックスを
 * メッセージとして保持する。そうすることで、親リクエストとキャッシュを共有する全ての fork が
 * normalizeMessagesForAPI() を通して同じバイト列を生成でき、プロンプトキャッシュがヒットする。
 */
export function buildStartupMemoryPrefix(
  context: Readonly<Record<string, string>> | undefined,
): Message[] {
  return context ? prependUserContext([], context) : [];
}

/**
 * Render the exact user-context wrapper sent to the model.
 *
 * The renderer is also used to measure the incremental prompt cost of
 * auto-memory without maintaining a second copy of the wrapper template.
 *
 * 日本語
 * モデルに送るユーザーコンテキストのラッパー文字列を、正確な形で生成する。
 *
 * この関数は、自動メモリが増やすプロンプトのコスト（トークン数）を測る用途にも使われる。
 * ラッパーのテンプレートを 2 か所で持たずに済むようにするため。
 */
export function renderUserContextText(
  context: Readonly<Record<string, string>>,
): string {
  const entries = Object.entries(context);
  if (entries.length === 0) return '';
  const body = entries.map(([key, value]) => `# ${key}\n${value}`).join('\n');
  return (
    `<system-reminder>\n` +
    `As you answer the user's questions, you can use the following context:\n` +
    `${body}\n\n` +
    `IMPORTANT: this context may or may not be relevant to your tasks. ` +
    `You should not respond to this context unless it is highly relevant to your task.\n` +
    `</system-reminder>\n`
  );
}
