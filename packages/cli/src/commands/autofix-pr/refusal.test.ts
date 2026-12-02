/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: refusal.ts（autofix-pr ヘルパー共通の「拒否」の仕組み）のテスト。
// ヘルパーは続行できないとき、標準エラーの最終行に {"refused":コード,"next":次の手順,"message":…} の JSON 1 行を出し、
// 終了コード 1 で終わる。/autofix-pr スキル（LLM）は文面ではなく next を見て動くため、その対応表の正しさが重要。
// - nextStep: (ヘルパー名, コード) → スキルが取る次の手順 の全組み合わせ
// - refusalOf: 例外 → 拒否 JSON への変換（長さ制限、制御文字・双方向制御文字の除去）
// - withRefusals: yargs コマンドの handler を包み、例外を JSON 行 + exitCode 1 に変える
// - state.ts の監視チェック（requireState / assertWatching / assertOwnedBySession / withWatchLock）が返すコード
// - 実際の `autofix-pr` コマンド経由で、監視のないクローンでは各ヘルパーが gh を呼ぶ前に拒否すること
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import yargs, { type CommandModule } from 'yargs';
import { autofixPrCommand } from '../autofix-pr.js';

// 【補足】標準出力／標準エラーへの 1 行書き込み関数をモックし、出力された拒否 JSON を mock.calls から検査する。
// vi.hoisted() により vi.mock() のファクトリから参照できるよう先に生成している。
const mocks = vi.hoisted(() => ({
  stderr: vi.fn((_line: string) => {}),
  stdout: vi.fn((_line: string) => {}),
}));
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStderrLine: mocks.stderr,
  writeStdoutLine: mocks.stdout,
  writeStderrLineSafe: () => {},
}));

import {
  AutofixPrRefusal,
  MAX_REFUSAL_MESSAGE,
  REFUSAL_CODES,
  nextStep,
  refusalOf,
  withRefusals,
  type RefusalCode,
  type RefusalNext,
} from './refusal.js';
import {
  assertOwnedBySession,
  assertWatching,
  autofixPrPaths,
  requireState,
  withWatchLock,
  type AutofixPrState,
} from './state.js';

// 【補足】autofix-pr のサブコマンド（ヘルパー）全一覧。nextStep の全組み合わせ検査に使う。
const COMMANDS = [
  'prepare',
  'snapshot',
  'ci-log',
  'push',
  'sync',
  'reply',
  'rerun',
  'schedule',
  'fix-start',
  'fix-end',
  'status',
  'cleanup',
];

