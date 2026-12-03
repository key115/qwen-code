/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import type { Part } from '@google/genai';
import type { Config } from '../config/config.js';
import { estimatePartChars } from '../services/compactionInputSlimming.js';
import {
  attachToolOutputProvenance,
  getToolOutputProvenance,
  measureToolOutput,
} from './tool-output-size.js';

// 【補足】このファイルの役割: tool-output-size.ts のテスト。
// - measureToolOutput(): ツール出力（モデルへ返す Part 群）の文字数と推定トークン数を測る。
//   この値はテレメトリや出力切り詰め（truncation.ts / tool-response-finalizer.ts）の判断材料になる。
// - attachToolOutputProvenance() / getToolOutputProvenance(): 出力に「どのツール呼び出しのものか」
//   という出自情報（provenance）を Symbol キーで見えない形で付け、後から取り出す。
// 推定トークン数は会話圧縮（compaction）用の estimatePartChars() と同じ前提（4 文字 ≒ 1 トークン、
// functionResponse の包み（wrapper）は最低 64 文字扱い）で計算されることを確認している。

describe('result-size provenance', () => {
  // 【補足】文字列・text Part・構造化された functionResponse・画像（inlineData）の測り方を確認する。
  // 画像の base64 文字列を文字数として数えると 10 万文字＝巨大な出力と誤判定されるため、
  // 画像は第 2 引数の「画像 1 枚あたりの推定トークン数」（ここでは 100）で数える。
  it('measures string, structured function responses and media without counting base64 characters', () => {
    expect(measureToolOutput('abcd')).toEqual({ chars: 4, estimatedTokens: 1 });
    expect(measureToolOutput([{ text: 'abcd' }, { text: 'efgh' }])).toEqual({
      chars: 8,
      estimatedTokens: 2,
    });
    const size = measureToolOutput([
      {
        functionResponse: {
          name: 'mcp',
          response: { output: { rows: [1, 2] } },
        },
      },
    ]);
    expect(size.chars).toBe(JSON.stringify({ rows: [1, 2] }).length);
    expect(size.estimatedTokens).toBeGreaterThan(16);
    expect(
      measureToolOutput(
        [{ inlineData: { mimeType: 'image/png', data: 'a'.repeat(100000) } }],
        100,
      ),
    ).toEqual({ chars: 0, estimatedTokens: 100 });
  });

  // 【補足】構造化レスポンスの中身（JSON 化した長さ）はこのモジュール側で計上し、
  // 共有の estimatePartChars() は包みの最低値（64）のまま変えないことを確認する。
  it('bills structured responses here, leaving the shared estimator at its wrapper floor', () => {
    const part = {
      functionResponse: { name: 'mcp', response: { output: { rows: [1, 2] } } },
    };
    // estimatePartChars backs compaction timing, tool-result retention,
    // microcompaction and /context, so this module must not widen it.
    //
    // 日本語
    // estimatePartChars は圧縮（compaction）を行うタイミング、ツール結果の保持、
    // マイクロ圧縮（microcompaction）、/context コマンドの表示の根拠になっているため、
    // このモジュールの都合でその推定値を広げてはならない。
    expect(estimatePartChars(part, 100)).toBe(64);
    const size = measureToolOutput([part]);
    expect(size.chars).toBe(JSON.stringify({ rows: [1, 2] }).length);
    expect(size.estimatedTokens).toBe(Math.ceil((64 + size.chars) / 4));
  });

  // 【補足】循環参照や BigInt など JSON.stringify が例外を投げる値でも計測が失敗しないこと。
  // ツール結果の計測で例外が出るとツール実行全体が失敗扱いになりかねないため。
  it('survives responses JSON.stringify cannot serialize', () => {
    const circular: Record<string, unknown> = { output: 'abcd' };
    circular['self'] = circular;
    const circularSize = measureToolOutput([
      { functionResponse: { name: 'mcp', response: circular } },
    ]);
    // Unserializable values must not fail the measurement: the string value is
    // still billed and the wrapper floor still applies.
    //
    // 日本語
    // シリアライズできない値があっても計測自体は失敗してはならない。文字列の値はそのまま計上され、
    // 包み（wrapper）の最低値も引き続き適用される。
    expect(circularSize.chars).toBe(4);
    expect(circularSize.estimatedTokens).toBe(Math.ceil((64 + 4) / 4));
    const bigintSize = measureToolOutput([
      { functionResponse: { name: 'mcp', response: { n: BigInt(1) } } },
    ]);
    expect(bigintSize.chars).toBe(0);
    expect(bigintSize.estimatedTokens).toBe(Math.ceil(64 / 4));
  });

  it('degrades to counted chars for parts the shared estimator cannot serialize', () => {
    // A part with no text/functionResponse reaches estimatePartChars's
    // JSON.stringify fallback, which throws on a circular structure.
    //
    // 日本語
    // text も functionResponse も持たない Part は estimatePartChars 内の JSON.stringify による
    // フォールバックに到達し、循環構造だとそこで例外が投げられる。
    const weird: Record<string, unknown> = { functionCall: { name: 'x' } };
    weird['self'] = weird;
    expect(measureToolOutput([weird as unknown as Part])).toEqual({
      chars: 0,
      estimatedTokens: 0,
    });
    // A throw mid-recursion (circular nested media part) keeps the outer
    // part's counted text as the estimate basis.
    //
    // 日本語
    // 再帰の途中で例外が出た場合（循環した入れ子のメディア Part）でも、外側の Part で
    // 数え終えたテキストを推定の基礎として残す。
    const nested: Record<string, unknown> = {};
    nested['self'] = nested;
    const size = measureToolOutput([
      {
        functionResponse: {
          name: 'mcp',
          response: { output: 'abcd' },
          parts: [nested],
        },
      } as unknown as Part,
    ]);
    expect(size.chars).toBe(4);
    expect(size.estimatedTokens).toBe(Math.ceil(4 / 4));
  });

  // 【補足】出自情報の扱いを 3 点確認する:
  //   1. スプレッド `{ ...part }` による浅いコピーでも出自情報が引き継がれる（Symbol キーも列挙コピーされるため）
  //   2. JSON.stringify には出ない ＝ モデルへ送る通信データ（wire）に混ざらない
  //   3. structuredClone（セッション復元などでの深いコピー）では消え、切り詰め前サイズを捏造しない
  it('survives live shallow copies, stays off the wire, and never invents restored raw size', () => {
    const provenance = {
      callId: 'anonymous',
      toolName: 'shell',
      promptId: 'p',
      toolType: 'native' as const,
      rawSize: { chars: 100, estimatedTokens: 25 },
      truncated: true,
    };
    const [part] = attachToolOutputProvenance(
      [
        {
          functionResponse: { name: 'shell', response: { output: 'preview' } },
        },
      ],
      provenance,
    );
    expect(getToolOutputProvenance({ ...part })).toBe(provenance);
    expect(JSON.parse(JSON.stringify(part))).toEqual({
      functionResponse: { name: 'shell', response: { output: 'preview' } },
    });
    expect(getToolOutputProvenance(structuredClone(part))).toBeUndefined();
  });
});

// 【補足】画像の推定トークン数を、数値ではなく Config の圧縮設定（imageTokenEstimate）から読む経路のテスト。
// 圧縮処理と同じ値を使わないと、計測値と圧縮判断がずれてしまう。
// `as unknown as Config` は、必要なメソッドだけを持つ偽オブジェクトを Config 型として扱うためのテスト用キャスト。
it('uses the same configured image estimate as compaction', () => {
  const config = {
    getChatCompression: () => ({ imageTokenEstimate: 800 }),
  } as unknown as Config;
  const part = { inlineData: { mimeType: 'image/png', data: 'base64' } };
  expect(measureToolOutput([part], config).estimatedTokens).toBe(800);
});
