/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Regression guard for #8079 — workspace skill status polling repeatedly
 * triggered full skill rescans (232,406 `SKILL_LOAD` lines in one daemon
 * session).
 *
 * Deliberately unmocked: the rest of `skill-manager.test.ts` mocks `fs`, which
 * can only prove that `refreshCache()` was not *called*. The invariant that
 * actually broke is that a status read must not touch the filesystem, so this
 * file drives a real temp tree and counts syscalls.
 *
 * 【補足】このファイルの役割: SkillManager の「読み取りモデル」に対する回帰テスト。
 * ワークスペースのスキル状態（デーモンの packages/cli/src/serve/workspace-skills-status.ts などが
 * getCachedSkills() で取得する）を読むだけの操作が、ファイルシステムへの再スキャンを
 * 引き起こしてはいけない、という不変条件を、実ファイルを使って readFile / readdir の呼び出し回数で確認する。
 *
 * 日本語
 * #8079 の回帰防止テスト。ワークスペースのスキル状態をポーリングするたびに、スキルの完全な
 * 再スキャンが何度も発生していた（1 つのデーモンセッションで `SKILL_LOAD` のログが 232,406 行）。
 *
 * あえてモックしていない: `skill-manager.test.ts` の他のテストは `fs` をモックしているが、それでは
 * 「`refreshCache()` が *呼ばれなかった*」ことしか証明できない。実際に壊れていた不変条件は
 * 「状態の読み取りはファイルシステムに触れてはならない」というものなので、このファイルは本物の
 * 一時ディレクトリ構成を使い、システムコール（syscall）の回数を数える。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'node:path';
import * as os from 'node:os';
import { SkillManager } from './skill-manager.js';
import type { Config } from '../config/config.js';

// Counting wrappers that delegate to the real implementations — ESM namespaces
// are not configurable, so `vi.spyOn` cannot be used on them directly.
//
// 日本語
// 本物の実装に処理を委譲しつつ呼び出し回数を数えるラッパー。ESM の名前空間オブジェクト
// （`import * as fs` で得られるもの）はプロパティを再定義できないため、`vi.spyOn` を直接使えない。
// 【補足】そこで vi.mock() で fs/promises モジュールごと差し替え、readFile/readdir だけをスパイ用の
// vi.fn()（中身は本物の関数）にする。vi.hoisted() は vi.mock() のファクトリーより先にスパイを用意するため。
const { readFileSpy, readdirSpy } = vi.hoisted(() => ({
  readFileSpy: vi.fn(),
  readdirSpy: vi.fn(),
}));

// 【補足】`default: actual` は `import fs from 'fs/promises'` 形式（default import）で使う側にも
// 本物を返すため。named import 側の readFile/readdir だけがカウント対象になる。
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  readFileSpy.mockImplementation(actual.readFile);
  readdirSpy.mockImplementation(actual.readdir);
  return {
    ...actual,
    default: actual,
    readFile: readFileSpy,
    readdir: readdirSpy,
  };
});

// 【補足】トップレベル await（ESM で使える）で、モック済みの fs/promises を取得する。
// テスト内のフィクスチャ作成もこれを使うので、作成後に mockClear() してカウントから除外する。
const fsPromises = await import('fs/promises');

const SKILL_COUNT = 6;

// 【補足】SkillManager が使う最小限の Config メソッドだけを持つスタブ。
// `as unknown as Config` は型を強制変換するイディオム（Java のキャストより緩く、実行時チェックはない）。
function makeSkillManagerConfig(projectRoot: string): Config {
  return {
    isSafeMode: () => false,
    getBareMode: () => false,
    getProjectRoot: () => projectRoot,
    getActiveExtensions: () => [],
  } as unknown as Config;
}