describe('nextStep', () => {
  // Every code of every helper: its step, then the helpers that differ.
  // すべてのヘルパーの全コードについて、まず共通の次の手順を確認し、その後に異なるヘルパーを調べる。
  // 【補足】ROUND: 定期タスクの 1 周期（ラウンド）の中で呼ばれるヘルパー。
  // SPEC: コードごとに [既定の次の手順, [[例外となるヘルパー群, その手順], ...]] を持つ仕様表。
  // Record<RefusalCode, …> 型なので、REFUSAL_CODES に新しいコードを足すと仕様表の書き漏れが型エラーになる。
  const ROUND = ['snapshot', 'ci-log', 'push', 'sync', 'reply', 'rerun'];
  const SPEC: Record<
    RefusalCode,
    [RefusalNext, Array<[string[], RefusalNext]>]
  > = {
    busy: ['retry', []],
    partial: ['retry', []],
    pr_closed: ['stop', [[['prepare'], 'report']]],
    not_prepared: ['report', [[ROUND, 'end_task']]],
    watch_stopped: ['report', [[ROUND, 'end_task']]],
    task_replaced: ['report', [[ROUND, 'end_task']]],
    watched_elsewhere: [
      'report',
      [
        [ROUND, 'end_task'],
        [['prepare'], 'take_over'],
      ],
    ],
    fix_in_flight: ['report', []],
    worktree_dirty: [
      'report',
      [
        [['sync'], 'discard'],
        [['push'], 'needs_human'],
      ],
    ],
    no_failed_job: ['rerun', []],
    no_background_fix: ['foreground', []],
    rerun_failed: ['needs_human', []],
    push_failed: ['needs_human', []],
    plan_invalid: ['fix_plan', []],
    failed: [
      'report',
      [
        [['push', 'rerun'], 'needs_human'],
        [['reply'], 'retry'],
      ],
    ],
  };

  // 【補足】SPEC のコード集合が REFUSAL_CODES と一致することを確かめた上で、全ヘルパー × 全コードについて
  // nextStep の結果が仕様表どおりかを網羅的に検査する。期待値を「コマンド コード → 手順」の文字列で比べるのは、
  // 失敗時にどの組み合わせが違うかをメッセージで分かりやすくするため。
  it('gives every code of every helper the step the skill takes', () => {
    expect(Object.keys(SPEC).sort()).toEqual([...REFUSAL_CODES].sort());
    for (const code of REFUSAL_CODES) {
      const [step, except] = SPEC[code];
      for (const command of COMMANDS) {
        const want =
          except.find(([commands]) => commands.includes(command))?.[1] ?? step;
        expect(`${command} ${code} → ${nextStep(command, code)}`).toBe(
          `${command} ${code} → ${want}`,
        );
      }
    }
  });

  // 【補足】it.each は表の各行ごとに同じテストを実行する（JUnit の @ParameterizedTest に相当）。
  // 上の網羅テストとは別に、代表的な組み合わせを理由付きで個別に固定し、仕様の意図を読み取れるようにしている。
  // テスト名の %s には各行の値が順に入る。
  it.each<[string, RefusalCode, RefusalNext]>([
    // Another helper holds the lock: it did nothing, so the call is run again.
    // 他のヘルパーがロックを持つ場合、こちらは何もしていないため同じ呼び出しをやり直す。
    ['sync', 'busy', 'retry'],
    ['prepare', 'busy', 'retry'],
    ['fix-end', 'busy', 'retry'],
    ['snapshot', 'partial', 'retry'],
    // A merged or closed PR stops a watch; a start has none to stop.
    // マージ済みかクローズ済みの PR なら監視を終了する。
    // 開始処理では終了対象の監視がまだない。
    ['sync', 'pr_closed', 'stop'],
    ['reply', 'pr_closed', 'stop'],
    ['rerun', 'pr_closed', 'stop'],
    ['prepare', 'pr_closed', 'report'],
    // A round's helper refused for its task ends that task.
    // 周期処理のヘルパーがそのタスクに関して拒否した場合は、そのタスクを終える。
    ['sync', 'not_prepared', 'end_task'],
    ['snapshot', 'watch_stopped', 'end_task'],
    ['push', 'task_replaced', 'end_task'],
    ['ci-log', 'watched_elsewhere', 'end_task'],
    // Outside a round, the same refusals are reported.
    // 周期処理の外では同じ拒否を報告する。
    ['schedule', 'watched_elsewhere', 'report'],
    ['cleanup', 'watched_elsewhere', 'report'],
    ['status', 'not_prepared', 'report'],
    ['fix-end', 'task_replaced', 'report'],
    // A start asks whether to take the watch over.
    // 開始時には監視を引き継ぐか尋ねる。
    ['prepare', 'watched_elsewhere', 'take_over'],
    // Work an earlier round left: sync discards it, push answers for it.
    // 前の周期が残した作業は、sync が破棄し、push がその結果に応じて応答する。
    ['sync', 'worktree_dirty', 'discard'],
    ['push', 'worktree_dirty', 'needs_human'],
    ['snapshot', 'worktree_dirty', 'report'],
    ['sync', 'fix_in_flight', 'report'],
    ['cleanup', 'fix_in_flight', 'report'],
    // A fix in flight is no failure of the push's or the re-run's items.
    // 実行中の修正は push や再実行の対象項目の失敗を意味しない。
    ['push', 'fix_in_flight', 'report'],
    ['rerun', 'fix_in_flight', 'report'],
    ['ci-log', 'no_failed_job', 'rerun'],
    ['fix-start', 'no_background_fix', 'foreground'],
    ['rerun', 'rerun_failed', 'needs_human'],
    ['push', 'push_failed', 'needs_human'],
    ['reply', 'plan_invalid', 'fix_plan'],
    // Anything else stops a push or a re-run for its items, and is
    // reported elsewhere.
    // それ以外なら対象項目の push や再実行を止め、その他の場所では報告する。
    ['push', 'failed', 'needs_human'],
    ['rerun', 'failed', 'needs_human'],
    ['reply', 'failed', 'retry'],
    ['prepare', 'failed', 'report'],
  ])('%s refused with %s → %s', (command, code, next) => {
    expect(nextStep(command, code)).toBe(next);
  });
});

