/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: extract-cadence.ts（自動メモリ抽出を何ターンかスキップする内部実験 #13004 の定数と
// 環境変数 QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS の読み取り）を検証するテスト。
// 環境変数の値は厳格に解釈し、typo などで誤ってスキップが有効にならないことを重視している。
// 利用元: packages/core/src/memory/manager.ts の shouldSkipForCadence() など。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EXTRACT_CADENCE_MAX_PENDING_ENTRIES,
  EXTRACT_NOOP_SKIP_TURNS_ENV,
  EXTRACT_TAIL_ENTRIES,
  MAX_EXTRACT_NOOP_SKIP_TURNS,
  getExtractNoopSkipTurns,
} from './extract-cadence.js';

describe('getExtractNoopSkipTurns', () => {
  // 【補足】環境変数はプロセス全体で共有されるため、元の値を退避し、各テスト前に削除・テスト後に復元する。
  const original = process.env[EXTRACT_NOOP_SKIP_TURNS_ENV];

  beforeEach(() => {
    delete process.env[EXTRACT_NOOP_SKIP_TURNS_ENV];
  });

  afterEach(() => {
    if (original === undefined) {
      delete process.env[EXTRACT_NOOP_SKIP_TURNS_ENV];
    } else {
      process.env[EXTRACT_NOOP_SKIP_TURNS_ENV] = original;
    }
  });

  // 【補足】スキップ可能なターン数の上限がドキュメントどおり 3 であること（定数の固定化）。
  it('keeps the documented 0-3 window', () => {
    expect(MAX_EXTRACT_NOOP_SKIP_TURNS).toBe(3);
  });

  it('keeps the skip window inside half the capture window', () => {
    // The safety relationship, pinned so neither site moves alone: the
    // capture reads EXTRACT_TAIL_ENTRIES curated entries and a skip stays
    // safe only while every unprocessed entry fits half of it.
    // 日本語
    // 安全性に関わる関係をここで固定し、どちらか一方だけが変更されないようにする: 取得側は EXTRACT_TAIL_ENTRIES 件の
    // 整形済みエントリを読み、スキップが安全なのは未処理のエントリがすべてその半分に収まる間だけである。
    expect(EXTRACT_TAIL_ENTRIES).toBe(40);
    expect(EXTRACT_CADENCE_MAX_PENDING_ENTRIES).toBe(EXTRACT_TAIL_ENTRIES / 2);
  });

  // 【補足】未設定・空・数字以外・小数・負数・16 進表記・単位付きなどはすべて 0（無効）として扱う。
  it('stays off unless the flag is a run of digits', () => {
    expect(getExtractNoopSkipTurns()).toBe(0);
    for (const raw of ['', '   ', 'abc', '1.5', '-1', '0x2', '2 turns']) {
      process.env[EXTRACT_NOOP_SKIP_TURNS_ENV] = raw;
      // Number() accepts '1.5', '-1' and '0x2'; the digit check is what
      // rejects them, so a skip window can never be armed by a typo.
      // 日本語
      // Number() は '1.5'、'-1'、'0x2' を受け付けてしまう。それらを拒否するのは数字だけかどうかの確認であり、
      // これにより typo でスキップ枠が有効になることは決してない。
      expect({ raw, turns: getExtractNoopSkipTurns() }).toEqual({
        raw,
        turns: 0,
      });
    }
  });

  // 【補足】前後の空白は取り除いてから解釈する（' 2 ' → 2）。
  it('trims surrounding whitespace before parsing', () => {
    process.env[EXTRACT_NOOP_SKIP_TURNS_ENV] = ' 2 ';
    expect(getExtractNoopSkipTurns()).toBe(2);
  });

  // 【補足】範囲外の値は 0〜3 に丸める（clamp）。4 や 999 は上限 3 になる。
  it('clamps at both ends of the window', () => {
    process.env[EXTRACT_NOOP_SKIP_TURNS_ENV] = '0';
    expect(getExtractNoopSkipTurns()).toBe(0);
    for (const raw of ['3', '4', '999']) {
      process.env[EXTRACT_NOOP_SKIP_TURNS_ENV] = raw;
      expect({ raw, turns: getExtractNoopSkipTurns() }).toEqual({
        raw,
        turns: MAX_EXTRACT_NOOP_SKIP_TURNS,
      });
    }
  });
});
