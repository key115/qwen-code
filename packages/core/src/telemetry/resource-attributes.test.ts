/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { diag } from '@opentelemetry/api';
import type { ResourceAttributeWarnings } from './resource-attributes.js';
import {
  RESERVED_RESOURCE_ATTRIBUTE_KEYS,
  coerceStringResourceAttributes,
  parseOtelResourceAttributes,
  stripReservedResourceAttributes,
} from './resource-attributes.js';

// 【補足】このファイルの役割: resource-attributes.ts の単体テスト。
// resource-attributes.ts は OTel の「リソース属性」（全テレメトリに付く共通メタデータ）を
// 環境変数 OTEL_RESOURCE_ATTRIBUTES と settings.json の telemetry.resourceAttributes から
// 安全に読み込む関数群で、config.ts の resolveTelemetrySettings() から使われる。
// 検証の柱:
// 1. parseOtelResourceAttributes — `k=v,k2=v2` 形式のパース（パーセントデコード、不正入力への寛容さ）
// 2. stripReservedResourceAttributes — service.version / session.id など予約キーの除去（詐称防止）
// 3. coerceStringResourceAttributes — settings.json 由来の値を文字列だけに絞る型検査
// 4. warnings アキュムレータ — 破棄・書き換え時の診断文字列の蓄積（起動時のユーザー向け要約用）
// 【補足】diag.warn（OTel の内部診断ロガー）は spyOn で無音化しつつ、呼び出し回数と内容を検証する。
// ReturnType<typeof vi.spyOn> は「vi.spyOn の戻り値の型」を取り出す TypeScript の型演算。

