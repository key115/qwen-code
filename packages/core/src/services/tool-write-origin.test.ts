/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildToolWriteOriginMeta,
  parseToolWriteOriginMeta,
} from './tool-write-origin.js';

// 【補足】このファイルの役割: tool-write-origin.ts の単体テスト。ACP の writeTextFile 要求の _meta に
// 付ける「どの組み込みツール（write_file / edit など）からの書き込みか」という印（marker）を、
// 作る側 buildToolWriteOriginMeta() と読む側 parseToolWriteOriginMeta() の両面から検証する。
// 読取側（packages/cli/src/serve/bridge-file-system-adapter.ts）はこの印を見て特別な書き込み経路を
// 許可するため、偽装された印や形の崩れた印を確実に拒否できることが重要。

describe('tool write origin metadata', () => {
  // 【補足】許可された 4 種類のツール名それぞれについて「作って読むと元に戻る」こと、
  // かつ既存の _meta の他のキー（ここでは bom）が消えずに残ることを確認する。
  it('round-trips each supported source', () => {
    for (const source of [
      'write_file',
      'edit',
      'notebook_edit',
      'shell_sed_edit',
    ] as const) {
      const meta = buildToolWriteOriginMeta({ bom: true }, source);
      expect(parseToolWriteOriginMeta(meta)).toBe(source);
      expect(meta?.['bom']).toBe(true);
    }
  });

  // 【補足】呼び出し元が渡した _meta に既に印（write_file）が入っていても、引数 source（edit）で
  // 上書きされることを確認する。呼び出し元による来歴（provenance）の偽装を防ぐための挙動。
  it('replaces caller-supplied provenance', () => {
    const meta = buildToolWriteOriginMeta(
      {
        'qwen-code/tool-write-origin': {
          version: 1,
          source: 'write_file',
        },
      },
      'edit',
    );

    expect(meta?.['qwen-code/tool-write-origin']).toEqual({
      version: 1,
      source: 'edit',
    });
  });

  // 【補足】it.each は配列の各要素でテストを繰り返す（JUnit の @ParameterizedTest 相当）。%j は値を
  // JSON 表記でテスト名に埋め込む。未定義・null・配列・未知のバージョン・未知のツール名・
  // 余計なキーあり・version 欠落のいずれも「ツール由来ではない」（undefined）と判定されること。
  it.each([
    undefined,
    null,
    [],
    { version: 2, source: 'write_file' },
    { version: 1, source: 'unknown' },
    { version: 1, source: 'write_file', extra: true },
    { source: 'write_file' },
  ])('rejects malformed marker %j', (marker) => {
    expect(
      parseToolWriteOriginMeta({
        'qwen-code/tool-write-origin': marker,
      }),
    ).toBeUndefined();
  });
});
