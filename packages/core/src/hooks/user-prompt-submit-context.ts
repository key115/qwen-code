/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: UserPromptSubmit フックが返す追加コンテキスト（additionalContext）を、
// LLM に送るユーザーメッセージの末尾に「タグで囲んだテキスト part」として付け足す際の生成・判定・除去を担う。
// - 生成: createUserPromptSubmitContextPart()（core/llm-chat.ts、cli の use-llm-stream.ts、
//   acp-integration/session/Session.ts などから呼ばれる）
// - 重複注入の防止: hasUserPromptSubmitContext()（core/llm-chat.ts で、圧縮後に再注入すべきか判定）
// - 配信済みの判定: deliveredUserPromptSubmitContexts()（core/client.ts）
// - セッション再開時の復元: restoreUserPromptSubmitContextReceipt()（services/session-api-history.ts）
// - 除去: stripTrailingUserPromptSubmitContextPart()（services/sessionTitle.ts でタイトル生成時に除外）
// 設計の要点は「見た目（タグの形）だけでは注入済みと判定しない」こと。JSON にシリアライズされない
// Symbol をキーにした“受領印（receipt）”で、本当にこのモジュールが作った part かを判別する。

import {
  isUserPromptSubmitContextPartText as isUserPromptSubmitContextPartTextInternal,
  USER_PROMPT_SUBMIT_CONTEXT_CLOSE,
  USER_PROMPT_SUBMIT_CONTEXT_OPEN,
  wrapUserPromptSubmitContext,
} from '../utils/transcript-records.js';

/**
 * Reserved tag wrapping UserPromptSubmit `additionalContext` when it is
 * appended to the model-bound user message. The canonical tag and matcher
 * definitions live in the Node-free transcript-records module.
 *
 * 日本語
 * UserPromptSubmit の `additionalContext` を、モデルへ送るユーザーメッセージに追加する際に囲む予約タグ。
 * タグと判定関数の正規の定義は、Node.js に依存しない transcript-records モジュールにある。
 * 【補足】実際のタグは `<qwen:user-prompt-submit-context>` … `</qwen:user-prompt-submit-context>`。
 * ここでは別名を付けて再エクスポート（re-export）しているだけ。
 */
export {
  USER_PROMPT_SUBMIT_CONTEXT_OPEN as USER_PROMPT_SUBMIT_CONTEXT_OPEN_TAG,
  USER_PROMPT_SUBMIT_CONTEXT_CLOSE as USER_PROMPT_SUBMIT_CONTEXT_CLOSE_TAG,
  isUserPromptSubmitContextPartText,
  wrapUserPromptSubmitContext,
} from '../utils/transcript-records.js';

// 【補足】`{ text: string } & Record<symbol, unknown>` は交差型（intersection type）。
// 「text プロパティを持ち、かつ Symbol キーの任意プロパティを持てる」オブジェクトを表す
// （LLM API の Part オブジェクトに受領印の Symbol を追加で載せるための型）。
type UserPromptSubmitContextPart = { text: string } & Record<symbol, unknown>;

/**
 * Receipt stamped by the injector on the tagged part it appends. History
 * carries no hook-origin field, and a caller-authored message can reproduce
 * the injection shape byte-for-byte (multi-part user text ending in the
 * wrapped block), so shape alone cannot prove the hook delivered a block.
 * The symbol is module-private: JSON transcript records, ACP prompt blocks,
 * and model output cannot carry it, so only a part built by
 * `createUserPromptSubmitContextPart` — or one re-stamped by resume from the
 * recorded per-turn `hookContext` provenance — counts as injector-owned.
 *
 * 日本語
 * 注入処理（injector）が追加したタグ付き part に押す“受領印（receipt）”。
 * 履歴にはフック由来かを示すフィールドが無く、呼び出し側が書いたメッセージでも注入と同じ形
 * （複数 part のユーザーテキストの末尾にタグで囲んだブロック）をバイト単位で再現できてしまうため、
 * 形だけではフックがブロックを届けた証明にならない。
 * この Symbol はモジュール内に閉じている: JSON のトランスクリプト記録、ACP のプロンプトブロック、
 * モデル出力はこれを運べないので、`createUserPromptSubmitContextPart` が作った part か、
 * セッション再開時に記録済みのターンごとの `hookContext` 来歴から印を押し直された part だけが
 * 「注入処理が所有するもの」とみなされる。
 * 【補足】Symbol キーのプロパティは JSON.stringify で出力されないため、保存・送信を経ると自然に消える。
 */
