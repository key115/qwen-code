/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import { REATTACH_BOUNDARY_METADATA } from '../services/image-payload-references.js';
import { AUTO_MEMORY_SNAPSHOT_METADATA } from '../core/environmentContext.js';

export { AUTO_MEMORY_SNAPSHOT_METADATA } from '../core/environmentContext.js';

// 【補足】このファイルの役割: 自動メモリの「カタログ」（利用可能なメモリ一覧テキスト）を
// LLM へのリクエスト内容（Content[]: Gemini 形式の会話履歴）へ差し込む／取り除くユーティリティ群。
// 2 つの方式がある:
//   - スナップショット方式: カタログを履歴内の user メッセージの Part として保存し、
//     partMetadata の AUTO_MEMORY_SNAPSHOT_METADATA フラグで目印を付ける（履歴に残る）
//   - リクエスト専用方式（appendAutoMemoryContext）: 今回のリクエストのコピーにだけ付ける（履歴に残らない）
// 主な呼び出し元: packages/core/src/core/llm-chat.ts（getRequestHistoryForRoute 等）、
// packages/core/src/core/client.ts、packages/core/src/services/session-api-history.ts、
// 履歴を要約・圧縮する側（chatCompressionService.ts / sessionTitle.ts / sessionRecap.ts）は
// withoutAutoMemorySnapshots でカタログを除外してから使う。

// Keep an empty legacy catalog distinct from a disabled catalog so a live
// session can supersede the entries it already received.
// （「空」のレガシーカタログを「無効化された」カタログ（空文字）と区別しておく。こうすることで
// 実行中のセッションが、既に受け取ったエントリを空のカタログで上書き（置き換え）できる。）
export const EMPTY_AUTO_MEMORY_CATALOG =
  '<system-reminder>\nThe auto-memory catalog is empty.\n</system-reminder>';

/**
 * The newest marked catalog snapshot in `contents`, scanning back to the last
 * entry that carries one. Shared by the live request path and transcript
 * replay so both dedupe against the exact same part.
 *
 * 日本語
 * `contents` 内で目印付きの最新カタログスナップショットを返す。末尾から遡り、
 * スナップショットを持つ最後のエントリを探す。ライブのリクエスト経路とトランスクリプト再生
 * （replay）の両方で共有し、どちらも全く同じ Part を基準に重複排除できるようにする。
 *
 * 【補足】`findLast` は配列を末尾から探索する ES2023 のメソッド。見つからなければ undefined。
 */
export function findLatestAutoMemorySnapshot(
  contents: Content[],
): Part | undefined {
  for (let i = contents.length - 1; i >= 0; i--) {
    const latest = contents[i].parts?.findLast(
      (part) => part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true,
    );
    if (latest) return latest;
  }
  return undefined;
}

// 【補足】今回送るべき新しいスナップショット Part を作る。不要なら undefined。
// undefined になる条件:
//   - catalog が空文字（自動メモリ無効）
//   - 過去にスナップショットが一度も無く、カタログが「空」（送る意味がない）
//   - 直近スナップショットと全く同じテキスト（重複送信の回避。【推測】プロンプトキャッシュを無駄に崩さない効果もある）
// 先頭の英文（"full snapshot; supersedes ..."）で、これまでのカタログを置き換える全量版であることを
// モデルに伝えている。
export function getAutoMemorySnapshot(
  contents: Content[],
  catalog: string,
): Part | undefined {
  if (!catalog) return undefined;
  const latest = findLatestAutoMemorySnapshot(contents);
  if (!latest && catalog === EMPTY_AUTO_MEMORY_CATALOG) return undefined;
  const text =
    'Current memory catalog (full snapshot; supersedes all earlier memory catalogs):\n' +
    catalog;
  if (latest?.text === text) return undefined;
  return { text, partMetadata: { [AUTO_MEMORY_SNAPSHOT_METADATA]: true } };
}

// 【補足】スナップショット Part を contents に「破壊的に」追加する（戻り値なし）。
// 末尾が user メッセージならその parts に足し（user/model の交互順序を崩さないため）、
// そうでなければ新しい user メッセージとして push する。末尾要素は `...` スプレッドで
// 複製してから差し替えるので、元の Content オブジェクト自体は変更しない。
export function appendAutoMemorySnapshot(
  contents: Content[],
  snapshot: Part,
): void {
  const last = contents.at(-1);
  if (last?.role === 'user') {
    contents[contents.length - 1] = {
      ...last,
      parts: [...(last.parts ?? []), snapshot],
    };
  } else {
    contents.push({ role: 'user', parts: [snapshot] });
  }
}

// 【補足】スナップショット Part をすべて除いた新しい配列を返す（非破壊）。
// flatMap で 1 要素 → 0 or 1 要素に変換: 変化なしなら元オブジェクトをそのまま、
// 一部除去なら parts を差し替えた複製、全 Part がスナップショットならエントリごと削除。
// 要約・タイトル生成・圧縮など「会話本体だけ」を扱う処理で使う。
export function withoutAutoMemorySnapshots(contents: Content[]): Content[] {
  return contents.flatMap((content) => {
    const parts = content.parts?.filter(
      (part) => part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] !== true,
    );
    if (parts?.length === content.parts?.length) return [content];
    return parts?.length ? [{ ...content, parts }] : [];
  });
}

// 【補足】カタログを「今回のリクエストだけ」に付けた新しい配列を返す（非破壊、履歴には残らない）。
// カタログが空・無効なら元の配列をそのまま返す。
export function appendAutoMemoryContext(
  contents: Content[],
  catalog: string,
): Content[] {
  if (!catalog || catalog === EMPTY_AUTO_MEMORY_CATALOG) return contents;
  const last = contents.at(-1);
  // The catalog is request-only: stored history never reproduces it. Mark it
  // as a trailing volatile part so the provider cache passes anchor their
  // per-turn breakpoint *before* it — a breakpoint on a block no later request
  // contains can never be read back (issue #11627's invariant).
  //
  // 日本語
  // このカタログはリクエスト専用で、保存される履歴には決して再現されない。そこで末尾の
  // 揮発的（volatile）な Part として目印を付け、プロバイダーのキャッシュ処理（prompt cache の
  // ブレークポイント設定）がターンごとのブレークポイントをこの Part の「手前」に置くようにする。
  // 後続のどのリクエストにも含まれないブロックにブレークポイントを置いても、そのキャッシュは
  // 二度と読み戻せないため（issue #11627 の不変条件）。
  const part: Part = {
    text: catalog,
    partMetadata: { [REATTACH_BOUNDARY_METADATA]: true },
  };
  return last?.role === 'user'
    ? [
        ...contents.slice(0, -1),
        { ...last, parts: [...(last.parts ?? []), part] },
      ]
    : [...contents, { role: 'user', parts: [part] }];
}