describe('refusalOf', () => {
  // 【補足】どんな文字（JSON でエスケープが必要な `"` `\`、改行、多バイト文字）を 10 万個並べても、
  // 拒否 JSON 行が MAX_REFUSAL_MESSAGE + 100 文字以内に収まり、さらにツールが保持する標準エラー 16 KiB の
  // 半分未満であることを確認する。超えるとツール側がコード付きの行を読み取れなくなる。
  it('keeps the longest line well inside the 16 KiB of stderr the tool keeps', () => {
    // packages/core/src/tools/autofix-pr.ts: STDERR_CAP_CHARS = 16 * 1024,
    // the tail of a helper's stderr the tool reads the coded line from.
    // packages/core/src/tools/autofix-pr.ts の STDERR_CAP_CHARS は 16 * 1024。
    // ツールはヘルパーの標準エラーの末尾からコード付きの行を読む。
    const STDERR_CAP_CHARS = 16 * 1024;
    for (const worst of ['"', '\\', 'x', '\n', '\u2603']) {
      const line = JSON.stringify(
        refusalOf('rerun_failed', new Error(worst.repeat(100_000))),
      );
      expect(line.length).toBeLessThanOrEqual(MAX_REFUSAL_MESSAGE + 100);
    }
    expect(MAX_REFUSAL_MESSAGE + 100).toBeLessThan(STDERR_CAP_CHARS / 2);
  });

  // 【補足】長すぎるメッセージは中央を省き、先頭（何が失敗したか）と末尾（git の最終エラーなど）を残すことを確認する。
  it('keeps the head and the tail of a message too long for one line', () => {
    const long = `push failed:${'x'.repeat(20_000)}remote: denied`;
    const { message } = refusalOf('push', new Error(long));
    expect(message.length).toBeLessThanOrEqual(MAX_REFUSAL_MESSAGE + 3);
    expect(message.startsWith('push failed:')).toBe(true);
    expect(message.endsWith('remote: denied')).toBe(true);
  });

  // 【補足】セキュリティ: ANSI エスケープシーケンス（色指定）は丸ごと、C1 制御文字（\u009b, \u0085）、
  // 双方向上書き（U+202E 等）、幅ゼロ文字、\r を取り除き、タブと改行だけは残すことを確認する。
  // これらが残ると、LLM やユーザーが見る文面と実際の内容が食い違うおそれがある。
  it('drops escape sequences whole, C1 controls and bidi overrides, and keeps tabs and newlines', () => {
    const { message } = refusalOf(
      'push',
      new Error(
        'hook:\n\t\u001b[31mfatal\u001b[0m \u009b31mred \u202eevil\u202c \u200bzero\u0085\r\n',
      ),
    );
    expect(message).toBe('hook:\n\tfatal red evil zero\n');
  });

  // 【補足】長さ制限は「元の文字列の長さ」ではなく「JSON 化した後の長さ」で判定することを確認する。
  // 制御文字が除かれていること、先頭と末尾が残っていることもあわせて見る。
  it('drops terminal controls, and fits the message as JSON, not as text', () => {
    // A pre-push hook's output: colours and `\r` progress, six characters
    // each in JSON, and quotes, two.
    // pre-push フックの出力を想定する。
    // 色指定や復帰で進捗を示す文字は JSON では各6文字、引用符は2文字になる。
    const noisy = `git push to feat failed:\n${'\u001b[31m"x"\r'.repeat(3000)}remote: denied`;
    const { message } = refusalOf('push', new Error(noisy));
    expect(
      [...message].filter((c) => c < ' ' && c !== '\n' && c !== '\t'),
    ).toEqual([]);
    expect(JSON.stringify(message).length).toBeLessThanOrEqual(
      MAX_REFUSAL_MESSAGE,
    );
    expect(message.startsWith('git push to feat failed:\n')).toBe(true);
    expect(message.endsWith('remote: denied')).toBe(true);
    // Short as text, twice as long as JSON: still cut.
    // 元の文字列は短くても JSON では倍の長さになる。
    // これも切り詰める。
    const quoted = refusalOf('push', new Error('"'.repeat(7000))).message;
    expect(quoted.length).toBeLessThan(7000);
    expect(JSON.stringify(quoted).length).toBeLessThanOrEqual(
      MAX_REFUSAL_MESSAGE,
    );
  });

  // 【補足】AutofixPrRefusal ならそのコードを使い、next はヘルパー名とコードから決まる（sync + worktree_dirty → discard）。
  it('reads the code of a refusal', () => {
    expect(
      refusalOf('sync', new AutofixPrRefusal('worktree_dirty', 'dirty')),
    ).toEqual({ refused: 'worktree_dirty', next: 'discard', message: 'dirty' });
  });

  // 【補足】通常の Error や Error 以外の値（文字列）が投げられた場合はコード failed として扱い、
  // next はヘルパーごとの既定（push なら needs_human、status なら report）になることを確認する。
  it('takes any other error for a failure', () => {
    expect(refusalOf('push', new Error('git push to feat failed'))).toEqual({
      refused: 'failed',
      next: 'needs_human',
      message: 'git push to feat failed',
    });
    expect(refusalOf('status', 'odd')).toEqual({
      refused: 'failed',
      next: 'report',
      message: 'odd',
    });
  });
});

