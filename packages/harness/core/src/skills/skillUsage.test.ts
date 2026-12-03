/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SkillUsage } from './skillUsage.js';

// 【補足】このファイルの役割: SkillUsage（skillUsage.ts）の単体テスト。
// SkillUsage はスキル（skill）の利用回数と最終利用時刻を JSON ファイル
// （既定は ~/.qwen 配下の skill-usage.json）に記録し、スキル一覧の並び順を決める
// 「利用頻度スコア」を返すクラス。skillManager.ts の getUsageScore() / recordUsage() から使われる。
// テストでは実ファイル I/O を使い、一時ディレクトリ（mkdtemp）に JSON を置いて検証する
// （モックを使わず、ロックファイルやアトミック書き込みも実際に動かす）。

describe('Skill usage for listing priority', () => {
  let directory: string;
  let file: string;
  // 【補足】各テストごとに独立した一時ディレクトリを作り、テスト間で利用履歴が混ざらないようにする。
  // afterEach で丸ごと削除する（Java の JUnit の @TempDir に近い使い方）。
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'skill-usage-'));
    file = path.join(directory, 'skill-usage.json');
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  // 【補足】スコア計算の 3 つの性質をまとめて検証する:
  //   1. 永続化: 別インスタンス（resumed）で読み直しても回数が残っている。
  //   2. デバウンス（debounce）: 同じスキルの記録は 60 秒未満なら 1 回として数える。
  //      now と now+59_999ms は 1 回、now+60_000ms で 2 回目 → usageCount=2。
  //   3. 減衰（decay）: スコア = usageCount × max(0.5^(経過日数/7), 0.1)。
  //      7 日後は半減して 2×0.5=1、70 日後は下限（floor）0.1 が効いて 2×0.1=0.2。
  // 古い利用履歴がいつまでも上位に残らないようにする仕様を担保している。
  it('persists frequency, debounces within a minute, and applies the native weekly decay and floor', async () => {
    const usage = new SkillUsage(file);
    const now = 1_800_000_000_000;
    expect(usage.getScore('inspect', now)).toBe(0);
    await usage.record('inspect', now);
    await usage.record('inspect', now + 59_999);
    await usage.record('inspect', now + 60_000);
    const resumed = new SkillUsage(file);
    expect(resumed.getScore('inspect', now + 60_000)).toBe(2);
    expect(resumed.getScore('inspect', now + 60_000 + 7 * 86_400_000)).toBe(1);
    expect(resumed.getScore('inspect', now + 60_000 + 70 * 86_400_000)).toBe(
      0.2,
    );
  });

  // 【補足】複数セッション（別インスタンス）が同時に記録しても、互いの書き込みを上書きして
  // 消さないことを検証する。record() はファイルロック（proper-lockfile）を取り、
  // ロック内でファイルを読み直してから書き込むため、'first' と 'second' の両方が残る。
  // これが無いと、後から書いた側が前の内容を知らずに丸ごと上書きしてしまう（lost update）。
  it('merges concurrent session updates without losing unrelated skills', async () => {
    await Promise.all([
      new SkillUsage(file).record('first', 1000),
      new SkillUsage(file).record('second', 1000),
    ]);
    expect(
      Object.keys(JSON.parse(await readFile(file, 'utf8'))).sort(),
    ).toEqual(['first', 'second']);
  });

  // 【補足】利用履歴は並び順の「参考情報（advisory）」にすぎないため、JSON が壊れていても
  // 例外を投げずにスコア 0 として扱い、record() も成功（resolves）することを検証する。
  // 壊れた履歴ファイルのせいでスキルの起動（activation）自体が失敗するのを防ぐための仕様。
  it('ignores malformed advisory history without blocking activation', async () => {
    await writeFile(file, '{invalid');
    const usage = new SkillUsage(file);
    expect(usage.getScore('inspect')).toBe(0);
    await expect(usage.record('inspect')).resolves.toBeUndefined();
    expect(usage.getScore('inspect')).toBeCloseTo(1);
  });
});
