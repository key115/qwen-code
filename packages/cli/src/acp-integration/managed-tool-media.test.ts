/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-tool-media.ts の managedToolResponseMediaBytes() の単体テスト。
// Managed Runtime（デーモン管理下の外部ツール実行環境）からのツール実行結果を、上限付きの
// ACP パイプ（NDJSON の 1 フレーム上限）へ送る前に検証し、含まれるインラインメディア
// （画像・音声・動画・PDF の base64）のバイト数を数える関数。
// 呼び出し元: packages/cli/src/serve/managed-runtime-provider-protocol.ts。
// 検証している性質:
//  - 数えるのは「確定済み結果の llmContent 直下」の inlineData だけ（progress・表示用・入れ子は対象外）
//  - base64 は正準形（canonical: 長さが 4 の倍数、余りビット 0、URL-safe 文字や改行なし）のみ許可
//  - MIME は image/audio/video/* と application/pdf のみ
//  - JSON 全体のサイズ上限と、配列長・入れ子の深さの構造上限を超えたら例外
import { describe, expect, it } from 'vitest';
import {
  managedToolResponseMediaBytes,
  MAX_MANAGED_MEDIA_RESPONSE_BYTES,
} from './managed-tool-media.js';

// 【補足】inlineData を 1 つ含む成功済みのツール実行結果を作るヘルパー。
// 'AQ==' は 1 バイト（0x01）の base64 で、文字数 4 がメディアバイト数として数えられる。
function execution(data = 'AQ==', mimeType = 'image/png') {
  return {
    executionStatus: 'success',
    result: {
      llmContent: [{ inlineData: { data, mimeType } }],
      returnDisplay: 'image',
    },
  };
}