describe('parseOtelResourceAttributes', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(diag, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  // 【補足】入力文字列と期待結果の組を表形式で列挙するパラメータ化テスト。
  // 未指定・空・パーセントデコード（%20→空白、%2C→カンマ、%25→%）・空値・重複キーの後勝ち・
  // 前後空白のトリム・連続カンマの読み飛ばしなどをまとめて確認する。
  // `it.each<[...]>` の型引数はタプル型で、各行が [入力, 期待値] であることを型で保証する。
  it.each<[string | undefined, Record<string, string>]>([
    [undefined, {}],
    ['', {}],
    ['a=1', { a: '1' }],
    ['a=1,b=2', { a: '1', b: '2' }],
    ['team=platform,env=prod', { team: 'platform', env: 'prod' }],
    ['a=hello%20world', { a: 'hello world' }],
    ['a=val%25with%2Cspecial', { a: 'val%with,special' }],
    ['a=,b=2', { a: '', b: '2' }],
    ['a=1,a=2', { a: '2' }],
    [' a = 1 , b = 2 ', { a: '1', b: '2' }],
    ['a=1,,b=2', { a: '1', b: '2' }],
    // First-`=` split contract: values may legitimately contain `=` (base64
    // padding, JWTs, connection strings). Regression-guard against a future
    // refactor that switches indexOf('=') to split('=').
    // 最初の `=` で分割するという約束: 値には正当に `=` が含まれうる（base64 のパディング、JWT、
    // 接続文字列など）。将来のリファクタで indexOf('=') が split('=') に変わってしまう回帰を防ぐ。
    ['a=val=ue', { a: 'val=ue' }],
    ['k=base64==,x=1', { k: 'base64==', x: '1' }],
    // Key percent-decoding: prevents `service%2Eversion=99` from sneaking
    // past the reserved-key filter as the literal key `service%2Eversion`.
    // キーのパーセントデコード: `service%2Eversion=99` が文字どおりのキー `service%2Eversion` として
    // 予約キーフィルタをすり抜けるのを防ぐ（デコードして `service.version` にしてから判定させる）。
    ['service%2Eversion=99', { 'service.version': '99' }],
    ['my%20key=val', { 'my key': 'val' }],
    // Invalid percent-encoding in key falls back to raw key with a warn
    // (mirrors the invalid-value behavior on `a=val%ZZbad`).
    // キーのパーセントエンコードが不正な場合は、警告付きで生のキーにフォールバックする
    // （値が `a=val%ZZbad` のように不正な場合の挙動と揃えている）。
    ['key%ZZ=val', { 'key%ZZ': 'val' }],
  ])('parses %j → %j', (input, expected) => {
    expect(parseOtelResourceAttributes(input)).toEqual(expected);
  });

  // 【補足】`=` の無い項目（値中のカンマを %2C にし忘れた典型例）は、その項目だけ捨てて
  // 警告し、他の項目のパースは続けることを確認する。
  it('warns on a malformed pair missing =', () => {
    expect(parseOtelResourceAttributes('a=1,bogus,c=3')).toEqual({
      a: '1',
      c: '3',
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('bogus');
  });

  it('skips pairs with empty key without warning', () => {
    expect(parseOtelResourceAttributes('=value,a=1')).toEqual({ a: '1' });
    // Empty-key paths skip silently — not a malformed-pair warning.
    // キーが空の項目は黙ってスキップする — 不正ペアの警告対象ではない。
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('keeps raw value and warns on invalid percent-encoding', () => {
    expect(parseOtelResourceAttributes('a=val%ZZbad')).toEqual({
      a: 'val%ZZbad',
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('a');
  });
});

describe('stripReservedResourceAttributes', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(diag, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  // 【補足】予約キーの除去。警告メッセージに「どのキーを」「どの入力元から」捨てたかが
  // 含まれることも確認する（ユーザーが原因を特定できるように）。
  it('drops reserved keys and warns for env source', () => {
    const attrs = { team: 'x', 'service.version': '99.0' };
    const out = stripReservedResourceAttributes(
      attrs,
      'OTEL_RESOURCE_ATTRIBUTES',
    );
    expect(out).toEqual({ team: 'x' });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('service.version');
    expect(warnSpy.mock.calls[0][0]).toContain('OTEL_RESOURCE_ATTRIBUTES');
  });

  it('drops reserved keys and warns for settings source', () => {
    const attrs = { 'service.version': 'x' };
    const out = stripReservedResourceAttributes(
      attrs,
      'settings.telemetry.resourceAttributes',
    );
    expect(out).toEqual({});
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain(
      'settings.telemetry.resourceAttributes',
    );
  });

  // 【補足】service.name は予約キーではなく、ユーザーが上書きできる（独自の優先順位チェーンに従う）。
  it('does not warn for service.name (not in reserved set)', () => {
    const attrs = { 'service.name': 'foo' };
    const out = stripReservedResourceAttributes(
      attrs,
      'OTEL_RESOURCE_ATTRIBUTES',
    );
    expect(out).toEqual({ 'service.name': 'foo' });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  // 【補足】新しいオブジェクトを作らず入力オブジェクト自体を書き換えて返す（同一参照）という
  // 実装上の契約を固定する。呼び出し側がこの前提に依存しているため。
  it('mutates the input object', () => {
    const attrs: Record<string, string> = { 'service.version': 'x', a: '1' };
    const out = stripReservedResourceAttributes(
      attrs,
      'OTEL_RESOURCE_ATTRIBUTES',
    );
    expect(out).toBe(attrs);
    expect(attrs).toEqual({ a: '1' });
  });
});

// 【補足】予約キー集合の中身を固定するテスト。session.id はセッション ID の詐称や
// メトリクスのカーディナリティ設定の迂回を防ぐため予約されている。
describe('RESERVED_RESOURCE_ATTRIBUTE_KEYS', () => {
  it('contains service.version and session.id but not service.name', () => {
    expect(RESERVED_RESOURCE_ATTRIBUTE_KEYS.has('service.version')).toBe(true);
    expect(RESERVED_RESOURCE_ATTRIBUTE_KEYS.has('session.id')).toBe(true);
    expect(RESERVED_RESOURCE_ATTRIBUTE_KEYS.has('service.name')).toBe(false);
  });
});

// 【補足】ユーザーが session.id を偽装（spoofed）して指定しても、どちらの入力元からでも捨てられることを確認する。
describe('stripReservedResourceAttributes — session.id', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(diag, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('drops user-provided session.id from env with warning', () => {
    const attrs = { 'session.id': 'spoofed', team: 'x' };
    const out = stripReservedResourceAttributes(
      attrs,
      'OTEL_RESOURCE_ATTRIBUTES',
    );
    expect(out).toEqual({ team: 'x' });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('session.id');
  });

  it('drops user-provided session.id from settings with warning', () => {
    const attrs = { 'session.id': 'spoofed' };
    const out = stripReservedResourceAttributes(
      attrs,
      'settings.telemetry.resourceAttributes',
    );
    expect(out).toEqual({});
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });
});

// 【補足】settings.json の値は JSON なので数値・真偽値・配列などが混入しうる。
// リソース属性として文字列だけを採用し、それ以外は警告付きで捨てることを検証する。
describe('coerceStringResourceAttributes', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(diag, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('returns empty object for undefined / null', () => {
    expect(coerceStringResourceAttributes(undefined)).toEqual({});
    expect(coerceStringResourceAttributes(null)).toEqual({});
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('passes through string-valued records unchanged', () => {
    const input = { team: 'platform', env: 'prod' };
    expect(coerceStringResourceAttributes(input)).toEqual(input);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('drops non-string values with warning, keeps strings', () => {
    const input = { team: 'platform', count: 42, flag: true, list: ['a'] };
    expect(coerceStringResourceAttributes(input)).toEqual({
      team: 'platform',
    });
    expect(warnSpy).toHaveBeenCalledTimes(3);
  });

  it('warns and returns {} for non-object input', () => {
    expect(coerceStringResourceAttributes('not an object')).toEqual({});
    expect(coerceStringResourceAttributes(['a', 'b'])).toEqual({});
    expect(warnSpy).toHaveBeenCalledTimes(2);
  });

  it('trims keys and skips empty/whitespace-only keys', () => {
    const input = { ' team ': 'platform', '': 'x', '  ': 'y', env: 'prod' };
    expect(coerceStringResourceAttributes(input)).toEqual({
      team: 'platform',
      env: 'prod',
    });
    // 2 warnings for the two empty/whitespace keys.
    // 空キーと空白のみのキーの 2 つに対して警告が 2 回出る。
    expect(warnSpy).toHaveBeenCalledTimes(2);
  });
});

// 【補足】各ヘルパーに渡せる任意の warnings 配列（アキュムレータ）に診断文字列が積まれることを検証する。
// sdk-impl.ts はこの配列を使い、テレメトリ起動時にコンソールへ 1 回だけ要約を出す
// （diag.warn はデバッグログファイルにしか出ず、ユーザーが気付きにくいため）。
describe('warnings accumulator', () => {
  beforeEach(() => {
    vi.spyOn(diag, 'warn').mockImplementation(() => {});
  });

  it('parseOtelResourceAttributes pushes diagnostic strings into the accumulator', () => {
    const warnings: ResourceAttributeWarnings = [];
    parseOtelResourceAttributes('a=1,bogus,c=val%ZZ', warnings);
    expect(warnings.length).toBeGreaterThanOrEqual(2);
    expect(warnings.some((w) => w.includes('bogus'))).toBe(true);
    expect(warnings.some((w) => w.includes('Invalid percent-encoding'))).toBe(
      true,
    );
  });

  it('stripReservedResourceAttributes pushes diagnostic for each reserved drop', () => {
    const warnings: ResourceAttributeWarnings = [];
    stripReservedResourceAttributes(
      { 'service.version': 'x', 'session.id': 'y', team: 'z' },
      'OTEL_RESOURCE_ATTRIBUTES',
      warnings,
    );
    expect(warnings).toHaveLength(2);
  });

  it('coerceStringResourceAttributes pushes diagnostic for empty key + non-string value', () => {
    const warnings: ResourceAttributeWarnings = [];
    coerceStringResourceAttributes(
      { '': 'empty', team: 'ok', count: 42 },
      warnings,
    );
    expect(warnings).toHaveLength(2);
  });

  // 【補足】warnings 引数は省略可能で、省略しても例外にならないことを確認する。
  it('accumulator is opt-in (helpers work without one)', () => {
    expect(() => parseOtelResourceAttributes('a=1,bogus')).not.toThrow();
    expect(() =>
      stripReservedResourceAttributes(
        { 'service.version': 'x' },
        'OTEL_RESOURCE_ATTRIBUTES',
      ),
    ).not.toThrow();
    expect(() =>
      coerceStringResourceAttributes({ team: 'ok', count: 1 }),
    ).not.toThrow();
  });
});
