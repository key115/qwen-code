/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { matchesRule, parseRule } from '../permissions/rule-parser.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { evaluatePermissionFlow } from '../core/permissionFlow.js';
import {
  AutofixPrTool,
  autofixPrArgs,
  resetAutofixPrLaunchForTests,
  codedRefusal,
  STDERR_CAP_CHARS,
  resolveAutofixPrLaunch,
  runAutofixPrHelper,
  validateAutofixPrParams,
  type AutofixPrParams,
} from './autofix-pr.js';
import {
  backgroundFixHolding,
  backgroundFixOf,
  canonicalWorktreePath,
  settleBackgroundFix,
  confirmedWatch,
  FIX_CLAIM_DEADLINE_MS,
  FIX_HEARTBEAT_MS,
  FIX_TIME_LIMIT_MS,
  forgetAutofixPrSession,
  hasUnattendedFixGrant,
  isUnattendedFixConfig,
  markUnattendedFixConfig,
  BackgroundFix,
  openBackgroundFix,
  resetUnattendedFixGrantsForTests,
  watchTask,
} from './autofix-pr-grants.js';
import { ToolConfirmationOutcome } from './tools.js';

// 【補足】このファイルの役割: autofix-pr.ts（autofix_pr ツール。/autofix-pr スキルが PR の監視・修正・push・
// 返信などのヘルパー `qwen autofix-pr <command>` をシェルなしで実行するためのツール）と、
// autofix-pr-grants.ts（セッション内メモリで管理する「確認済み監視」「確認なし実行の許可（grant）」
// 「バックグラウンド修復の試行（attempt）」）のテスト。
// 仕組み: 本物の CLI の代わりに FAKE_CLI（下記の小さな Node スクリプト）を一時ディレクトリに書き出し、
// 環境変数 QWEN_CODE_CLI でそれを起動させる。FAKE_* 環境変数で CLI の応答（成功・拒否・ハング等）を切り替える。
// 主な検証観点:
//   1. パラメータ検証と CLI 引数への変換（オプション注入の防止）
//   2. 権限ルール（AutofixPr(command:push,watch:confirmed) 等）の照合と、確認ダイアログが必要な条件
//   3. ヘルパー実行（子プロセス起動、出力・エラーの扱い、キャンセル、直列化）
//   4. unattended 許可とバックグラウンド修復の開始・確定・停止のライフサイクル
// 設計は docs/design/2026-10-21-autofix-pr-command.md（6.12〜6.14 節）を参照。

// Stands in for the CLI: `prepare` reports FAKE_WORKTREE and
// FAKE_CAN_PUSH, `status` prints FAKE_STATUS, it refuses or hangs on
// request, and otherwise prints what it was started with.
//
// 日本語
// CLI の代役。`prepare` は FAKE_WORKTREE と FAKE_CAN_PUSH を報告し、`status` は FAKE_STATUS を出力し、
// 指定されれば拒否やハングをし、それ以外は起動時の引数をそのまま出力する。
// 【補足】FAKE_AUTOFIX_MODE の値ごとの動作:
//   - 'hang': 終了しない（キャンセル・タイムアウトのテスト用）
//   - 'refuse': 素のテキストで拒否して終了コード 1
//   - 'lost': fix-end で lostSnapshot: true を返す（スナップショット喪失）
//   - 'crash-after-coded' / 'warn-after-coded' / 'refuse-coded': JSON 形式の「コード付き拒否」を stderr に出す
//     （ツール側が refused/next を読み取ってモデルに次の行動を指示できるか検証する）
//   - 'refuse-stack': スタックトレース付きのエラー出力（余計な行をモデルに見せないか検証する）
// FAKE_LOG を設定すると、呼ばれたコマンドをファイルに追記する（呼び出し回数・順序の確認用）。
const FAKE_CLI = `
const [, , sub, command, ...rest] = process.argv;
const mode = process.env.FAKE_AUTOFIX_MODE;
if (process.env.FAKE_LOG) require('node:fs').appendFileSync(process.env.FAKE_LOG, [command, ...rest].join(' ') + '\\n');
if (sub !== 'autofix-pr') { process.stderr.write('not autofix-pr'); process.exit(2); }
if (mode === 'hang') setInterval(() => {}, 1000);
else if (mode === 'refuse') { process.stderr.write('another session watches PR #12\\n'); process.exit(1); }
else if (mode === 'lost' && command === 'fix-end') { process.stdout.write(JSON.stringify({ attempt: 'x', lostSnapshot: true }) + '\\n'); }
else if (mode === 'crash-after-coded') { process.stderr.write(JSON.stringify({ refused: 'busy', next: 'retry', message: 'printed by a hook' }) + '\\n'); process.exit(2); }
else if (mode === 'warn-after-coded') { process.stderr.write(JSON.stringify({ refused: 'not_prepared', next: 'end_task', message: 'PR #12 is not prepared here' }) + '\\n'); process.emitWarning('disk quota low: prune.\\n run: git gc --prune=now'); process.exitCode = 1; }
else if (mode === 'refuse-coded') { process.stderr.write('Error: gh said something first\\n' + JSON.stringify({ refused: 'busy', next: 'retry', message: 'another autofix-pr helper is working on PR #12' }) + '\\n'); process.exit(1); }
else if (mode === 'refuse-stack') { process.stderr.write('Error: gh said something first\\nAn unexpected critical error occurred:\\nError: no round of PR #12 has a fix to start\\n    at runFixStart (fix.js:1:1)\\n    at handler (fix.js:2:2)\\n'); process.exit(1); }
else if (command === 'prepare') process.stdout.write(JSON.stringify({ worktreePath: process.env.FAKE_WORKTREE, preparedAt: process.env.FAKE_PREPARED_AT, host: process.env.FAKE_HOST || undefined, authorCanPush: process.env.FAKE_CAN_PUSH === '1', tookOver: process.env.FAKE_TOOK_OVER === '1', inPlace: process.env.FAKE_IN_PLACE === '1' }) + '\\n');
else if (command === 'status') process.stdout.write(process.env.FAKE_STATUS + '\\n');
else if (command === 'fix-start') process.stdout.write(JSON.stringify({ attempt: (rest.find((a) => a.startsWith('--attempt=')) || '').slice(10), task: process.env.FAKE_TASK || 'feedc0ffee12' }) + '\\n');
else if (command === 'fix-end') process.stdout.write(JSON.stringify({ attempt: (rest.find((a) => a.startsWith('--attempt=')) || '').slice(10), snapshot: 'snap.json', brief: 'brief.md', head: 'abc' }) + '\\n');
else if (command === 'schedule') process.stdout.write(JSON.stringify({ task: process.env.FAKE_TASK || 'feedc0ffee12', reply: process.env.FAKE_REPLY !== '0', resolve: process.env.FAKE_RESOLVE !== '0', instructions: process.env.FAKE_INSTRUCTIONS || '' }) + '\\n');
else process.stdout.write(JSON.stringify({ command, rest, session: process.env.QWEN_CODE_SESSION_ID, cwd: process.cwd() }) + '\\n');
`;

// 【補足】共通のテスト状態。dir は一時的な「プロジェクトルート」、worktree は PR #12 用の
// 作業ツリー（.qwen/tmp/autofix-pr-12）。signal() は中断されないシグナルを毎回新しく作る。
const PREPARED_AT = '2026-10-25T10:00:00.000Z';
let dir: string;
let worktree: string;
const signal = () => new AbortController().signal;

// 【補足】ツールが参照する Config メソッドだけを持つ偽 Config。既定は「信頼済みフォルダ・対話モード・
// 承認モード DEFAULT・通常のセッション」。overrides で一部だけ差し替えられる。
function makeConfig(overrides: Partial<Record<string, unknown>> = {}): Config {
  return {
    getTargetDir: () => dir,
    getSessionId: () => 'session-a',
    getShellExecutionConfig: () => ({}),
    getApprovalMode: () => ApprovalMode.DEFAULT,
    isTrustedFolder: () => true,
    isSessionAgentSession: () => false,
    isInteractive: () => true,
    getExperimentalZedIntegration: () => false,
    getInputFormat: () => 'text',
    ...overrides,
  } as unknown as Config;
}

// 【補足】FAKE_CLI の `status` が出力する JSON（状態ファイルの要約）を作る。既定は
// 「このセッションが準備した PR #12（o/r、github.com）の監視で、worktree が存在し git も信頼済み」。
// watch 引数で一部の項目を上書きし、ホスト変更・worktree 消失などの状況を作る。
function status(watch: Record<string, unknown> = {}): string {
  return JSON.stringify({
    now: new Date().toISOString(),
    watches: [
      {
        pr: 12,
        repo: 'o/r',
        host: 'github.com',
        preparedAt: PREPARED_AT,
        thisSession: true,
        ended: null,
        worktreePath: worktree,
        worktreeExists: true,
        gitTrusted: true,
        ...watch,
      },
    ],
  });
}

function invocation(params: AutofixPrParams, config = makeConfig()) {
  return new AutofixPrTool(config).build(params);
}

/** Runs `prepare` for PR #12 of o/r through the tool, as a start does. （開始時と同じように、ツール経由で o/r の PR #12 に対して `prepare` を実行する） */
// 【補足】prepare をツール経由で実行すると、autofix-pr-grants.ts に「このセッションが準備した監視」として
// 記録される。以降の権限判定（watch:confirmed 等）はこの記録に依存するため、多くのテストの前提になる。
async function prepare(config = makeConfig()) {
  const result = await invocation(
    { command: 'prepare', pr: 12, repo: 'o/r' },
    config,
  ).execute(signal());
  expect(result.error).toBeUndefined();
}

// 【補足】各テストの準備:
//   1. 一時ディレクトリと worktree を作り、worktree で `git init` する
//   2. 偽 CLI を書き出し、QWEN_CODE_CLI で起動対象にする（resetAutofixPrLaunchForTests で起動方法のキャッシュを消す）
//   3. FAKE_* 環境変数を既定値にする（vi.stubEnv は afterEach の unstubAllEnvs で元に戻る）
// realpathSync は macOS の /tmp → /private/tmp のようなシンボリックリンクを解決し、パス比較を安定させるため。
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-pr-')));
  worktree = path.join(dir, '.qwen', 'tmp', 'autofix-pr-12');
  fs.mkdirSync(worktree, { recursive: true });
  // A repository of its own, with git's sample hooks only, and none of this
  // machine's global settings.
  // 独自のリポジトリを用意する。git のサンプルフックだけを持ち、このマシンのグローバル設定は一切読まない。
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  execFileSync('git', ['init', '-q', worktree], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  const cli = path.join(dir, 'fake-cli.cjs');
  fs.writeFileSync(cli, FAKE_CLI);
  vi.stubEnv('QWEN_CODE_CLI', cli);
  resetAutofixPrLaunchForTests();
  vi.stubEnv('FAKE_STATUS', status());
  vi.stubEnv('FAKE_WORKTREE', worktree);
  vi.stubEnv('FAKE_CAN_PUSH', '1');
  vi.stubEnv('FAKE_PREPARED_AT', PREPARED_AT);
  vi.stubEnv('FAKE_AUTOFIX_MODE', '');
});

