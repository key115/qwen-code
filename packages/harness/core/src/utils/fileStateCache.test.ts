/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import {
  cloneFileStateCache,
  createFileStateCacheWithSizeLimit,
  createToolFileStateCache,
  isFileContentInContext,
  isFullFileRead,
  isSameFileContent,
  mergeFileStateCaches,
  type FileState,
  trackFileStateResult,
  markFileStateResultPartial,
} from './fileStateCache.js';

// 【補足】このファイルの役割: fileStateCache.ts の単体テスト。
// FileStateCache は「モデルがどのファイルをどこまで読んだか（読み取りベースライン）」を記録する
// LRU キャッシュで、Edit/Write ツールが「未読・部分読みのファイルを上書きしていないか」
// 「読んだ後にディスク上で変更されていないか」を判定する根拠になる。
// ツール用キャッシュ（createToolFileStateCache）は compactContent モードで、4096 バイトを超える本文は
// 保持せず SHA-256 ハッシュ（contentHash）と長さだけ残してメモリを節約する。
// ここでは「全文読みかどうか」の判定、圧縮後も同一性比較ができること、clone/merge で情報が失われないこと、
// 古い結果が新しい読み取りを上書きしないことを検証する。

// 【補足】テスト用の FileState を作るヘルパー。既定は「1 行目から limit なしで読んだ」＝全文読み。
// `Partial<FileState>` は全プロパティを省略可能にした型で、extra で一部だけ上書きできる。
// `...extra` はスプレッド構文（オブジェクトのプロパティを展開してマージ）。

const state = (content: string, extra: Partial<FileState> = {}): FileState => ({
  content,
  timestamp: 1,
  offset: 1,
  limit: undefined,
  ...extra,
});

