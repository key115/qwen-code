/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordPrompt, recordedPromptPath } from './prompt-record.js';
import { createWorkflowBatch, readWorkflowBatches } from './workflow-batch.js';

// 【補足】このファイルの役割: workflow-batch.ts の createWorkflowBatch()（バッチ・マニフェストの作成）と
// readWorkflowBatches()（マニフェストの読み戻しと検証）の単体テスト。
// 実ファイルシステム上の一時ディレクトリに計画ファイル plan.json を置き、prompt-record.ts の recordPrompt() で
// エージェントごとの起動プロンプトを記録してから検証する。モックは使わず、mtime（更新時刻）を utimesSync で
// 操作して「古い記録」「再取得された実行」を再現している。
// 確かめたい性質は「明示的に選ばれたキーだけが、記録時と同一のプロンプトで返り、それ以外はすべて例外で拒否される」こと。

describe('review workflow batch selection', () => {
  let dir: string;
  let plan: string;
  // 【補足】各テストの前に一時ディレクトリと空の計画ファイルを作り、3 つのキーのプロンプトを記録する。
  // 'old-wave' は記録されているがどのマニフェストにも選ばれない（選ばれていないキーが混入しないことの確認用）。
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'review-batch-'));
    plan = join(dir, 'plan.json');
    writeFileSync(plan, '{}');
    recordPrompt(plan, 'verify--a', 'verify shard A exactly');
    recordPrompt(plan, 'reverse-audit--round-1', 'audit round one exactly');
    recordPrompt(plan, 'old-wave', 'must not be selected');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  // 【補足】指定キーでマニフェストを作り、JSON ファイルとして書き出してそのパスを返すテスト用ヘルパー。
  // name は既定値付き引数（Java のオーバーロードの代わりに使える TypeScript の構文）。
  function manifest(keys: string[], name = 'batch.json'): string {
    const file = join(dir, name);
    writeFileSync(file, JSON.stringify(createWorkflowBatch(plan, keys)));
    return file;
  }

  // 【補足】2 つのマニフェストを渡すと、選ばれたキーだけが指定順に結合され、プロンプトが記録時と完全一致することを検証する。
  it('merges only explicitly selected keys, preserving their exact prompts', () => {
    const files = [
      manifest(['verify--a']),
      manifest(['reverse-audit--round-1'], 'audit.json'),
    ];
    expect(readWorkflowBatches(plan, files)).toEqual([
      { key: 'verify--a', prompt: 'verify shard A exactly' },
      { key: 'reverse-audit--round-1', prompt: 'audit round one exactly' },
    ]);
  });
  // 【補足】同じキーが複数のマニフェストに現れたら（同じエージェントを二重起動しないよう）拒否することを検証する。
  it('rejects duplicate keys across manifests', () => {
    const file = manifest(['verify--a']);
    expect(() => readWorkflowBatches(plan, [file, file])).toThrow(/duplicate/);
  });
  // 【補足】(1) 別の計画ファイルに対して読もうとした場合（plan の実パス不一致）と、(2) 同じパスの計画ファイルの
  // mtime が進んだ場合（再取得された別の実行 = epoch 不一致）の両方で拒否することを検証する。
  it('rejects another plan and a recaptured run at the same path', () => {
    const file = manifest(['verify--a']);
    const other = join(dir, 'other.json');
    writeFileSync(other, '{}');
    expect(() => readWorkflowBatches(other, [file])).toThrow(/another plan/);
    utimesSync(
      plan,
      new Date(Date.now() + 10000),
      new Date(Date.now() + 10000),
    );
    expect(() => readWorkflowBatches(plan, [file])).toThrow(/another plan/);
  });
  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。マニフェスト作成後に、選ばれたキーの
  // 記録ファイルを「削除（missing）」「mtime を 1970 年に戻す＝計画より古い（stale）」「別内容で記録し直す（changed）」
  // のいずれかにすると、読み戻し時にすべて拒否されることを検証する。changed はダイジェスト照合で検出される。
  it.each(['missing', 'stale', 'changed'])(
    'rejects a %s selected record',
    (mode) => {
      const file = manifest(['verify--a']);
      const record = recordedPromptPath(plan, 'verify--a');
      if (mode === 'missing') rmSync(record);
      if (mode === 'stale') utimesSync(record, new Date(0), new Date(0));
      if (mode === 'changed')
        recordPrompt(plan, 'verify--a', 'different shard');
      expect(() => readWorkflowBatches(plan, [file])).toThrow(
        /missing, stale or changed/,
      );
    },
  );
  // 【補足】入力の異常系をまとめて検証する: キーが空の作成、未記録キーの作成、マニフェスト 0 個での読み戻し、
  // 中身が `null` の壊れたマニフェスト（`batch?.plan` が undefined になり「別の計画」として拒否される）。
  it('refuses empty selections, unrecorded keys and malformed manifests', () => {
    expect(() => createWorkflowBatch(plan, [])).toThrow(/nonempty/);
    expect(() => createWorkflowBatch(plan, ['unrecorded'])).toThrow(/missing/);
    expect(() => readWorkflowBatches(plan, [])).toThrow(/no manifests/);
    const file = join(dir, 'bad.json');
    writeFileSync(file, 'null');
    expect(() => readWorkflowBatches(plan, [file])).toThrow(/another plan/);
  });
});
