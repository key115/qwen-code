/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: output-adapter.ts の convertOutcomeToMcpResult() の単体テスト。
// この関数は kernel-manager.ts が返す実行結果（NodeReplExecOutcome）を、MCP ツールの戻り値
// （content ブロックの配列 ＋ isError）に変換する。mcp-server.ts の `js` ツールから呼ばれ、結果は
// そのまま LLM のコンテキストに入るため、以下を検証する:
// - テキストを約 1 万トークン（MAX_MODEL_TEXT_TOKENS）以内に収め、切り詰めたら通知を付ける
// - 画像は枚数上限（MAX_MODEL_IMAGES）・1 枚あたりのバイト上限・MIME とバイト列の整合を検査する
// - 画像メタデータは対応する画像の直前に置き、画像が捨てられたらメタデータも出さない
// - エラー・タイムアウト時は isError を立て、復旧に必要な情報（code/details）を優先して残す
// カーネルは起動せず、outcome() で組み立てた疑似的な実行結果を入力にする。
import { describe, expect, it } from 'vitest';
import {
  convertOutcomeToMcpResult,
  MAX_MODEL_IMAGES,
  MAX_MODEL_TEXT_TOKENS,
} from './output-adapter.js';
import {
  estimateTextTokenUnits,
  TOKEN_ESTIMATE_UNITS_PER_TOKEN,
} from './tokenizer.js';
import type { NodeReplExecOutcome } from './kernel-manager.js';

// 1x1 PNG.
// （1×1 ピクセルの PNG を base64 で表したもの）
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

// 【補足】必須の status と、テストごとに変えたい項目だけを渡して NodeReplExecOutcome を作るヘルパー。
// `Partial<T> & Pick<T, 'status'>` は「全項目省略可。ただし status だけは必須」という型
// （Java ならビルダーパターンで既定値を埋めるのに相当）。...partial で既定値を上書きする。
function outcome(
  partial: Partial<NodeReplExecOutcome> & Pick<NodeReplExecOutcome, 'status'>,
): NodeReplExecOutcome {
  return {
    events: [],
    rawTextTruncated: false,
    imagesDropped: 0,
    stats: {
      durationMs: 1,
      generation: 1,
      pid: 123,
      droppedStaleFrames: 0,
      kernelReplaced: false,
      rawTextBytes: 0,
      imageCount: 0,
    },
    ...partial,
  } as NodeReplExecOutcome;
}

// 【補足】MCP 結果の content からテキストブロックだけを連結して返す。
function textOf(result: { content: Array<{ type: string; text?: string }> }) {
  return result.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('');
}

