/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Cache Control 工具
 *
 * - getCacheControl()       : 构造 cache_control 对象（messages 层使用）
 * - addCacheBreakpoints()   : 在对话历史最后一条消息上注入 cache_control 断点
 *
 * System prompt 使用普通 text block，这里不设置 cache_control；自定义 provider
 * 按自身缓存策略补 system 断点并改写 TTL（provider/impl/customPromptCache.ts）。
 *
 * 日本語
 * Cache Control（プロンプトキャッシュ制御）ユーティリティ
 *
 * - getCacheControl()       : cache_control オブジェクトを作る（messages 層で使用）
 * - addCacheBreakpoints()   : 会話履歴の最後のメッセージに cache_control のブレークポイントを注入する
 *
 * システムプロンプトは通常の text ブロックを使い、ここでは cache_control を付けない。
 * カスタムプロバイダーは自分のキャッシュ戦略に従って system 側のブレークポイントを補い、
 * TTL を書き換える（provider/impl/customPromptCache.ts）。
 *
 * 【補足】このファイルの役割: プロンプトキャッシュ（prompt caching）とは、LLM API 側で
 * 「前回と同じ先頭部分」の処理結果を再利用し、料金と待ち時間を減らす仕組み。どこまでを
 * キャッシュするかの目印（ブレークポイント）をメッセージに付けるのがこのファイルの仕事。
 * 呼び出し元: protocol/provider/request-converter.ts（モデルへのリクエスト変換時）、
 * permissions/permission-modes/auto/classifier-invoke.ts（自動許可判定用の分類器呼び出し）。
 */

import type { CacheScope } from './types.js';
import type { ModelStreamMessage } from '../provider/modelStreamRequest.js';

// ---------------------------------------------------------------------------
// getCacheControl
// ---------------------------------------------------------------------------
// （cache_control オブジェクトの生成）

/** cache_control 块格式 （cache_control ブロックの形式。type は常に 'ephemeral'＝一時キャッシュ） */
export interface CacheControlEntry {
  type: 'ephemeral';
  ttl?: '1h';
  scope?: CacheScope;
}

/**
 * 构造 cache_control 对象。
 * scope='global' 仅在 1P global cache 模式下出现。
 *
 * 日本語
 * cache_control オブジェクトを作る。
 * scope='global' は 1P（ファーストパーティ）のグローバルキャッシュモードの時だけ付く。
 * 【補足】`...(条件 && { key: value })` は「条件が真のときだけプロパティを足す」JS の慣用句
 * （false をスプレッドしても何も足されない）。use1hTTL なら TTL を 1 時間に延ばす。
 */
export function getCacheControl(opts: {
  scope: CacheScope;
  use1hTTL: boolean;
}): CacheControlEntry {
  return {
    type: 'ephemeral',
    ...(opts.use1hTTL && { ttl: '1h' }),
    ...(opts.scope === 'global' && { scope: 'global' as const }),
  };
}

// ---------------------------------------------------------------------------
// addCacheBreakpoints
// ---------------------------------------------------------------------------
// （キャッシュブレークポイントの注入）

/** 只有当前支持的文本和图片块可以标记缓存断点。 （キャッシュブレークポイントを付けられるのは、現在対応しているテキストと画像のブロックだけ） */
const CACHEABLE_BLOCK_TYPES = new Set(['text', 'image']);

