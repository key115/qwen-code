/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH,
  type PendingAsyncOutput,
} from './types.js';

// 【補足】このファイルの役割: バックグラウンド（非同期, async）で実行されたフックの出力を、
// 次の LLM リクエストに「追加コンテキスト」として載せるための整形・上限制御・識別処理。
// 流れ:
//   1. 非同期フックの完了出力は asyncHookRegistry.ts（AsyncHookRegistry）に蓄積される。
//   2. 次のリクエスト送信前に drainAsyncHookContextPart() がそれを取り出し（取り出すと同時に消える）、
//      formatAsyncHookOutput() で `<qwen:async-hook-context>` タグに包んだテキストにする。
//   3. appendAsyncHookContextPart() でリクエストの parts 配列に追加する。
// 主な呼び出し元: packages/core/src/core/client.ts と packages/cli/src/acp-integration/session/Session.ts（送信前の注入）、
// packages/core/src/core/prompt-context-order.ts と services/sessionTitle.ts（isAsyncHookContextPartText での判別）。
// 要点: フック出力が閉じタグを偽装できないよう `<`/`>` をエスケープし、長さ上限で切り詰める際は切り詰め表示を付ける。

/**
 * Reserved tag wrapping background (async) hook output when it is delivered
 * to the model on the next request. Async hooks complete between turns and
 * their output accumulates in the async registry; nothing read it before a
 * request (capability ledger L11), so the context never reached the model.
 * The drain is get-and-clear: a block is delivered once, so unlike the
 * UserPromptSubmit context it needs no history dedup or resume receipt.
 *
 * 日本語
 * バックグラウンド（非同期）フックの出力を、次のリクエストでモデルに渡すときに包む予約タグ。
 * 非同期フックはターンとターンの間に完了し、その出力は非同期レジストリに蓄積される。
 * 以前はリクエスト前にそれを読む処理が無く（capability ledger L11）、コンテキストがモデルに届いていなかった。
 * 取り出し（drain）は「取得してクリア」なので 1 ブロックは 1 回しか配信されない。
 * そのため UserPromptSubmit のコンテキストと違い、履歴の重複排除や再開（resume）用の受領記録は不要。
 */
export const ASYNC_HOOK_CONTEXT_OPEN = '<qwen:async-hook-context>';
export const ASYNC_HOOK_CONTEXT_CLOSE = '</qwen:async-hook-context>';

/**
 * Upper bound on the joined async block. Aliased to the user-prompt-expansion
 * additional-context cap so the two stay in lockstep. The registry accumulates
 * every completion with no total limit, so a verbose hook (or many completions)
 * could otherwise append megabytes to the request and to the side query that
 * reuses it.
 *
 * 日本語
 * 結合後の非同期ブロックの長さ上限。user-prompt-expansion の追加コンテキスト上限の別名にして、
 * 両者が常に同じ値になるようにしている。レジストリは完了出力を合計上限なしで蓄積するため、
 * 出力の多いフック（または多数の完了）があると、リクエストやそれを再利用するサイドクエリに
 * メガバイト単位のテキストが追加されかねない（コンテキストウィンドウの浪費を防ぐ上限）。
 */
export const MAX_ASYNC_HOOK_CONTEXT_LENGTH =
  MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH;

/**
 * Marks a context half that was cut to fit the bound, so a truncated block does
 * not read as complete. Mirrors `TOOL_HOOK_CONTEXT_TRUNCATION_NOTICE`; room for
 * it is reserved inside the bound.
 *
 * 日本語
 * 上限に収めるために切り詰めたコンテキスト側に付ける印。切り詰めたブロックが完全なものに見えないようにする。
 * `TOOL_HOOK_CONTEXT_TRUNCATION_NOTICE` と同じ考え方で、この印の分の長さは上限内に確保しておく。
 */
export const ASYNC_HOOK_CONTEXT_TRUNCATION_NOTICE =
  '\n[async hook context truncated]';