describe('convertOutcomeToMcpResult', () => {
  // 【補足】巨大なメッセージ・スタック・出力があっても、エラーの code と details（LLM が復旧判断に使う情報）が
  // 切り詰めで消えずに残り、全体がトークン上限内に収まることを確認する。
  it('keeps recovery details ahead of a large stack and inside the output budget', () => {
    const result = convertOutcomeToMcpResult(
      outcome({
        status: 'error',
        error: {
          name: 'ComputerUseError',
          message: 'Verification failed'.repeat(10000),
          code: 'verification_failed',
          details:
            "{ action: { performed: true }, verification: { reason: 'value_mismatch' } }",
          stack: 'stack '.repeat(10000),
        },
        events: [{ type: 'text', kind: 'write', text: 'noise '.repeat(10000) }],
      }),
    );
    const text = textOf(result);
    expect(result.isError).toBe(true);
    expect(text).toContain('Code: verification_failed');
    expect(text).toContain('performed: true');
    expect(text).toContain('value_mismatch');
    expect(estimateTextTokenUnits(text)).toBeLessThanOrEqual(
      MAX_MODEL_TEXT_TOKENS * TOKEN_ESTIMATE_UNITS_PER_TOKEN,
    );
  });

  // 【補足】正常終了時は isError を付けない（undefined）。MCP では isError: true がツール失敗を意味する。
  it('maps write text to a text content block, no isError on ok', () => {
    const result = convertOutcomeToMcpResult(
      outcome({
        status: 'ok',
        events: [{ type: 'text', kind: 'write', text: 'hello' }],
      }),
    );
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('hello');
  });

  // 【補足】画像イベントは MCP の image ブロック（base64 データと MIME タイプ）に変換される。
  it('maps an image event to an image content block', () => {
    const result = convertOutcomeToMcpResult(
      outcome({
        status: 'ok',
        events: [{ type: 'image', data: PNG_BASE64, mimeType: 'image/png' }],
      }),
    );
    const image = result.content.find((b) => b.type === 'image') as
      | { type: 'image'; data: string; mimeType: string }
      | undefined;
    expect(image).toBeDefined();
    expect(image?.mimeType).toBe('image/png');
    expect(image?.data).toBe(PNG_BASE64);
  });

  // 【補足】メタデータは '[image metadata] …' というテキストブロックとして、対応する画像の直前に置かれる。
  it('places image metadata immediately before the image', () => {
    const result = convertOutcomeToMcpResult(
      outcome({
        status: 'ok',
        events: [
          {
            type: 'image',
            data: PNG_BASE64,
            mimeType: 'image/png',
            metadata: '{"width":1,"height":1,"coordinateSpace":"css-pixels"}',
          },
        ],
      }),
    );

    expect(result.content).toEqual([
      {
        type: 'text',
        text: '[image metadata] {"width":1,"height":1,"coordinateSpace":"css-pixels"}\n',
      },
      { type: 'image', data: PNG_BASE64, mimeType: 'image/png' },
    ]);
  });

  // 【補足】it.each は同じテストを引数を変えて複数回実行する（JUnit の @ParameterizedTest 相当）。
  // 巨大なテキストが画像の前・後どちらにあっても、メタデータはテキスト用の予算とは独立に保持されること、
  // そしてメタデータの有無がテキスト部分の切り詰め結果に影響しないことを確認する。
  it.each(['before', 'after'])(
    'preserves image metadata with oversized prose %s the image',
    (position) => {
      const metadata = JSON.stringify({ label: '界'.repeat(20000) });
      const text = {
        type: 'text' as const,
        kind: 'write' as const,
        text: 'x'.repeat(500_000),
      };
      const image = {
        type: 'image' as const,
        data: PNG_BASE64,
        mimeType: 'image/png',
        metadata,
      };
      const result = convertOutcomeToMcpResult(
        outcome({
          status: 'ok',
          events: position === 'before' ? [text, image] : [image, text],
        }),
      );
      const imageIndex = result.content.findIndex((b) => b.type === 'image');
      expect(imageIndex).toBeGreaterThan(0);
      expect(result.content[imageIndex - 1]).toEqual({
        type: 'text',
        text: `[image metadata] ${metadata}\n`,
      });
      expect(textOf(result)).toContain('truncated');
      const imageWithoutMetadata = {
        type: 'image' as const,
        data: PNG_BASE64,
        mimeType: 'image/png',
      };
      const withoutMetadata = convertOutcomeToMcpResult(
        outcome({
          status: 'ok',
          events:
            position === 'before'
              ? [text, imageWithoutMetadata]
              : [imageWithoutMetadata, text],
        }),
      );
      expect(textOf(result).replace(`[image metadata] ${metadata}\n`, '')).toBe(
        textOf(withoutMetadata),
      );
    },
  );

  // 【補足】画像が上限枚数を 1 枚超えたとき、上限内の画像は [メタデータ, 画像] の順で対になって並び、
  // 省かれた画像のメタデータは出力されないことを確認する。
  it('keeps metadata paired only with images inside the output count limit', () => {
    const result = convertOutcomeToMcpResult(
      outcome({
        status: 'ok',
        events: Array.from({ length: MAX_MODEL_IMAGES + 1 }, (_, index) => ({
          type: 'image' as const,
          data: PNG_BASE64,
          mimeType: 'image/png',
          metadata: JSON.stringify({ index }),
        })),
      }),
    );
    for (let index = 0; index < MAX_MODEL_IMAGES; index++) {
      expect(result.content[index * 2]).toEqual({
        type: 'text',
        text: `[image metadata] ${JSON.stringify({ index })}\n`,
      });
      expect(result.content[index * 2 + 1]).toEqual({
        type: 'image',
        data: PNG_BASE64,
        mimeType: 'image/png',
      });
    }
    expect(textOf(result)).not.toContain(
      JSON.stringify({ index: MAX_MODEL_IMAGES }),
    );
    expect(textOf(result)).toContain('1 image(s) omitted');
  });

  // 【補足】PNG のバイト列なのに image/jpeg と宣言された画像は拒否する（宣言を信用しない）。
  // 誤った MIME の画像をモデル API に送るとリクエスト自体が失敗しうるため。拒否時はメタデータも出さない。
  it('rejects an image whose bytes do not match the declared MIME', () => {
    const result = convertOutcomeToMcpResult(
      outcome({
        status: 'ok',
        events: [
          {
            type: 'image',
            data: PNG_BASE64,
            mimeType: 'image/jpeg',
            metadata: '{"rejected":true}',
          },
        ],
      }),
    );
    expect(result.content.some((b) => b.type === 'image')).toBe(false);
    expect(textOf(result)).toContain('image rejected');
    expect(textOf(result)).not.toContain('rejected":true');
  });

  // 【補足】ok 以外の状態は isError: true にまとめ、先頭に [node_repl <状態>] の注記を付ける。
  it('folds non-ok status into isError with a leading status note', () => {
    const result = convertOutcomeToMcpResult(
      outcome({
        status: 'error',
        error: { name: 'TypeError', message: 'boom' },
      }),
    );
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toContain('[node_repl error]');
    expect(text).toContain('boom');
  });

  // 【補足】タイムアウトも isError: true になり、注記に timeout という状態名が残る。
  it('marks timeout as isError and preserves the status label', () => {
    const result = convertOutcomeToMcpResult(
      outcome({
        status: 'timeout',
        error: { name: 'Error', message: 'exceeded' },
      }),
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('[node_repl timeout]');
  });

  it('truncates very large text and appends a truncation notice', () => {
    const huge = 'x'.repeat(500_000); // ~2.5M token-units >> 200k budget （約 250 万単位で、予算 20 万単位を大きく超える）
    const result = convertOutcomeToMcpResult(
      outcome({
        status: 'ok',
        events: [{ type: 'text', kind: 'write', text: huge }],
      }),
    );
    const text = textOf(result);
    expect(text.length).toBeLessThan(huge.length);
    expect(text).toContain('truncated');
  });

  // 【補足】imagesDropped はカーネル側（kernel-manager.ts）で既に捨てられた画像の数。それを通知文で伝える。
  it('surfaces a dropped-images notice', () => {
    const result = convertOutcomeToMcpResult(
      outcome({ status: 'ok', imagesDropped: 3 }),
    );
    expect(textOf(result)).toContain('3 image(s) dropped');
  });

  // 【補足】出力が何もなくても、「出力なし」を伝えるテキストブロックを必ず 1 つ返す。
  it('always returns at least one content block with real guidance', () => {
    const result = convertOutcomeToMcpResult(outcome({ status: 'ok' }));
    expect(result.content.length).toBeGreaterThanOrEqual(1);
    // Must not be an empty text block — several model APIs reject those, and it
    // gives the model no signal that the cell succeeded silently.
    // （空のテキストブロックであってはならない。複数のモデル API が空ブロックを拒否するうえ、
    //   セルが出力なしで成功したことがモデルに伝わらないため）
    const text = textOf(result);
    expect(text.trim().length).toBeGreaterThan(0);
    expect(text).toMatch(/no output/i);
  });

  // 【補足】20 枚の画像のうち上限 8 枚だけ返し、残り 12 枚は省略した旨を通知する。
  it('caps the number of emitted images and reports the omissions', () => {
    const events = Array.from({ length: 20 }, () => ({
      type: 'image' as const,
      data: PNG_BASE64,
      mimeType: 'image/png',
    }));
    const result = convertOutcomeToMcpResult(outcome({ status: 'ok', events }));
    const images = result.content.filter((b) => b.type === 'image');
    expect(images.length).toBe(8); // MAX_MODEL_IMAGES （画像の最大枚数）
    expect(textOf(result)).toMatch(/12 image\(s\) omitted/);
  });

  it('rejects a single image above the per-image byte cap', () => {
    // A valid PNG header followed by >4 MiB of payload.
    // （正しい PNG ヘッダーの後に 4MiB 超のデータを続けた画像。MIME 判定は通るがサイズ上限で拒否される）
    const header = Buffer.from(PNG_BASE64, 'base64');
    const big = Buffer.concat([header, Buffer.alloc(5 * 1024 * 1024)]);
    const result = convertOutcomeToMcpResult(
      outcome({
        status: 'ok',
        events: [
          {
            type: 'image',
            data: big.toString('base64'),
            mimeType: 'image/png',
            metadata: '{"tooLarge":true}',
          },
        ],
      }),
    );
    expect(result.content.some((b) => b.type === 'image')).toBe(false);
    expect(textOf(result)).toMatch(/exceeds/);
    expect(textOf(result)).not.toContain('tooLarge');
  });

  // 【補足】切り詰め・画像破棄・画像省略の通知がすべて同時に出ても、通知文の分まで含めて
  // テキスト全体がトークン上限内に収まることを確認する（通知文自体も予算から差し引く必要がある）。
  it('keeps prose within the token budget when every notice fires', () => {
    const huge = 'x'.repeat(400_000);
    const events = [
      { type: 'text' as const, kind: 'write' as const, text: huge },
      ...Array.from({ length: 20 }, () => ({
        type: 'image' as const,
        data: PNG_BASE64,
        mimeType: 'image/png',
      })),
    ];
    const result = convertOutcomeToMcpResult(
      outcome({
        status: 'error',
        events,
        rawTextTruncated: true,
        imagesDropped: 2,
        error: { name: 'Error', message: 'boom' },
      }),
    );
    const units = estimateTextTokenUnits(textOf(result));
    expect(units).toBeLessThanOrEqual(
      MAX_MODEL_TEXT_TOKENS * TOKEN_ESTIMATE_UNITS_PER_TOKEN,
    );
    // All three notices present.
    // （3 種類の通知がすべて含まれている）
    expect(textOf(result)).toMatch(/truncated/);
    expect(textOf(result)).toMatch(/2 image\(s\) dropped/);
    expect(textOf(result)).toMatch(/omitted/);
  });

  // 【補足】絵文字などは UTF-16 で 2 コード単位（サロゲートペア: 上位 0xD800-0xDBFF ＋ 下位 0xDC00-0xDFFF）。
  // 文字列を途中で切ると片割れだけが残り、JSON 化や表示で文字化け・エラーになるため、
  // 切り詰め後の文字列に孤立したサロゲートがないことを 1 文字ずつ調べる。
  it('does not split a surrogate pair when capping an error message', () => {
    const result = convertOutcomeToMcpResult(
      outcome({
        status: 'error',
        error: { name: 'Error', message: '😀'.repeat(20_000) },
      }),
    );
    const text = textOf(result);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(i + 1);
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
        i++;
      } else {
        // No lone low surrogate either.
        // （孤立した下位サロゲートもあってはならない）
        expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
      }
    }
  });
});