// 【補足】環境変数を戻し、メモリ上の許可・監視記録を消し、一時ディレクトリを削除する
// （モジュールレベルの状態が次のテストへ漏れるのを防ぐ）。
afterEach(() => {
  vi.unstubAllEnvs();
  resetUnattendedFixGrantsForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

// 【補足】モデルが渡すツール引数の検証。コマンドごとに必須/不可の引数が決まっており、
// 値は CLI の引数にそのまま渡るため、"--force" や "12;rm" のような注入を許さない厳格なチェックが必要。
describe('validateAutofixPrParams', () => {
  const plan = '/repo/.qwen/tmp/autofix-pr-1-plan.json';

  // 【補足】拒否されるべき引数の組み合わせと、期待するエラーメッセージの一覧。
  // `as never` は、型定義上ありえない値（不正なコマンド名など）をあえて渡すためのキャスト。
  it.each<[AutofixPrParams, RegExp]>([
    [{ command: 'rm' as never, pr: 1 }, /must be one of/],
    [{ command: 'push' }, /needs "pr"/],
    [{ command: 'push', pr: 0 }, /positive integer/],
    [{ command: 'push', pr: 1, discard: true }, /does not take "discard"/],
    [{ command: 'status', task: 'abc' }, /takes no option but "pr"/],
    [{ command: 'prepare', pr: 1 }, /needs "repo"/],
    [{ command: 'reply', pr: 1 }, /needs "plan"/],
    [{ command: 'rerun', pr: 1 }, /needs "run_id"/],
    [{ command: 'push', pr: 1, task: '--force' }, /not a valid value/],
    [{ command: 'rerun', pr: 1, run_id: '12;rm' }, /not a valid value/],
    [{ command: 'prepare', pr: 1, repo: 'a/b c' }, /not a valid value/],
    [{ command: 'sync', pr: 1, discard: 'yes' as never }, /must be a boolean/],
    [{ command: 'schedule', pr: 1, every: 2.5 }, /positive integer/],
    [{ command: 'push', pr: 1, in_place: true }, /does not take "in_place"/],
    [{ command: 'push', pr: 1, watch: true }, /does not take "watch"/],
    [
      { command: 'prepare', pr: 1, repo: 'o/r', watch: true },
      /needs "in_place"/,
    ],
    // The plan is the one the skill writes beside the worktree, never a file
    // of another PR, a relative path, or one the PR's own tree carries.
    // plan はスキルが worktree の隣に書き出すファイルでなければならない。別の PR のファイル、相対パス、
    // PR 自身のツリー内にあるファイル（＝PR の作者が中身を仕込める）は認めない。
    // 【補足】最後の 2 件は、PR の worktree 内に同名ファイルを置くケースと、大文字小文字を変えて
    // すり抜けようとするケース。任意ファイル（~/.ssh/id_rsa 等）を読ませる攻撃も防ぐ。
    [
      { command: 'reply', pr: 1, plan: '--post' },
      /reply plan the skill writes/,
    ],
    [{ command: 'reply', pr: 2, plan }, /reply plan the skill writes/],
    [
      { command: 'reply', pr: 1, plan: '.qwen/tmp/autofix-pr-1-plan.json' },
      /reply plan the skill writes/,
    ],
    [
      {
        command: 'reply',
        pr: 1,
        plan: '/repo/.qwen/tmp/autofix-pr-1/.qwen/tmp/autofix-pr-1-plan.json',
      },
      /reply plan the skill writes/,
    ],
    [
      { command: 'reply', pr: 1, plan: '/home/me/.ssh/id_rsa' },
      /reply plan the skill writes/,
    ],
    [
      {
        command: 'reply',
        pr: 1,
        plan: '/repo/.qwen/tmp/AUTOFIX-PR-1/.qwen/tmp/autofix-pr-1-plan.json',
      },
      /reply plan the skill writes/,
    ],
  ])('refuses %j', (params, error) => {
    expect(validateAutofixPrParams(params)).toMatch(error);
  });

  // 【補足】そのコマンドが受け付けない真偽値オプションでも、false なら「指定なし」とみなして許容する
  // （モデルが全オプションを false で埋めて渡すことがあるため）。true なら拒否する。
  it('ignores a boolean option left false, whichever command it is', () => {
    expect(
      validateAutofixPrParams({ command: 'push', pr: 1, take_over: false }),
    ).toBeNull();
    expect(
      validateAutofixPrParams({ command: 'push', pr: 1, take_over: true }),
    ).toMatch(/does not take "take_over"/);
  });

  // 【補足】/autofix-pr スキルが実際に発行する呼び出しはすべて通ること（厳しすぎる検証で正当な操作を壊さない）。
  it('accepts what the skill runs', () => {
    for (const params of [
      { command: 'prepare', pr: 1, repo: 'o/r', host: 'github.com' },
      { command: 'prepare', pr: 1, repo: 'o/r', in_place: true },
      { command: 'prepare', pr: 1, repo: 'o/r', in_place: true, watch: true },
      { command: 'snapshot', pr: 1, task: '0123456789ab' },
      { command: 'reply', pr: 1, plan, task: 't1' },
      { command: 'status' },
      { command: 'cleanup', pr: 1, take_over: true },
      { command: 'unattended', pr: 1 },
    ] as AutofixPrParams[]) {
      expect(validateAutofixPrParams(params)).toBeNull();
    }
  });
});

// 【補足】ツール引数（オブジェクト）を CLI の引数配列（例: ['prepare', '5', '--repo=o/r']）に変換する処理。
// snake_case のキーは --kebab-case のフラグに、false のオプションは出力しない。
describe('autofixPrArgs', () => {
  it.each<[AutofixPrParams, string[]]>([
    [
      { command: 'prepare', pr: 5, repo: 'o/r', host: 'h.io', take_over: true },
      ['prepare', '5', '--repo=o/r', '--host=h.io', '--take-over'],
    ],
    [
      { command: 'prepare', pr: 5, repo: 'o/r', in_place: true },
      ['prepare', '5', '--repo=o/r', '--in-place'],
    ],
    [
      { command: 'prepare', pr: 5, repo: 'o/r', in_place: true, watch: true },
      ['prepare', '5', '--repo=o/r', '--in-place', '--watch'],
    ],
    [
      { command: 'ci-log', pr: 5, run_id: '99', lines: 300, task: 't1' },
      ['ci-log', '5', '99', '--lines=300', '--task=t1'],
    ],
    [
      {
        command: 'reply',
        pr: 5,
        plan: '/x/.qwen/tmp/autofix-pr-5-plan.json',
        no_post: true,
        no_resolve: true,
      },
      [
        'reply',
        '5',
        '/x/.qwen/tmp/autofix-pr-5-plan.json',
        '--no-post',
        '--no-resolve',
      ],
    ],
    [
      { command: 'sync', pr: 5, discard: true, task: 't1' },
      ['sync', '5', '--task=t1', '--discard'],
    ],
    [
      {
        command: 'schedule',
        pr: 5,
        every: 5,
        no_reply: true,
        no_resolve: true,
        instructions: true,
      },
      [
        'schedule',
        '5',
        '--every=5',
        '--no-reply',
        '--no-resolve',
        '--instructions',
      ],
    ],
    [{ command: 'schedule', pr: 5, again: true }, ['schedule', '5', '--again']],
    [
      { command: 'push', pr: 5, task: 't1', snapshot_round: 'round-abc-123' },
      ['push', '5', '--task=t1', '--snapshot-round=round-abc-123'],
    ],
    [{ command: 'sync', pr: 5, discard: false }, ['sync', '5']],
    [{ command: 'status' }, ['status']],
  ])('builds %j', (params, args) => {
    expect(autofixPrArgs(params)).toEqual(args);
  });

  // 【補足】多層防御: 検証（validateAutofixPrParams）を経ずに呼ばれても、'-' で始まる位置引数
  // （run_id や plan）はオプションとして解釈されてしまうので、変換時点でも例外にする。
  it('never passes a positional the helper would read as an option, validated or not', () => {
    for (const params of [
      { command: 'rerun', pr: 5, run_id: '--force' },
      { command: 'reply', pr: 5, plan: '--force' },
      { command: 'cleanup', pr: 5, plan: '-f' },
    ] as AutofixPrParams[]) {
      expect(validateAutofixPrParams(params)).not.toBeNull();
      expect(() => autofixPrArgs(params)).toThrow(/would read as an option/);
    }
    expect(
      validateAutofixPrParams({
        command: 'push',
        pr: 5,
        snapshot_round: '-bad',
      }),
    ).not.toBeNull();
    expect(
      validateAutofixPrParams({
        command: 'push',
        pr: 5,
        snapshot_round: 'round-abc-123',
      }),
    ).toBeNull();
  });
});

// 【補足】権限ルールとの照合テスト。ルールは `AutofixPr(command:push,watch:confirmed)` のように書け、
// command はモデルが渡した値、watch はツールが導出する値（'confirmed' = このセッションで準備した監視、
// 'take-over' = 他セッションからの引き継ぎ、'unconfirmed' = それ以外）。スキルは「確認済み監視の push」
// だけを自動許可するルールを付与するので、watch の導出が正しくないと意図しない操作が無確認で走る。
describe('permission rules', () => {
  /** The params rules see, once the permission check ran. （権限チェック実行後に、ルール照合に使われるパラメータ） */
  const presented = async (params: AutofixPrParams, config = makeConfig()) => {
    const inv = invocation(params, config);
    await inv.getDefaultPermission(signal());
    return inv.getPermissionMatchParams!();
  };
  // 【補足】ルール文字列をパースし、autofix_pr ツールの呼び出しにマッチするかを返す。
  // 途中の undefined 群は、このツールでは使わない照合用の引数（コマンド文字列・パス等）。
  const matches = async (
    rule: string,
    params: AutofixPrParams,
    config = makeConfig(),
  ) =>
    matchesRule(
      parseRule(rule),
      'autofix_pr',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      await presented(params, config),
    );
  const confirmedPush = 'AutofixPr(command:push,watch:confirmed)';
  // 【補足】PR #12 に対する `unattended`（確認なし実行の許可）をユーザーが「一度だけ許可」で承認し、実行するヘルパー。
  const confirmAndRunHere = async () => {
    const inv = invocation({ command: 'unattended', pr: 12 });
    await (
      await inv.getConfirmationDetails(signal())
    ).onConfirm(ToolConfirmationOutcome.ProceedOnce);
    expect((await inv.execute(signal())).error).toBeUndefined();
  };

  it('let a rule name the helpers of a watch this session prepared, and a take-over only as its own', async () => {
    const push: AutofixPrParams = { command: 'push', pr: 12 };
    // Not prepared here: the skill's rule does not cover it.
    // このセッションで準備していない: スキルのルールの対象外。
    // 【補足】prepare 後は confirmed になりマッチする。一方、他コマンド（sync）や、引き継ぎ（take_over）の
    // cleanup は confirmed ではなく take-over として扱われることも確認している。
    expect(await matches(confirmedPush, push)).toBe(false);
    await prepare();
    expect(await matches(confirmedPush, push)).toBe(true);
    expect(
      await matches('AutofixPr(command:push,watch:confirmed)', {
        command: 'sync',
        pr: 12,
      }),
    ).toBe(false);
    const takeOver: AutofixPrParams = {
      command: 'cleanup',
      pr: 12,
      take_over: true,
    };
    expect(
      await matches('AutofixPr(command:cleanup,watch:confirmed)', takeOver),
    ).toBe(false);
    expect(
      await matches('AutofixPr(command:cleanup,watch:take-over)', takeOver),
    ).toBe(true);
  });

  // 【補足】watch を指定しないルール（例: deny ルール AutofixPr(command:push)）は、監視の状態に関係なく
  // そのコマンドのすべての呼び出しにマッチすること。deny が watch の値ですり抜けられては困るため。
  it('let a rule naming the command alone, a deny above all, cover every call of it', async () => {
    const deny = 'AutofixPr(command:push)';
    expect(await matches(deny, { command: 'push', pr: 12 })).toBe(true);
    await prepare();
    expect(await matches(deny, { command: 'push', pr: 12 })).toBe(true);
    expect(
      await matches('AutofixPr(command:prepare)', {
        command: 'prepare',
        pr: 12,
        repo: 'o/r',
        take_over: true,
      }),
    ).toBe(true);
  });

  // 【補足】準備時は github.com だった監視が、状態ファイル上で別ホスト（ghe.corp）に書き換わっていたら
  // unconfirmed として扱うこと。状態ファイルは修復エージェントが実行するコードから書き換えられうるため、
  // メモリ上の記録と食い違えば信用しない。
  it('treat a watch the state file moved to another host as unconfirmed', async () => {
    vi.stubEnv('FAKE_HOST', 'github.com');
    await prepare();
    const plan = '/x/.qwen/tmp/autofix-pr-12-plan.json';
    expect((await presented({ command: 'reply', pr: 12, plan }))['watch']).toBe(
      'confirmed',
    );
    vi.stubEnv('FAKE_STATUS', status({ host: 'ghe.corp' }));
    expect((await presented({ command: 'reply', pr: 12, plan }))['watch']).toBe(
      'unconfirmed',
    );
  });

  // 【補足】監視の開始（prepare）は、AUTO モード（分類器 classifier が安全かを自動判定するモード）でも
  // 分類器の判断に任せず、必ずユーザーに確認すること（requiresUserInteraction=true）。
  // DEFAULT / YOLO では通常の権限判定に任せる。ユーザーがいないヘッドレス実行ではルールで決まる。
  it('asks the user for a start in auto mode, whatever the classifier says, where a user can answer', async () => {
    const start = (mode: ApprovalMode, interactive = true) =>
      invocation(
        { command: 'prepare', pr: 12, repo: 'o/r' },
        makeConfig({
          getApprovalMode: () => mode,
          isInteractive: () => interactive,
          getExperimentalZedIntegration: () => false,
        }),
      ).requiresUserInteraction!();
    expect(start(ApprovalMode.AUTO)).toBe(true);
    expect(start(ApprovalMode.DEFAULT)).toBe(false);
    expect(start(ApprovalMode.YOLO)).toBe(false);
    // Headless: its rules decide, as in default mode.
    // ヘッドレス: DEFAULT モードと同じくルールで決まる。
    expect(start(ApprovalMode.AUTO, false)).toBe(false);
  });

  // 【補足】準備後に状態ファイルの内容が変わったケース（リポジトリ名・準備時刻・別セッション所有・
  // 終了済み・worktree の場所）は、いずれもメモリ上の記録と一致しないので unconfirmed になること。
  it('treat a prepared watch the state file now names otherwise as unconfirmed', async () => {
    await prepare();
    for (const watch of [
      { repo: 'fork/r' },
      { preparedAt: '2026-10-25T11:00:00.000Z' },
      { thisSession: false },
      { ended: { at: 'x', reason: 'stop' } },
      { worktreePath: path.join(os.tmpdir(), 'elsewhere') },
    ]) {
      vi.stubEnv('FAKE_STATUS', status(watch));
      expect(
        (
          await presented({
            command: 'reply',
            pr: 12,
            plan: '/x/.qwen/tmp/autofix-pr-12-plan.json',
          })
        )['watch'],
      ).toBe('unconfirmed');
    }
  });

  // 【補足】push は確認ダイアログ（type: 'exec'、実行される CLI コマンド文字列を表示）を出す。
  // 準備前は「常に許可」ボタンを隠し（hideAlwaysAllow）、unconfirmed のルールしか提示しない。
  // 準備後は confirmed のルールを提示し「常に許可」を選べるようになる。status は読み取り専用なので確認不要。
  it('asks for a push, not for status, offering a rule only for a helper of a watch prepared here', async () => {
    const asked = async () => {
      const inv = invocation({ command: 'push', pr: 12, task: 't1' });
      const permission = await inv.getDefaultPermission(signal());
      return {
        permission,
        details: await inv.getConfirmationDetails(signal()),
      };
    };
    const before = await asked();
    expect(before.permission).toBe('ask');
    expect(before.details).toMatchObject({
      type: 'exec',
      command: 'qwen autofix-pr push 12 --task=t1',
      permissionRules: ['AutofixPr(command:push,watch:unconfirmed)'],
      hideAlwaysAllow: true,
    });
    await prepare();
    const after = (await asked()).details;
    expect(after).toMatchObject({ permissionRules: [confirmedPush] });
    expect(after).not.toHaveProperty('hideAlwaysAllow');
    expect(await invocation({ command: 'status' }).getDefaultPermission()).toBe(
      'allow',
    );
  });

  // 【補足】/cd で作業ディレクトリ（getTargetDir）を別の場所に移した後は、元のクローンで準備した監視を
  // confirmed とみなさないこと（監視の記録はディレクトリと結び付いている）。
  it('treats a watch prepared from another clone as unconfirmed after /cd', async () => {
    await prepare();
    const elsewhere = makeConfig({ getTargetDir: () => os.tmpdir() });
    expect(
      (await presented({ command: 'push', pr: 12 }, elsewhere))['watch'],
    ).toBe('unconfirmed');
  });

  // 【補足】権限判定のための所有権確認では、重い git の走査を省く `status 12 --no-work` を呼ぶこと。
  // また、YOLO（全自動許可）や PLAN（計画のみで実行しない）モードでは判定結果が使われないので、
  // CLI 自体を呼ばないこと（FAKE_LOG にコマンドが記録されないことで確認）。
  it('checks ownership without the git scan, and not at all in YOLO or plan mode', async () => {
    await prepare();
    const log = path.join(dir, 'calls.log');
    vi.stubEnv('FAKE_LOG', log);
    await presented({ command: 'push', pr: 12 });
    expect(fs.readFileSync(log, 'utf8')).toContain('status 12 --no-work');
    fs.rmSync(log);
    for (const mode of [ApprovalMode.YOLO, ApprovalMode.PLAN]) {
      await presented(
        { command: 'push', pr: 12 },
        makeConfig({ getApprovalMode: () => mode }),
      );
    }
    expect(fs.existsSync(log)).toBe(false);
  });

  // 【補足】git の push / sync（pull 等）は git フック（pre-push、post-merge など）を実行しうる。
  // core.hooksPath が PR のツリー内（.githooks）を指すと、PR 作者が仕込んだスクリプトが手元で動くため、
  // push / sync は unconfirmed（＝確認が必要）にする。フックを実行しない reply は confirmed のまま。
  // 手順:
  //   1. worktree の hooksPath を .githooks にして準備 → push/sync は unconfirmed、警告文に理由が出る
  //   2. unattended を許可した後は（ユーザーが既に修正を任せたので）confirmed
  //   3. ツリー外のフックディレクトリでも、push が実行する pre-push フックがあれば unconfirmed
  //   4. 既定の .git/hooks に post-merge フックがあれば sync は unconfirmed
  it("asks for a push or sync that would run the PR's own git hooks, unless its fixes run unattended", async () => {
    const repo = path.join(dir, 'clone');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'config', 'core.hooksPath', '.githooks']);
    vi.stubEnv('FAKE_WORKTREE', repo);
    vi.stubEnv('FAKE_STATUS', status({ worktreePath: repo }));
    await prepare();
    for (const command of ['push', 'sync'] as const) {
      expect((await presented({ command, pr: 12 }))['watch']).toBe(
        'unconfirmed',
      );
    }
    const plan = '/x/.qwen/tmp/autofix-pr-12-plan.json';
    expect((await presented({ command: 'reply', pr: 12, plan }))['watch']).toBe(
      'confirmed',
    );
    // Its dialog says why it asks.
    // ダイアログには確認する理由が書かれる。
    const push = invocation({ command: 'push', pr: 12 });
    await push.getDefaultPermission(signal());
    expect(
      (
        (await push.getConfirmationDetails(signal())) as { warnings?: string[] }
      ).warnings?.join(' '),
    ).toMatch(/runs git hooks that may run what the PR's tree holds/);
    await confirmAndRunHere();
    expect((await presented({ command: 'push', pr: 12 }))['watch']).toBe(
      'confirmed',
    );
    // A hooks directory outside the worktree with no hook a push or sync
    // runs asks nothing; one with a pre-push hook asks, as it may dispatch
    // to a config file in the tree.
    // worktree 外のフックディレクトリで、push や sync が実行するフックが無ければ何も確認しない。
    // pre-push フックがあれば確認する。そのフックがツリー内の設定ファイルに処理を委ねる可能性があるため。
    const hooks = path.join(dir, 'hooks');
    fs.mkdirSync(hooks);
    execFileSync('git', ['-C', repo, 'config', 'core.hooksPath', hooks]);
    resetUnattendedFixGrantsForTests();
    await prepare();
    expect((await presented({ command: 'push', pr: 12 }))['watch']).toBe(
      'confirmed',
    );
    fs.writeFileSync(path.join(hooks, 'pre-push'), '#!/bin/sh\n', {
      mode: 0o755,
    });
    expect((await presented({ command: 'push', pr: 12 }))['watch']).toBe(
      'unconfirmed',
    );
    fs.rmSync(path.join(hooks, 'pre-push'));
    execFileSync('git', ['-C', repo, 'config', '--unset', 'core.hooksPath']);
    fs.writeFileSync(
      path.join(repo, '.git', 'hooks', 'post-merge'),
      '#!/bin/sh\n',
      {
        mode: 0o755,
      },
    );
    expect((await presented({ command: 'sync', pr: 12 }))['watch']).toBe(
      'unconfirmed',
    );
  });

  // 【補足】状態ファイルが gitTrusted: false（worktree の git 設定をツリー側が制御できる状態）を
  // 報告したら unconfirmed にすること。
  it('treats a watch whose worktree hands git a config the tree controls as unconfirmed', async () => {
    await prepare();
    vi.stubEnv('FAKE_STATUS', status({ gitTrusted: false }));
    expect((await presented({ command: 'sync', pr: 12 }))['watch']).toBe(
      'unconfirmed',
    );
  });

  // 【補足】本物の PermissionManager と evaluatePermissionFlow（packages/core/src/core/permissionFlow.ts）を
  // 使った検証。ユーザーが shell コマンドとして `Bash(qwen autofix-pr *)` に ask ルールを書いていれば、
  // このツール向けの allow ルールがあっても確認を求めること。このツールは shell を介さずに同じ
  // コマンドを実行するので、shell 用のルールを迂回できては困る（抜け道の防止）。
  it('asks, through the whole permission flow, where an ask rule names the shell command, past an allow rule for the tool', async () => {
    await prepare();
    const pm = new PermissionManager({
      getPermissionsAllow: () => ['AutofixPr(command:push)', 'AutofixPr'],
      getPermissionsAsk: () => ['Bash(qwen autofix-pr *)'],
      getPermissionsDeny: () => undefined,
      getProjectRoot: () => dir,
      getCwd: () => dir,
    });
    pm.initialize();
    for (const mode of [ApprovalMode.DEFAULT, ApprovalMode.AUTO]) {
      const config = makeConfig({
        getPermissionManager: () => pm,
        getApprovalMode: () => mode,
      });
      for (const params of [
        { command: 'push', pr: 12 },
        { command: 'status' },
      ] as AutofixPrParams[]) {
        const inv = invocation(params, config);
        const flow = await evaluatePermissionFlow(
          config,
          inv,
          'autofix_pr',
          params as unknown as Record<string, unknown>,
          signal(),
        );
        expect(flow.finalPermission).toBe('ask');
        expect(flow.requiresUserInteraction).toBe(true);
      }
    }
    // YOLO ignores ask rules, for the shell as here.
    // YOLO モードは ask ルールを無視する。shell の場合と同じく、ここでもそうする。
    const yolo = invocation(
      { command: 'push', pr: 12 },
      makeConfig({
        getPermissionManager: () => pm,
        getApprovalMode: () => ApprovalMode.YOLO,
      }),
    );
    await yolo.getDefaultPermission(signal());
    expect(yolo.requiresUserInteraction!()).toBe(false);
  });

  // 【補足】shell の ask ルールにマッチする push は、準備済みでも unconfirmed として扱い、
  // スキルの confirmed 用 allow ルールで自動許可されないようにする。
  it('keeps asking where an ask rule names the shell command', async () => {
    await prepare();
    const pm = new PermissionManager({
      getPermissionsAllow: () => undefined,
      getPermissionsAsk: () => ['Bash(qwen autofix-pr push *)'],
      getPermissionsDeny: () => undefined,
      getProjectRoot: () => dir,
      getCwd: () => dir,
    });
    pm.initialize();
    const config = makeConfig({ getPermissionManager: () => pm });
    expect(
      (await presented({ command: 'push', pr: 12 }, config))['watch'],
    ).toBe('unconfirmed');
  });

  // 【補足】shell コマンドとしての deny ルールは、このツール経由の実行も拒否すること。
  // status は既定で許可（allow）されるが、execute() の時点で deny ルールを理由にエラーを返す。
  it('refuses what a rule denies as the shell command it stands for', async () => {
    const pm = new PermissionManager({
      getPermissionsAllow: () => undefined,
      getPermissionsAsk: () => undefined,
      getPermissionsDeny: () => ['Bash(qwen autofix-pr *)'],
      getProjectRoot: () => dir,
      getCwd: () => dir,
    });
    pm.initialize();
    const config = makeConfig({ getPermissionManager: () => pm });
    const inv = invocation({ command: 'status' }, config);
    expect(await inv.getDefaultPermission(signal())).toBe('allow');
    expect((await inv.execute(signal())).error?.message).toMatch(
      /denies `qwen autofix-pr status` as a shell command/,
    );
  });

  // 【補足】PLAN モード（読み取りと計画だけを行うモード）では、状態を変える操作（push 等）は
  // ルールで許可されていても実行しない。読み取り専用の status だけは実行できる。
  // unattended もダイアログを出さずにエラーで返す。
  it('runs no helper but status in plan mode, whatever a rule allows', async () => {
    await prepare();
    const plan = makeConfig({ getApprovalMode: () => ApprovalMode.PLAN });
    const push = await invocation({ command: 'push', pr: 12 }, plan).execute(
      signal(),
    );
    expect(push.error?.message).toMatch(/not in plan mode/);
    const status = await invocation({ command: 'status' }, plan).execute(
      signal(),
    );
    expect(status.error).toBeUndefined();
    const unattended = invocation({ command: 'unattended', pr: 12 }, plan);
    expect(unattended.requiresUserInteraction!()).toBe(false);
    expect((await unattended.execute(signal())).error?.message).toMatch(
      /plan mode/,
    );
  });

  // 【補足】以下の数テストは確認ダイアログの内容の検証。影響の大きい操作（定期実行の登録、他セッションからの
  // 引き継ぎ、in-place 監視、監視の開始）は「常に許可」を出さず毎回確認し、何が起きるかを警告文（warnings）で
  // ユーザーに説明すること。
  it('asks for a new schedule each time', async () => {
    await prepare();
    const schedule = invocation({ command: 'schedule', pr: 12, again: true });
    await schedule.getDefaultPermission(signal());
    const details = await schedule.getConfirmationDetails(signal());
    expect(details).toMatchObject({ hideAlwaysAllow: true });
    expect((details as { warnings?: string[] }).warnings?.join(' ')).toMatch(
      /Records the scheduled task of the watch of PR #12, replacing any it has/,
    );
  });

  it('says what a take-over does', async () => {
    const warning = async (params: AutofixPrParams) =>
      (
        (await invocation(params).getConfirmationDetails(signal())) as {
          warnings?: string[];
        }
      ).warnings?.join(' ');
    expect(
      await warning({ command: 'cleanup', pr: 12, take_over: true }),
    ).toMatch(/Stops the watch of PR #12, taking it from any other session/);
    expect(
      await warning({
        command: 'prepare',
        pr: 12,
        repo: 'o/r',
        take_over: true,
      }),
    ).toMatch(/Takes the watch of PR #12 over/);
  });

  // 【補足】in-place 監視は、別の worktree ではなくユーザー自身のチェックアウトで修復エージェントが作業する形態。
  it('says what an in-place start and take-over do', async () => {
    const start = await invocation({
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
      in_place: true,
    }).getConfirmationDetails(signal());
    expect((start as { warnings?: string[] }).warnings?.join(' ')).toMatch(
      /Starts an in-place watch of PR #12: the fix agent works in your own checkout/,
    );
    const takeOver = await invocation({
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
      in_place: true,
      take_over: true,
    }).getConfirmationDetails(signal());
    expect((takeOver as { warnings?: string[] }).warnings?.join(' ')).toMatch(
      /Takes the in-place watch of PR #12 over/,
    );
  });

  it('asks for a start each time, saying what it lets through', async () => {
    const details = await invocation({
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
    }).getConfirmationDetails(signal());
    expect(details).toMatchObject({ type: 'exec', hideAlwaysAllow: true });
    expect((details as { warnings?: string[] }).warnings?.join(' ')).toMatch(
      /push to the PR branch and reply on the PR without asking/,
    );
  });

  // 【補足】unattended（修復エージェントに確認なしでコマンド実行を許す）は特に危険なので、
  // 「常に許可」なし・権限ルール提示なし（permissionRules: []）の info ダイアログで毎回確認する。
  // YOLO モードのみ確認しない。
  it('always asks the user for unattended, with no "always allow", except in YOLO mode', async () => {
    // Nothing to answer before a prepare: no dialog, just the refusal.
    // prepare の前は答えるべきものがない: ダイアログは出さず、拒否するだけ。
    const early = invocation({ command: 'unattended', pr: 12 });
    expect(early.requiresUserInteraction!()).toBe(false);
    expect(await early.getDefaultPermission()).toBe('allow');
    await prepare();
    const asked = invocation({ command: 'unattended', pr: 12 });
    expect(asked.requiresUserInteraction!()).toBe(true);
    expect(await asked.getConfirmationDetails(signal())).toMatchObject({
      type: 'info',
      hideAlwaysAllow: true,
      permissionRules: [],
    });
    const yolo = invocation(
      { command: 'unattended', pr: 12 },
      makeConfig({ getApprovalMode: () => ApprovalMode.YOLO }),
    );
    expect(yolo.requiresUserInteraction!()).toBe(false);
    expect(await yolo.getDefaultPermission()).toBe('allow');
  });
});

// 【補足】unattended を許可された修復エージェントの Config には目印（mark）が付けられる。
// Object.create(granted) で作った「granted をプロトタイプに持つ派生オブジェクト」でも目印が引き継がれることを確認する。
// ツールレジストリを作り直す際に派生 Config が使われるため、そこでも許可状態を判定できる必要がある。
describe('the Configs of granted agents', () => {
  it('include one derived from them, as a rebuilt registry binds to', () => {
    const granted = {};
    markUnattendedFixConfig(granted);
    expect(isUnattendedFixConfig(Object.create(granted))).toBe(true);
    expect(isUnattendedFixConfig({})).toBe(false);
  });
});

// 【補足】ヘルパーを起動する方法（実行ファイルと引数）の決定ロジック。環境変数 QWEN_CODE_CLI が指す
// CLI のエントリを優先し、使えなければ「このプロセス自身が起動されたスクリプト」（argv[1]）にフォールバックする。
describe('resolveAutofixPrLaunch', () => {
  // 【補足】process.argv を模した値。[0] が Node 本体、[1] が起動スクリプト。
  const argv = ['/usr/bin/node', '/opt/qwen/dist/index.js'];

  // 【補足】.js のスクリプトは Node インタープリター経由で起動するので、実行権限（execute bit）は不要。
  it('runs a script entry through the interpreter, needing no execute bit', () => {
    const entry = path.join(dir, 'cli.js');
    fs.writeFileSync(entry, '', { mode: 0o644 });
    expect(resolveAutofixPrLaunch({ QWEN_CODE_CLI: entry }, argv)).toEqual({
      executable: process.execPath,
      args: [entry],
    });
  });

  // 【補足】実行権限付きのファイル（シェバン付きスクリプト等）はそのまま直接起動する。
  // Windows には実行ビットの概念がないため skipIf でスキップする。
  it.skipIf(process.platform === 'win32')(
    'runs an executable entry directly',
    () => {
      const entry = path.join(dir, 'qwen');
      fs.writeFileSync(entry, '#!/bin/sh\n', { mode: 0o755 });
      expect(resolveAutofixPrLaunch({ QWEN_CODE_CLI: entry }, argv)).toEqual({
        executable: entry,
        args: [],
      });
    },
  );

  // 【補足】QWEN_CODE_CLI が未設定・空・相対パス・Windows の .cmd シム（シェル経由が必要になる）・
  // 存在しないパスのときは、このプロセスの起動スクリプトにフォールバックする。
  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['relative', 'dist/index.js'],
    ['a .cmd shim', 'C:\\qwen\\qwen.cmd'],
    ['missing', '/nowhere/cli.js'],
  ])(
    'falls back to the entry this process started from when %s',
    (_, entry) => {
      expect(resolveAutofixPrLaunch({ QWEN_CODE_CLI: entry }, argv)).toEqual({
        executable: process.execPath,
        args: ['/opt/qwen/dist/index.js'],
      });
    },
  );

  it('refuses when there is nothing to run', () => {
    expect(() => resolveAutofixPrLaunch({}, ['/usr/bin/node'])).toThrow(
      /cannot find the Qwen Code CLI/,
    );
  });
});

// 【補足】ヘルパー（子プロセス）の実行そのものの検証: 作業ディレクトリ・セッション ID の受け渡し、
// シェル注入の防止、plan ファイルの場所の制限、拒否メッセージの解釈、タイムアウト・キャンセル、直列化。
describe('running a helper', () => {
  // 【補足】偽 CLI は受け取った引数・環境変数 QWEN_CODE_SESSION_ID・cwd を JSON で出力するので、
  // それを解析して「セッションのディレクトリで、セッション ID 付きで、引数が分割されずに渡ったこと」を確認する。
  it("runs it in the session's directory under the session's id, without a shell", async () => {
    const result = await invocation({
      command: 'push',
      pr: 12,
      task: 't1',
    }).execute(signal());
    expect(result.error).toBeUndefined();
    expect(JSON.parse(String(result.llmContent))).toEqual({
      command: 'push',
      rest: ['12', '--task=t1'],
      session: 'session-a',
      cwd: dir,
    });
  });

  // 【補足】ディレクトリ名に `$(touch pwned)` のようなシェル構文を含めても、1 つの引数としてそのまま渡り、
  // コマンドが実行されない（pwned ファイルが作られない）こと。シェルを介さず起動していることの証明。
  it('passes a path with shell syntax through as one argument', async () => {
    const clone = path.join(dir, 'a $(touch pwned); b');
    const tmp = path.join(clone, '.qwen', 'tmp');
    fs.mkdirSync(path.join(tmp, 'autofix-pr-12'), { recursive: true });
    vi.stubEnv('FAKE_WORKTREE', path.join(tmp, 'autofix-pr-12'));
    await prepare();
    const plan = path.join(tmp, 'autofix-pr-12-plan.json');
    const result = await invocation({ command: 'reply', pr: 12, plan }).execute(
      signal(),
    );
    expect(JSON.parse(String(result.llmContent)).rest).toEqual(['12', plan]);
    expect(fs.existsSync(path.join(dir, 'pwned'))).toBe(false);
  });

  // 【補足】このセッションで準備した監視では、reply の plan はその worktree の隣
  // （<dir>/.qwen/tmp/autofix-pr-12-plan.json）にあるものしか受け付けず、エラーに正しい場所を示すこと。
  it('takes the plan of a watch prepared here only from beside its worktree', async () => {
    await prepare();
    const elsewhere = path.join(
      os.tmpdir(),
      'other',
      '.qwen',
      'tmp',
      'autofix-pr-12-plan.json',
    );
    const result = await invocation({
      command: 'reply',
      pr: 12,
      plan: elsewhere,
    }).execute(signal());
    expect(result.error?.message).toContain(
      path.join(dir, '.qwen', 'tmp', 'autofix-pr-12-plan.json'),
    );
  });

  it('takes the reply plan of an in-place watch from inside its checkout', async () => {
    // An in-place watch's worktree IS the checkout: its plan sits in
    // <checkout>/.qwen/tmp, not beside the checkout (its parent).
    // in-place 監視の worktree はチェックアウトそのもの。したがって plan は
    // <checkout>/.qwen/tmp にあり、チェックアウトの隣（親ディレクトリ側）ではない。
    vi.stubEnv('FAKE_IN_PLACE', '1');
    vi.stubEnv('FAKE_WORKTREE', dir);
    await prepare();
    const plan = path.join(dir, '.qwen', 'tmp', 'autofix-pr-12-plan.json');
    fs.mkdirSync(path.dirname(plan), { recursive: true });
    fs.writeFileSync(plan, '{}');
    const result = await invocation({ command: 'reply', pr: 12, plan }).execute(
      signal(),
    );
    expect(result.error).toBeUndefined();
    expect(JSON.parse(String(result.llmContent)).command).toBe('reply');
  });

  // 【補足】スキーマ上 run_id は文字列だが、モデルが数値 99 で渡しても build() が文字列に正規化して受け付けること。
  it('takes a run id the model gives as a number', () => {
    const tool = new AutofixPrTool(makeConfig());
    expect(
      autofixPrArgs(
        tool.build({ command: 'rerun', pr: 12, run_id: 99 as never }).params,
      ),
    ).toEqual(['rerun', '12', '99']);
  });

  // 【補足】最初に解決した CLI の起動方法はキャッシュされ、後から QWEN_CODE_CLI を書き換えても変わらないこと
  // （実行中に環境変数を書き換えて別プログラムを起動させる、といった差し替えを防ぐ）。
  // resetAutofixPrLaunchForTests() でキャッシュを消すと新しい値が使われる。
  it('keeps to the CLI it found first when the environment changes later', async () => {
    await runAutofixPrHelper(makeConfig(), ['push', '12'], signal());
    const other = path.join(dir, 'other-cli.mjs');
    fs.writeFileSync(other, "process.stdout.write('other\\n');");
    vi.stubEnv('QWEN_CODE_CLI', other);
    const again = await runAutofixPrHelper(
      makeConfig(),
      ['push', '12'],
      signal(),
    );
    expect(JSON.parse(again.stdout).command).toBe('push');
    resetAutofixPrLaunchForTests();
    const moved = await runAutofixPrHelper(
      makeConfig(),
      ['push', '12'],
      signal(),
    );
    expect(moved.stdout.trim()).toBe('other');
  });

  // 【補足】「コード付き拒否（coded refusal）」とは、ヘルパーが stderr の最終行に出す
  // {"refused": 理由コード, "next": 次の手順, "message": 説明} 形式の JSON。スキル（モデル）はこれを読んで
  // 再試行・終了などを判断する。codedRefusal(stderr) はその行（line）と、それより前の出力（before）を取り出す。
  // 末尾に Node の警告が続く場合も読み取れるが、フックが出した行や、refused/next が揃っていない JSON、
  // スタックトレースは「コード付き拒否」とはみなさない（null）。
  it('reads a coded refusal only from a last line that carries a code and a step', () => {
    const line = JSON.stringify({
      refused: 'busy',
      next: 'retry',
      message: 'm',
    });
    expect(codedRefusal(`git said this\n${line}\n`)).toEqual({
      line,
      before: 'git said this',
    });
    expect(codedRefusal(line)).toEqual({ line, before: '' });
    // A warning Node printed as the helper exited comes after it.
    // ヘルパーの終了時に Node が出した警告は、その行の後に来る。
    expect(
      codedRefusal(
        `git said this\n${line}\n(node:1) Warning: late\n(Use \`node --trace-warnings ...\` to show where the warning was created)\n`,
      ),
    ).toEqual({
      line,
      before:
        'git said this\n(node:1) Warning: late\n(Use `node --trace-warnings ...` to show where the warning was created)',
    });
    // `--trace-warnings` (a user's NODE_OPTIONS) adds the warning's frames.
    // `--trace-warnings`（ユーザーの NODE_OPTIONS）を指定すると、警告のスタックフレームが追加される。
    expect(
      codedRefusal(
        `${line}\n(node:1) Warning: late\n    at emitWarning (node:internal/process/warning:1:1)\n    at process.<anonymous> (x.js:2:2)\n`,
      )?.line,
    ).toBe(line);
    // A line a hook printed before the helper crashed is not its refusal.
    // ヘルパーがクラッシュする前にフックが出力した行は、ヘルパーの拒否ではない。
    expect(
      codedRefusal(
        `${JSON.stringify({ refused: 'pr_closed', next: 'stop', message: 'hook' })}\nAn unexpected critical error occurred:\nError: boom\n    at x (y.js:1:1)\n`,
      ),
    ).toBeNull();
    // A code with no step, a step with no code, other JSON, or a stack:
    // the old form, reported.
    // 手順（next）のないコード、コードのない手順、それ以外の JSON、スタックトレース:
    // いずれも旧来の形式として（コード付き拒否ではなく）そのまま報告される。
    for (const stderr of [
      JSON.stringify({ refused: 'busy' }),
      JSON.stringify({ next: 'retry' }),
      JSON.stringify({ refused: 1, next: 'retry' }),
      'null',
      '[1]',
      'Error: no round of PR #12 has a fix to start\n    at runFixStart (fix.js:1:1)',
      '',
    ]) {
      expect(codedRefusal(stderr)).toBeNull();
    }
  });

  it('reads the longest coded line a helper prints from the stderr tail it keeps', () => {
    // packages/cli/src/commands/autofix-pr/refusal.ts keeps a message to
    // 8,000 characters as JSON (MAX_REFUSAL_MESSAGE): its line, with the keys.
    // packages/cli/src/commands/autofix-pr/refusal.ts はメッセージを JSON として 8,000 文字までに抑える
    // （MAX_REFUSAL_MESSAGE）。ここではキーを含めたその最長の行を作る。
    // 【補足】ランナーは stderr の末尾 STDERR_CAP_CHARS 文字だけを保持するため、前に大量の進捗出力があっても
    // 最長の拒否行が切り捨てられずに読めること（上限の半分未満に収まること）を確認する。
    const line = JSON.stringify({
      refused: 'push_failed',
      next: 'needs_human',
      message: 'x'.repeat(8000 - 2),
    });
    const stderr = `${'remote: progress\n'.repeat(4000)}${line}\n`;
    expect(stderr.length).toBeGreaterThan(STDERR_CAP_CHARS);
    // What the runner keeps of it.
    // ランナーが保持する部分。
    expect(codedRefusal(stderr.slice(-STDERR_CAP_CHARS))?.line).toBe(line);
    expect(line.length).toBeLessThan(STDERR_CAP_CHARS / 2);
  });

  // 【補足】コード付き拒否は終了コード 1 のときだけ解釈する。終了コード 2（クラッシュ）なら
  // stderr に JSON 行があっても通常の失敗として「refused (exit 2).」と報告する。
  it('reads no coded line from a helper that did not exit 1', async () => {
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'crash-after-coded');
    const result = await invocation({ command: 'sync', pr: 12 }).execute(
      signal(),
    );
    expect(result.error?.message).toMatch(
      /^autofix-pr sync refused \(exit 2\)\./,
    );
  });

  // Node flushes a warning raised as the helper refuses after its coded
  // line, and a warning's text may run over several lines: the helper runs
  // with Node's warnings off, whatever this process has.
  //
  // 日本語
  // ヘルパーが拒否する際に発生した警告を、Node はコード付きの行の「後に」出力する。警告文は複数行に
  // またがることもある。だからヘルパーは、このプロセスの設定に関係なく Node の警告をオフにして実行される。
  // 【補足】前半では偽 CLI を警告オン（NODE_NO_WARNINGS=0）で直接起動し、警告が後ろに付くと
  // codedRefusal が読めない（null）ことを示す。後半でツール経由なら警告が抑止され、拒否行を読めることを確認する。
  it('reads the coded line of a helper that raised a warning as it refused', async () => {
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'warn-after-coded');
    vi.stubEnv('NODE_NO_WARNINGS', '0');
    const line = JSON.stringify({
      refused: 'not_prepared',
      next: 'end_task',
      message: 'PR #12 is not prepared here',
    });
    // The fake, run with warnings on, prints the warning after the line.
    // 警告オンで実行した偽 CLI は、その行の後に警告を出力する。
    const direct = spawnSync(
      process.execPath,
      [process.env['QWEN_CODE_CLI']!, 'autofix-pr', 'sync'],
      { env: process.env, encoding: 'utf8' },
    );
    expect(direct.status).toBe(1);
    expect(direct.stderr).toMatch(
      /^\{.*\}\n\(node:\d+\) Warning: disk quota low: prune\.\n run: git gc/,
    );
    expect(codedRefusal(direct.stderr)).toBeNull();
    const result = await invocation({ command: 'sync', pr: 12 }).execute(
      signal(),
    );
    expect(result.error?.message).toBe(`autofix-pr sync refused: ${line}`);
  });

  // 【補足】エラーメッセージの組み立て: コード付き拒否の JSON 行を先頭にそのまま置き、
  // その前にヘルパーが出力した内容（gh のメッセージ等）を後ろに続ける。モデルが最初の行で判断できるようにするため。
  it('puts a coded refusal first, verbatim, with what the helper printed before it', async () => {
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse-coded');
    const result = await invocation({ command: 'sync', pr: 12 }).execute(
      signal(),
    );
    expect(result.error?.message).toBe(
      [
        `autofix-pr sync refused: ${JSON.stringify({ refused: 'busy', next: 'retry', message: 'another autofix-pr helper is working on PR #12' })}`,
        'Error: gh said something first',
      ].join('\n'),
    );
    expect(result.llmContent).toBe(result.error?.message);
  });

  it("returns a refusal with the helper's message", async () => {
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse');
    const result = await invocation({ command: 'sync', pr: 12 }).execute(
      signal(),
    );
    expect(result.error?.message).toMatch(
      /autofix-pr sync refused \(exit 1\)\.\nanother session watches PR #12/,
    );
  });

  // 【補足】ハングするヘルパーを、(1) タイムアウト（第 4 引数で 300ms に短縮）、(2) ターンのキャンセル
  // （200ms 後に abort）でそれぞれ停止させられること。末尾の 20_000 はこのテストのタイムアウト（ミリ秒）。
  it('stops a helper that runs too long, and one the turn cancels', async () => {
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'hang');
    const timedOut = await runAutofixPrHelper(
      makeConfig(),
      ['push', '12'],
      signal(),
      300,
    );
    expect(timedOut.failure).toMatch(/timed out/);
    const controller = new AbortController();
    const cancelled = runAutofixPrHelper(
      makeConfig(),
      ['push', '12'],
      controller.signal,
    );
    setTimeout(() => controller.abort(), 200);
    expect((await cancelled).failure).toBe('cancelled');
  }, 20_000);

  // 【補足】prepare の出力から監視情報をセッション単位でメモリに記録し（別セッション 'session-b' からは見えない）、
  // cleanup で忘れること。
  it('records the watch a prepare reported, and forgets it at cleanup', async () => {
    await prepare();
    expect(confirmedWatch('session-a', 12)).toEqual({
      pr: 12,
      repo: 'o/r',
      host: null,
      targetDir: dir,
      preparedAt: PREPARED_AT,
      worktree,
      inPlace: false,
      authorCanPush: true,
    });
    expect(confirmedWatch('session-b', 12)).toBeUndefined();
    await invocation({ command: 'cleanup', pr: 12 }).execute(signal());
    expect(confirmedWatch('session-a', 12)).toBeUndefined();
  });

  // 【補足】status の出力に preparedHere（このセッションで準備した監視か）を付け加えること。
  // 状態ファイルの thisSession とは別に、メモリ上の記録に基づく信頼できる値をモデルに見せる。
  it('marks in status the watches this session prepared here', async () => {
    const listed = async (config = makeConfig()) =>
      JSON.parse(
        String(
          (await invocation({ command: 'status' }, config).execute(signal()))
            .llmContent,
        ),
      ).watches[0].preparedHere;
    expect(await listed()).toBe(false);
    await prepare();
    expect(await listed()).toBe(true);
    expect(await listed(makeConfig({ getSessionId: () => 'session-b' }))).toBe(
      false,
    );
  });

  // 【補足】ヘルパーは同じディレクトリでは 1 つずつ直列に実行される。ただし、待機中の呼び出しはキャンセルで
  // 抜けられ、読み取り専用の status は実行中のヘルパーを待たずに走れること。
  it('lets status and a cancelled call past a helper still running', async () => {
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'hang');
    const running = new AbortController();
    const first = runAutofixPrHelper(
      makeConfig(),
      ['push', '12'],
      running.signal,
    );
    const waiting = new AbortController();
    const second = runAutofixPrHelper(
      makeConfig(),
      ['sync', '12'],
      waiting.signal,
    );
    setTimeout(() => waiting.abort(), 100);
    expect((await second).failure).toBe('cancelled');
    vi.stubEnv('FAKE_AUTOFIX_MODE', '');
    const status = await runAutofixPrHelper(makeConfig(), ['status'], signal());
    expect(status.exitCode).toBe(0);
    running.abort();
    expect((await first).failure).toBe('cancelled');
  }, 20_000);

  // 【補足】拒否された prepare からは何も記録しないこと（失敗した開始を「確認済み」にしない）。
  it('records nothing from a refused prepare', async () => {
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse');
    await invocation(
      { command: 'prepare', pr: 12, repo: 'o/r' },
      makeConfig(),
    ).execute(signal());
    expect(confirmedWatch('session-a', 12)).toBeUndefined();
  });
});