/**
 * Marks a message half that was cut to fit the bound. Distinct from the context
 * notice so a message-only block does not announce a context truncation that
 * never happened, and a squeezed message cut is not left unmarked.
 *
 * 日本語
 * 上限に収めるために切り詰めたメッセージ側に付ける印。コンテキスト用の印とは区別しており、
 * メッセージだけのブロックが起きてもいないコンテキスト切り詰めを告げたり、
 * 押し縮められたメッセージの切り詰めが無印のまま残ったりしないようにする。
 */
export const ASYNC_HOOK_MESSAGE_TRUNCATION_NOTICE =
  '\n[async hook message truncated]';

// 【補足】本文を開始タグ・終了タグで包む（タグの前後に改行を入れる形式。下の判定関数もこの形式を前提にする）。
export function wrapAsyncHookContext(context: string): string {
  return `${ASYNC_HOOK_CONTEXT_OPEN}\n${context}\n${ASYNC_HOOK_CONTEXT_CLOSE}`;
}

/**
 * Whether `text` is a complete async-hook-context envelope. The wire-order
 * classifier (`isInjectedPromptContext`) uses this to recognize the block as
 * injected context rather than the caller's own text, so it is hoisted ahead
 * of the user's instruction like the other injected blocks. Mirrors
 * `isUserPromptSubmitContextPartText`: the body must not carry another tag,
 * which `formatAsyncHookOutput` guarantees by escaping `<`/`>`.
 *
 * 日本語
 * `text` が完全な async-hook-context の封筒（envelope）になっているかどうか。
 * 送信順序の分類器（`isInjectedPromptContext`）はこれを使い、このブロックを呼び出し側自身のテキストではなく
 * 注入されたコンテキストとして認識し、他の注入ブロックと同様にユーザー指示より前へ移動させる。
 * `isUserPromptSubmitContextPartText` と同じ考え方で、本文に別のタグが含まれていてはならない。
 * これは `formatAsyncHookOutput` が `<`/`>` をエスケープすることで保証している。
 */
export function isAsyncHookContextPartText(text: string): boolean {
  const trimmed = text.trim();
  const prefix = `${ASYNC_HOOK_CONTEXT_OPEN}\n`;
  const suffix = `\n${ASYNC_HOOK_CONTEXT_CLOSE}`;
  if (!trimmed.startsWith(prefix) || !trimmed.endsWith(suffix)) {
    return false;
  }
  const body = trimmed.slice(prefix.length, -suffix.length);
  return (
    !body.includes(ASYNC_HOOK_CONTEXT_OPEN) &&
    !body.includes(ASYNC_HOOK_CONTEXT_CLOSE)
  );
}

/**
 * Cut `text` to at most `length` UTF-16 units without leaving a partial
 * `<`/`>` escape entity at the cut and without splitting an astral character
 * (back off an orphaned high surrogate, as `safePrefix` does for tool hook
 * context). The entity strip runs first: it shortens the prefix, so checking
 * the surrogate before it could miss a high surrogate the strip re-exposes.
 *
 * 日本語
 * `text` を最大 `length` 個の UTF-16 コード単位に切り詰める。その際、切れ目に `<`/`>` の
 * エスケープ実体参照（`&lt;` 等）の途中部分を残さず、アストラル文字（絵文字などサロゲートペアで表す文字）を
 * 分断しない（ツールフックのコンテキストでの `safePrefix` と同様に、孤立した上位サロゲートを 1 つ戻す）。
 * 実体参照の除去を先に行う。除去で末尾が短くなるため、先にサロゲートを確認すると、
 * 除去によって新たに末尾に現れた上位サロゲートを見逃す可能性があるため。
 * 【補足】例: "abc&l" で切れた場合、末尾の "&l" を削除して "abc" にする。
 */
function safeCut(text: string, length: number): string {
  if (length <= 0) return '';
  if (length >= text.length) return text;
  const stripped = text.slice(0, length).replace(/&(?:lt?|gt?)?$/, '');
  const end = /[\uD800-\uDBFF]$/.test(stripped)
    ? stripped.length - 1
    : stripped.length;
  return stripped.slice(0, end);
}