describe('withRefusals', () => {
  afterEach(() => {
    process.exitCode = undefined;
    mocks.stderr.mockClear();
  });

  // 【補足】command(): 任意の handler を持つ最小の yargs コマンド定義（ヘルパー名は rerun）。
  // run(): withRefusals で包んだ handler を直接呼ぶ。process.exitCode は afterEach で戻す。
  const command = (handler: () => unknown): CommandModule => ({
    command: 'rerun <pr> <run-id>',
    describe: 'x',
    handler: handler as CommandModule['handler'],
  });
  const run = (module: CommandModule) =>
    withRefusals(module).handler({ _: [], $0: 'qwen' });

  // 【補足】拒否は標準エラーに JSON 1 行だけ（スタックトレースなし）を出し、process.exitCode を 1 にする。
  it('prints a refusal as one JSON line, without a stack, and exits 1', async () => {
    await run(
      command(() => {
        throw new AutofixPrRefusal('pr_closed', 'PR #7 is merged');
      }),
    );
    expect(mocks.stderr.mock.calls).toEqual([
      [
        JSON.stringify({
          refused: 'pr_closed',
          next: 'stop',
          message: 'PR #7 is merged',
        }),
      ],
    ]);
    expect(process.exitCode).toBe(1);
  });

  // 【補足】TypeError のような想定外の不具合（defect）は調査できるよう、JSON 行の前にスタックフレームを出す。
  // JSON 行は必ず最終行にする（ツールは最終行を読む）。意図した拒否ではスタックを出さず 1 行だけ。
  it('prints the frames of a defect before its line, and none for a refusal', async () => {
    await run(
      command(() => {
        throw new TypeError(
          "Cannot read properties of undefined (reading 'x')",
        );
      }),
    );
    const lines = mocks.stderr.mock.calls.map(([line]) => line);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\s+at /);
    expect(JSON.parse(lines[1])).toMatchObject({ refused: 'failed' });
    mocks.stderr.mockClear();
    await run(
      command(() => {
        throw new AutofixPrRefusal('busy', 'another helper');
      }),
    );
    expect(mocks.stderr).toHaveBeenCalledOnce();
  });

  // 【補足】async な handler が reject した Promise も、同期 throw と同じく JSON 行 + exitCode 1 に変換される。
  it('answers a rejected promise the same way', async () => {
    await run(command(() => Promise.reject(new Error('gh: HTTP 502'))));
    expect(JSON.parse(String(mocks.stderr.mock.calls.at(-1)?.[0]))).toEqual({
      refused: 'failed',
      next: 'needs_human',
      message: 'gh: HTTP 502',
    });
    expect(process.exitCode).toBe(1);
  });

  // 【補足】正常終了した handler には何も足さない（標準エラー出力なし、exitCode 未設定）。
  it('leaves a helper that answered alone', async () => {
    const handler = vi.fn();
    await run(command(handler));
    expect(handler).toHaveBeenCalledOnce();
    expect(mocks.stderr).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });
});

