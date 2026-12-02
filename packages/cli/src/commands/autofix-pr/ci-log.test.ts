/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen autofix-pr ci-log <pr> <run-id>`（./ci-log.ts）の単体テスト。
// ci-log は /autofix-pr スキルが CI 失敗を検知したときに呼び、失敗ジョブごとのログ末尾を
// `<監視ルート>/.qwen/tmp/autofix-pr-<pr>-ci-<runId>.log` に保存して、そのパスを JSON で標準出力に出す。
// - tailJob: 1 ジョブ分のログから「最後の ##[error] まで」の末尾 N 行を取り出す純粋関数のテスト。
// - runCiLog: gh CLI 呼び出し（モック）とファイル書き込み（実際の一時ディレクトリ）を組み合わせ、
//   引数検証・進行中の実行への対応・シンボリックリンク対策・古い gh への後方互換・時間予算・
//   一部ジョブの取得失敗・失敗ジョブなしの拒否を検証する。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  writeFileSync,
  symlinkSync,
  lstatSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 【補足】vi.mock のファクトリから参照するモックを vi.hoisted で先に用意する（vi.mock は import より先に実行されるため）。
// gh: gh CLI 呼び出しの代わり。root: 監視ルート（テストごとに一時ディレクトリを入れる）。stdout: 出力行の記録。
const mocks = vi.hoisted(() => ({
  gh: vi.fn((..._args: string[]): string => ''),
  root: '',
  stdout: vi.fn((_line: string) => {}),
}));

// 【補足】importOriginal で本物のモジュールを読み込み、一部の関数だけを差し替える部分モック。
// gh 呼び出しと認証確認、監視状態の検証（state.js）を無効化し、ci-log 自身のロジックだけを試せるようにする。
// requireState は owner/repo が 'o'/'r' の状態を返すので、API パスは repos/o/r/... になる。
vi.mock('../review/lib/gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../review/lib/gh.js')>()),
  gh: mocks.gh,
  ensureAuthenticated: () => {},
}));

vi.mock('./state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./state.js')>()),
  watchRoot: () => mocks.root,
  resolveWatchRoot: () => mocks.root,
  requireState: () => ({ host: 'github.com', owner: 'o', repo: 'r' }),
  assertOwnedBySession: () => {},
  assertWatching: () => {},
}));

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLineSafe: () => {},
}));

import { runCiLog, tailJob } from './ci-log.js';
import type { RefusalCode } from './refusal.js';

/** A refusal with its code: what the skill acts on. */
// 拒否の内容とコード。
// スキルはこのコードに従って動く。
const refused = (code: RefusalCode, message: RegExp) =>
  expect.objectContaining({ code, message: expect.stringMatching(message) });

// 【補足】tailJob は各行を「ジョブ名\t本文」の形にし、省略した行数を「… N earlier/later lines omitted」で示す。
// file() は返された行配列をファイル内容と同じ形（改行区切り＋末尾改行）にまとめる補助関数。
describe('tailJob', () => {
  const file = (lines: string[]) => `${lines.join('\n')}\n`;

  it('keeps the last lines of a job and says how many were dropped', () => {
    expect(file(tailJob('build', 'one\ntwo\nthree\n', 2))).toBe(
      [
        'build\t… 1 earlier lines omitted',
        'build\ttwo',
        'build\tthree',
        '',
      ].join('\n'),
    );
    expect(file(tailJob('test', 'alpha', 2))).toBe('test\talpha\n');
  });

  // 【補足】ジョブ後の後処理（Post job cleanup など）は失敗原因と無関係なので、最後の ##[error] 行で切り、
  // その後ろの行数は "later lines omitted" として示すことを確認する。
  it('ends a job at its last error, before the post-job steps', () => {
    const log = [
      'Run npm test',
      'FAIL a.test.ts',
      '##[error]Process completed with exit code 1.',
      'Post job cleanup.',
      'Cleaning up orphan processes',
    ].join('\n');
    expect(file(tailJob('test', log, 2))).toBe(
      [
        'test\t… 1 earlier lines omitted',
        'test\tFAIL a.test.ts',
        'test\t##[error]Process completed with exit code 1.',
        'test\t… 2 later lines omitted',
        '',
      ].join('\n'),
    );
  });

  it('keeps a short log whole', () => {
    expect(file(tailJob('test', 'ok', 200))).toBe('test\tok\n');
  });

  // 【補足】20 万行のような巨大な末尾でも正しく扱えることを確認する。
  // 配列を関数引数に展開（push(...lines)）すると約 11 万行で JS エンジンの引数個数上限を超えるため、
  // tailJob は 1 行ずつ push している。その実装を守る回帰テスト。
  it('keeps a tail longer than the engine takes as arguments', () => {
    const log = Array.from({ length: 200_000 }, (_, i) => `line ${i}`).join(
      '\n',
    );
    const text = file(tailJob('test', log, 200_000));
    expect(text.endsWith('test\tline 199999\n')).toBe(true);
    expect(text.split('\n')).toHaveLength(200_001);
  });
});

// 【補足】runCiLog のテスト。各テストで一時ディレクトリを監視ルートとし、.qwen/tmp を作ってから実行する。
// 実ファイルに書かせて内容を読み返すことで、書き込み先・ファイル形式まで検証する。
describe('runCiLog', () => {
  beforeEach(() => {
    mocks.root = mkdtempSync(join(tmpdir(), 'autofix-ci-log-'));
    mkdirSync(join(mocks.root, '.qwen', 'tmp'), { recursive: true });
    mocks.gh.mockReset();
    mocks.stdout.mockReset();
  });

  afterEach(() => {
    rmSync(mocks.root, { recursive: true, force: true });
  });

  // 【補足】0・負数・NaN・小数の行数は slice() でログ全体を残してしまうので、正の整数以外は拒否する。
  it('refuses a line count that would keep the whole log', () => {
    for (const lines of [0, -5, Number.NaN, 1.5]) {
      expect(() => runCiLog(7, 1, lines)).toThrow(/positive integer/);
    }
  });

  it('refuses a malformed PR number or run id', () => {
    expect(() => runCiLog(Number.NaN, 1, 200)).toThrow(/PR number/);
    expect(() => runCiLog(7, 1.5, 200)).toThrow(/run id/);
  });

  // `gh run view --log-failed` refuses a run that is still in progress, which
  // is when snapshot first reports the failed job.
  // snapshot が失敗したジョブを最初に報告した時点では、ワークフロー全体がまだ進行中のことがある。
  // gh run view --log-failed はその状態の実行を受け付けない。
  it('reads finished failed jobs one by one while the run is still going', () => {
    // 【補足】--paginate 付きの呼び出しはジョブ一覧（jq で 1 行 1 JSON にしたもの）を返し、
    // それ以外（ジョブごとのログ取得）は ANSI 色コード付きのログを返す。成功ジョブ（Lint）は対象外で、
    // failure と timed_out のジョブだけを REST の jobs/<id>/logs から読むこと、
    // 色コードが除去されてファイルに書かれることを確認する。
    mocks.gh.mockImplementation((...args: string[]) => {
      if (args.includes('--paginate')) {
        return [
          '{"id":1,"name":"Lint","conclusion":"success"}',
          '{"id":2,"name":"Test","conclusion":"failure"}',
          '{"id":3,"name":"E2E","conclusion":"timed_out"}',
        ].join('\n');
      }
      const id = args.at(-1)!.match(/jobs\/(\d+)\/logs/)![1];
      return `\u001b[31merror in job ${id}\u001b[0m`;
    });
    runCiLog(7, 456, 200);
    expect(mocks.gh.mock.calls[0]).toContain(
      'repos/o/r/actions/runs/456/jobs?per_page=30',
    );
    expect(mocks.gh.mock.calls.slice(1).map((call) => call.at(-1))).toEqual([
      'repos/o/r/actions/jobs/2/logs',
      'repos/o/r/actions/jobs/3/logs',
    ]);
    const { path, jobs } = JSON.parse(mocks.stdout.mock.calls[0][0]);
    expect(jobs).toEqual(['Test', 'E2E']);
    expect(readFileSync(path, 'utf8')).toBe(
      'Test\terror in job 2\nE2E\terror in job 3\n',
    );
  });

  // 【補足】セキュリティ対策の検証。ログの保存先にあらかじめ外部ファイルへのシンボリックリンクを置いておき、
  // 書き込みがリンクをたどらず（外部ファイルは 'keep me' のまま）、リンク自体を通常ファイルに置き換えることを確認する。
  // 監視対象 PR のコードがリンクを仕込んで任意のファイルを上書きさせる攻撃を防ぐため。
  it('replaces a link planted at its log path instead of writing through it', () => {
    mocks.gh.mockImplementation((...args: string[]) =>
      args.includes('--paginate')
        ? '{"id":2,"name":"Test","conclusion":"failure"}'
        : 'boom',
    );
    const outside = join(mocks.root, 'outside.txt');
    writeFileSync(outside, 'keep me');
    const log = join(mocks.root, '.qwen', 'tmp', 'autofix-pr-7-ci-456.log');
    symlinkSync(outside, log);
    runCiLog(7, 456, 200);
    expect(readFileSync(outside, 'utf8')).toBe('keep me');
    expect(lstatSync(log).isFile()).toBe(true);
    expect(readFileSync(log, 'utf8')).toBe('Test\tboom\n');
  });

  // 【補足】古い gh は --allow-escape-sequences を知らず "unknown flag" で失敗する。
  // その場合はフラグなしの `gh api <path>` で再実行してログを得ることを確認する（後方互換）。
  it('falls back for a gh without --allow-escape-sequences', () => {
    mocks.gh.mockImplementation((...args: string[]) => {
      if (args.includes('--paginate')) {
        return '{"id":2,"name":"Test","conclusion":"failure"}';
      }
      if (args.includes('--allow-escape-sequences')) {
        throw Object.assign(new Error('gh failed'), {
          stderr: 'unknown flag: --allow-escape-sequences',
        });
      }
      return 'boom';
    });
    runCiLog(7, 456, 200);
    expect(mocks.gh.mock.calls.at(-1)).toEqual([
      'api',
      'repos/o/r/actions/jobs/2/logs',
    ]);
    const { path } = JSON.parse(mocks.stdout.mock.calls[0][0]);
    expect(readFileSync(path, 'utf8')).toBe('Test\tboom\n');
  });

  // 【補足】時間予算（8 分）の検証。Date.now をスパイして疑似時計 clock を返させ、ログを 1 件取るたびに 9 分進める。
  // 1 件目（Test）を読んだ時点で予算切れになり、2 件目（E2E）はログを読まずに「時間切れ」と書いてでも
  // ファイルを書き出すことを確認する。シェルツールの 10 分制限で何も書かずに強制終了されるのを防ぐため。
  it('lists the jobs left once its time is spent, so the shell never kills it unwritten', () => {
    const now = vi.spyOn(Date, 'now');
    let clock = 1_000_000;
    now.mockImplementation(() => clock);
    mocks.gh.mockImplementation((...args: string[]) => {
      if (args.includes('--paginate')) {
        return [
          '{"id":2,"name":"Test","conclusion":"failure"}',
          '{"id":3,"name":"E2E","conclusion":"failure"}',
        ].join('\n');
      }
      clock += 9 * 60_000;
      return 'boom';
    });
    try {
      runCiLog(7, 456, 200);
    } finally {
      now.mockRestore();
    }
    const { path, jobs } = JSON.parse(mocks.stdout.mock.calls[0][0]);
    expect(jobs).toEqual(['Test', 'E2E']);
    expect(readFileSync(path, 'utf8')).toBe(
      'Test\tboom\nE2E\tlog unavailable: ci-log ran out of time; the jobs above were read\n',
    );
  });

  // 【補足】ジョブ一覧の取得自体にかかった時間も予算に含める（計時は一覧取得の前から始まる）ことを確認する。
  it('counts the listing of the jobs in its time', () => {
    const now = vi.spyOn(Date, 'now');
    let clock = 1_000_000;
    now.mockImplementation(() => clock);
    mocks.gh.mockImplementation((...args: string[]) => {
      if (args.includes('--paginate')) {
        clock += 9 * 60_000;
        return '{"id":2,"name":"Test","conclusion":"failure"}';
      }
      return 'boom';
    });
    try {
      runCiLog(7, 456, 200);
    } finally {
      now.mockRestore();
    }
    const { path } = JSON.parse(mocks.stdout.mock.calls[0][0]);
    expect(readFileSync(path, 'utf8')).toBe(
      'Test\tlog unavailable: ci-log ran out of time; the jobs above were read\n',
    );
    // The listing is all that was asked.
    // 求められたのは一覧の取得だけ。
    expect(mocks.gh).toHaveBeenCalledTimes(1);
  });

  // 【補足】1 件のログ取得が 404 で失敗しても全体を失敗させず、そのジョブには stderr の 1 行目を理由として書き、
  // 他のジョブのログは残すことを確認する。
  it('keeps the other logs when one cannot be read', () => {
    mocks.gh.mockImplementation((...args: string[]) => {
      if (args.includes('--paginate')) {
        return [
          '{"id":2,"name":"Test","conclusion":"failure"}',
          '{"id":3,"name":"E2E","conclusion":"failure"}',
        ].join('\n');
      }
      if (args.at(-1)!.includes('jobs/3/')) {
        throw Object.assign(new Error('gh failed'), {
          stderr: 'HTTP 404: Not Found\n',
        });
      }
      return 'boom';
    });
    runCiLog(7, 456, 200);
    const { path, jobs } = JSON.parse(mocks.stdout.mock.calls[0][0]);
    expect(jobs).toEqual(['Test', 'E2E']);
    expect(readFileSync(path, 'utf8')).toBe(
      'Test\tboom\nE2E\tlog unavailable: HTTP 404: Not Found\n',
    );
  });

  // 【補足】完了済みの失敗ジョブが 1 つもなければ、空ファイルを書く代わりに no_failed_job コードの拒否
  // （AutofixPrRefusal）を投げ、標準出力にもファイルにも何も残さないことを確認する。
  // 空ファイルだと修正エージェントが「ログに手がかりがない」と誤解するため。
  it('refuses a run with no finished failed job instead of writing an empty log', () => {
    mocks.gh.mockImplementation((...args: string[]) =>
      args.includes('--paginate')
        ? '{"id":1,"name":"Lint","conclusion":"success"}'
        : '',
    );
    expect(() => runCiLog(7, 456, 200)).toThrow(
      refused(
        'no_failed_job',
        /run 456 has no finished job that failed or timed out/,
      ),
    );
    expect(mocks.stdout).not.toHaveBeenCalled();
    expect(
      existsSync(join(mocks.root, '.qwen', 'tmp', 'autofix-pr-7-ci-456.log')),
    ).toBe(false);
  });
});
