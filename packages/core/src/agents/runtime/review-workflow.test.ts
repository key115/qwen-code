/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: src/agents/runtime/review-workflow.ts の単体テスト。
// `/review` コマンドが生成したレビュー用ワークフロースクリプトにだけ、通常より緩い実行上限
// （サブエージェントのターン数・時間、同時実行数、全体の経過時間）を与える判定と値の算出を検証する。
// 本体の呼び出し元: src/agents/runtime/workflow-runner.ts（resolveReviewWorkflowLimits）、
// packages/cli/src/commands/review/lib/deadline.ts（resolveReviewWorkflowConcurrency）。
// 緩い上限を任意のスクリプトに悪用させないため、配置場所・ファイル名のハッシュ・シンボリックリンクの
// 扱いを厳しく確認するテストが中心になっている。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveReviewWorkflowConcurrency,
  resolveReviewWorkflowLimits,
} from './review-workflow.js';

// 【補足】各テストの前に一時ディレクトリへ `<generated>/review/session/qwen-review-<10桁>-<SHA-256>.js` を作る。
// ファイル名の SHA-256 部分は source（'return 1;'）のハッシュと一致させてあり、これが「正規のレビュー用スクリプト」の条件。
describe('generated review workflow limits', () => {
  let root: string;
  let generated: string;
  let script: string;
  const source = 'return 1;';
  const filename = `qwen-review-0123456789-${createHash('sha256').update(source).digest('hex')}.js`;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'review-workflow-'));
    generated = path.join(root, 'generated');
    script = path.join(generated, 'review', 'session', filename);
    await fs.mkdir(path.dirname(script), { recursive: true });
    await fs.writeFile(script, source);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  // 【補足】review ディレクトリ内でも、命名規則に合わないファイル（wave.js）には緩い上限を与えない（undefined）。
  it('does not grant review limits to an arbitrary file in the review directory', async () => {
    const arbitrary = path.join(path.dirname(script), 'wave.js');
    await fs.writeFile(arbitrary, source);
    expect(
      await resolveReviewWorkflowLimits(arbitrary, generated, source, {}),
    ).toBeUndefined();
  });

  // 【補足】ディスク上のファイルではなく「実際に実行するために読み込んだソース」のハッシュを照合する。
  // 読み込み後にファイルを差し替える（TOCTOU: 確認時と使用時の不一致）攻撃を防ぐため。
  it('checks the exact source loaded for execution against the filename digest', async () => {
    expect(
      await resolveReviewWorkflowLimits(script, generated, 'return 2;', {}),
    ).toBeUndefined();
    await fs.writeFile(script, 'return 2;');
    expect(
      await resolveReviewWorkflowLimits(script, generated, source, {}),
    ).toBeDefined();
  });

  // 【補足】判定中にファイルが消えたり、generated のパスが不正だったりしても例外にせず、
  // 通常の上限（undefined）で実行を続けることを確認する（以下 2 件）。
  it('does not fail a loaded workflow when its script disappears during classification', async () => {
    await fs.unlink(script);
    await expect(
      resolveReviewWorkflowLimits(script, generated, source, {}),
    ).resolves.toBeUndefined();
  });

  it('does not fail a loaded workflow when the generated root is not a directory', async () => {
    const rootFile = path.join(root, 'file');
    await fs.writeFile(rootFile, 'not a directory');
    await expect(
      resolveReviewWorkflowLimits(
        script,
        path.join(rootFile, 'generated'),
        source,
        {},
      ),
    ).resolves.toBeUndefined();
  });

  // 【補足】環境変数が無い場合の既定値: 500 ターン・100 分／エージェント、同時実行 10、全体 6 時間（21,600,000 ms）。
  it('gives generated review scripts enough time for a large review wave', async () => {
    expect(
      await resolveReviewWorkflowLimits(script, generated, source, {}),
    ).toEqual({
      subagent: { max_turns: 500, max_time_minutes: 100 },
      concurrency: 10,
      maxWallClockMs: 21_600_000,
    });
  });

  // 【補足】運用者（operator）が環境変数で指定した値を尊重するが、エージェントごとの上限は
  // 既定値（500 ターン・100 分）を超えないように切り詰める（999 を指定しても 500/100）。
  it('honors operator limits and clamps the per-agent hard ceilings', async () => {
    expect(
      await resolveReviewWorkflowLimits(script, generated, source, {
        QWEN_CODE_WORKFLOW_AGENT_MAX_TURNS: '120',
        QWEN_CODE_WORKFLOW_AGENT_MAX_MINUTES: '45',
        QWEN_CODE_MAX_WORKFLOW_SECONDS: '12000',
        QWEN_CODE_MAX_WORKFLOW_CONCURRENCY: '3',
      }),
    ).toEqual({
      subagent: { max_turns: 120, max_time_minutes: 45 },
      concurrency: 3,
      maxWallClockMs: 12_000_000,
    });
    expect(
      (
        await resolveReviewWorkflowLimits(script, generated, source, {
          QWEN_CODE_WORKFLOW_AGENT_MAX_TURNS: '999',
          QWEN_CODE_WORKFLOW_AGENT_MAX_MINUTES: '999',
        })
      )?.subagent,
    ).toEqual({ max_turns: 500, max_time_minutes: 100 });
  });

  // 【補足】数値でない・負の値などの不正な環境変数は無視して既定値を使う。
  it('uses review defaults for invalid limits and deadlines', async () => {
    expect(
      await resolveReviewWorkflowLimits(script, generated, source, {
        QWEN_CODE_WORKFLOW_AGENT_MAX_TURNS: 'invalid',
        QWEN_CODE_WORKFLOW_AGENT_MAX_MINUTES: '-2',
        QWEN_CODE_MAX_WORKFLOW_SECONDS: 'NaN',
        QWEN_REVIEW_DEADLINE_EPOCH: 'invalid',
      }),
    ).toEqual({
      subagent: { max_turns: 500, max_time_minutes: 100 },
      concurrency: 10,
      maxWallClockMs: 21_600_000,
    });
  });

  // 【補足】QWEN_REVIEW_DEADLINE_EPOCH（レビュー全体の締め切り、UNIX 秒）がある場合の計算例。
  // 現在時刻 nowMs=1,000,000（=1000 秒）、締め切り 4600 秒、まとめ（compose）用の予約 1200 秒（既定）とすると、
  // 残り = 4600 - 1000 - 1200 = 2400 秒 → 2,400,000 ms。
  // - 運用者の上限 30 秒の方が短ければそちらを使う（上限を広げることはしない）。
  // - 予約を 0 秒にすると 3600 秒。
  // - 現在時刻 3400 秒では残りが 0 になり、起動自体をエラーにする。
  it('reserves time for compose and never widens an operator timeout', async () => {
    const env = { QWEN_REVIEW_DEADLINE_EPOCH: '4600' };
    expect(
      (
        await resolveReviewWorkflowLimits(
          script,
          generated,
          source,
          env,
          1_000_000,
        )
      )?.maxWallClockMs,
    ).toBe(2_400_000);
    expect(
      (
        await resolveReviewWorkflowLimits(
          script,
          generated,
          source,
          {
            ...env,
            QWEN_CODE_MAX_WORKFLOW_SECONDS: '30',
          },
          1_000_000,
        )
      )?.maxWallClockMs,
    ).toBe(30_000);
    expect(
      (
        await resolveReviewWorkflowLimits(
          script,
          generated,
          source,
          {
            ...env,
            QWEN_REVIEW_DEADLINE_COMPOSE_FLOOR_SECONDS: '0',
          },
          1_000_000,
        )
      )?.maxWallClockMs,
    ).toBe(3_600_000);
    await expect(
      resolveReviewWorkflowLimits(script, generated, source, env, 3_400_000),
    ).rejects.toThrow(/compose reserve floor/);
  });

  // 【補足】判定はリンク解決後の実パス（canonical path）で行う。次のケースを確認している:
  // - 'review-copy' のように接頭辞だけ似たディレクトリや、スクリプト内の meta 情報では判定しない。
  // - review 配下に置いたシンボリックリンクが外のファイルを指していても拒否する。
  // - generated へのエイリアス（リンク）経由でスクリプトを指定するのは実体が正しいので許可する。
  // - generated ディレクトリ自体にリンクを渡した場合は拒否する。
  it('classifies the canonical location, not metadata, path prefixes or symlinks', async () => {
    const generic = path.join(generated, 'review-copy', 'wave.js');
    await fs.mkdir(path.dirname(generic));
    await fs.writeFile(
      generic,
      "export const meta = {name:'review-step-3a', description:'review'}; return 1;",
    );
    const link = path.join(path.dirname(script), 'escape.js');
    await fs.symlink(generic, link);
    expect(
      await resolveReviewWorkflowLimits(generic, generated, source, {}),
    ).toBeUndefined();
    expect(
      await resolveReviewWorkflowLimits(link, generated, source, {}),
    ).toBeUndefined();
    const alias = path.join(root, 'alias');
    await fs.symlink(generated, alias);
    expect(
      await resolveReviewWorkflowLimits(
        path.join(alias, 'review', 'session', filename),
        generated,
        source,
        {},
      ),
    ).toBeDefined();
    expect(
      await resolveReviewWorkflowLimits(script, alias, source, {}),
    ).toBeUndefined();
  });
});