describe('managed tool media wire validation', () => {
  it.each(['execute', 'status', 'cancel'] as const)(
    'accounts only direct inline media in %s results',
    (operation) => {
      // 【補足】execute は結果そのもの、status / cancel は { state: 'settled', result } で包まれる。
      // どちらでも直下のメディア 4 文字だけが数えられ、postHook 内の inlineData は数えない。
      // it.each は配列の各値でテストを繰り返すパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
      const result = execution();
      const wrapped =
        operation === 'execute'
          ? result
          : { state: 'settled', result, progress: [] };
      expect(managedToolResponseMediaBytes(wrapped, operation)).toBe(4);
      expect(
        managedToolResponseMediaBytes(
          { ...wrapped, postHook: { inlineData: { data: 'AQ==' } } },
          operation,
        ),
      ).toBe(4);
    },
  );

  it('does not exempt progress, display, nested contents, or unsettled results', () => {
    // 【補足】未確定（executing）の結果や、progress・returnDisplay・functionResponse 内に入れ子に
    // なったメディアは「メディア枠」として計上しない（0 を返す）。計上されたバイトは通常のテキスト
    // 容量の例外扱いを受けるので、対象を直下の確定結果に限定している。
    expect(
      managedToolResponseMediaBytes(
        { state: 'executing', result: execution() },
        'status',
      ),
    ).toBe(0);
    const result = execution();
    expect(
      managedToolResponseMediaBytes(
        {
          executionStatus: 'success',
          result: {
            llmContent: { functionResponse: result },
            returnDisplay: result,
          },
          progress: [result],
        },
        'execute',
      ),
    ).toBe(0);
  });

  it.each([
    'AR==',
    'AQ=',
    'AQ===',
    'A===',
    'AQ==\n',
    'AQ==AQ==',
    '-_==',
    'ABCD=',
    'A',
  ])('rejects invalid or noncanonical base64 %j', (data) => {
    // 【補足】余りビットが 0 でない（'AR=='）、パディング数の誤り、改行付き、連結、
    // URL-safe 文字（'-_'）、長さ不正などをすべて 'invalid inline media' で拒否する。
    expect(() =>
      managedToolResponseMediaBytes(execution(data), 'execute'),
    ).toThrow('invalid inline media');
  });

  it.each(['execute', 'status', 'cancel'] as const)(
    'preserves native empty media in %s results with zero media bytes',
    (operation) => {
      // 【補足】空文字列のデータ（0 バイトのメディア）は正当として通し、0 バイトと数える。
      for (const mime of ['audio/wav', 'video/mp4', 'application/pdf']) {
        const result = execution('', mime);
        const wrapped =
          operation === 'execute'
            ? result
            : { state: 'settled', result, progress: [] };
        expect(managedToolResponseMediaBytes(wrapped, operation)).toBe(0);
      }
    },
  );

  it.each([
    'image/jpeg',
    'image/png',
    'image/webp',
    'audio/mpeg',
    'video/mp4',
    'application/pdf',
  ])('permits native media MIME %s', (mime) => {
    // 【補足】許可された MIME タイプでは 'AQID'（3 バイト）の 4 文字が数えられる。
    expect(
      managedToolResponseMediaBytes(execution('AQID', mime), 'execute'),
    ).toBe(4);
  });

  it('rejects malformed inline parts and non-media MIME', () => {
    // 【補足】inlineData が null、data が文字列でない、mimeType 欠落、text/plain のような
    // メディア以外の MIME は不正として例外にする。
    for (const inlineData of [
      null,
      { data: 1, mimeType: 'image/png' },
      { data: 'AQ==' },
      { data: 'AQ==', mimeType: 'text/plain' },
    ]) {
      expect(() =>
        managedToolResponseMediaBytes(
          {
            executionStatus: 'success',
            result: { llmContent: { inlineData } },
          },
          'execute',
        ),
      ).toThrow('invalid inline media');
    }
  });

  it('preserves ordinary JSON omission and local ACP text capacity', () => {
    // 【補足】undefined のフィールドは JSON 化で省略されるだけで問題にならず、9 MiB の通常テキストも
    // 上限内なら通る（メディアは 0）。テキスト結果の既存の容量を狭めていないことの確認。
    expect(
      managedToolResponseMediaBytes(
        {
          executionStatus: 'success',
          result: { llmContent: 'x'.repeat(9 * 1024 * 1024), error: undefined },
          postHook: undefined,
        },
        'execute',
      ),
    ).toBe(0);
  });

  it('bounds combined wire bytes including a first PDF page larger than the normal page budget', () => {
    // 【補足】28 MiB のメディアがそのまま数えられること、そして JSON 全体のバイト数が
    // MAX_MANAGED_MEDIA_RESPONSE_BYTES ちょうどなら通り、1 バイト超えると 'size limit' で拒否される
    // 境界値を確認する。overhead は llmContent 以外の JSON 部分のバイト数。
    const result = execution('AAAA'.repeat(7 * 1024 * 1024));
    expect(managedToolResponseMediaBytes(result, 'execute')).toBe(
      28 * 1024 * 1024,
    );
    const overhead = Buffer.byteLength(
      JSON.stringify({
        ...result,
        result: { ...result.result, llmContent: '' },
      }),
    );
    const boundary = {
      ...result,
      result: {
        ...result.result,
        llmContent: 'x'.repeat(MAX_MANAGED_MEDIA_RESPONSE_BYTES - overhead),
      },
    };
    expect(managedToolResponseMediaBytes(boundary, 'execute')).toBe(0);
    boundary.result.llmContent += 'x';
    expect(() => managedToolResponseMediaBytes(boundary, 'execute')).toThrow(
      'size limit',
    );
  });

  it('refuses unsafe ACP structure before a large result can poison the pipe', () => {
    // 【補足】配列要素数（4097 個）や入れ子の深さ（64 段）が ACP の構造上限を超える結果は、
    // パイプに流して受信側の解析を壊す（poison）前に 'structure limits' で拒否する。
    const result = execution();
    expect(() =>
      managedToolResponseMediaBytes(
        { ...result, progress: Array(4097).fill(null) },
        'execute',
      ),
    ).toThrow('structure limits');
    let nested: unknown = 'leaf';
    for (let index = 0; index < 64; index++) nested = { nested };
    expect(() =>
      managedToolResponseMediaBytes({ ...result, nested }, 'execute'),
    ).toThrow('structure limits');
  });
});