describe('the refusals of the watch checks', () => {
  // 【補足】監視チェックに必要な最小限の状態だけを作り、`as AutofixPrState` で型を合わせる（他の必須項目は省略）。
  const state = (patch: Partial<AutofixPrState> = {}) =>
    ({
      prNumber: 7,
      sessionId: 'session-a',
      watch: { every: 2, reply: true, instructions: '', task: 'aaaaaaaaaaaa' },
      ...patch,
    }) as AutofixPrState;
  /** The code `fn` refused with: anything else it throws is the test's
   * failure, not a refusal. */
  // fn が拒否したときのコード。
  // ほかの例外は拒否として扱わず、テストの失敗にする。
  const codeOf = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      if (err instanceof AutofixPrRefusal) return err.code;
      throw err;
    }
    return undefined;
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】各チェックが正しいコードで拒否することを確認する: 状態ファイルなし → not_prepared、
  // 終了済み → watch_stopped、別タスク ID → task_replaced、別セッション → watched_elsewhere。
  // 正しいタスク ID なら例外を投げない。vi.stubEnv は環境変数を一時的に差し替え、afterEach で戻す。
  it('names each', () => {
    vi.stubEnv('QWEN_CODE_SESSION_ID', 'session-a');
    const dir = mkdtempSync(join(tmpdir(), 'autofix-refusal-'));
    try {
      expect(codeOf(() => requireState(join(dir, 'none.json'), 7))).toBe(
        'not_prepared',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(
      codeOf(() =>
        assertWatching(state({ ended: { at: 'now', reason: 'kept' } })),
      ),
    ).toBe('watch_stopped');
    expect(codeOf(() => assertWatching(state(), 'bbbbbbbbbbbb'))).toBe(
      'task_replaced',
    );
    expect(
      codeOf(() => assertOwnedBySession(state({ sessionId: 'session-b' }))),
    ).toBe('watched_elsewhere');
    expect(() => assertWatching(state(), 'aaaaaaaaaaaa')).not.toThrow();
  });

  // 【補足】複数の条件に当てはまるときの優先順位（停止 → セッション → タスク）を確認する。
  // 順番を誤ると、停止済みの監視を「引き継げる」と案内するなど、スキルが誤った次の手順を取ってしまう。
  it('checks a stopped watch first, then its session, then the task', () => {
    vi.stubEnv('QWEN_CODE_SESSION_ID', 'session-b');
    // Stopped by session A, asked about by B: stopped, not someone else's
    // to take over.
    // セッション A が監視を止め、その後 B が状態を尋ねた場合、監視は停止済み。
    // 他のセッションから引き継ぐ対象ではない。
    expect(
      codeOf(() =>
        assertWatching(
          state({ ended: { at: 'now', reason: 'kept' } }),
          'bbbbbbbbbbbb',
        ),
      ),
    ).toBe('watch_stopped');
    // Another session's watch, with its very task: still that session's.
    // 他のセッションの監視タスクそのものを指定しても、その監視の所有者は元のセッションのまま。
    expect(codeOf(() => assertWatching(state(), 'aaaaaaaaaaaa'))).toBe(
      'watched_elsewhere',
    );
    expect(codeOf(() => assertWatching(state(), 'bbbbbbbbbbbb'))).toBe(
      'watched_elsewhere',
    );
  });

  // 【補足】ロックファイルを置くディレクトリ自体がないクローンでは、withWatchLock が汎用エラーではなく
  // not_prepared（この PR はここで準備されていない）として拒否することを確認する。
  it('takes a clone with no directory for the lock for one with no watch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'autofix-refusal-'));
    try {
      const paths = autofixPrPaths(dir, 7);
      expect(existsSync(dirname(paths.lockPath))).toBe(false);
      expect(() => withWatchLock(paths, 7, () => 'ran')).toThrow(
        expect.objectContaining({
          code: 'not_prepared',
          message: expect.stringMatching(/PR #7 is not prepared here/),
        }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the autofix-pr command', () => {
  let dir: string;
  let cwd: string;

  // 【補足】一時ディレクトリの bin/ に偽の gh シェルスクリプト（引数を gh.calls に追記して失敗する）を置き、
  // PATH の先頭に入れる。テスト後に gh.calls が存在しなければ、どのヘルパーも gh を呼ばなかったと分かる。
  beforeEach(() => {
    cwd = process.cwd();
    dir = mkdtempSync(join(tmpdir(), 'autofix-refusal-cli-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'gh'),
      '#!/bin/sh\necho "$@" >> "$0.calls"\necho "gh: no" >&2\nexit 1\n',
    );
    chmodSync(join(bin, 'gh'), 0o755);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env['PATH']}`);
    process.chdir(dir);
    mocks.stderr.mockClear();
  });

  afterEach(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
    process.exitCode = undefined;
    vi.unstubAllEnvs();
  });

  // Every helper run through the command, in a clone with no watch: each
  // refuses with its coded line before it asks gh anything. The `gh` first
  // on the PATH fails and records its calls, and none may be recorded: on
  // Windows, where `execFile` runs no script named `gh`, a row that asked
  // would reach the host's.
  // The two that refuse nothing in an empty clone get what makes them.
  // 監視がないクローンで全ヘルパーをコマンドから実行し、どれも gh へ問い合わせる前にコード付きの行で拒否することを確かめる。
  // PATH 先頭の gh は呼び出しを記録して失敗するが、記録は0件であるべき。
  // Windows では execFile が gh という名前のスクリプトを実行しないため、問い合わせるとホストの gh に届く。
  // 空のクローンでは拒否しない2件には、拒否される条件を用意する。
  const fixInFlight = (root: string) => {
    const paths = autofixPrPaths(root, 7);
    mkdirSync(dirname(paths.fixPath), { recursive: true });
    writeFileSync(
      paths.fixPath,
      JSON.stringify({
        version: 1,
        attempt: '0123456789ab',
        task: 'aaaaaaaaaaaa',
        head: 'a'.repeat(40),
        startedAt: new Date().toISOString(),
      }),
    );
  };
  // The clone's own `.qwen/tmp` a file: nothing there can be listed.
  // クローン内の .qwen/tmp がファイルなので、その配下を列挙できない。
  const unreadableState = (root: string) => {
    mkdirSync(join(root, '.qwen'), { recursive: true });
    writeFileSync(join(root, '.qwen', 'tmp'), '');
  };

  // 【補足】各行は [コマンド引数, 期待コード, 期待する次の手順, 任意の前準備関数]。
  // yargs に本物の autofixPrCommand を登録して `autofix-pr <サブコマンド> …` を解析・実行し、
  // exitCode 1、標準エラー最終行の拒否 JSON、gh 未呼び出しの 3 点を確認する（withRefusals の包み忘れも検出できる）。
  // prepare は `--repo o`（owner/repo 形式でない）で入力エラー failed になる。
  it.each<[string[], RefusalCode, RefusalNext, ((root: string) => void)?]>([
    [['prepare', '7', '--repo', 'o'], 'failed', 'report'],
    [['cleanup', '7'], 'fix_in_flight', 'report', fixInFlight],
    [['status', '7'], 'failed', 'report', unreadableState],
    [['snapshot', '7'], 'not_prepared', 'end_task'],
    [['ci-log', '7', '1'], 'not_prepared', 'end_task'],
    [['push', '7'], 'not_prepared', 'end_task'],
    [['sync', '7'], 'not_prepared', 'end_task'],
    [['reply', '7', 'plan.json'], 'not_prepared', 'end_task'],
    [['rerun', '7', '1'], 'not_prepared', 'end_task'],
    [['schedule', '7'], 'not_prepared', 'report'],
    [['fix-start', '7', '--attempt', '0123456789ab'], 'not_prepared', 'report'],
    [['fix-end', '7', '--attempt', '0123456789ab'], 'not_prepared', 'report'],
  ])(
    'prints the refusal of %j as its coded line',
    async (argv, code, next, make) => {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      make?.(dir);
      writeFileSync(join(dir, 'plan.json'), '{}');
      await yargs()
        .command(autofixPrCommand)
        .strict()
        .exitProcess(false)
        .parseAsync(['autofix-pr', ...argv]);
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(String(mocks.stderr.mock.calls.at(-1)?.[0]))).toEqual({
        refused: code,
        next,
        message: expect.any(String),
      });
      expect(existsSync(join(dir, 'bin', 'gh.calls'))).toBe(false);
    },
  );
});