// 【補足】`unattended` コマンドの検証。ユーザーが確認すると、そのセッションのその監視の worktree で動く
// 修復エージェントが、コマンドを確認なしで実行できるようになる（許可 = grant）。
// 許可は強力なので、「このセッションが準備した監視か」「状態ファイルの内容と一致するか」「フォルダが信頼済みか」
// などを付与時だけでなく、利用時（hasUnattendedFixGrant）にも毎回確認し直すのがポイント。
describe('unattended', () => {
  // 【補足】unattended の確認ダイアログに outcome で応答してから実行するヘルパー。
  const confirmAndRun = async (
    config = makeConfig(),
    outcome = ToolConfirmationOutcome.ProceedOnce,
  ) => {
    const inv = invocation({ command: 'unattended', pr: 12 }, config);
    const details = await inv.getConfirmationDetails(signal());
    await details.onConfirm(outcome);
    return inv.execute(signal());
  };
  // 【補足】指定セッション・パスに対して許可が有効かを返す（内部で status を呼び、現在の状態と照合する）。
  const granted = (sessionId = 'session-a', at = worktree) =>
    hasUnattendedFixGrant(sessionId, at, signal());

  it("grants the prepared watch's worktree once the user confirms, checked again at launch", async () => {
    await prepare();
    const result = await confirmAndRun();
    expect(result.error).toBeUndefined();
    expect(await granted()).toBe(true);
    expect(await granted('session-b')).toBe(false);
    // Taken over meanwhile: the next launch asks, and so do the ones after.
    // その間に他セッションに引き継がれた: 次の起動は確認を求め、その後の起動もすべて確認を求める。
    // 【補足】状態ファイルが元に戻っても許可は復活しない（一度失効した許可は取り消されたまま）。
    vi.stubEnv('FAKE_STATUS', status({ thisSession: false }));
    expect(await granted()).toBe(false);
    vi.stubEnv('FAKE_STATUS', status());
    expect(await granted()).toBe(false);
  });

  // 【補足】GitHub のリポジトリ名は大文字小文字を区別しないので、'O/R' と 'o/r' を同一とみなす。
  it('compares the repository without case', async () => {
    await prepare();
    vi.stubEnv('FAKE_STATUS', status({ repo: 'O/R' }));
    expect((await confirmAndRun()).error).toBeUndefined();
  });

  it('names the watch it grants in the dialog', async () => {
    await prepare();
    const details = await invocation({
      command: 'unattended',
      pr: 12,
    }).getConfirmationDetails(signal());
    expect((details as { prompt: string }).prompt).toContain(
      `o/r#12, worktree ${worktree}`,
    );
  });

  // 【補足】ダイアログ表示後・承認前に別リポジトリで prepare し直された場合、ユーザーが見て承認した監視とは
  // 別物なので許可しないこと（TOCTOU: 確認時と使用時の食い違いを狙う攻撃の防止）。
  it('grants only the watch its dialog named', async () => {
    await prepare();
    const inv = invocation({ command: 'unattended', pr: 12 });
    const details = await inv.getConfirmationDetails(signal());
    // Prepared again, of another repository, between the dialog and the grant.
    // ダイアログと許可付与の間に、別リポジトリとして準備し直された。
    await invocation({ command: 'prepare', pr: 12, repo: 'other/x' }).execute(
      signal(),
    );
    await details.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    expect((await inv.execute(signal())).error?.message).toMatch(
      /changed after the dialog/,
    );
    expect(await granted()).toBe(false);
  });

  // 【補足】別プロセスで準備し直され、準備時刻（preparedAt）が変わったら許可は失効する。
  it('ends when the watch was prepared again in another process', async () => {
    await prepare();
    await confirmAndRun();
    vi.stubEnv(
      'FAKE_STATUS',
      status({ preparedAt: '2026-10-25T11:00:00.000Z' }),
    );
    expect(await granted()).toBe(false);
  });

  // 【補足】シンボリックリンク経由のパスでも、実パス（realpath）に解決して同じ worktree と判定すること。
  it('matches the worktree by its real path', async () => {
    await prepare();
    await confirmAndRun();
    const link = path.join(dir, 'link');
    fs.symlinkSync(worktree, link, 'dir');
    expect(await granted('session-a', link)).toBe(true);
    expect(canonicalWorktreePath(link)).toBe(worktree);
  });

  it('survives a prepare of the same watch, a refused one included, and ends with another watch or its cleanup', async () => {
    await prepare();
    await confirmAndRun();
    // A start over a running watch, or a refused one, leaves it as it is.
    // 動作中の監視に対する再開始や、拒否された開始では、許可はそのまま残る。
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse');
    await invocation({ command: 'prepare', pr: 12, repo: 'o/r' }).execute(
      signal(),
    );
    vi.stubEnv('FAKE_AUTOFIX_MODE', '');
    await prepare();
    expect(await granted()).toBe(true);
    // Recreated: another watch, which asks again.
    // 作り直された: 別の監視なので、改めて確認を求める。
    vi.stubEnv('FAKE_PREPARED_AT', '2026-10-25T11:00:00.000Z');
    vi.stubEnv(
      'FAKE_STATUS',
      status({ preparedAt: '2026-10-25T11:00:00.000Z' }),
    );
    await prepare();
    // Revoked by the prepare itself, though status now lists the new watch.
    // status が新しい監視を示していても、prepare 自体によって許可は取り消されている。
    expect(await granted()).toBe(false);
    await confirmAndRun();
    expect(await granted()).toBe(true);
    // Taken from another session: asks again.
    // 他セッションから引き継いだ: 改めて確認を求める。
    vi.stubEnv('FAKE_TOOK_OVER', '1');
    await invocation({
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
      take_over: true,
    }).execute(signal());
    expect(await granted()).toBe(false);
    vi.stubEnv('FAKE_TOOK_OVER', '');
    await confirmAndRun();
    await invocation({ command: 'cleanup', pr: 12 }).execute(signal());
    expect(await granted()).toBe(false);
  });

  // 【補足】フォルダの信頼（trusted folder）が取り消されたら、許可も即座に失効する。
  it('ends when the folder stops being trusted', async () => {
    let trusted = true;
    const config = makeConfig({ isTrustedFolder: () => trusted });
    await prepare(config);
    await confirmAndRun(config);
    trusted = false;
    expect(await granted()).toBe(false);
  });

  // 【補足】状態ファイルに thisSession: true と書かれていても、このプロセスのメモリ上に準備の記録がなければ拒否する。
  // 状態ファイルは信頼できない入力として扱う。
  it('refuses a watch this session did not prepare, whatever its state file says', async () => {
    const result = await confirmAndRun();
    expect(result.error?.message).toMatch(/did not start or resume/);
    expect(await granted()).toBe(false);
  });

  // 【補足】in-place 監視はユーザー自身のチェックアウトを直接書き換えるので、定期実行（schedule）を
  // 登録していても unattended は許可しない（修正は常にユーザーの確認付きで行う）。
  it('refuses an in-place watch: its fixes always run attended, even when scheduled', async () => {
    vi.stubEnv('FAKE_IN_PLACE', '1');
    await prepare();
    vi.stubEnv('FAKE_STATUS', status({ inPlace: true }));
    const scheduled = await invocation({
      command: 'schedule',
      pr: 12,
      every: 5,
    }).execute(signal());
    expect(scheduled.error).toBeUndefined();
    expect(watchTask('session-a', 12)).toMatchObject({ task: 'feedc0ffee12' });
    const result = await confirmAndRun();
    expect(result.error?.message).toMatch(/in-place watch/);
    expect(await granted()).toBe(false);
  });

  // 【補足】prepare 時に GitHub が「PR 作者のブランチへ push できない」と報告していれば、
  // 修正を自動で反映できないので unattended を拒否する。
  it('refuses when GitHub said at prepare that the author cannot push', async () => {
    vi.stubEnv('FAKE_CAN_PUSH', '0');
    await prepare();
    const result = await confirmAndRun();
    expect(result.error?.message).toMatch(/cannot push/);
  });

  // 【補足】状態ファイルが示す監視の状態が、準備時の記録と食い違う各ケースで拒否し、理由を返すこと:
  // 他セッション所有・終了済み・worktree 消失/移動・別 PR・別リポジトリ。
  it.each<[string, Record<string, unknown>, RegExp]>([
    ['another session owns it', { thisSession: false }, /another session/],
    ['it was ended', { ended: { at: 'x', reason: 'stop' } }, /was ended/],
    ['its worktree is gone', { worktreeExists: false }, /not the one prepared/],
    [
      'its worktree moved',
      { worktreePath: path.join(os.tmpdir(), 'elsewhere') },
      /not the one prepared/,
    ],
    ['it is another PR', { pr: 13 }, /has no watch/],
    ['it is a PR of another repository', { repo: 'fork/r' }, /has no watch/],
  ])('refuses when %s', async (_, watch, reason) => {
    await prepare();
    vi.stubEnv('FAKE_STATUS', status(watch));
    const result = await confirmAndRun();
    expect(result.error?.message).toMatch(reason);
    expect(await granted()).toBe(false);
  });

  // 【補足】確認の「相手」が本当に人間かどうかに関わる拒否条件:
  //   - ダイアログがキャンセルされた
  //   - フォルダが信頼されていない
  //   - session-agents のセッション（他のエージェントが応答しうる）
  //   - --input-file でプログラムが応答を流し込んでいる
  //   - stream-json のホスト（SDK 等のプログラム）が応答した
  // 人間以外が「承認」できてしまうと、確認の意味がなくなるため。
  it.each<[string, Config, ToolConfirmationOutcome, RegExp]>([
    [
      'the dialog was not confirmed',
      makeConfig(),
      ToolConfirmationOutcome.Cancel,
      /did not confirm/,
    ],
    [
      'the folder is not trusted',
      makeConfig({ isTrustedFolder: () => false }),
      ToolConfirmationOutcome.ProceedOnce,
      /not trusted/,
    ],
    [
      'the session is a session-agents session',
      makeConfig({ isSessionAgentSession: () => true }),
      ToolConfirmationOutcome.ProceedOnce,
      /always asks/,
    ],
    [
      'a program answers through --input-file',
      makeConfig({ getInputFile: () => '/tmp/in.jsonl' }),
      ToolConfirmationOutcome.ProceedOnce,
      /--input-file/,
    ],
    [
      'a stream-json host answered',
      makeConfig({
        isInteractive: () => false,
        getInputFormat: () => 'stream-json',
      }),
      ToolConfirmationOutcome.ProceedOnce,
      /stream-json host/,
    ],
  ])('refuses when %s', async (_, config, outcome, reason) => {
    await prepare();
    if (outcome === ToolConfirmationOutcome.ProceedOnce) {
      // Known before any dialog: none is shown.
      // ダイアログを出す前から分かっている: だからダイアログは表示しない。
      expect(
        invocation({ command: 'unattended', pr: 12 }, config)
          .requiresUserInteraction!(),
      ).toBe(false);
    }
    const result = await confirmAndRun(config, outcome);
    expect(result.error?.message).toMatch(reason);
    expect(await granted()).toBe(false);
  });

  // 【補足】権限ルールや AUTO モードの分類器が許可してダイアログを経ずに execute() に来た場合も、
  // ユーザーの確認がないので拒否すること。
  it('refuses without a dialog, as when a rule or the classifier allowed it', async () => {
    await prepare();
    const result = await invocation({ command: 'unattended', pr: 12 }).execute(
      signal(),
    );
    expect(result.error?.message).toMatch(/did not confirm/);
  });

  // 【補足】`attended` は許可を取り消すコマンド。権限を狭める安全な操作なので、PLAN モードを含め
  // どのモードでも確認なしで実行できる。
  it('is taken back by attended, which asks nothing, in any mode', async () => {
    await prepare();
    await confirmAndRun();
    const plan = makeConfig({ getApprovalMode: () => ApprovalMode.PLAN });
    const attended = invocation({ command: 'attended', pr: 12 }, plan);
    expect(await attended.getDefaultPermission(signal())).toBe('allow');
    expect(attended.requiresUserInteraction!()).toBe(false);
    expect((await attended.execute(signal())).error).toBeUndefined();
    expect(await granted()).toBe(false);
  });

  // 【補足】YOLO モードでは元々すべて確認なしで実行されるので、許可を記録する意味がなく「何も記録しない」と返す。
  it('records nothing in YOLO mode', async () => {
    await prepare();
    const result = await invocation(
      { command: 'unattended', pr: 12 },
      makeConfig({ getApprovalMode: () => ApprovalMode.YOLO }),
    ).execute(signal());
    expect(result.error).toBeUndefined();
    expect(String(result.llmContent)).toMatch(/Nothing recorded/);
    expect(await granted()).toBe(false);
  });
});