describe('file read baselines', () => {
  // 【補足】isFullFileRead の判定規則:
  // - offset が 2 以上（途中から読んだ）や isPartialView（自動注入で一部しか見ていない）は全文ではない
  // - limit 指定時は「読んだ内容の行数 < limit」なら最後まで読めたとみなす（'a' は 1 行 < 2 なので true）
  // - 内容が空文字だと本当に空ファイルか判別できないので、保守的に false（contentLength があっても同じ）
  // また contentNotInModelContext（内容がモデルのコンテキストに入っていない）なら isFileContentInContext は false。
  it('recognizes default first-line reads and conservatively handles ranges', () => {
    expect(isFullFileRead(state('a'))).toBe(true);
    expect(isFullFileRead(state('a', { offset: 2 }))).toBe(false);
    expect(isFullFileRead(state('a', { limit: 2 }))).toBe(true);
    expect(isFullFileRead(state('a', { limit: 1 }))).toBe(false);
    expect(isFullFileRead(state('', { limit: 2 }))).toBe(false);
    expect(isFullFileRead(state('', { limit: 2, contentLength: 5000 }))).toBe(
      false,
    );
    expect(isFullFileRead(state('a', { isPartialView: true }))).toBe(false);
    expect(
      isFileContentInContext(state('a', { contentNotInModelContext: true })),
    ).toBe(false);
  });

  // 【補足】8192 バイトの大きなファイルは compactContent により content が '' になるが、
  // contentHash（指紋）が残るので isSameFileContent で元テキストと比較できる。
  // メタデータだけ更新して set し直しても、clone（別オブジェクトとして複製され、元に影響しない）や
  // merge を経ても、指紋が失われないことを確認する。
  // `!`（非 null アサーション）は「undefined ではない」とコンパイラに伝える TypeScript 構文。
  it('retains large-file fingerprints through metadata updates and cloning', () => {
    const cache = createToolFileStateCache();
    const text = 'a'.repeat(8192);
    cache.set('/file', state(text));
    expect(cache.get('/file')!.content).toBe('');
    cache.set('/file', {
      ...cache.get('/file')!,
      contentNotInModelContext: true,
    });
    const cloned = cloneFileStateCache(cache);
    expect(cloned.compactContent).toBe(true);
    expect(cloned.get('/file')).not.toBe(cache.get('/file'));
    expect(isSameFileContent(cloned.get('/file')!, text)).toBe(true);
    expect(isSameFileContent(cloned.get('/file')!, '')).toBe(false);
    cloned.set('/file', {
      ...cloned.get('/file')!,
      contentNotInModelContext: false,
    });
    expect(cache.get('/file')!.contentNotInModelContext).toBe(true);
    expect(
      isSameFileContent(
        mergeFileStateCaches(cache, cloned).get('/file')!,
        text,
      ),
    ).toBe(true);
  });

  // 【補足】it.each でパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
  // 5000 文字 + '\nb'（2 行）の大きな内容を各種読み取り範囲で登録し、本文が圧縮で消えた後も
  // 「全文読みか」の判定（full）が timestamp 更新・clone・merge を経て変わらないことを検証する。
  // limit: 3 なら行数 2 < 3 で本来は全文だが、圧縮で本文が '' になるため判定は保守的に false になる。
  // 全文読みの場合はさらに markFileStateResultPartial で「部分表示」に格下げできることも確認する。
  it.each([
    { offset: 1, limit: undefined, isPartialView: false, full: true },
    { offset: 1, limit: 3, isPartialView: false, full: false },
    { offset: 1, limit: 2, isPartialView: false, full: false },
    { offset: 2, limit: undefined, isPartialView: false, full: false },
    { offset: 1, limit: undefined, isPartialView: true, full: false },
  ])(
    'preserves compacted read completeness through cache operations ($offset, $limit, $isPartialView)',
    ({ offset, limit, isPartialView, full }) => {
      const cache = createToolFileStateCache();
      cache.set(
        '/file',
        state(`${'a'.repeat(5000)}\nb`, { offset, limit, isPartialView }),
      );
      expect(cache.get('/file')!.content).toBe('');
      expect(isFullFileRead(cache.get('/file')!)).toBe(full);
      cache.set('/file', { ...cache.get('/file')!, timestamp: 2 });
      const cloned = cloneFileStateCache(cache);
      const merged = mergeFileStateCaches(createToolFileStateCache(), cloned);
      expect(isFullFileRead(merged.get('/file')!)).toBe(full);
      expect(isFileContentInContext(merged.get('/file')!)).toBe(full);
      if (full) {
        markFileStateResultPartial(trackFileStateResult({}, merged, '/file'));
        expect(isFullFileRead(merged.get('/file')!)).toBe(false);
      }
      cache.set('/file', state('changed', { limit: 1 }));
      expect(isFullFileRead(cache.get('/file')!)).toBe(false);
    },
  );

  // 【補足】(1) サイズ上限付きキャッシュ（添付ファイル用、compactContent=false）は大きな本文もそのまま保持する。
  // (2) keepContent: true の項目は圧縮されず、content: '' で更新されても（ハッシュが同じなら）前の本文を保つ。
  // (3) keepContent は以後の set でも引き継がれる（sticky）が、内容が変わったら古い本文ではなく新しい内容を保持する。
  it('preserves attachment bodies and sticky keepContent without retaining stale content', () => {
    const text = 'a'.repeat(8192);
    const attachments = createFileStateCacheWithSizeLimit(100);
    attachments.set('/file', state(text));
    expect(attachments.get('/file')!.content).toBe(text);
    const tools = createToolFileStateCache();
    tools.set('/file', state(text, { keepContent: true }));
    tools.set('/file', { ...tools.get('/file')!, content: '' });
    expect(tools.get('/file')!.content).toBe(text);
    tools.set('/file', state('changed'));
    expect(tools.get('/file')!.keepContent).toBe(true);
    expect(isSameFileContent(tools.get('/file')!, 'changed')).toBe(true);
    expect(isSameFileContent(tools.get('/file')!, text)).toBe(false);
  });

  // 【補足】比較時は先頭の BOM（\uFEFF）を除去し CRLF を LF に正規化するので、'\uFEFFa\r\nb' と 'a\nb' は同一。
  // ツール用キャッシュの上限は 5000 件なので、150 件追加しても最初の項目は LRU で追い出されない。
  // 別インスタンスのキャッシュとは状態を共有しないことも確認する。
  it('normalizes BOM and CRLF for comparisons and retains more than 100 tool records', () => {
    const cache = createToolFileStateCache();
    cache.set('/first', state('\uFEFFa\r\nb'));
    for (let i = 0; i < 150; i++) cache.set(`/file-${i}`, state('x'));
    expect(isSameFileContent(cache.get('/first')!, 'a\nb')).toBe(true);
    const other = createToolFileStateCache();
    expect(other.get('/first')).toBeUndefined();
  });
  // 【補足】trackFileStateResult はツール結果オブジェクトと、その時点のキャッシュ項目を WeakMap で紐付ける。
  // その後に新しい Read で項目が置き換わった場合、古い結果に対して markFileStateResultPartial を呼んでも
  // 新しい項目を「部分表示」で上書きしてはいけない（後から来た古い情報で最新の状態を壊さないため）。
  it('does not let an older truncated output overwrite a newer Read', () => {
    const cache = createToolFileStateCache();
    cache.set('/file', state('old'));
    const oldResult = trackFileStateResult({}, cache, '/file');
    cache.set('/file', state('new'));
    markFileStateResultPartial(oldResult);
    expect(cache.get('/file')?.content).toBe('new');
    expect(cache.get('/file')?.isPartialView).toBeUndefined();
  });
});
