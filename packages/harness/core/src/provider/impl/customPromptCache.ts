/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロンプトキャッシュ（prompt caching）の「断点（breakpoint）」をプロバイダー/モデルの
// 方針に合わせて書き換える。
// - プロンプトキャッシュとは、毎ターン同じ先頭部分（システムプロンプトやツール定義）をサーバー側でキャッシュし、
//   コストとレイテンシを下げる仕組み（Anthropic の cache_control など）。どこまでをキャッシュするかを
//   メッセージ/ブロックに付ける cacheControl マーカーで指定する。
// - 呼び出し元: customModelProvider.ts の CustomModelProvider.inference()。
// - 方針値は customProviderConfig.ts の promptCache（モデル key → cacheControl）から取得する。

import type {
  ModelCacheControl,
  ModelPrompt,
  ModelStreamMessage,
} from '../modelStreamRequest.js';

// 【補足】文字列、または cacheControl を持ち得るブロックの配列。書き換え対象となる content の形。
type CacheableContent =
  | string
  | ReadonlyArray<{
      readonly type: string;
      readonly cacheControl?: ModelCacheControl;
    }>;

/**
 * 按 provider 缓存策略改写提示词断点。
 * cacheControl 缺省表示该模型不支持断点：清除上游已有标记；
 * 否则统一已有块断点及工具整体断点的 TTL，并在前置 system 的末个非空块补一个断点。
 * 无改写时返回原 prompt。
 *
 * 日本語（上の中国語コメントの訳）
 * provider のキャッシュ方針に従ってプロンプトのキャッシュ断点を書き換える。
 * cacheControl が未指定なら、そのモデルは断点をサポートしないことを意味するので、上流で付いていたマーカーを消す。
 * 指定されていれば、既存ブロックの断点とツール全体の断点の TTL（有効期間）を統一し、先頭側の system
 * メッセージの最後の非空ブロックに断点を 1 つ追加する。
 * 書き換えが無い場合は元の prompt をそのまま返す。
 * 【補足】入力の prompt は変更しない（イミュータブル）。変更があったときだけ配列をコピーする
 * copy-on-write 方式で、不要なオブジェクト生成を避けている。
 */
export function applyPromptCachePolicy(
  prompt: ModelPrompt,
  cacheControl: ModelCacheControl | undefined,
): ModelPrompt {
  let messages: ModelStreamMessage[] | undefined;
  prompt.messages.forEach((message, i) => {
    let next = rewriteContent(message, cacheControl);
    // 【補足】role === 'tool' のメッセージはメッセージ自体にも cacheControl を持てる（ツール定義全体の断点）。
    // 方針があれば上書き、無ければ分割代入の残余（rest）で cacheControl プロパティだけを取り除く。
    if (next.role === 'tool' && next.cacheControl) {
      if (cacheControl) {
        next = { ...next, cacheControl };
      } else {
        const { cacheControl: _dropped, ...rest } = next;
        next = rest;
      }
    }
    if (next === message) return;
    // 【補足】`??=` は「左辺が null/undefined のときだけ代入」。最初の変更時に 1 回だけコピーを作る。
    messages ??= prompt.messages.slice();
    messages[i] = next;
  });
  if (cacheControl) {
    const system = markSystemTail(messages ?? prompt.messages, cacheControl);
    if (system) {
      messages ??= prompt.messages.slice();
      messages[system.index] = system.message;
    }
  }
  return messages ? { ...prompt, messages } : prompt;
}

// 【補足】メッセージ内の各ブロックの cacheControl を方針値で上書き（または削除）する。
// ジェネリクス `M extends {...}` で、入力と同じ具体的なメッセージ型のまま返せるようにしている。
// 文字列 content や断点の無いメッセージは同一オブジェクトを返す（呼び出し側の `next === message` 判定用）。
function rewriteContent<M extends { readonly content: CacheableContent }>(
  message: M,
  cacheControl: ModelCacheControl | undefined,
): M {
  const { content } = message;
  if (typeof content === 'string') return message;
  if (!content.some((block) => block.cacheControl)) return message;
  return {
    ...message,
    content: content.map((block) => {
      if (!block.cacheControl) return block;
      if (cacheControl) return { ...block, cacheControl };
      const { cacheControl: _dropped, ...rest } = block;
      return rest;
    }),
  };
}

// 【補足】先頭に連続する system メッセージのうち最後のものを探し、その最後の非空テキストブロックに断点を付ける。
// 例: [system, system, user, ...] なら index=1 の system が対象。文字列 content はブロック配列に変換してから付与する。
// これにより「システムプロンプト全体」がキャッシュ対象になる。
function markSystemTail(
  messages: readonly ModelStreamMessage[],
  cacheControl: ModelCacheControl,
): { index: number; message: ModelStreamMessage } | undefined {
  const end = messages.findIndex((message) => message.role !== 'system');
  const index = (end < 0 ? messages.length : end) - 1;
  const system = messages[index];
  if (system?.role !== 'system') return undefined;
  const blocks =
    typeof system.content === 'string'
      ? [{ type: 'text' as const, text: system.content }]
      : system.content;
  const tail = blocks.findLastIndex((block) => block.text.length > 0);
  if (tail < 0) return undefined;
  return {
    index,
    message: {
      role: 'system',
      content: blocks.map((block, i) =>
        i === tail ? { ...block, cacheControl } : block,
      ),
    },
  };
}