/**
 * Bound one half of the block to `budget` characters, reserving room inside the
 * budget for the truncation notice when the half is cut (mirroring
 * `boundToolHookContext`).
 *
 * 日本語
 * ブロックの片側（コンテキスト側またはメッセージ側）を `budget` 文字以内に収める。
 * 切り詰める場合は、切り詰め表示（notice）の分を予算内に確保する（`boundToolHookContext` と同じ方式）。
 * 【補足】予算が notice より小さい場合は notice を付けず単純に切るだけになる。
 */
function boundHalf(
  text: string,
  budget: number,
  notice: string = ASYNC_HOOK_CONTEXT_TRUNCATION_NOTICE,
): string {
  if (!text || budget <= 0) return '';
  if (text.length <= budget) return text;
  if (budget <= notice.length) {
    return safeCut(text, budget);
  }
  return safeCut(text, budget - notice.length) + notice;
}

/**
 * Render pending async output as model-facing text: the additional contexts
 * verbatim, then the notification messages labeled by type and hook. `<`/`>`
 * are escaped so hook output cannot forge the closing tag. The joined block is
 * bounded by `MAX_ASYNC_HOOK_CONTEXT_LENGTH`. Notification messages take
 * priority over a verbose context tail: the drain is get-and-clear, so a notice
 * displaced by the cut would be lost forever. Returns null when there is
 * nothing to deliver.
 *
 * 日本語
 * 保留中の非同期出力を、モデル向けテキストに整形する。まず追加コンテキストをそのまま並べ、
 * 次に通知メッセージを種類とフック名のラベル付きで並べる。フック出力が閉じタグを偽装できないよう `<`/`>` をエスケープする。
 * 結合したブロックは `MAX_ASYNC_HOOK_CONTEXT_LENGTH` で上限を設ける。通知メッセージは冗長なコンテキスト末尾より優先する:
 * 取り出しは「取得してクリア」なので、切り詰めで押し出された通知は永久に失われてしまうため。
 * 配信するものが無ければ null を返す。
 * 【補足】予算配分の手順:
 *   1. メッセージのみで上限超過 → メッセージだけを上限で切る。
 *   2. 通常 → 上限からメッセージ長と区切りを引いた残りをコンテキストの予算にする。
 *   3. コンテキストの予算が notice すら入らないほど小さい → メッセージ側を削って notice の場所を作る。
 */
export function formatAsyncHookOutput(
  output: PendingAsyncOutput,
): string | null {
  const escape = (text: string) =>
    text.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const contextBlocks: string[] = [];
  for (const context of output.contexts) {
    if (context.trim()) {
      contextBlocks.push(escape(context));
    }
  }
  const messageBlocks: string[] = [];
  for (const message of output.messages) {
    if (message.message.trim()) {
      messageBlocks.push(
        escape(`[${message.type}] ${message.hookName}: ${message.message}`),
      );
    }
  }
  if (contextBlocks.length === 0 && messageBlocks.length === 0) {
    return null;
  }
  const joinedContext = contextBlocks.join('\n\n');
  const messageText = messageBlocks.join('\n\n');
  // A message-only block past the cap is bounded on its own and marked with the
  // message notice (there is no context half to name); with a context present,
  // fall through so the squeeze branch below keeps the displaced context marked
  // rather than dropping it unmarked.
  //
  // 日本語
  // メッセージのみのブロックが上限を超えた場合は、それ単体で上限内に収め、メッセージ用の印を付ける
  // （名指しすべきコンテキスト側が無いため）。コンテキストがある場合はここを素通りし、
  // 下の「押し縮め」分岐で、押し出されたコンテキストを無印で捨てずに印付きで残す。
  if (messageText.length >= MAX_ASYNC_HOOK_CONTEXT_LENGTH && !joinedContext) {
    return boundHalf(
      messageText,
      MAX_ASYNC_HOOK_CONTEXT_LENGTH,
      ASYNC_HOOK_MESSAGE_TRUNCATION_NOTICE,
    );
  }
  const separator = messageText && joinedContext ? '\n\n' : '';
  const contextBudget =
    MAX_ASYNC_HOOK_CONTEXT_LENGTH - messageText.length - separator.length;
  let contextText: string;
  let messages = messageText;
  if (
    joinedContext.length > contextBudget &&
    contextBudget <= ASYNC_HOOK_CONTEXT_TRUNCATION_NOTICE.length
  ) {
    // The context must be cut, but its budget cannot fit the truncation
    // notice; an unmarked fragment would read as complete. Keep the cut marked
    // by reserving the notice's room from the message side. The message half is
    // itself cut to make that room, so it is bounded with the message notice —
    // otherwise its tail would drop unmarked. (Diverges from
    // boundToolHookContext, whose budget is caller-chosen rather than squeezed
    // by a sibling half.)
    //
    // 日本語
    // コンテキストは切り詰める必要があるが、その予算には切り詰め表示が入りきらない。印の無い断片は
    // 完全なものに見えてしまう。そこでメッセージ側から印の分の場所を確保し、切り詰めに印が付くようにする。
    // メッセージ側もその場所を作るために切られるので、メッセージ用の印付きで上限を設ける
    // ——そうしないとメッセージの末尾が無印で消えてしまう。（boundToolHookContext とはここが異なる。
    // あちらの予算は呼び出し側が決めるもので、兄弟側に押し縮められることはないため。）
    const keepContext = Math.max(contextBudget, 0);
    messages = boundHalf(
      messageText,
      MAX_ASYNC_HOOK_CONTEXT_LENGTH -
        separator.length -
        ASYNC_HOOK_CONTEXT_TRUNCATION_NOTICE.length -
        keepContext,
      ASYNC_HOOK_MESSAGE_TRUNCATION_NOTICE,
    );
    contextText =
      safeCut(joinedContext, keepContext) +
      ASYNC_HOOK_CONTEXT_TRUNCATION_NOTICE;
  } else {
    contextText = boundHalf(joinedContext, contextBudget);
  }
  return [contextText, messages].filter(Boolean).join('\n\n');
}

