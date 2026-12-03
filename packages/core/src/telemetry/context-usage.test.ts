/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  configureContextUsageAttributeLengthLimit,
  isValidContextUsage,
  normalizeContextUsage,
  serializeContextUsage,
  serializeContextUsageForSpanStart,
  type ContextUsageV1,
} from './context-usage.js';

// 【補足】このファイルの役割: context-usage.ts（コンテキストウィンドウの使用内訳＝
// システムプロンプト・ツール定義・MCP ツール・メモリファイル・スキル・会話メッセージがそれぞれ何トークンか、
// をスパン属性 'qwen-code.context.usage' に JSON で載せる仕組み）の単体テスト。
// - normalizeContextUsage(): 推定値の内訳を、LLM プロバイダーが返した実際の入力トークン数に合わせて補正する。
//   telemetry/session-tracing.ts で LLM 応答後に呼ばれる。
// - serializeContextUsage*(): 検証済みの固定キーだけを JSON 化し、スパン属性の長さ上限を超えるなら出さない。
//   serializeContextUsageForSpanStart() は session-tracing.ts のスパン開始時に使われる。
// 機密データ（プロンプト本文など）が属性に紛れ込まないこと、数値計算が正確であることを重点的に検証する。

// 【補足】長さ上限はモジュール内のグローバル状態なので、テストごとに既定値（undefined 指定）へ戻す。
afterEach(() => {
  configureContextUsageAttributeLengthLimit(undefined);
});

describe('normalizeContextUsage', () => {
  // 【補足】ウィンドウ 20 トークン・圧縮用予約 3 トークンの推定スナップショットを作るヘルパー。
  // ContextUsageV1['breakdown'] は「型のプロパティの型」を取り出す書き方（インデックスアクセス型）。
  function snapshot(breakdown: ContextUsageV1['breakdown']): ContextUsageV1 {
    return {
      version: 1,
      window_size_tokens: 20,
      breakdown,
      compaction_reserve_tokens: 3,
      estimated: true,
    };
  }

  // 【補足】固定カテゴリ（メッセージ以外）の合計 5 が実測 10 以下なら、固定カテゴリはそのままで
  // messages_tokens を「残り」（10 - 5 = 5）に置き換える。推定の 99 は捨てられる。
  // 圧縮前の残り容量 = ウィンドウ 20 - 予約 3 - 実測 10 = 7。
  it('uses messages as the residual when fixed categories fit', () => {
    const normalized = normalizeContextUsage(
      snapshot({
        system_prompt_tokens: 1,
        builtin_tools_tokens: 1,
        mcp_tools_tokens: 1,
        memory_files_tokens: 1,
        skills_tokens: 1,
        messages_tokens: 99,
      }),
      10,
    );

    expect(normalized.breakdown).toEqual({
      system_prompt_tokens: 1,
      builtin_tools_tokens: 1,
      mcp_tools_tokens: 1,
      memory_files_tokens: 1,
      skills_tokens: 1,
      messages_tokens: 5,
    });
    expect(normalized.available_before_compaction_tokens).toBe(7);
  });

  // 【補足】固定カテゴリの合計 5 が実測 3 を超える場合は、比例配分で縮小する。
  // 各カテゴリ 1 * 3 / 5 = 0 余り 3 なので全員の端数が同じ → 同点は並び順の早い方から 1 ずつ配り、
  // 先頭 3 つが 1、残りが 0 になる。最大剰余法（largest remainder method）で合計がちょうど 3 になり、
  // 同じ入力なら必ず同じ結果（決定的）になることと、キーの順序が保たれることも確認している。
  it('uses deterministic largest-remainder scaling when fixed categories exceed the total', () => {
    const normalized = normalizeContextUsage(
      snapshot({
        system_prompt_tokens: 1,
        builtin_tools_tokens: 1,
        mcp_tools_tokens: 1,
        memory_files_tokens: 1,
        skills_tokens: 1,
        messages_tokens: 99,
      }),
      3,
    );

    expect(normalized.breakdown).toEqual({
      system_prompt_tokens: 1,
      builtin_tools_tokens: 1,
      mcp_tools_tokens: 1,
      memory_files_tokens: 0,
      skills_tokens: 0,
      messages_tokens: 0,
    });
    expect(Object.keys(normalized.breakdown)).toEqual([
      'system_prompt_tokens',
      'builtin_tools_tokens',
      'mcp_tools_tokens',
      'memory_files_tokens',
      'skills_tokens',
      'messages_tokens',
    ]);
    expect(
      Object.values(normalized.breakdown).reduce(
        (sum, tokens) => sum + tokens,
        0,
      ),
    ).toBe(3);
  });

  // 【補足】JavaScript の number は倍精度浮動小数点なので、2^53（約 9e15）を超えると整数が正確に表せない。
  // 実装は BigInt で計算するため、この限界付近の巨大値でも合計が実測値と 1 も狂わないことを確認する。
  it('keeps provider-total normalization exact near the safe-integer limit', () => {
    const providerTotal = 7_499_999_999_999_871;
    const normalized = normalizeContextUsage(
      snapshot({
        system_prompt_tokens: 1_500_000_000_000_000,
        builtin_tools_tokens: 1_500_000_000_000_000,
        mcp_tools_tokens: 1_500_000_000_000_000,
        memory_files_tokens: 1_500_000_000_000_000,
        skills_tokens: 1_500_000_000_000_000,
        messages_tokens: 0,
      }),
      providerTotal,
    );

    expect(
      Object.values(normalized.breakdown).reduce(
        (sum, tokens) => sum + tokens,
        0,
      ),
    ).toBe(providerTotal);
  });

  // 【補足】各値は安全な整数範囲内でも、合計（1e16）は範囲外になるケース。number で足すと誤差が出るが、
  // BigInt で合計するので正しく正規化できることを確認する。
  it('normalizes when individually safe categories have an unsafe sum', () => {
    const providerTotal = 9_000_000_000_000_000;
    const normalized = normalizeContextUsage(
      snapshot({
        system_prompt_tokens: 2_000_000_000_000_000,
        builtin_tools_tokens: 2_000_000_000_000_000,
        mcp_tools_tokens: 2_000_000_000_000_000,
        memory_files_tokens: 2_000_000_000_000_000,
        skills_tokens: 2_000_000_000_000_000,
        messages_tokens: 0,
      }),
      providerTotal,
    );

    expect(
      Object.values(normalized.breakdown).reduce(
        (sum, tokens) => sum + tokens,
        0,
      ),
    ).toBe(providerTotal);
  });
});