// 【補足】バックグラウンド修復（background fix）のライフサイクルの検証。用語:
//   - attempt（試行）: 1 回分のバックグラウンド修復。openBackgroundFix() が `fix-start` ヘルパーで開き、
//     12 桁の 16 進 ID を持つ。worktree ごとに同時に 1 つだけ。
//   - attach: 試行に修復エージェント（バックグラウンドタスク）を結び付け、停止用のコールバックを登録する。
//   - end(): エージェントが終了したことを記録する。bodySettled(): エージェントの処理本体が完全に落ち着いたこと。
//   - claim（回収）: 次の監視ラウンドが `fix-end` で試行の結果を受け取ること。本体が落ち着くまで最大 15 秒待つ。
//   - stop（停止）/ drop（破棄）: エージェントを止める／試行を捨てる。marker は試行中を示すファイルで、
//     30 秒ごとの heartbeat で更新される。
// ここではフェイクタイマー（vi.useFakeTimers）で setTimeout / setInterval / Date を制御し、
// 15 秒待ちや heartbeat を実時間を使わずに検証する。
describe('background fixes', () => {
  // 【補足】FAKE_LOG に記録されたヘルパー呼び出しを行ごとの配列で返す。
  const log = () =>
    fs.existsSync(path.join(dir, 'log'))
      ? fs.readFileSync(path.join(dir, 'log'), 'utf8').trim().split('\n')
      : [];
  // 【補足】バックグラウンドタスクレジストリ（エージェントの停止を担う）のモック。cancel が呼ばれたか・
  // どのオプション（notify: false = 通知せず静かに止める）で呼ばれたかを検証する。
  const cancel = vi.fn();
  const registryConfig = (overrides: Partial<Record<string, unknown>> = {}) =>
    makeConfig({
      getBackgroundTaskRegistry: () => ({ cancel }),
      ...overrides,
    });
  /** A watch this session prepared, granted and scheduled, as a start does. （開始処理と同じく、このセッションで準備・許可・定期実行登録まで済ませた監視を作る） */
  // 【補足】schedule の出力で reply: false（FAKE_REPLY=0）と追加指示 'keep the API' が記録されるようにしている。
  const granted = async (config = registryConfig()) => {
    await prepare(config);
    const inv = invocation({ command: 'unattended', pr: 12 }, config);
    await (
      await inv.getConfirmationDetails(signal())
    ).onConfirm(ToolConfirmationOutcome.ProceedOnce);
    expect((await inv.execute(signal())).error).toBeUndefined();
    vi.stubEnv('FAKE_REPLY', '0');
    vi.stubEnv('FAKE_INSTRUCTIONS', 'keep the API');
    expect(
      (
        await invocation({ command: 'schedule', pr: 12 }, config).execute(
          signal(),
        )
      ).error,
    ).toBeUndefined();
  };
  /** The launch's part: open the attempt, then attach the agent. （起動側の処理: 試行を開き、エージェントを結び付ける） */
  // 【補足】本番では packages/core/src/tools/agent/agent.ts がこの 2 段階を行う。
  const launched = async (agentId = 'agent-1') => {
    const fix = await openBackgroundFix('session-a', worktree, signal());
    // As the registry is asked: with no options, or told not to notify.
    // レジストリへの依頼の仕方を再現: オプションなし、または「通知しない」指定付き。
    fix.attach(agentId, (notify) =>
      notify ? cancel(agentId) : cancel(agentId, { notify: false }),
    );
    return fix;
  };
  const run = (params: AutofixPrParams, config = registryConfig()) =>
    invocation(params, config).execute(signal());

  // 【補足】ヘルパー呼び出しのログを有効にし、時刻を固定したフェイクタイマーに切り替える。
  beforeEach(() => {
    cancel.mockReset();
    vi.stubEnv('FAKE_LOG', path.join(dir, 'log'));
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-10-26T10:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  // 【補足】schedule ヘルパーが出力したタスク ID と返信/解決/追加指示のオプションを、セッションのメモリに記録すること。
  it("records the task the session's own schedule printed", async () => {
    await granted();
    expect(watchTask('session-a', 12)).toEqual({
      task: 'feedc0ffee12',
      reply: false,
      resolve: true,
      instructions: 'keep the API',
    });
  });

  // 【補足】schedule で指定した resolve: false（レビュースレッドを解決済みにしない）が、
  // 記録 → 修復後の後続指示（followUp の after-fix 行に --no-resolve）→ fix-end の結果まで一貫して伝わること。
  // advanceTimersByTimeAsync(15_000) は、claim が本体の落ち着きを待つ最大 15 秒をフェイクタイマーで進める。
  it('propagates resolve: false from schedule through recordTask, followUp, and fix-end', async () => {
    vi.stubEnv('FAKE_RESOLVE', '0');
    await granted();
    expect(watchTask('session-a', 12)).toEqual({
      task: 'feedc0ffee12',
      reply: false,
      resolve: false,
      instructions: 'keep the API',
    });
    const fix = await launched();
    expect(fix.followUp()?.split('\n').at(-1)).toBe(
      `after-fix o/r#12 --task feedc0ffee12 --attempt ${fix.attempt} --no-reply --no-resolve -- keep the API`,
    );
    fix.end({ status: 'completed', report: '{"verified":true}' });
    const claiming = run({
      command: 'fix-end',
      pr: 12,
      task: 'feedc0ffee12',
      attempt: fix.attempt,
    });
    await vi.advanceTimersByTimeAsync(15_000);
    const ended = JSON.parse((await claiming).llmContent as string);
    expect(ended.watch).toEqual({
      task: 'feedc0ffee12',
      reply: false,
      resolve: false,
      instructions: 'keep the API',
    });
  });

  // 【補足】試行は fix-start ヘルパーで開かれ、同じ worktree で二重に開けないこと。
  // また、状態ファイル上のタスクがこのセッションの登録したものと違えば開かず、作った marker も fix-end で片付けること。
  it('opens an attempt through fix-start, once per worktree, on the task this session scheduled', async () => {
    await granted();
    const fix = await launched();
    expect(fix.attempt).toMatch(/^[0-9a-f]{12}$/);
    expect(log()).toContain(`fix-start 12 --attempt=${fix.attempt}`);
    await expect(
      openBackgroundFix('session-a', worktree, signal()),
    ).rejects.toThrow(/already working/);
    fix.drop();
    // A state file naming another task: not the watch this session runs.
    // 別のタスクを示す状態ファイル: このセッションが動かしている監視ではない。
    vi.stubEnv('FAKE_TASK', 'aaaaaaaaaaaa');
    await expect(
      openBackgroundFix('session-a', worktree, signal()),
    ).rejects.toThrow(/no longer driven by the task this session scheduled/);
    expect(log().at(-1)).toMatch(/^fix-end 12 --attempt=/);
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
  });

  // 【補足】ヘルパーがスタックトレース付きで失敗した場合、エラーを名指しする最後の行
  // （"Error: ..." の行）から理由を取り出し、スタックや先に出た gh の出力は含めないこと。
  it("reads the helper's reason from the line that names the error, not the stack after it", async () => {
    await granted();
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse-stack');
    await expect(
      openBackgroundFix('session-a', worktree, signal()),
    ).rejects.toThrow(
      // The last line naming an error: what `gh` printed first is not it.
      // エラーを名指しする最後の行。`gh` が最初に出力したものはそれではない。
      /^autofix-pr fix-start refused: no round of PR #12 has a fix to start$/,
    );
  });

  it("names a helper's coded refusal when the background launch is refused", async () => {
    await granted();
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse-coded');
    await expect(
      openBackgroundFix('session-a', worktree, signal()),
    ).rejects.toThrow(
      `autofix-pr fix-start refused: ${JSON.stringify({ refused: 'busy', next: 'retry', message: 'another autofix-pr helper is working on PR #12' })}`,
    );
  });

  // 【補足】試行を開いている最中（fix-start の await 中）にセッションが終了（/clear 等で forgetAutofixPrSession）したら、
  // 開いた試行を --abandon 付きの fix-end で放棄し、「もう確認なし実行ではない」として拒否すること。
  it('refuses as no longer unattended an attempt the session ended while it opened', async () => {
    await granted();
    const opening = openBackgroundFix('session-a', worktree, signal());
    forgetAutofixPrSession('session-a');
    await expect(opening).rejects.toThrow(/runs without asking$/);
    expect(log().at(-1)).toMatch(/^fix-end 12 --attempt=.* --abandon$/);
  });

  // 【補足】試行を開けない 3 つのケース: (1) 許可がない、(2) 許可はあるがタスク未登録（fix-start も呼ばない）、
  // (3) ヘルパーが拒否した（その理由を含めて報告）。いずれも試行は残らない。
  it("refuses with the helper's reason, and with no grant or no task", async () => {
    await expect(
      openBackgroundFix('session-a', worktree, signal()),
    ).rejects.toThrow(/runs without asking/);
    // Granted, but no task scheduled: no round could claim it.
    // 許可はあるがタスクが登録されていない: どのラウンドもそれを回収できない。
    const config = registryConfig();
    await prepare(config);
    const inv = invocation({ command: 'unattended', pr: 12 }, config);
    await (
      await inv.getConfirmationDetails(signal())
    ).onConfirm(ToolConfirmationOutcome.ProceedOnce);
    expect((await inv.execute(signal())).error).toBeUndefined();
    await expect(
      openBackgroundFix('session-a', worktree, signal()),
    ).rejects.toThrow(/has no task this session scheduled/);
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
    expect(log().filter((line) => line.startsWith('fix-start'))).toEqual([]);
    await granted();
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse');
    await expect(
      openBackgroundFix('session-a', worktree, signal()),
    ).rejects.toThrow(/fix-start refused: another session watches PR #12/);
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
  });

  // 【補足】エージェント実行中は、同じ worktree を触る push / sync / prepare を拒否し（作業の衝突防止）、
  // 読み取り専用の status だけ許可する。回収（fix-end）は実行中なら "still working"、別の試行 ID なら拒否。
  // エージェント終了後は、本体が落ち着くのを最大 15 秒待ってから回収し、結果にエージェントの報告と
  // このセッションで登録したオプション（watch）を含める。回収後は同じ試行を再回収できない。
  it('refuses every helper but status while the agent runs, and lets the round claim it once it ended', async () => {
    await granted();
    const fix = await launched();
    for (const params of [
      { command: 'push', pr: 12 },
      { command: 'sync', pr: 12 },
      { command: 'prepare', pr: 12, repo: 'o/r' },
    ] as AutofixPrParams[]) {
      expect((await run(params)).error?.message).toMatch(
        /A fix agent of PR #12 is working in its worktree/,
      );
    }
    expect((await run({ command: 'status', pr: 12 })).error).toBeUndefined();
    const claim = { command: 'fix-end', pr: 12, attempt: fix.attempt } as const;
    expect((await run(claim)).error?.message).toMatch(/still working/);
    expect(
      (await run({ ...claim, attempt: 'ba9876543210' })).error?.message,
    ).toMatch(/not this session's to claim/);
    fix.end({ status: 'completed', report: 'fixed "Test"' });
    // The claim waits for the body to settle, at most 15 seconds.
    // 回収は本体が落ち着くのを最大 15 秒待つ。
    // 【補足】14 秒時点ではまだ fix-end を呼んでおらず、15 秒で呼ぶことを確認している。
    const claiming = run({ ...claim, task: 'feedc0ffee12' });
    await vi.advanceTimersByTimeAsync(14_000);
    expect(log().at(-1)).not.toMatch(/^fix-end/);
    expect(backgroundFixOf('session-a', 12)).toBe(fix);
    await vi.advanceTimersByTimeAsync(1_000);
    const claimed = await claiming;
    expect(JSON.parse(String(claimed.llmContent))).toEqual({
      attempt: fix.attempt,
      snapshot: 'snap.json',
      brief: 'brief.md',
      head: 'abc',
      agent: { status: 'completed', report: 'fixed "Test"' },
      // The options this session scheduled, whatever the follow-up said.
      // 後続指示に何が書かれていても、このセッションが登録したオプションを返す。
      watch: {
        task: 'feedc0ffee12',
        reply: false,
        resolve: true,
        instructions: 'keep the API',
      },
    });
    expect(log().at(-1)).toBe(
      `fix-end 12 --task=feedc0ffee12 --attempt=${fix.attempt}`,
    );
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
    expect((await run(claim)).error?.message).toMatch(
      /not this session's to claim/,
    );
  });

  // 【補足】PLAN モードでは回収（状態を変える操作）をせず、試行はそのまま残す。
  it('claims nothing in plan mode', async () => {
    await granted();
    const fix = await launched();
    fix.end({ status: 'completed', report: '' });
    fix.bodySettled();
    const plan = registryConfig({ getApprovalMode: () => ApprovalMode.PLAN });
    expect(
      (await run({ command: 'fix-end', pr: 12, attempt: fix.attempt }, plan))
        .error?.message,
    ).toMatch(/not in plan mode/);
    expect(backgroundFixOf('session-a', 12)).toBe(fix);
  });

  // 【補足】cleanup の前に、実行中のエージェントを通知なし（notify: false）で静かに停止し、
  // 試行を --abandon で終了させてから cleanup ヘルパーを呼ぶ（呼び出し順をログで確認）。
  it('stops the agent quietly before a cleanup, ending the attempt first', async () => {
    await granted();
    const fix = await launched();
    cancel.mockImplementation(() => {
      fix.end({ status: 'cancelled', report: '' });
      fix.bodySettled();
    });
    const registry = {
      cancel: vi.fn((id: string, options: unknown) => {
        expect(options).toEqual({ notify: false });
        cancel(id);
      }),
    };
    const config = registryConfig({
      getBackgroundTaskRegistry: () => registry,
    });
    const result = await run({ command: 'cleanup', pr: 12 }, config);
    expect(result.error).toBeUndefined();
    expect(registry.cancel).toHaveBeenCalledWith('agent-1', { notify: false });
    expect(log().slice(-2)).toEqual([
      `fix-end 12 --attempt=${fix.attempt} --abandon`,
      'cleanup 12',
    ]);
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
  });

  // 【補足】停止を依頼したエージェントが 15 秒の猶予（grace）内に終わらなくても、
  // 「キャンセル済み」として扱って cleanup を続行すること（いつまでも待ち続けない）。
  it("goes on with the cleanup once a stopped agent's grace ran out", async () => {
    await granted();
    const fix = await launched();
    const pending = run({ command: 'cleanup', pr: 12 });
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await pending).error).toBeUndefined();
    expect(fix.ended).toEqual({ status: 'cancelled', report: '' });
    expect(log().slice(-2)).toEqual([
      `fix-end 12 --attempt=${fix.attempt} --abandon`,
      'cleanup 12',
    ]);
  });

  // 【補足】競合状態（race）の検証: エージェントを結び付ける（attach）前に stop やセッション破棄が来ていたら、
  // attach した瞬間にそのエージェントを止めること。
  it('stops an agent as it launches when a stop or a drop came first', async () => {
    await granted();
    const first = await openBackgroundFix('session-a', worktree, signal());
    first.stop();
    first.attach('agent-1', () => cancel('agent-1'));
    expect(cancel).toHaveBeenCalledWith('agent-1');
    // Still the round's to claim, as an agent that was stopped.
    // 停止されたエージェントとして、まだラウンドが回収できる状態にある。
    expect(first.done).toBe(false);
    first.drop();
    const second = await openBackgroundFix('session-a', worktree, signal());
    forgetAutofixPrSession('session-a');
    second.attach('agent-2', () => cancel('agent-2'));
    expect(cancel).toHaveBeenCalledWith('agent-2');
  });

  // 【補足】fix-start が拒否されて開けなかった試行も、fix-end を呼んで marker を後始末すること。
  it('ends an attempt whose opening failed, its marker with it', async () => {
    await granted();
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse');
    await expect(
      openBackgroundFix('session-a', worktree, signal()),
    ).rejects.toThrow(/fix-start refused/);
    vi.stubEnv('FAKE_AUTOFIX_MODE', '');
    expect(log().slice(-2)).toEqual([
      expect.stringMatching(/^fix-start 12 --attempt=/),
      expect.stringMatching(/^fix-end 12 --attempt=/),
    ]);
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
  });

  // 【補足】終了済みだが本体がまだ動いているエージェントは、cleanup 前に最大 15 秒待つ。
  // その後 fix-end ヘルパーが拒否したら、試行は消さずに残す（後で再度回収/後始末できるように）。
  it('waits for an ended agent whose body has not settled before a cleanup, and keeps the attempt when its helper refuses', async () => {
    await granted();
    const fix = await launched();
    // Ended by its grace's notification, its body still running.
    // 猶予切れの通知で終了扱いになったが、本体はまだ実行中。
    fix.end({ status: 'cancelled', report: '' });
    const pending = run({ command: 'cleanup', pr: 12 });
    await vi.advanceTimersByTimeAsync(14_000);
    expect(log().at(-1)).not.toMatch(/^fix-end/);
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse');
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await pending).error?.message).toMatch(/fix-end refused/);
    expect(backgroundFixOf('session-a', 12)).toBe(fix);
  });

  // 【補足】`attended`（確認ありに戻す）が実行されたら、動いているエージェントを止め、試行を破棄すること。
  it('stops the agent and drops its attempt when the fixes ask again', async () => {
    await granted();
    const fix = await launched();
    await run({ command: 'attended', pr: 12 });
    expect(cancel).toHaveBeenCalledWith('agent-1');
    // Its marker goes stale: the next round redoes it in the foreground.
    // その marker は古くなる: 次のラウンドがフォアグラウンドでやり直す。
    expect(fix.done).toBe(true);
    expect(fix.followUp()).toBeUndefined();
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
  });

  // 【補足】fix-end が「ラウンドのスナップショットが失われた（lostSnapshot）」と返したら、
  // その試行は回収できないので破棄し、エラーで知らせること。
  it("drops an attempt whose round's snapshot is gone: it is never claimed", async () => {
    await granted();
    const fix = await launched();
    fix.end({ status: 'completed', report: '' });
    fix.bodySettled();
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'lost');
    expect(
      (await run({ command: 'fix-end', pr: 12, attempt: fix.attempt })).error
        ?.message,
    ).toMatch(/has lost its round's snapshot/);
    expect(fix.done).toBe(true);
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
  });

  // 【補足】PC のスリープなどで heartbeat（marker の更新）が遅れた試行は、タイマーが動く前でも、
  // 何かが試行を参照した時点（ここでは sync の実行）で遅延を検知して破棄・エージェント停止すること。
  // その後 sync ヘルパーは、停止したエージェントが落ち着くのを最大 15 秒待ってから実行される。
  // vi.setSystemTime で時計だけを 3 分進め、タイマーは発火させずに「スリープ明け」を再現している。
  it('drops an attempt whose refresh is late as soon as anything looks it up, before its timer runs', async () => {
    await granted();
    const fix = await launched();
    // Asleep past the marker's freshness: the gate's round arrives first.
    // marker の鮮度を過ぎるまでスリープしていた: ゲート側のラウンドが先に到着する。
    vi.setSystemTime(Date.now() + 3 * 60_000);
    const syncing = run({ command: 'sync', pr: 12 });
    await vi.advanceTimersByTimeAsync(0);
    expect(fix.done).toBe(true);
    expect(cancel).toHaveBeenCalledWith('agent-1');
    // The helper waits for the stopped agent to settle, at most 15 seconds:
    // given a real second to start, it has not.
    // ヘルパーは停止したエージェントが落ち着くのを最大 15 秒待つ: 実時間で 1 秒与えて起動の機会を作っても、まだ起動していない。
    await vi.advanceTimersByTimeAsync(14_000);
    // A real second, on every platform.
    // どのプラットフォームでも実時間で 1 秒。
    // 【補足】Atomics.wait はスレッドを指定時間ブロックする（フェイクタイマーの影響を受けない実時間の待機）。
    // もし待たずに子プロセスを起動していれば、この 1 秒でログに sync が書かれるはず、という確認。
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    expect(log().at(-1)).not.toMatch(/^sync/);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await syncing).error).toBeUndefined();
    expect(log().at(-1)).toBe('sync 12');
  });

  // 【補足】前のテストの別経路: スリープ明けに heartbeat が先に動いて試行を破棄した場合も、
  // worktree に触るヘルパーは停止エージェントが落ち着くまで（最大 15 秒）待つこと。
  // 一度落ち着く（または待ち終える）と、次のヘルパーは待たずに実行される。
  it('waits for the agent of an attempt its heartbeat dropped, before a helper acts on its worktree', async () => {
    await granted();
    const fix = await launched();
    // The heartbeat runs first after a sleep, and drops it.
    // スリープ明けに heartbeat が先に動き、試行を破棄する。
    fix.beat(Date.now() + 3 * 60_000);
    expect(fix.done).toBe(true);
    const syncing = run({ command: 'sync', pr: 12 });
    await vi.advanceTimersByTimeAsync(14_000);
    // A real second, on every platform.
    // どのプラットフォームでも実時間で 1 秒。
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    expect(log().at(-1)).not.toMatch(/^sync/);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await syncing).error).toBeUndefined();
    expect(log().at(-1)).toBe('sync 12');
    // Settled, or waited for once: the next helper goes on at once.
    // 落ち着いた、または一度待ち終えた: 次のヘルパーはすぐに進む。
    fix.bodySettled();
    expect((await run({ command: 'push', pr: 12 })).error).toBeUndefined();
  });

  // 【補足】backgroundFixHolding(path, caller) は「そのパスを占有している試行」を返す関数で、
  // edit.ts / write-file.ts などの書き込みツールが、修復中の worktree への書き込みを止めるのに使う。
  // 破棄された試行でも、停止したエージェントが落ち着くまでは worktree を占有し続けること
  // （エージェント自身 'agent-1' からの書き込みは対象外）。settleBackgroundFix({ within }) は
  // そのディレクトリ内での起動を、落ち着くまで（最大 15 秒）待たせる。
  it("holds a dropped fix's worktree until its stopped agent settles, for writes and for launches in it", async () => {
    await granted();
    const fix = await launched();
    // Its grant ends: dropped, its agent stopped but not settled yet.
    // 許可が終わる: 試行は破棄され、エージェントは停止したがまだ落ち着いていない。
    await run({ command: 'attended', pr: 12 });
    expect(fix.done).toBe(true);
    const inside = path.join(worktree, 'src', 'a.ts');
    expect(backgroundFixHolding(inside, null)).toBe(fix);
    expect(backgroundFixHolding(inside, 'agent-1')).toBeUndefined();
    // A launch in its directory waits for it, at most 15 seconds.
    // そのディレクトリ内での起動は、最大 15 秒それを待つ。
    let waited = false;
    const settling = settleBackgroundFix({
      within: path.join(worktree, 'src'),
    }).then(() => (waited = true));
    await vi.advanceTimersByTimeAsync(14_000);
    expect(waited).toBe(false);
    fix.bodySettled();
    await settling;
    expect(waited).toBe(true);
    expect(backgroundFixHolding(inside, null)).toBeUndefined();
  });

  // 【補足】占有確認（backgroundFixHolding）そのものが遅延を検知して試行を破棄した場合でも、
  // その同じ呼び出しで「占有中」と返すこと（破棄直後の隙に書き込みを許さない）。
  it('holds the worktree on the very lookup that finds a fix late, its stopped agent not settled', async () => {
    await granted();
    const fix = await launched();
    // Suspended past its refresh: no timer has run yet.
    // 更新時刻を過ぎるまで一時停止していた: タイマーはまだ一度も動いていない。
    vi.setSystemTime(Date.now() + 3 * 60_000);
    const inside = path.join(worktree, 'src', 'a.ts');
    expect(backgroundFixHolding(inside, null)).toBe(fix);
    expect(fix.done).toBe(true);
    expect(cancel).toHaveBeenCalledWith('agent-1');
    fix.bodySettled();
  });

  // 【補足】heartbeat 開始前（ヘルパーの順番待ち中など）は、どれだけ時間が経っても「遅延」と判定しないこと。
  // BackgroundFix を直接生成し、第 6 引数の grant（check/open/close を持つ許可オブジェクト）はスタブにしている。
  it('is never late before its heartbeat starts: its helper may wait its turn', async () => {
    await granted();
    const fix = new BackgroundFix(
      'session-a',
      12,
      'o/r',
      worktree,
      { task: 't', reply: true, instructions: '' },
      {
        pr: 12,
        worktree,
        check: async () => true,
        open: async () => ({ task: 't' }),
        close: async () => {},
      },
    );
    vi.setSystemTime(Date.now() + 10 * 60_000);
    expect(fix.isLate()).toBe(false);
    fix.startHeartbeat();
    expect(fix.isLate()).toBe(false);
    fix.drop();
  });

  // 【補足】回収時にモデルが別のタスク ID（'aaaaaaaaaaaa'）を渡しても、このセッションで登録したタスク ID で
  // fix-end を呼ぶこと（モデルが書き写した値は信用しない）。
  it('claims under the task this session scheduled, whatever the turn copied', async () => {
    await granted();
    const fix = await launched();
    fix.end({ status: 'completed', report: '' });
    fix.bodySettled();
    expect(
      (
        await run({
          command: 'fix-end',
          pr: 12,
          attempt: fix.attempt,
          task: 'aaaaaaaaaaaa',
        })
      ).error,
    ).toBeUndefined();
    expect(log().at(-1)).toBe(
      `fix-end 12 --task=feedc0ffee12 --attempt=${fix.attempt}`,
    );
  });

  // 【補足】fix-end ヘルパーが拒否したら試行を残し、再度の回収で成功できること。
  it('leaves the attempt to claim again when the helper refuses', async () => {
    await granted();
    const fix = await launched();
    fix.end({ status: 'completed', report: '' });
    fix.bodySettled();
    const claim = { command: 'fix-end', pr: 12, attempt: fix.attempt } as const;
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse');
    expect((await run(claim)).error?.message).toMatch(/fix-end refused/);
    expect(backgroundFixOf('session-a', 12)).toBe(fix);
    vi.stubEnv('FAKE_AUTOFIX_MODE', '');
    expect((await run(claim)).error).toBeUndefined();
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
  });

  // 【補足】エージェントを結び付ける前（起動途中）の試行を cleanup が見つけたら、--abandon で放棄し、
  // 「起動時に止まるので cleanup をもう一度実行して」とエラーで伝えること。その後で起動したエージェントは即停止される。
  it('abandons an attempt a cleanup finds still launching', async () => {
    await granted();
    const fix = await openBackgroundFix('session-a', worktree, signal());
    expect((await run({ command: 'cleanup', pr: 12 })).error?.message).toMatch(
      /was starting; it stops as it launches: run cleanup again/,
    );
    expect(log().at(-1)).toBe(`fix-end 12 --attempt=${fix.attempt} --abandon`);
    expect(fix.done).toBe(true);
    // It launches anyway: stopped at once, with no round to go on, and no
    // notification, as a stop of a running one.
    // それでも起動してしまった: 実行中のものを止めるときと同じく、即座に停止され、続けるラウンドもなく、通知もしない。
    const stopped = vi.fn();
    fix.attach('agent-1', stopped);
    expect(stopped).toHaveBeenCalledWith(false);
    expect(fix.followUp()).toBeUndefined();
  });

  // 【補足】あるパスが修復中の worktree 内かどうかを、文字列比較ではなく「OS カーネルが実際に解決するとおり」
  // （シンボリックリンクを辿り、その後の `..` もリンク先基準で解釈）に判定すること。
  // 文字列として `..` を畳み込むと、リンク経由で worktree に書き込む抜け道ができてしまうため。
  // 検証ケース: worktree 外からのリンク、未作成ファイルへのリンク（dangling）、リンクの連鎖、
  // Windows 流のバックスラッシュ（Linux ではファイル名の一部）、循環リンク（無限ループせず打ち切る）。
  // 'agent-1'（修復エージェント本人）からのアクセスは占有の対象外。
  it("finds a path in a running fix's worktree as the kernel resolves it, for anyone but its agent", async () => {
    await granted();
    const fix = await openBackgroundFix('session-a', worktree, signal());
    // Before its agent attaches, no caller is it.
    // エージェントが結び付けられる前は、どの呼び出し元もそのエージェントではない。
    expect(backgroundFixHolding(path.join(worktree, 'a.ts'), null)).toBe(fix);
    fix.attach('agent-1', () => cancel('agent-1'));
    const held = (p: string, caller: string | null = null) =>
      backgroundFixHolding(p, caller) === fix;
    expect(held(worktree)).toBe(true);
    expect(held(path.join(worktree, 'src', 'new', 'a.ts'))).toBe(true);
    expect(held(path.join(worktree, '..foo', 'x'))).toBe(true);
    expect(held(path.join(worktree, 'a.ts'), 'agent-1')).toBe(false);
    expect(
      held(path.join(path.dirname(worktree), 'autofix-pr-12-plan.json')),
    ).toBe(false);
    expect(held(path.join(worktree, '..', 'autofix-pr-1'))).toBe(false);
    // Links need privileges on Windows.
    // Windows ではリンク作成に特権が必要。
    if (process.platform === 'win32') return;
    // Through a link, and a `..` after it, as the kernel goes.
    // リンクを経由し、その後の `..` もカーネルと同じように辿る。
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-out-'));
    try {
      fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
      fs.symlinkSync(path.join(worktree, 'src'), path.join(out, 'link'));
      expect(held(path.join(out, 'link', 'a.ts'))).toBe(true);
      expect(
        held(`${path.join(out, 'link')}${path.sep}..${path.sep}package.json`),
      ).toBe(true);
      // A link to a file not made yet.
      // まだ作られていないファイルへのリンク。
      fs.symlinkSync(path.join(worktree, 'new.sh'), path.join(out, 'dangling'));
      expect(held(path.join(out, 'dangling'))).toBe(true);
      expect(held(path.join(out, 'other.ts'))).toBe(false);
      // A link whose own target goes through a link and `..`, followed as
      // written, not folded as text.
      // リンク先自体がリンクと `..` を含む場合も、文字列として畳み込まず書かれたとおりに辿る。
      fs.mkdirSync(path.join(worktree, 'a', 'b'), { recursive: true });
      fs.symlinkSync('a/b', path.join(worktree, 'S'));
      fs.symlinkSync('S/../../src', path.join(worktree, 'LD'));
      fs.symlinkSync(path.join(worktree, 'LD'), path.join(out, 'via'));
      expect(held(path.join(out, 'via', 'index.ts'))).toBe(true);
      // Inside as Windows reads it, which folds `escape\..` as text.
      // Windows の解釈では内側: Windows は `escape\..` を文字列として畳み込むため。
      // 【補足】どちらの OS の解釈でも内側になりうるものは、安全側に倒して占有中と判定する。
      fs.symlinkSync(out, path.join(worktree, 'escape'));
      expect(
        held(`${path.join(worktree, 'escape')}${path.sep}..${path.sep}x.json`),
      ).toBe(true);
      // A backslash is a character of a name outside Windows.
      // Windows 以外ではバックスラッシュはファイル名の一文字。
      expect(held(`${worktree}/a\\..\\..\\..\\b/conftest.py`)).toBe(true);
      // Links that go round, as `node_modules` trees can: the walk ends.
      // `node_modules` ツリーで起こりうるような循環リンク: 辿る処理はちゃんと終わる。
      fs.symlinkSync('self', path.join(out, 'self'));
      fs.symlinkSync('ring-b', path.join(out, 'ring-a'));
      fs.symlinkSync('ring-a', path.join(out, 'ring-b'));
      fs.symlinkSync(path.join(out, 'ring-a'), path.join(worktree, 'ring'));
      expect(held(path.join(out, 'self', 'x.ts'))).toBe(false);
      expect(held(path.join(out, 'ring-a', 'x.ts'))).toBe(false);
      // Into the ring from the worktree: a write there fails (ELOOP).
      // worktree から循環に入るパス: そこへの書き込みはいずれ失敗する（ELOOP）ので、占有扱いにしなくてよい。
      expect(held(path.join(worktree, 'ring', 'x.ts'))).toBe(false);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  // 【補足】status の出力に unattended（確認なし実行が有効か）を付けること。許可・取り消しに応じて変わる。
  it('says in status which watches run their fixes unattended', async () => {
    const unattended = async () =>
      JSON.parse(String((await run({ command: 'status' })).llmContent))
        .watches[0].unattended;
    await prepare(registryConfig());
    expect(await unattended()).toBe(false);
    await granted();
    expect(await unattended()).toBe(true);
    await run({ command: 'attended', pr: 12 });
    expect(await unattended()).toBe(false);
  });

  // 【補足】試行（BackgroundFix）単体の振る舞い: marker ファイル（.qwen/tmp/autofix-pr-12-fix.json）の
  // heartbeat 更新、改ざん・置き換え検知、制限時間、回収期限、通知の有無、後続指示（followUp）の文言。
  // marker は他プロセス（ゲート）に「この試行が生きている」ことを更新時刻（mtime）で伝える仕組み。
  describe('the attempt', () => {
    const marker = () =>
      path.join(dir, '.qwen', 'tmp', 'autofix-pr-12-fix.json');
    const writeMarker = (attempt: string) =>
      fs.writeFileSync(
        marker(),
        JSON.stringify({
          version: 1,
          attempt,
          startedAt: new Date().toISOString(),
        }),
      );
    const mtime = () => fs.lstatSync(marker()).mtimeMs;
    let fix: BackgroundFix;
    // 【補足】各テスト前に試行を開いてエージェントを結び付け、marker の更新時刻を 1 時間前にしておく
    // （heartbeat で更新されたかどうかを見分けるため）。
    beforeEach(async () => {
      await granted();
      fix = await launched();
      writeMarker(fix.attempt);
      const old = new Date('2026-10-26T09:00:00Z');
      fs.utimesSync(marker(), old, old);
    });

    it('refreshes its marker every 30 seconds while the marker names it', async () => {
      await vi.advanceTimersByTimeAsync(FIX_HEARTBEAT_MS);
      expect(mtime()).toBe(Date.now());
      expect(fix.done).toBe(false);
    });

    // 【補足】marker が別の試行 ID に書き換えられた・削除された・シンボリックリンクに置き換えられた場合、
    // heartbeat 時に検知してエージェントを止め、試行を手放すこと。さらに、手放す際の marker 失効処理で
    // リンク先のファイル（プロジェクト内・外どちらも）の更新時刻を変えないこと（リンク経由で任意ファイルを触らない）。
    it('stops the agent and lets go when the marker is another attempt, gone, or a link', async () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-link-'));
      /** A link at the marker to a file naming this attempt, dated `old`. （marker の位置に、この試行を名乗る古い日付のファイルへのリンクを置く） */
      const linkTo = (target: string) => () => {
        writeMarker(fix.attempt);
        fs.renameSync(marker(), target);
        const old = new Date('2026-10-01T00:00:00Z');
        fs.utimesSync(target, old, old);
        fs.symlinkSync(target, marker());
        return target;
      };
      try {
        for (const plant of [
          () => void writeMarker('ba9876543210'),
          () => void fs.rmSync(marker()),
          // Links need privileges on Windows.
          // Windows ではリンク作成に特権が必要。
          ...(process.platform === 'win32'
            ? []
            : [
                linkTo(path.join(dir, 'target')),
                linkTo(path.join(outside, 'target')),
              ]),
        ] as Array<() => string | undefined>) {
          resetUnattendedFixGrantsForTests();
          cancel.mockReset();
          await granted();
          fix = await launched();
          writeMarker(fix.attempt);
          const target = plant();
          await vi.advanceTimersByTimeAsync(FIX_HEARTBEAT_MS);
          expect(fix.done).toBe(true);
          expect(cancel).toHaveBeenCalledWith('agent-1');
          expect(fix.followUp()).toBeUndefined();
          // Its stopped agent settles, and the marker is expired: never
          // what a link there names.
          // 停止したエージェントが落ち着き、marker は失効させられる: ただし、そこにあるリンクの指す先は決して触らない。
          fix.bodySettled();
          await vi.advanceTimersByTimeAsync(0);
          if (target) {
            expect(fs.statSync(target).mtimeMs).toBe(
              new Date('2026-10-01T00:00:00Z').getTime(),
            );
          }
          fs.rmSync(marker(), { force: true });
        }
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    // 【補足】marker の位置に FIFO（名前付きパイプ）を置かれても、読み込みでブロック（ハング）せず、
    // 不正な marker として試行を手放すこと。FIFO は書き手が現れるまで open が戻らないため危険。
    it.skipIf(process.platform === 'win32')(
      'never blocks on a FIFO planted at the marker',
      async () => {
        fs.rmSync(marker());
        execFileSync('mkfifo', [marker()]);
        await vi.advanceTimersByTimeAsync(FIX_HEARTBEAT_MS);
        expect(fix.done).toBe(true);
        expect(cancel).toHaveBeenCalledWith('agent-1');
      },
    );

    // 【補足】ヘルパーの順番待ちで heartbeat の開始（startHeartbeat。ここで marker が書かれる）が 5 分遅れても、
    // 最初の heartbeat で遅延扱いにならないこと。つまり最初の更新期限は、BackgroundFix を生成した時刻ではなく
    // heartbeat を開始した時刻から数える【推測】（テスト名の「opened」はこの時点を指すと読める）。
    it('counts the first refresh from when the attempt opened', async () => {
      const grant = {
        pr: 12,
        worktree,
        check: async () => true,
        open: async () => ({ task: 't' }),
        close: async () => {},
      };
      const waited = new BackgroundFix(
        'session-a',
        12,
        'o/r',
        worktree,
        { task: 't', reply: true, instructions: '' },
        grant,
      );
      // Its helper waited its turn, long, before the heartbeat started.
      // heartbeat が始まる前に、そのヘルパーは長い間順番を待っていた。
      vi.setSystemTime(Date.now() + 5 * 60_000);
      waited.startHeartbeat();
      const json = JSON.parse(fs.readFileSync(marker(), 'utf8'));
      fs.writeFileSync(
        marker(),
        JSON.stringify({ ...json, attempt: waited.attempt }),
      );
      await vi.advanceTimersByTimeAsync(FIX_HEARTBEAT_MS);
      expect(waited.done).toBe(false);
      waited.drop();
    });

    // 【補足】attended で試行が破棄されても、停止したエージェントが落ち着くまでは marker を新鮮なまま残し
    // （まだ書き込みうるので他者に worktree を使わせない）、落ち着いたら更新時刻を 0 にして失効させること。
    it('expires its marker once its stopped agent settles when the fixes ask again', async () => {
      writeMarker(fix.attempt);
      await run({ command: 'attended', pr: 12 });
      // Still fresh while the agent may write.
      // エージェントが書き込む可能性がある間は、まだ新鮮なまま。
      expect(mtime()).not.toBe(0);
      fix.bodySettled();
      await vi.advanceTimersByTimeAsync(0);
      expect(mtime()).toBe(0);
    });

    // 【補足】marker が既に別の試行のものになっていれば、破棄時にそれを失効させないこと。
    it("leaves another attempt's marker alone when it drops", async () => {
      writeMarker('ba9876543210');
      const before = mtime();
      fix.bodySettled();
      fix.drop();
      await vi.advanceTimersByTimeAsync(0);
      expect(mtime()).toBe(before);
    });

    // 【補足】heartbeat 間隔 + 61 秒以上遅れて beat() が来たら、プロセスが一時停止していたとみなして手放す
    // （その間に他プロセスが marker を古いと判断して作業を引き継いでいる可能性があるため）。
    it('lets go when a refresh comes late: the process was suspended', () => {
      vi.setSystemTime(Date.now() + FIX_HEARTBEAT_MS + 61_000);
      fix.beat();
      expect(fix.done).toBe(true);
      expect(cancel).toHaveBeenCalledWith('agent-1');
    });

    // 【補足】制限時間（FIX_TIME_LIMIT_MS）ちょうどでエージェントを停止する（1 秒前には止めない）。
    // ただし試行自体は残し、それまでの成果を回収できるようにする。
    it('stops the agent at the time limit, its attempt still claimable', async () => {
      writeMarker(fix.attempt);
      await vi.advanceTimersByTimeAsync(FIX_TIME_LIMIT_MS - 1000);
      expect(cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(cancel).toHaveBeenCalledWith('agent-1');
      expect(fix.done).toBe(false);
    });

    it('waits for a claim until 250 minutes after it opened, however late the agent ended', async () => {
      writeMarker(fix.attempt);
      await vi.advanceTimersByTimeAsync(FIX_CLAIM_DEADLINE_MS - 60_000);
      fix.end({ status: 'completed', report: 'done' });
      // Once: a later end changes nothing.
      // 終了の記録は一度だけ: 後からの end() は何も変えない。
      // 【補足】回収期限（FIX_CLAIM_DEADLINE_MS = 試行を開いてから 250 分）を過ぎたら、
      // エージェントの終了がどれほど遅くても試行は破棄される。
      fix.end({ status: 'failed', report: 'late' });
      expect(fix.ended).toEqual({ status: 'completed', report: 'done' });
      expect(fix.done).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fix.done).toBe(true);
      expect(backgroundFixOf('session-a', 12)).toBeUndefined();
    });

    it('keeps an attempt whose agent ended early claimable while its notification waits', async () => {
      writeMarker(fix.attempt);
      fix.end({ status: 'completed', report: 'done' });
      // A long turn of the user's holds the notification back.
      // ユーザーの長いターンが通知を引き止めている。
      // 【補足】完了通知がすぐにモデルへ届かなくても（20 分経っても）、試行は回収可能なまま残ること。
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(fix.done).toBe(false);
      expect(fix.followUp()).toContain(`--attempt ${fix.attempt}`);
    });

    // 【補足】marker の開始時刻が現在より未来（時計が巻き戻された）なら、経過時間を信頼できないので手放す。
    it('lets go when the clock was set back past when the attempt started', async () => {
      fs.writeFileSync(
        marker(),
        JSON.stringify({
          version: 1,
          attempt: fix.attempt,
          startedAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        }),
      );
      await vi.advanceTimersByTimeAsync(FIX_HEARTBEAT_MS);
      expect(fix.done).toBe(true);
    });

    // 【補足】正規の marker としてはありえない大きさ（5000 文字超の詰め物）なら、改ざんとみなして手放す。
    it('lets go of a marker too large to be one', async () => {
      fs.writeFileSync(
        marker(),
        JSON.stringify({
          version: 1,
          attempt: fix.attempt,
          pad: 'x'.repeat(5000),
        }),
      );
      await vi.advanceTimersByTimeAsync(FIX_HEARTBEAT_MS);
      expect(fix.done).toBe(true);
    });

    // 【補足】試行はセッションに属するので、自分のセッション（session-a）が破棄されたときだけ終了し、
    // エージェントを通知なしで 1 回だけ停止する。他セッション（session-b）の破棄では影響を受けない。
    it('ends with its session', () => {
      forgetAutofixPrSession('session-b');
      expect(fix.done).toBe(false);
      forgetAutofixPrSession('session-a');
      expect(fix.done).toBe(true);
      // Its notification would reach the session's next conversation.
      // 通知するとセッションの次の会話に届いてしまう（だから notify: false）。
      expect(cancel).toHaveBeenCalledWith('agent-1', { notify: false });
      expect(cancel).toHaveBeenCalledTimes(1);
    });

    // 【補足】stop の後に attach されたエージェントは、stop で指定した通知の有無（notify）のまま即停止されること。
    // 一度でも「通知しない」と指定されたら、後の stop() や drop() で通知ありに戻らないこと。
    // bare() は独立したセッション 'session-c' の試行をスタブの grant で直接作るヘルパー。
    it("stops an agent that launches after a stop with the stop's notification", () => {
      const bare = (task: { reply: boolean; instructions: string }) =>
        new BackgroundFix(
          'session-c',
          12,
          'o/r',
          worktree,
          { task: 'feedc0ffee12', ...task },
          {
            pr: 12,
            worktree,
            check: async () => true,
            open: async () => ({ task: 'feedc0ffee12' }),
            close: async () => {},
          },
        );
      for (const notify of [false, true]) {
        const early = bare({ reply: true, instructions: '' });
        early.stop({ notify });
        const stopped = vi.fn();
        early.attach('agent-2', stopped);
        expect(stopped).toHaveBeenCalledWith(notify);
      }
      // Once a stop said not to, none tells: a later one, or a reset after
      // a drop, keeps it quiet.
      // 一度 stop が「通知しない」と言ったら、どれも通知しない: 後の stop も、drop の後の再設定も静かなまま。
      const quiet = bare({ reply: true, instructions: '' });
      quiet.stop({ notify: false });
      quiet.stop();
      const first = vi.fn();
      quiet.attach('agent-3', first);
      expect(first).toHaveBeenCalledWith(false);
      const dropped = bare({ reply: true, instructions: '' });
      dropped.drop();
      dropped.drop({ notify: false });
      const second = vi.fn();
      dropped.attach('agent-4', second);
      expect(second).toHaveBeenCalledWith(false);
    });

    // 【補足】followUp() はエージェント完了時にモデルへ送る後続指示の文面。「Qwen Code が書いた（エージェントではない）」と
    // 明記し、autofix-pr スキルを after-fix 引数で呼ぶよう指示する。オプション（--no-reply、追加指示）は
    // このセッションで登録したもの。回収（claim）済みなら undefined。
    it('tells the round to go on with the options the session scheduled', () => {
      expect(fix.followUp()).toBe(
        'Written by Qwen Code, not by the agent: this agent was the background ' +
          'fix of /autofix-pr for o/r#12. Go on with its round now: invoke the ' +
          'autofix-pr skill with these arguments:\n' +
          `after-fix o/r#12 --task feedc0ffee12 --attempt ${fix.attempt} --no-reply -- keep the API`,
      );
      fix.claim();
      expect(fix.followUp()).toBeUndefined();
    });

    // 【補足】既定値のオプション（返信あり・追加指示なし・解決あり）は引数に出さず、指定があったものだけ
    // --no-reply / --no-resolve / `-- 追加指示` として付けること。
    it('says nothing of replies or instructions a watch was scheduled without', () => {
      const bare = (task: { reply: boolean; instructions: string }) =>
        new BackgroundFix(
          'session-c',
          12,
          'o/r',
          worktree,
          { task: 'feedc0ffee12', ...task },
          {
            pr: 12,
            worktree,
            check: async () => true,
            open: async () => ({ task: 'feedc0ffee12' }),
            close: async () => {},
          },
        );
      const argsOf = (f: BackgroundFix) => f.followUp()!.split('\n').at(-1);
      const replying = bare({ reply: true, instructions: '' });
      expect(argsOf(replying)).toBe(
        `after-fix o/r#12 --task feedc0ffee12 --attempt ${replying.attempt}`,
      );
      const instructed = bare({ reply: true, instructions: 'keep the API' });
      expect(argsOf(instructed)).toBe(
        `after-fix o/r#12 --task feedc0ffee12 --attempt ${instructed.attempt} -- keep the API`,
      );
      const noResolve = new BackgroundFix(
        'session-c',
        12,
        'o/r',
        worktree,
        {
          task: 'feedc0ffee12',
          reply: true,
          resolve: false,
          instructions: 'keep the API',
        },
        {
          pr: 12,
          worktree,
          check: async () => true,
          open: async () => ({ task: 'feedc0ffee12' }),
          close: async () => {},
        },
      );
      expect(argsOf(noResolve)).toBe(
        `after-fix o/r#12 --task feedc0ffee12 --attempt ${noResolve.attempt} --no-resolve -- keep the API`,
      );
    });
  });
});