/**
 * Provenance stamp on the parts this module builds. History carries no
 * hook-origin field, and a caller-authored part can reproduce the envelope
 * shape byte-for-byte, so shape alone cannot prove a block came from a hook
 * (the same rationale as the UserPromptSubmit receipt). The symbol is
 * module-private: transcript records, ACP prompt blocks, and model output
 * cannot carry it. The Retry recovery re-attaches only stamped parts and
 * leaves a shape-matched but unstamped part in the caller's entry as text.
 * Parts are carried by reference through the in-memory push/strip, so the
 * stamp survives there; it does not survive serialization (the retention is
 * in-memory only).
 *
 * 日本語
 * このモジュールが組み立てた part に付ける出自（provenance）の刻印。履歴にはフック由来を示すフィールドが無く、
 * 呼び出し側が書いた part でも封筒の形をバイト単位で再現できてしまうので、形だけではブロックがフック由来だと
 * 証明できない（UserPromptSubmit の受領記録と同じ理屈）。この Symbol はモジュール内に閉じているので、
 * トランスクリプト記録・ACP のプロンプトブロック・モデル出力がこれを持つことはありえない。
 * Retry の復旧処理は刻印付きの part だけを付け直し、形は一致するが刻印の無い part は
 * 呼び出し側のエントリ内にテキストとして残す。part はメモリ上の push/strip を参照のまま運ばれるので
 * そこでは刻印が残るが、シリアライズすると残らない（保持はメモリ上のみ）。
 * 【補足】Symbol は一意な値で、JSON.stringify されると消える。Java でいえば外部から生成できない
 * 秘密のマーカーオブジェクトを持たせるイメージ。
 */
const asyncHookContextProvenance = Symbol('asyncHookContextProvenance');

// 【補足】`{ text }` に Symbol キーの刻印を付けたオブジェクトを作る（計算プロパティ名 `[symbol]: true`）。
function stampAsyncHookContextPart(
  text: string,
): { text: string } & Record<symbol, unknown> {
  return { text, [asyncHookContextProvenance]: true };
}

/** Whether a part was built (stamped) by this module, not caller-authored. （part が呼び出し側の作成物ではなく、このモジュールが組み立てた（刻印付きの）ものかどうか） */
export function isStampedAsyncHookContextPart(part: unknown): boolean {
  return (
    typeof part === 'object' &&
    part !== null &&
    (part as Record<symbol, unknown>)[asyncHookContextProvenance] === true
  );
}

