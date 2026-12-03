/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { describe, expect, it } from 'vitest';
import {
  appendAutoMemoryContext,
  appendAutoMemorySnapshot,
  EMPTY_AUTO_MEMORY_CATALOG,
  getAutoMemorySnapshot,
  withoutAutoMemorySnapshots,
} from './request-context.js';
import { REATTACH_BOUNDARY_METADATA } from '../services/image-payload-references.js';

// 【補足】このファイルの役割: request-context.ts（自動メモリのカタログを LLM リクエストの
// Content[] へ差し込む／取り除くユーティリティ）のユニットテスト。
//   - スナップショット方式（getAutoMemorySnapshot / appendAutoMemorySnapshot /
//     withoutAutoMemorySnapshots）: カタログを履歴に残す方式の重複排除・除去を検証
//   - リクエスト専用方式（appendAutoMemoryContext）: 入力配列を変更せず、末尾の user に
//     カタログ Part を付けた新配列を返すことを検証
// 本番の利用者: packages/core/src/core/llm-chat.ts、packages/core/src/core/client.ts。

const catalog = 'current memory catalog';
// The catalog part is request-only, so it must carry the volatile-boundary
// marker that keeps the providers' per-turn cache breakpoint off it.
// （カタログの Part はリクエスト専用なので、プロバイダーのターンごとのキャッシュ
// ブレークポイントがそこに置かれないようにする「揮発境界（volatile boundary）」の目印を
// 持っていなければならない。）
// 【補足】期待値を組み立てるヘルパー。appendAutoMemoryContext が付ける Part と同じ形。
const catalogPart = (text: string) => ({
  text,
  partMetadata: { [REATTACH_BOUNDARY_METADATA]: true },
});

describe('retained memory snapshots', () => {
  // 【補足】リトライ（同じカタログでの再送）時の重複排除と、既存の user Part の保持を検証する。
  // 手順: 1) カタログ A のスナップショットを履歴末尾の user に追加（新エントリは増えない）
  //       2) 同じ A を再度求めると undefined（最新スナップショットと同一なので送らない）
  //       3) B を追加した後は A が「最新と異なる」ので再び A のスナップショットが得られる
  //       4) 元の user オブジェクトの parts（画像含む）は変更されない（スプレッドで複製しているため）
  // 末尾の `!` は TypeScript の非 null アサーション（undefined でないとコンパイラに伝える。実行時チェックはない）。
  it('deduplicates retries against the latest surviving snapshot and preserves shared user parts', () => {
    const image = { inlineData: { mimeType: 'image/png', data: 'pixels' } };
    const user = { role: 'user', parts: [{ text: 'question' }, image] };
    const history: Content[] = [user];
    const first = getAutoMemorySnapshot(history, 'A')!;
    appendAutoMemorySnapshot(history, first);
    expect(history).toHaveLength(1);
    expect(user.parts).toHaveLength(2);
    expect(history[0].parts?.[1]).toBe(image);
    expect(getAutoMemorySnapshot(history, 'A')).toBeUndefined();
    const second = getAutoMemorySnapshot(history, 'B')!;
    appendAutoMemorySnapshot(history, second);
    expect(getAutoMemorySnapshot(history, 'A')).toEqual(first);
    expect(history[0].parts?.slice(-2)).toEqual([first, second]);
    expect(getAutoMemorySnapshot([user], 'A')).toEqual(first);
  });

  // 【補足】「空カタログ」は、過去にスナップショットが無ければ送らず（undefined）、
  // 既に何か送っている場合だけ「以前のカタログを置き換える」ために送られることを検証する。
  // 空文字 '' は「自動メモリ無効」を意味し、常に undefined になる。
  it('sends an empty legacy catalog only to supersede a previous snapshot', () => {
    expect(
      getAutoMemorySnapshot([], EMPTY_AUTO_MEMORY_CATALOG),
    ).toBeUndefined();
    const history: Content[] = [];
    const populated = getAutoMemorySnapshot(history, catalog)!;
    appendAutoMemorySnapshot(history, populated);
    const empty = getAutoMemorySnapshot(history, EMPTY_AUTO_MEMORY_CATALOG)!;
    expect(empty.text).toContain('supersedes all earlier memory catalogs');
    appendAutoMemorySnapshot(history, empty);
    expect(
      getAutoMemorySnapshot(history, EMPTY_AUTO_MEMORY_CATALOG),
    ).toBeUndefined();
    expect(getAutoMemorySnapshot(history, catalog)).toEqual(populated);
    expect(getAutoMemorySnapshot(history, '')).toBeUndefined();
  });

  // 【補足】withoutAutoMemorySnapshots が、目印（partMetadata）付きの Part だけを除去し、
  // テキストが同じでも目印の無い Part は残すこと、スナップショットだけのエントリはエントリごと
  // 消すこと、入力配列を変更しないこと（structuredClone で取った深いコピーと比較）を検証する。
  it('filters only marked parts and removes snapshot-only entries without mutating history', () => {
    const snapshot = getAutoMemorySnapshot([], 'catalog')!;
    const history: Content[] = [
      { role: 'user', parts: [{ text: snapshot.text }, snapshot] },
      { role: 'model', parts: [{ text: 'reply' }] },
      { role: 'user', parts: [snapshot] },
    ];
    const original = structuredClone(history);
    expect(withoutAutoMemorySnapshots(history)).toEqual([
      { role: 'user', parts: [{ text: snapshot.text }] },
      history[1],
    ]);
    expect(history).toEqual(original);
  });
});