describe('workspace skills read model (real filesystem)', () => {
  let projectRoot: string;
  let manager: SkillManager;

  // 【補足】一時ディレクトリに `.qwen/skills/skill-0..5/SKILL.md` を作り、プロジェクトレベルのスキルを 6 個用意する。
  beforeEach(async () => {
    projectRoot = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), 'qwen-skill-read-model-'),
    );
    const skillsDir = path.join(projectRoot, '.qwen', 'skills');
    for (let i = 0; i < SKILL_COUNT; i++) {
      const dir = path.join(skillsDir, `skill-${i}`);
      await fsPromises.mkdir(dir, { recursive: true });
      await fsPromises.writeFile(
        path.join(dir, 'SKILL.md'),
        `---\nname: skill-${i}\ndescription: Skill number ${i}\n---\n\nBody ${i}\n`,
        'utf-8',
      );
    }

    manager = new SkillManager(makeSkillManagerConfig(projectRoot));
    // Cleared after the tree is built so fixture setup is not counted. （ツリー構築後にクリアし、フィクスチャ作成の分をカウントに含めないようにする。）
    readFileSpy.mockClear();
    readdirSpy.mockClear();
  });

  afterEach(async () => {
    await fsPromises.rm(projectRoot, { recursive: true, force: true });
  });

  // 【補足】refreshCache() 後に getCachedSkills() を 50 回呼んでも、readFile/readdir の回数が
  // 1 回も増えないことを確認する（バグ報告の「状態の連続読み取り」を再現した形）。
  it('serves repeated cached reads without any filesystem work', async () => {
    await manager.refreshCache();

    // Sanity: the refresh really did the scan and parse we are about to assert
    // does not repeat. Without this the test would also pass if the fixture
    // silently produced no skills. Counts are scoped to the project level —
    // user and bundled levels resolve against the real environment.
    // 日本語
    // 健全性チェック: これから「繰り返されない」と主張するスキャンと解析を、refresh が本当に行ったことを
    // 確認する。これが無いと、フィクスチャが黙ってスキルを 0 個しか作らなかった場合にもテストが通ってしまう。
    // 件数はプロジェクトレベルに限定している（ユーザーレベルと同梱スキルは実行環境の実物を参照するため）。
    const readsAfterRefresh = readFileSpy.mock.calls.length;
    const dirReadsAfterRefresh = readdirSpy.mock.calls.length;
    expect(manager.getCachedSkills('project')).toHaveLength(SKILL_COUNT);
    expect(readsAfterRefresh).toBeGreaterThanOrEqual(SKILL_COUNT);
    expect(dirReadsAfterRefresh).toBeGreaterThan(0);

    // The shape of the reported bug: many status reads in a row. （報告されたバグの形: 状態の読み取りが連続して何度も起きる。）
    for (let i = 0; i < 50; i++) {
      expect(manager.getCachedSkills('project')).toHaveLength(SKILL_COUNT);
    }

    expect(readFileSpy.mock.calls.length).toBe(readsAfterRefresh);
    expect(readdirSpy.mock.calls.length).toBe(dirReadsAfterRefresh);
  });

  // 【補足】まだ refreshCache() していない「冷えた（cold）」キャッシュでは null を返し、
  // 読み取りをきっかけにスキャンを始めない（キャッシュを温めない）ことを確認する。
  it('reports a cold cache instead of warming it', async () => {
    expect(manager.getCachedSkills()).toBeNull();
    // A cold read must stay cold — this is what lets the daemon represent
    // "not initialized yet" instead of a status request paying for discovery.
    // 日本語
    // 冷えた読み取りは冷えたままでなければならない。これによりデーモンは、状態リクエストのたびに
    // スキル探索のコストを払うのではなく、「まだ初期化されていない」ことを表現できる。
    expect(manager.getCachedSkills()).toBeNull();

    expect(readFileSpy).not.toHaveBeenCalled();
    expect(readdirSpy).not.toHaveBeenCalled();
  });

  // 【補足】読み取りがファイルを見ないからといって変更を取りこぼしたままにならず、明示的な
  // refreshCache() を呼べば新しく追加したスキルが反映されることを確認する。
  it('still picks up on-disk changes through an explicit refresh', async () => {
    await manager.refreshCache();
    expect(manager.getCachedSkills('project')).toHaveLength(SKILL_COUNT);

    const added = path.join(projectRoot, '.qwen', 'skills', 'skill-added');
    await fsPromises.mkdir(added, { recursive: true });
    await fsPromises.writeFile(
      path.join(added, 'SKILL.md'),
      '---\nname: skill-added\ndescription: Added later\n---\n\nBody\n',
      'utf-8',
    );

    // Cached read stays on the committed snapshot... （キャッシュ読み取りは確定済みのスナップショットのまま……）
    expect(manager.getCachedSkills('project')).toHaveLength(SKILL_COUNT);
    // ...and the explicit refresh is what publishes the new one. （……新しいスナップショットを公開するのは明示的な refresh の役目。）
    await manager.refreshCache();
    expect(manager.getCachedSkills('project')).toHaveLength(SKILL_COUNT + 1);
  });
});