describe('serializeContextUsage', () => {
  // 【補足】改行を含まない 1 行の JSON を出すこと、負のトークン数のような不正値は例外でなく undefined を返すことを確認する。
  it('emits compact JSON and rejects invalid category values', () => {
    const valid: ContextUsageV1 = {
      version: 1,
      window_size_tokens: 100,
      breakdown: {
        system_prompt_tokens: 1,
        builtin_tools_tokens: 2,
        mcp_tools_tokens: 3,
        memory_files_tokens: 4,
        skills_tokens: 5,
        messages_tokens: 6,
      },
      compaction_reserve_tokens: 10,
      estimated: true,
    };

    const serialized = serializeContextUsage(valid);
    expect(serialized).toBe(JSON.stringify(valid));
    expect(serialized).not.toContain('\n');
    expect(
      serializeContextUsage({
        ...valid,
        breakdown: { ...valid.breakdown, messages_tokens: -1 },
      }),
    ).toBeUndefined();
  });

  // 【補足】null や breakdown 欠落など形の崩れた入力でも例外を投げない（テレメトリが本処理を落とさないため）。
  it('rejects missing or malformed nested shapes without throwing', () => {
    for (const invalid of [
      null,
      {},
      { version: 1, estimated: true },
      { version: 1, estimated: true, breakdown: null },
      { version: 1, estimated: true, breakdown: 1 },
    ]) {
      expect(isValidContextUsage(invalid)).toBe(false);
      expect(serializeContextUsage(invalid)).toBeUndefined();
    }
  });

  // 【補足】余計なプロパティ（ここでは debugPrompt）は、トップレベルでも breakdown 内でも出力に含めない。
  // 想定外のデータ（機密情報）がテレメトリ送信先に漏れないための安全策。キーの順序も固定スキーマどおり。
  it('serializes only the fixed versioned schema keys', () => {
    const value = {
      version: 1,
      window_size_tokens: 100,
      breakdown: {
        system_prompt_tokens: 1,
        builtin_tools_tokens: 2,
        mcp_tools_tokens: 3,
        memory_files_tokens: 4,
        skills_tokens: 5,
        messages_tokens: 6,
        debugPrompt: 'nested secret',
      },
      compaction_reserve_tokens: 10,
      estimated: true,
      debugPrompt: 'top-level secret',
    };

    const serialized = serializeContextUsage(value);
    expect(serialized).toBeDefined();
    expect(serialized).not.toContain('debugPrompt');
    expect(serialized).not.toContain('secret');
    expect(Object.keys(JSON.parse(serialized!))).toEqual([
      'version',
      'window_size_tokens',
      'breakdown',
      'compaction_reserve_tokens',
      'estimated',
    ]);
  });

  // 【補足】getter（`get window_size_tokens()`。Java の getter メソッドをプロパティ読み取りで呼べる構文）を使い、
  // 読むたびに値が変わる悪意あるオブジェクトを作っている。3 回目以降は秘密を含むオブジェクトを返す。
  // 「検証時に読んだ値」と「シリアライズ時に読んだ値」が食い違う TOCTOU 問題を防ぐため、
  // 各フィールドを 1 回だけ読んでコピーしていることを確認する。
  it('reads each canonical field only once before serializing', () => {
    let windowSizeReads = 0;
    let breakdownReads = 0;
    const breakdown = {
      system_prompt_tokens: 1,
      builtin_tools_tokens: 2,
      mcp_tools_tokens: 3,
      memory_files_tokens: 4,
      skills_tokens: 5,
      messages_tokens: 6,
    };
    const value = {
      version: 1,
      get window_size_tokens() {
        windowSizeReads++;
        return windowSizeReads < 3 ? 100 : { debugPrompt: 'secret' };
      },
      get breakdown() {
        breakdownReads++;
        return breakdown;
      },
      compaction_reserve_tokens: 10,
      estimated: true,
    };

    const serialized = serializeContextUsage(value);
    expect(windowSizeReads).toBe(1);
    expect(breakdownReads).toBe(1);
    expect(serialized).toContain('"window_size_tokens":100');
    expect(serialized).not.toContain('secret');
  });

  // 【補足】OTel のスパン属性長の上限（ここでは 256 文字）を超える JSON は、途中で切られて壊れた JSON に
  // なるので出さない（undefined）。上限 0 は「上限なし扱い」で、内部の既定上限に戻るので出力される。
  it('omits JSON that the effective OTel span limit would truncate', () => {
    const value: ContextUsageV1 = {
      version: 1,
      window_size_tokens: Number.MAX_SAFE_INTEGER,
      breakdown: {
        system_prompt_tokens: Number.MAX_SAFE_INTEGER,
        builtin_tools_tokens: Number.MAX_SAFE_INTEGER,
        mcp_tools_tokens: Number.MAX_SAFE_INTEGER,
        memory_files_tokens: Number.MAX_SAFE_INTEGER,
        skills_tokens: Number.MAX_SAFE_INTEGER,
        messages_tokens: Number.MAX_SAFE_INTEGER,
      },
      compaction_reserve_tokens: Number.MAX_SAFE_INTEGER,
      available_before_compaction_tokens: Number.MAX_SAFE_INTEGER,
      estimated: true,
    };

    configureContextUsageAttributeLengthLimit(256);
    expect(serializeContextUsage(value)).toBeUndefined();

    configureContextUsageAttributeLengthLimit(0);
    expect(serializeContextUsage(value)).toBeDefined();
  });

  // 【補足】スパン開始時は、応答後に messages_tokens と available_before_compaction_tokens が
  // 最も長い表記の数値になっても上限に収まるかを事前確認（preflight）する。
  // ここでは Number.MAX_VALUE（1.7976931348623157e+308）で作った JSON の長さを上限にしているが、
  // 実装が想定する最長表記（0.0000010000000000000002）はさらに長いので、開始時点で undefined になる。
  // 開始時に記録できたのに終了時の更新で上限を超える、という不整合を防ぐための検証。
  it('preflights the longest finite available-token spelling', () => {
    const value: ContextUsageV1 = {
      version: 1,
      window_size_tokens: 100,
      breakdown: {
        system_prompt_tokens: 1,
        builtin_tools_tokens: 1,
        mcp_tools_tokens: 1,
        memory_files_tokens: 1,
        skills_tokens: 1,
        messages_tokens: 0,
      },
      compaction_reserve_tokens: 10,
      estimated: true,
    };
    const shorterWorstCase = JSON.stringify({
      ...value,
      breakdown: {
        ...value.breakdown,
        messages_tokens: Number.MAX_SAFE_INTEGER,
      },
      available_before_compaction_tokens: Number.MAX_VALUE,
    });

    configureContextUsageAttributeLengthLimit(shorterWorstCase.length);

    expect(serializeContextUsageForSpanStart(value)).toBeUndefined();
  });
});