const userPromptSubmitContextReceipt = Symbol('userPromptSubmitContextReceipt');

/**
 * The separate contexts a block joins, when it joins more than one: the
 * Mods' contexts and UserPromptSubmit's. Like the receipt, only the live part
 * carries it; a resumed block counts as one context.
 *
 * 日本語
 * 1 つのブロックが複数のコンテキストを連結している場合の、個々のコンテキスト一覧
 * （Mods のコンテキストと UserPromptSubmit のコンテキスト）。受領印と同様にメモリ上の part だけが持ち、
 * セッション再開後のブロックは 1 つのコンテキストとして扱われる。
 */
const userPromptSubmitContextSegments = Symbol(
  'userPromptSubmitContextSegments',
);

/**
 * Builds the tagged part the injector appends, stamped with its receipt.
 * `segments` names the contexts `context` joins, so each one is found
 * delivered on its own later.
 *
 * 日本語
 * 注入処理が追加するタグ付き part を、受領印付きで組み立てる。
 * `segments` には `context` が連結しているコンテキストを列挙する。こうすると後で各コンテキストが
 * 個別に「配信済み」と判定できる。
 * 【補足】`[userPromptSubmitContextReceipt]: true` は計算プロパティ名（computed property name）で、
 * Symbol をキーにする書き方。segments は 2 件以上のときだけ付与する（1 件なら context 全体と同じため）。
 */
export function createUserPromptSubmitContextPart(
  context: string,
  segments?: readonly string[],
): UserPromptSubmitContextPart {
  return {
    text: wrapUserPromptSubmitContext(context),
    [userPromptSubmitContextReceipt]: true,
    ...(segments && segments.length > 1
      ? { [userPromptSubmitContextSegments]: [...segments] }
      : {}),
  };
}

/**
 * Re-stamps a receipt onto a trailing tagged part whose text matches
 * `context` — the resume half of the receipt contract, used when transcript
 * records are rebuilt into API history and only the recorded `hookContext`
 * provenance can attest which parts the injector delivered.
 *
 * 日本語
 * テキストが `context` と一致する末尾のタグ付き part に、受領印を押し直す。受領印の取り決めのうち
 * 「再開（resume）側」の処理で、トランスクリプト記録から API 履歴を再構築する際に使う。そのときは
 * 記録された `hookContext` の来歴だけが、どの part を注入処理が届けたかを保証できる。
 * 【補足】呼び出し元: services/session-api-history.ts。entry を直接書き換える（戻り値なし）。
 */
export function restoreUserPromptSubmitContextReceipt(
  entry: unknown,
  context: string,
): void {
  const candidate = entry as { parts?: unknown } | null;
  const parts = candidate?.parts;
  if (!Array.isArray(parts) || parts.length === 0) {
    return;
  }
  const last = parts[parts.length - 1] as UserPromptSubmitContextPart | null;
  if (last?.text === wrapUserPromptSubmitContext(context)) {
    last[userPromptSubmitContextReceipt] = true;
  }
}

/**
 * Drops a trailing part that is entirely a tagged UserPromptSubmit context
 * block. Ordinary injection appends after the user's own part(s). Without
 * provenance, a sole matching part is kept as user-authored text. Returns the
 * same array reference when nothing is stripped.
 *
 * 日本語
 * 全体が UserPromptSubmit のタグ付きコンテキストブロックである末尾の part を取り除く。
 * 通常の注入はユーザー自身の part の後ろに追加される。来歴が無い場合、一致する part が唯一の part なら
 * ユーザーが書いたテキストとして残す。何も除去しなければ同じ配列参照をそのまま返す。
 * 【補足】ここは受領印を見ず形だけで判定する（呼び出し元の services/sessionTitle.ts がタイトル生成前の除去に使う）。
 * `<T>` はジェネリクスで、part の型を問わず使える。
 */
export function stripTrailingUserPromptSubmitContextPart<T>(
  parts: readonly T[],
): readonly T[] {
  if (parts.length <= 1) {
    return parts;
  }
  const last = parts[parts.length - 1] as { text?: unknown } | undefined;
  if (
    !last ||
    typeof last.text !== 'string' ||
    !isUserPromptSubmitContextPartTextInternal(last.text)
  ) {
    return parts;
  }
  return parts.slice(0, -1);
}

