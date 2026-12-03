/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: managed-tool-stage-record.ts の parseManagedToolStage /
// isManagedToolStageSuccessor を、共有契約フィクスチャ（contracts/managed-tool-stage-v1.fixtures.json）で検証する。
// 同じフィクスチャは Java 側（packages/managed-agent-server/verification/.../ManagedToolStageContractTest.java）
// でも読み込まれるため、TypeScript と Java のパーサーが同一の受理/拒否判定をすることを保証する役割がある。
// フィクスチャを変えると両言語のテストに影響する点に注意。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  parseManagedToolStage,
  isManagedToolStageSuccessor,
} from './managed-tool-stage-record.js';

// 【補足】フィクスチャは 3 種類: valid（受理されるべきレコード: admitted/dispatched/settled）、
// invalid（拒否されるべきレコード: 定義 ID 不一致・実行 ID 不一致・未知フィールド・負の stepIndex）、
// successors（previous → next の遷移が許されるかと期待値 valid のペア）。
// `import.meta.url` は ESM でこのモジュール自身の URL を指し、Java のクラスパス相対参照に相当する使い方をしている。
const fixtures = JSON.parse(
  readFileSync(
    new URL('./contracts/managed-tool-stage-v1.fixtures.json', import.meta.url),
    'utf8',
  ),
) as {
  valid: Array<{ name: string; record: unknown }>;
  invalid: Array<{ name: string; record: unknown }>;
  successors: Array<{
    name: string;
    previous: unknown;
    next: unknown;
    valid: boolean;
  }>;
};
// 【補足】it.each はフィクスチャ配列の各要素ごとにテストを生成する（JUnit の @ParameterizedTest 相当）。
// テスト名の `$name` は各要素の name プロパティで置換される。
// - accepts: 正常レコードがパースで例外を投げないこと。
// - rejects: 不正レコードが例外（ManagedSessionRecordError）を投げること。
// - checks successor: 不変フィールドの変更禁止や permissionRef/resultRef の一度きり設定などの遷移規則が
//   フィクスチャの期待値どおりに判定されること。
describe('shared Managed tool stage fixtures', () => {
  it.each(fixtures.valid)('accepts $name', (fixture) => {
    expect(() => parseManagedToolStage(fixture.record)).not.toThrow();
  });
  it.each(fixtures.invalid)('rejects $name', (fixture) => {
    expect(() => parseManagedToolStage(fixture.record)).toThrow();
  });
  it.each(fixtures.successors)('checks successor $name', (fixture) => {
    expect(isManagedToolStageSuccessor(fixture.previous, fixture.next)).toBe(
      fixture.valid,
    );
  });
});