// 【補足】同時実行数の決め方の検証（it.each の各行は [環境変数, 期待値]）。
// QWEN_CODE_MAX_WORKFLOW_CONCURRENCY → QWEN_CODE_MAX_TOOL_CONCURRENCY → 既定 10 の順に採用し、
// 上限 64 で切り詰める。不正値・0 は未設定として扱う。
// CLI 側（deadline.ts）の見積もりと同じ値になることが重要（admission estimates = 受け入れ可否の見積もり）。
describe('review workflow concurrency shared with admission estimates', () => {
  it.each([
    [{}, 10],
    [{ QWEN_CODE_MAX_TOOL_CONCURRENCY: '7' }, 7],
    [
      {
        QWEN_CODE_MAX_TOOL_CONCURRENCY: '7',
        QWEN_CODE_MAX_WORKFLOW_CONCURRENCY: '3',
      },
      3,
    ],
    [{ QWEN_CODE_MAX_WORKFLOW_CONCURRENCY: '1' }, 1],
    [{ QWEN_CODE_MAX_WORKFLOW_CONCURRENCY: '999' }, 64],
    [
      {
        QWEN_CODE_MAX_WORKFLOW_CONCURRENCY: 'oops',
        QWEN_CODE_MAX_TOOL_CONCURRENCY: '7',
      },
      7,
    ],
    [
      {
        QWEN_CODE_MAX_WORKFLOW_CONCURRENCY: 'oops',
        QWEN_CODE_MAX_TOOL_CONCURRENCY: '0',
      },
      10,
    ],
  ])('resolves %j to %i', (env, expected) => {
    expect(resolveReviewWorkflowConcurrency(env)).toBe(expected);
  });
});