/**
 * Drain the pending async hook output and build the tagged part to append to
 * the outgoing request, or null when there is nothing to deliver. The drain
 * clears the registry, so a block is selected for delivery once. This proves
 * "selected and removed from the registry", not "admitted by a model turn":
 * a send that fails after the drain consumes the block without delivering it
 * (the consume-but-not-sent window documented in the design). The method is
 * called defensively so a partial hook-system double without it degrades to
 * "nothing to deliver" rather than throwing.
 *
 * 日本語
 * 保留中の非同期フック出力を取り出し、送信するリクエストに追加するタグ付き part を組み立てる。
 * 配信するものが無ければ null を返す。取り出しはレジストリをクリアするので、1 ブロックが配信対象に選ばれるのは 1 回だけ。
 * これが証明するのは「選ばれてレジストリから除かれた」ことであり、「モデルのターンに受け入れられた」ことではない:
 * 取り出し後に送信が失敗すると、ブロックは配信されないまま消費される（設計書に記載の「消費したが未送信」の時間窓）。
 * メソッドはオプショナル呼び出し（`?.()`）で防御的に呼ぶので、このメソッドを持たない不完全なフックシステムの
 * テスト用代替（double）でも例外にならず「配信するものなし」に落ちる。
 * 呼び出し元: core/client.ts と cli の acp-integration/session/Session.ts（リクエスト送信前）。
 */
export function drainAsyncHookContextPart(
  hookSystem: { getPendingAsyncOutput?(): PendingAsyncOutput } | undefined,
): { text: string } | null {
  const output = hookSystem?.getPendingAsyncOutput?.();
  if (!output) {
    return null;
  }
  const context = formatAsyncHookOutput(output);
  if (context === null) {
    return null;
  }
  return stampAsyncHookContextPart(wrapAsyncHookContext(context));
}

/**
 * Merge several already-wrapped async envelopes into a single bounded envelope.
 * The drain re-attaches blocks a prior send retained; without a combined bound,
 * repeated pre-push exits would accumulate one envelope per attempt on a single
 * request. The bodies are joined and re-cut to `MAX_ASYNC_HOOK_CONTEXT_LENGTH`,
 * so the aggregate stays bounded while a lone block (already within the cap)
 * passes through byte-identical. Returns null when no body survives.
 *
 * 日本語
 * すでに包まれた複数の非同期封筒を、上限付きの 1 つの封筒にまとめる。取り出し処理は、前回の送信で保持された
 * ブロックを付け直す。全体の上限が無いと、push 前の脱出が繰り返されるたびに 1 回分ずつ封筒が 1 リクエストに溜まってしまう。
 * 本文を結合して `MAX_ASYNC_HOOK_CONTEXT_LENGTH` で再度切り詰めるので、合計は上限内に収まり、
 * 単独のブロック（すでに上限内）はバイト単位で同一のまま通過する。本文が 1 つも残らなければ null を返す。
 */