/**
 * Matches the whole wrapped block rather than a substring, so `context` must be
 * the escaped string that injection appends, not the raw hook output. Unlike
 * `isUserPromptSubmitContextPartText`, which recognizes any tagged block, this
 * recognizes one exact payload and does not trim.
 *
 * A match requires injector-owned evidence, not shape: a matching part that
 * carries the module-private receipt in a user entry matches when it sits after
 * index zero (so later appended parts, including a memory catalog snapshot, do
 * not invalidate the evidence) or when it is the entry's sole part (reactive
 * compaction can rescue the block that way). Tagged text that merely appears —
 * authored by the user or the model, in any entry shape — never carries the
 * receipt, so it does not suppress a fresh delivery; when provenance cannot be
 * established, injection proceeds as before.
 * does not suppress a fresh delivery; when provenance cannot be established,
 * injection proceeds as before.
 *
 * 日本語
 * 部分一致ではなくタグで囲んだブロック全体と照合する。そのため `context` には生のフック出力ではなく、
 * 注入時に追加されるエスケープ済みの文字列を渡す必要がある。どんなタグ付きブロックでも認識する
 * `isUserPromptSubmitContextPartText` と違い、こちらは 1 つの正確なペイロードだけを認識し、trim もしない。
 *
 * 一致には形ではなく「注入処理が所有する証拠」が必要: 一致する part がユーザーエントリ内でモジュール専用の
 * 受領印を持ち、かつインデックス 0 より後ろにある（後から追加された part、例えばメモリカタログの
 * スナップショットがあっても証拠は無効にならない）か、エントリ唯一の part である（リアクティブ圧縮が
 * そうやってブロックを救出することがある）場合に一致とする。ユーザーやモデルが書いただけのタグ付きテキストは
 * どんなエントリ形状でも受領印を持たないので、新たな配信を抑止しない。来歴を確認できないときは従来どおり注入する。
 * 【補足】既存英語コメントの末尾 2 行は直前の文の重複（編集の名残）と思われる。
 * 呼び出し元: core/llm-chat.ts（圧縮後に同じブロックを二重に追加しないための判定）、
 * cli の acp-integration/session/Session.ts。
 */
export function hasUserPromptSubmitContext(
  entry: unknown,
  context: string,
): boolean {
  const candidate = entry as { role?: unknown; parts?: unknown } | null;
  if (candidate?.role !== 'user' || !Array.isArray(candidate.parts)) {
    return false;
  }
  const parts = candidate.parts;
  if (parts.length === 0) {
    return false;
  }
  const wrapped = wrapUserPromptSubmitContext(context);
  return parts.some(
    (part: UserPromptSubmitContextPart | null, index: number) =>
      (index > 0 || parts.length === 1) &&
      part?.text === wrapped &&
      part[userPromptSubmitContextReceipt] === true,
  );
}

/**
 * The contexts the injector-owned blocks of `entry` delivered, by the same
 * evidence as `hasUserPromptSubmitContext`: each block's joined contexts one
 * by one when it was stamped with them, otherwise its whole context.
 *
 * 日本語
 * `entry` 内の注入処理所有ブロックが届けたコンテキストを、`hasUserPromptSubmitContext` と同じ証拠基準で返す。
 * ブロックに連結元コンテキスト（segments）が刻まれていればそれらを 1 つずつ、なければブロック全体の
 * コンテキスト（タグを剥がした中身）を返す。
 * 【補足】呼び出し元: core/client.ts。flatMap で「該当しない part は空配列 → 結果から消える」書き方をしている。
 */
export function deliveredUserPromptSubmitContexts(entry: unknown): string[] {
  const candidate = entry as { role?: unknown; parts?: unknown } | null;
  if (candidate?.role !== 'user' || !Array.isArray(candidate.parts)) {
    return [];
  }
  const parts = candidate.parts as Array<UserPromptSubmitContextPart | null>;
  const prefix = `${USER_PROMPT_SUBMIT_CONTEXT_OPEN}\n`;
  const suffix = `\n${USER_PROMPT_SUBMIT_CONTEXT_CLOSE}`;
  return parts.flatMap((part, index) => {
    if (
      !(index > 0 || parts.length === 1) ||
      part?.[userPromptSubmitContextReceipt] !== true ||
      typeof part.text !== 'string' ||
      !part.text.startsWith(prefix) ||
      !part.text.endsWith(suffix)
    ) {
      return [];
    }
    const segments = part[userPromptSubmitContextSegments];
    return Array.isArray(segments)
      ? (segments as string[])
      : [part.text.slice(prefix.length, -suffix.length)];
  });
}
