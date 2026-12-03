/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  promptLatencySkipReason,
  shouldSkipPromptLatency,
} from './_prompt-latency-policy.js';

// 【補足】このファイルの役割: integration-tests/cli/_prompt-latency-policy.ts の
// shouldSkipPromptLatency() / promptLatencySkipReason() の単体テスト。
// qwen-serve-baseline.test.ts がプロンプト遅延プローブを実行するかどうかの判定は
// CI のランナー種別・資格情報・明示フラグの組み合わせで決まるため、
// 各組み合わせで期待どおり「実行／スキップ」と「理由文」になることを固定する。
// 関数が env を引数で受け取るので、process.env を書き換えずにオブジェクトリテラルで
// 環境を組み立てて渡せる（スプレッド構文 `{ ...POOL, ...KEY }` で合成）。

// 【補足】テスト用の環境変数の部品。POOL は共有 self-hosted ランナー、HOSTED は
// GitHub ホストランナー、KEY は有効な資格情報が 1 つある状態を表す。
const POOL = { RUNNER_ENVIRONMENT: 'self-hosted' };
const HOSTED = { RUNNER_ENVIRONMENT: 'github-hosted' };
const KEY = { OPENAI_API_KEY: 'test-key' };

describe('shouldSkipPromptLatency', () => {
  // 【補足】資格情報があっても共有 self-hosted プール上ならスキップされることを検証する。
  it('skips on the shared self-hosted pool', () => {
    expect(shouldSkipPromptLatency({ ...POOL, ...KEY })).toBe(true);
  });

  // 【補足】強制実行スイッチは値が '1' のときだけ有効で、変数が存在するだけ（'0'）では
  // プール上のスキップを解除しないことを検証する。
  it('force-runs on the pool for ENABLE=1 only, not mere presence', () => {
    expect(
      shouldSkipPromptLatency({
        ...POOL,
        ...KEY,
        QWEN_BASELINE_ENABLE_PROMPT_LATENCY: '1',
      }),
    ).toBe(false);
    expect(
      shouldSkipPromptLatency({
        ...POOL,
        ...KEY,
        QWEN_BASELINE_ENABLE_PROMPT_LATENCY: '0',
      }),
    ).toBe(true);
  });

  // 【補足】プール外（GitHub ホスト、または RUNNER_ENVIRONMENT 未設定）で資格情報があれば
  // 実行されることを検証する。
  it('runs with a credential off the pool', () => {
    expect(shouldSkipPromptLatency({ ...HOSTED, ...KEY })).toBe(false);
    // RUNNER_ENVIRONMENT is unset on legs that never map it.
    // RUNNER_ENVIRONMENT をマッピングしない CI ジョブでは、この変数は未設定になる。
    expect(shouldSkipPromptLatency({ ...KEY })).toBe(false);
  });

  // 【補足】認識対象の資格情報キー 6 種それぞれが単独で「資格情報あり」と判定されることを検証する。
  it('counts every recognized credential env key', () => {
    // Spelled out, not imported: a shared list would be tautological.
    // 実装から import せずに列挙している。同じリストを共有すると、テストが
    // 実装をそのままなぞるだけ（トートロジー）になり、検証の意味がなくなるため。
    for (const key of [
      'DASHSCOPE_API_KEY',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'QWEN_API_KEY',
    ]) {
      expect(shouldSkipPromptLatency({ ...HOSTED, [key]: 'k' }), key).toBe(
        false,
      );
    }
  });

  // 【補足】資格情報が無い、または空文字のときはスキップされることを検証する。
  it('skips without a credential', () => {
    expect(shouldSkipPromptLatency({ ...HOSTED })).toBe(true);
    expect(shouldSkipPromptLatency({ ...HOSTED, OPENAI_API_KEY: '' })).toBe(
      true,
    );
  });

  // 【補足】明示スキップフラグが強制実行スイッチより優先されることを検証する。
  it('honours the explicit skip flag over the force-run switch', () => {
    expect(
      shouldSkipPromptLatency({
        ...HOSTED,
        ...KEY,
        QWEN_BASELINE_SKIP_PROMPT_LATENCY: '1',
        QWEN_BASELINE_ENABLE_PROMPT_LATENCY: '1',
      }),
    ).toBe(true);
  });

  // 【補足】ENABLE=1 と、値の入った QWEN_CUSTOM_API_KEY_* が資格情報として扱われ、
  // 空値の QWEN_CUSTOM_API_KEY_* は扱われないことを検証する。
  it('counts ENABLE=1 and a populated QWEN_CUSTOM_API_KEY_* as credentials', () => {
    expect(
      shouldSkipPromptLatency({
        ...HOSTED,
        QWEN_BASELINE_ENABLE_PROMPT_LATENCY: '1',
      }),
    ).toBe(false);
    expect(
      shouldSkipPromptLatency({ ...HOSTED, QWEN_CUSTOM_API_KEY_TEAM: 'k' }),
    ).toBe(false);
    expect(
      shouldSkipPromptLatency({ ...HOSTED, QWEN_CUSTOM_API_KEY_TEAM: '' }),
    ).toBe(true);
  });
});

// 【補足】スキップ理由文が、実際に成立した条件を正しく指し示すことを検証する。
describe('promptLatencySkipReason', () => {
  // 【補足】明示スキップフラグが立っていれば、プール内外を問わずその旨の理由文になる。
  it('names the explicit skip flag when that is the clause that fired', () => {
    expect(
      promptLatencySkipReason(
        { ...HOSTED, ...KEY, QWEN_BASELINE_SKIP_PROMPT_LATENCY: '1' },
        20,
      ),
    ).toBe('Prompt latency skipped via QWEN_BASELINE_SKIP_PROMPT_LATENCY=1.');
    expect(
      promptLatencySkipReason(
        { ...POOL, ...KEY, QWEN_BASELINE_SKIP_PROMPT_LATENCY: '1' },
        20,
      ),
    ).toBe('Prompt latency skipped via QWEN_BASELINE_SKIP_PROMPT_LATENCY=1.');
  });

  it('never advises the force-run switch while the explicit skip is set', () => {
    // The explicit flag is the first disjunct and outranks ENABLE=1, so this
    // advice could never re-enable the probe.
    //
    // 日本語
    // 明示フラグは OR 条件の最初の項で ENABLE=1 より優先されるため、
    // 「ENABLE=1 で強制実行できる」という助言を出してもプローブは再有効化されない。
    // そのため、誤解を招く助言が理由文に含まれないことを確認する。
    expect(
      promptLatencySkipReason(
        { ...POOL, ...KEY, QWEN_BASELINE_SKIP_PROMPT_LATENCY: '1' },
        20,
      ),
    ).not.toContain('QWEN_BASELINE_ENABLE_PROMPT_LATENCY');
  });

  // 【補足】資格情報が無い場合の理由文を完全一致で検証する。
  it('reports the missing credential when none is set', () => {
    expect(promptLatencySkipReason({ ...HOSTED }, 20)).toBe(
      'No recognized model credential env var is set; prompt latency requires real model access. Set QWEN_BASELINE_ENABLE_PROMPT_LATENCY=1 to force-run with non-env auth.',
    );
  });

  // 【補足】共有プールの理由文に、渡した反復回数（ここでは 7）が埋め込まれることを検証する。
  it('reports the pool with the iteration count the probe would have used', () => {
    expect(promptLatencySkipReason({ ...POOL, ...KEY }, 7)).toBe(
      'Shared self-hosted pool: 7 real model round-trips would measure host contention, not the daemon. Set QWEN_BASELINE_ENABLE_PROMPT_LATENCY=1 to force-run.',
    );
  });
});