export function mergeAsyncHookContextParts(
  parts: ReadonlyArray<{ text: string }>,
): { text: string } | null {
  const prefix = `${ASYNC_HOOK_CONTEXT_OPEN}\n`;
  const suffix = `\n${ASYNC_HOOK_CONTEXT_CLOSE}`;
  const bodies: string[] = [];
  for (const { text } of parts) {
    const trimmed = text.trim();
    if (!trimmed.startsWith(prefix) || !trimmed.endsWith(suffix)) continue;
    const body = trimmed.slice(prefix.length, -suffix.length);
    if (body.trim()) bodies.push(body);
  }
  if (bodies.length === 0) return null;
  const joinedRaw = bodies.join('\n\n');
  // Only truncate on real overflow: a merge that fits the cap must pass
  // through whole (the registry is get-and-clear, so a needless cut is a
  // permanent loss). A lone within-cap block stays byte-identical.
  //
  // 日本語
  // 実際にあふれた場合だけ切り詰める: 上限内に収まる結合はそのまま通す必要がある
  // （レジストリは「取得してクリア」なので、不要な切り詰めは永久的な損失になる）。上限内の単独ブロックはバイト単位で同一のまま。
  if (joinedRaw.length <= MAX_ASYNC_HOOK_CONTEXT_LENGTH) {
    return stampAsyncHookContextPart(wrapAsyncHookContext(joinedRaw));
  }
  // Overflow: water-fill the budget — a short body consumes only its own
  // length and the remainder goes to the long ones — so an older retained
  // block cannot crowd out the fresh drain, and budget the separators too.
  // Keep each cut marked with the notice its body already carries, so a
  // message-only body does not claim a context truncation that never happened.
  //
  // 日本語
  // あふれた場合: 予算を「水位充填（water-fill）」方式で配分する——短い本文は自分の長さ分だけを消費し、
  // 残りを長い本文に回す。これにより古い保持ブロックが新しく取り出したブロックを押し出せないようにし、
  // 区切り文字の分も予算に含める。各切り詰めには、その本文がすでに持つ印と同じ種類の印を付け、
  // メッセージのみの本文が起きてもいないコンテキスト切り詰めを名乗らないようにする。
  // 【補足】具体例: 上限 100、本文の長さが [10, 80, 80] なら、区切り 2 文字×2 を引いた予算 96 を
  // 短い順に配分する: 96/3=32 → 10 だけ使用（残り 86）、86/2=43 → 43（残り 43）、43/1=43 → 43。
  const cut = (body: string, budget: number) =>
    boundHalf(
      body,
      budget,
      body.trimEnd().endsWith(ASYNC_HOOK_MESSAGE_TRUNCATION_NOTICE)
        ? ASYNC_HOOK_MESSAGE_TRUNCATION_NOTICE
        : ASYNC_HOOK_CONTEXT_TRUNCATION_NOTICE,
    );
  let budget = Math.max(
    MAX_ASYNC_HOOK_CONTEXT_LENGTH - 2 * (bodies.length - 1),
    0,
  );
  const order = bodies
    .map((_, i) => i)
    .sort((a, b) => bodies[a].length - bodies[b].length);
  const alloc = new Array<number>(bodies.length).fill(0);
  let remaining = bodies.length;
  for (const i of order) {
    const share = Math.floor(budget / remaining);
    alloc[i] = Math.min(bodies[i].length, share);
    budget -= alloc[i];
    remaining -= 1;
  }
  const joined = bodies.map((body, i) => cut(body, alloc[i])).join('\n\n');
  return stampAsyncHookContextPart(wrapAsyncHookContext(joined));
}

/**
 * Append the async context part to the outgoing request parts. When the
 * UserPromptSubmit context receipt is the trailing part, splice the async
 * part in *before* it so the sync block stays trailing: the resume half of
 * the receipt contract (`restoreUserPromptSubmitContextReceipt`), the legacy
 * transcript-projection strip and the session-title strip all recognize the
 * sync block only in last position, so an async part trailing it would
 * silently defeat them on a co-occurrence turn. With no trailing sync
 * receipt the async part is simply appended.
 *
 * 日本語
 * 非同期コンテキストの part を、送信するリクエストの parts に追加する。UserPromptSubmit のコンテキスト受領記録が
 * 末尾の part である場合は、非同期 part をその *前* に差し込み、同期ブロックが末尾に残るようにする:
 * 受領記録の再開側の契約（`restoreUserPromptSubmitContextReceipt`）、旧形式のトランスクリプト投影での除去、
 * セッションタイトルでの除去は、いずれも同期ブロックを末尾位置でしか認識しないため、
 * 両方が同時に起きるターンで非同期 part が後ろに来ると、それらが黙って機能しなくなる。
 * 末尾に同期受領記録が無ければ、非同期 part を単に末尾に追加する。
 * 【補足】`<T>` はジェネリクス（Java と同様）。元の配列は変更せず、新しい配列を返す。
 */
export function appendAsyncHookContextPart<T>(
  parts: readonly T[],
  asyncPart: T,
  syncReceiptTrailing: boolean,
): T[] {
  if (syncReceiptTrailing && parts.length > 0) {
    return [...parts.slice(0, -1), asyncPart, parts[parts.length - 1]];
  }
  return [...parts, asyncPart];
}
