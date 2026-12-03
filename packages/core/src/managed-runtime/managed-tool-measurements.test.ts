// 【補足】このファイルの役割: managed-tool-measurements.ts の計測値パーサー
// （parseManagedToolMeasurements / parseManagedToolMeasurementEvidence）と、
// ../tools/managed-tool-protocol.ts の managedToolDigest を共有契約フィクスチャ
// （contracts/managed-tool-measurements-v1.fixtures.json）で検証する。
// 同じフィクスチャを Java 側の ManagedToolMeasurementsTest.java も読むため、
// TypeScript と Java で受理/拒否判定とダイジェスト計算が一致することを保証する。
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { managedToolDigest } from '../tools/managed-tool-protocol.js';
import {
  parseManagedToolMeasurementEvidence,
  parseManagedToolMeasurements,
} from './managed-tool-measurements.js';

// 【補足】ESM のトップレベル await でフィクスチャを読み込む（モジュール評価時に一度だけ実行される）。
// cases: 計測値ごとの受理(valid=true)/拒否ケース、evidence: 正常な証拠レコード、
// wire: ダイジェスト計算対象の結果、resultDigest: Java 側と共有する期待ダイジェスト。
const fixture = JSON.parse(
  await readFile(
    new URL(
      './contracts/managed-tool-measurements-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  cases: Array<{ id: string; valid: boolean; measurements: unknown }>;
  evidence: Record<string, unknown>;
  wire: unknown;
  resultDigest: string;
};

// 【補足】各テストの検証内容:
// - it.each: 受理ケースはパース結果が入力と等価、拒否ケース（負数・小数・安全整数超過・未知キー・
//   success 以外での file・read に行数あり・unchanged なのに差分あり 等）は例外になること。
// - 'uses the same ...': 結果ダイジェストが Java と同じ正規化 UTF-8 計算で一致すること、
//   および正常な証拠バイト列がそのまま受理されること。
// - 'bounds evidence ...': 証拠の改ざん（hex でない ID・512 バイト超の呼び出し ID・余計なキー・
//   未知のスキーマ版・未知の modelProposal）と 4096 バイト超の入力を拒否すること。
describe('Managed executor measurements shared contract', () => {
  it.each(fixture.cases)('$id (valid=$valid)', ({ valid, measurements }) => {
    if (valid)
      expect(parseManagedToolMeasurements(measurements)).toEqual(measurements);
    else expect(() => parseManagedToolMeasurements(measurements)).toThrow();
  });

  it('uses the same canonical UTF-8 result digest as Java', () => {
    expect(managedToolDigest(fixture.wire)).toBe(fixture.resultDigest);
    expect(
      parseManagedToolMeasurementEvidence(
        Buffer.from(JSON.stringify(fixture.evidence)),
      ),
    ).toEqual(fixture.evidence);
  });

  it('bounds evidence bytes and rejects opaque contents and missing bindings', () => {
    for (const patch of [
      { invocationId: 'wrong' },
      { executionCallId: 'x'.repeat(513) },
      { parameters: 'private' },
      { schemaVersion: 2 },
      { modelProposal: 'guessed' },
    ]) {
      expect(() =>
        parseManagedToolMeasurementEvidence(
          Buffer.from(JSON.stringify({ ...fixture.evidence, ...patch })),
        ),
      ).toThrow();
    }
    expect(() =>
      parseManagedToolMeasurementEvidence(Buffer.alloc(4097, ' ')),
    ).toThrow();
  });
});