/**
 * Inject a prompt-cache breakpoint onto the last cacheable content block of
 * the last message in `messages`.
 *
 * The Anthropic / product API caches up to the most recently-marked block.
 * By marking the last cacheable block in the conversation history, each turn
 * can reuse the cache from the previous turn, dramatically reducing costs for
 * long conversations.
 *
 * Rules:
 * - 工具结果在消息整体上标记；其他消息只标记 text/image 块。
 * - If `skipCacheWrite` is true (fork / fire-and-forget mode), mark the
 *   second-to-last message instead so the current turn is NOT written to cache
 *   (avoiding polluting the cache with one-off branches).
 * - 非工具消息的字符串正文不添加断点；工具正文无论字符串或数组均保持原状。
 * - Returns a new array; input is not mutated.
 *
 *
 * 日本語
 * `messages` の最後のメッセージにある、キャッシュ可能な最後のコンテンツブロックに
 * プロンプトキャッシュのブレークポイントを注入する。
 *
 * Anthropic / 製品 API は、最も新しく印を付けたブロックまでをキャッシュする。会話履歴の最後の
 * キャッシュ可能ブロックに印を付けることで、各ターンが前のターンのキャッシュを再利用でき、
 * 長い会話でのコストを大幅に減らせる。
 *
 * ルール:
 * - ツール結果（role='tool'）はメッセージ全体に印を付ける。それ以外は text/image ブロックだけに付ける。
 * - `skipCacheWrite` が true（fork / 投げっぱなしモード）の場合は、最後から 2 番目のメッセージに
 *   印を付け、今回のターンをキャッシュに書き込まない（一度きりの分岐でキャッシュを汚さないため）。
 * - ツール以外のメッセージで本文が文字列の場合はブレークポイントを付けない。ツールの本文は
 *   文字列でも配列でもそのまま残す。
 * - 新しい配列を返す。入力は変更しない（イミュータブル）。
 *
 * @param messages - 已完成工具结果配对的标准请求消息
 * @param skipCacheWrite - When true, mark the penultimate message instead
 * （messages: ツール呼び出しと結果の対応付けが済んだ標準リクエストメッセージ /
 *   skipCacheWrite: true なら最後から 2 番目のメッセージに印を付ける）
 */
export function addCacheBreakpoints(
  messages: readonly ModelStreamMessage[],
  skipCacheWrite = false,
): ModelStreamMessage[] {
  if (messages.length === 0) return [];

  // Choose which message to mark
  // 印を付けるメッセージを選ぶ
  const targetIdx = skipCacheWrite ? messages.length - 2 : messages.length - 1;

  if (targetIdx < 0) return [...messages];

  const target = messages[targetIdx];
  if (target.role === 'tool') {
    const result = [...messages];
    result[targetIdx] = { ...target, cacheControl: { type: 'ephemeral' } };
    return result;
  }
  if (typeof target.content === 'string') return [...messages];

  // Find the last cacheable block (scanning from the end)
  // キャッシュ可能な最後のブロックを探す（末尾から走査）
  let lastCacheableIdx = -1;
  for (let i = target.content.length - 1; i >= 0; i--) {
    const block = target.content[i];
    if (block?.type && CACHEABLE_BLOCK_TYPES.has(block.type)) {
      lastCacheableIdx = i;
      break;
    }
  }

  if (lastCacheableIdx === -1) return [...messages];

  // 【補足】mark はジェネリック関数（<T extends ...> は Java の <T extends X> と同じ意味）。
  // 対象インデックスのブロックだけ cacheControl を付けたコピーに置き換える。
  // role ごとに分岐しているのは、ユニオン型のままでは content の型が一致せず代入できないため
  // （各 case で target の型が絞り込まれる）。
  const mark = <T extends { readonly type: string }>(blocks: readonly T[]) =>
    blocks.map((block, index) => index === lastCacheableIdx
      ? { ...block, cacheControl: { type: 'ephemeral' as const } }
      : block);
  const newMessages = [...messages];
  switch (target.role) {
    case 'system':
      if (typeof target.content !== 'string')
        newMessages[targetIdx] = { ...target, content: mark(target.content) };
      break;
    case 'user':
      if (typeof target.content !== 'string')
        newMessages[targetIdx] = { ...target, content: mark(target.content) };
      break;
    case 'assistant':
      if (typeof target.content !== 'string')
        newMessages[targetIdx] = { ...target, content: mark(target.content) };
      break;
    default:
      break;
  }
  return newMessages;
}