describe('appendAutoMemoryContext', () => {
  // 【補足】入力 contents が変更されないこと（非破壊）、カタログが変わっても毎回入力から
  // 組み立て直されること、同じ入力なら同じ結果になること（冪等）、空・無効なカタログでは
  // 元の配列そのもの（toBe = 参照同一）が返ることを検証する。
  it('keeps input history unchanged across catalog revisions and repeated requests', () => {
    const contents: Content[] = [
      { role: 'user', parts: [{ text: 'earlier question' }] },
      { role: 'model', parts: [{ text: 'earlier answer' }] },
      { role: 'user', parts: [{ text: 'current question' }] },
    ];
    const original = structuredClone(contents);
    const first = appendAutoMemoryContext(contents, catalog);
    const updated = appendAutoMemoryContext(contents, 'updated catalog');
    expect(contents).toEqual(original);
    expect(first.slice(0, -1)).toEqual(original.slice(0, -1));
    expect(first.at(-1)?.parts).toEqual([
      { text: 'current question' },
      catalogPart(catalog),
    ]);
    expect(updated.at(-1)?.parts).toEqual([
      { text: 'current question' },
      catalogPart('updated catalog'),
    ]);
    expect(appendAutoMemoryContext(contents, catalog)).toEqual(first);
    expect(appendAutoMemoryContext(contents, '')).toBe(contents);
    expect(appendAutoMemoryContext(contents, EMPTY_AUTO_MEMORY_CATALOG)).toBe(
      contents,
    );
  });

  // 【補足】末尾が functionResponse（ツール実行結果）を含む user の場合、そのエントリの
  // 末尾にカタログを足すが、functionCall / functionResponse の Part 自体は同一参照のまま
  // 保たれる（ツール呼び出しとその応答のペアを壊さない）ことを検証する。
  it('places catalog data after tool responses without changing the tool pair', () => {
    const contents: Content[] = [
      {
        role: 'model',
        parts: [{ functionCall: { id: 'a', name: 'read_file', args: {} } }],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'a',
              name: 'read_file',
              response: { output: 'ok' },
            },
          },
        ],
      },
    ];
    const result = appendAutoMemoryContext(contents, catalog);
    expect(result[0]).toBe(contents[0]);
    expect(result[1].parts?.[0]).toBe(contents[1].parts?.[0]);
    expect(result[1].parts?.at(-1)).toEqual(catalogPart(catalog));
    expect(contents[1].parts).toHaveLength(1);
  });

  // 【補足】履歴が空、または末尾が model の場合は、カタログだけを持つ新しい user エントリを
  // 末尾に追加すること（入力配列自体の長さは変わらないこと）を検証する。
  it('uses a trailing user entry for empty history and a model tail', () => {
    const tail = { role: 'user', parts: [catalogPart(catalog)] };
    expect(appendAutoMemoryContext([], catalog)).toEqual([tail]);
    const contents: Content[] = [
      { role: 'model', parts: [{ text: 'answer' }] },
    ];
    expect(appendAutoMemoryContext(contents, catalog)).toEqual([
      ...contents,
      tail,
    ]);
    expect(contents).toHaveLength(1);
  });
});
