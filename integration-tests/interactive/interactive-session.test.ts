/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InteractiveSession } from './interactive-session.js';

// 【補足】このファイルの役割:
// InteractiveSession.start()（./interactive-session.ts）の起動まわりの契約を、`node -e` のスタブプロセスで
// 実際に起動して検証するテスト。起動待ちのタイムアウト値（../ready-prompt-budget.ts）、起動失敗時の
// 子プロセスの後片付け、異常終了の早期検出とログの保持、close() による待ちの打ち切り、
// inheritEnv: false 時の環境変数の転送ルールを確認する。

// #13552's CI failure was the ready-prompt wait in InteractiveSession.start
// dying at 30s while the sandbox:docker leg's container was still booting —
// `Timeout (30000ms) waiting for text: "Type your message"` on all three
// retries. No PR-triggered job collects this file — the PR-gated
// integration_no_ak leg runs an explicit allow-list under
// --root ./integration-tests that does not name it, and the whole-root legs
// run post-merge and at release — so the budget decision and start()'s
// contract are pinned byte-wise in scripts/tests/ (ready-prompt-budget.test.ts
// and interactive-session-start.test.ts), which test:scripts runs on every
// PR. These real-spawn cases cover the behaviour a source pin cannot: the
// tight branch's 30s value, options.command, refused-session cleanup,
// dead-child fail-fast with its captured tail, the exit line's neutral
// wording for a post-prompt death, and a pending waitFor stopping at
// close().
//
// 日本語
// #13552 の CI 失敗は、sandbox:docker 構成でコンテナがまだ起動中なのに、InteractiveSession.start の
// 起動完了待ちが 30 秒で打ち切られたもの（3 回のリトライすべてで
// `Timeout (30000ms) waiting for text: "Type your message"`）。
// このファイルは PR で起動されるジョブでは実行されない。PR で必須の integration_no_ak 構成は
// --root ./integration-tests 配下の明示的な許可リストだけを実行し、このファイルは含まれない。ルート全体を
// 実行する構成はマージ後とリリース時にしか走らない。そのため、待ち時間の決定ロジックと start() の契約は
// scripts/tests/ 配下（ready-prompt-budget.test.ts と interactive-session-start.test.ts）でソースを
// バイト単位で固定しており、こちらは全 PR で test:scripts により実行される。
// 一方、ここで実際にプロセスを起動するケースは、ソースの固定では確かめられない振る舞いをカバーする:
// 厳しい方の分岐の 30 秒という値、options.command、起動を拒否したセッションの後片付け、
// 子プロセス死亡時の即時失敗とそのログ末尾、プロンプト表示後に死んだ場合の中立的な文言、
// そして close() 時に保留中の waitFor が止まること。
const PROMPT_DELAY_MS = 35_000;

describe('InteractiveSession.start ready-prompt budget', () => {
  let session: InteractiveSession | undefined;

  afterEach(async () => {
    try {
      await session?.close();
    } finally {
      session = undefined;
      vi.unstubAllEnvs();
    }
  });

  // 【補足】GitHub ホストのランナー（self-hosted 以外）では起動待ちが 30 秒であり、それを過ぎたら
  // タイムアウトで reject されること、そして reject 時に子プロセスが確実に終了させられることを確認する。
  // onStartupFailure が例外を投げても、本来のタイムアウトエラーが優先されることも同時に確かめている。
  it('keeps the tight 30s signal outside self-hosted runners', async () => {
    vi.stubEnv('RUNNER_ENVIRONMENT', 'github-hosted');
    // The stub prints its ready prompt 5s past the tight budget and writes
    // its pid down so the cleanup is observable: a rejected start() must
    // kill the child, not orphan it.
    // スタブは厳しい待ち時間（30 秒）を 5 秒過ぎてから起動プロンプトを出し、後片付けを観測できるよう
    // 自分の PID をファイルに書く。reject された start() は子プロセスを放置（孤児化）せず、終了させなければならない。
    const dir = mkdtempSync(join(tmpdir(), 'qwen-interactive-session-'));
    const pidFile = join(dir, 'stub.pid');
    const stub = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setTimeout(() => console.log('Type your message'), ${PROMPT_DELAY_MS});
setTimeout(() => {}, 120_000);`;
    try {
      // Capture through the outer binding inside .then: an unexpected
      // resolve must not put the session object itself into the assertion
      // error — it does not survive vitest's RPC serialization — but the
      // leaked session still needs afterEach to close it.
      // .then の中で外側の変数に代入して受け取る。万一 resolve してしまった場合に、セッションオブジェクト自体が
      // アサーションエラーに含まれてはいけない（vitest の RPC シリアライズに耐えられない）。一方で、
      // 漏れたセッションは afterEach で close する必要がある。
      await expect(
        InteractiveSession.start({
          command: { bin: process.execPath, args: ['-e', stub] },
          onStartupFailure: () => {
            throw new Error('capture failed');
          },
        }).then((s) => {
          session = s;
        }),
      ).rejects.toThrow(
        'Timeout (30000ms) waiting for text: "Type your message"',
      );
      // 【補足】最大 5 秒（100ms × 50 回）、スタブの PID が存在するか確認し続け、消えたことを確かめる。
      // process.kill(pid, 0) はシグナルを送らず存在確認だけを行い、存在しなければ例外を投げる。
      const pid = Number(readFileSync(pidFile, 'utf8'));
      let alive = true;
      for (let i = 0; i < 50 && alive; i++) {
        try {
          process.kill(pid, 0);
          await new Promise((resolve) => setTimeout(resolve, 100));
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】起動プロンプトを出す前に子プロセスが終了したら、30 秒待たずにすぐ失敗し、エラーに終了コードと
  // 出力の末尾が含まれることを確認する。
  it('fails fast when the CLI exits before the ready prompt', async () => {
    const startedAt = Date.now();
    // The marker must survive into the rejection: the exit path carries the
    // same captured tail as waitFor's timeout, or a dead child's boot log is
    // discarded unread (the sandbox-hop lines that made #13552 diagnosable).
    // The exit is delayed so the write reaches the pty before the child dies.
    //
    // 日本語
    // 目印の文字列は reject のエラーにまで残っていなければならない。終了経路のエラーにも waitFor のタイムアウトと
    // 同じく出力の末尾を含めないと、死んだ子プロセスの起動ログが読まれずに捨てられてしまう
    // （#13552 の原因を突き止められたのは、サンドボックスを経由する際のログ行のおかげだった）。
    // 子プロセスが死ぬ前に書き込みが pty に届くよう、終了を少し遅らせている。
    const attempt = InteractiveSession.start({
      command: {
        bin: process.execPath,
        args: [
          '-e',
          "console.error('BOOTCRASH_MARKER'); setTimeout(() => process.exit(3), 300)",
        ],
      },
    }).then((s) => {
      session = s;
    });
    await expect(attempt).rejects.toThrow('CLI exited during startup (code 3');
    await expect(attempt).rejects.toThrow('BOOTCRASH_MARKER');
    expect(Date.now() - startedAt).toBeLessThan(30_000);
  });

  // 【補足】onStartupFailure には、エラーメッセージの末尾 500 文字よりも長い「生の」起動出力全体
  // （ANSI エスケープ付き）が渡されることを確認する。エラー本文には先頭の BOOT_PREFIX は含まれない
  // （末尾 500 文字だけなので）ことも合わせて確かめ、両者の役割の違いを固定している。
  it('preserves raw startup output beyond the error tail', async () => {
    let captured = '';
    const boot = '\x1b[31mBOOT_PREFIX\n' + 'boot detail\n'.repeat(100);
    const attempt = InteractiveSession.start({
      command: {
        bin: process.execPath,
        args: [
          '-e',
          `process.stdout.write(${JSON.stringify(boot)} + '\\x1b[0mBOOT_END');
setTimeout(() => process.exit(3), 500);`,
        ],
      },
      onStartupFailure: (output) => {
        captured = output;
      },
    });
    await expect(attempt).rejects.toThrow('CLI exited during startup (code 3');
    expect(captured).toContain('\x1b[31mBOOT_PREFIX');
    expect(captured).toContain('\x1b[0mBOOT_END');
    expect(captured.length).toBeGreaterThan(500);
    await expect(attempt).rejects.not.toThrow('BOOT_PREFIX');
  });

  it('words an immediate post-prompt death from the captured output', async () => {
    // A >4KB burst ending in the prompt, then an immediate exit: on a fast
    // host the exit beats waitFor's 200ms scan grid by two orders of
    // magnitude, and under read lag the burst outruns the parent's final
    // read so the prompt never reaches rawOutput and waitFor cannot win —
    // either way the rejection is deterministic, unlike a prompt-then-die
    // gap whose outcome rode the scan grid's phase. The CLI did print its
    // prompt, so the line must not claim it exited before it; reverting to
    // the 'before the ready prompt' wording reds this case.
    //
    // 日本語
    // 4KB を超える出力を一気に書き、最後に起動プロンプトを出して即座に終了させる。高速なマシンでは終了が
    // waitFor の 200ms 間隔の走査より 2 桁速く、読み取りが遅れる環境では大量出力が親の最後の読み取りを追い越して
    // プロンプトが rawOutput に届かないため、どちらにしても waitFor は勝てない。つまり reject は決定的に起こる
    // （プロンプトを出してから少し間を置いて死ぬ方式だと、結果が走査タイミングの位相次第で変わってしまう）。
    // CLI は実際にプロンプトを出しているので、エラー文は「プロンプトより前に終了した」と主張してはならない。
    // 文言を 'before the ready prompt' に戻すと、このケースが失敗する。
    const attempt = InteractiveSession.start({
      command: {
        bin: process.execPath,
        args: [
          '-e',
          "process.stdout.write('BOOT LINE\\n'.repeat(600) + 'Type your message\\n'); process.exit(4)",
        ],
      },
    }).then((s) => {
      session = s;
    });
    await expect(attempt).rejects.toThrow('CLI exited during startup (code 4');
    await expect(attempt).rejects.not.toThrow('before the ready prompt');
  });

  // 【補足】close() すると、待機中の waitFor が自分のタイムアウト（10 秒）を待たずに
  // 「Session closed」で即座に reject されることを確認する。
  it('stops a pending waitFor when the session closes', async () => {
    session = await InteractiveSession.start({
      command: {
        bin: process.execPath,
        args: [
          '-e',
          "console.log('Type your message'); setTimeout(() => {}, 120_000)",
        ],
      },
    });
    // Attach the assertion before closing so the rejection is never
    // unhandled: close() must settle the abandoned poll well inside its
    // budget instead of leaving it to re-scan a dead pty's output.
    // close する前にアサーションを取り付けておき、reject が「未処理（unhandled）」にならないようにする。
    // close() は、置き去りのポーリングに死んだ pty の出力を走査させ続けるのではなく、待ち時間内に
    // 十分余裕をもって決着させなければならない。
    const settled = expect(
      session.waitFor('text the child never prints', 10_000),
    ).rejects.toThrow('Session closed');
    const startedAt = Date.now();
    await session.close();
    await settled;
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it('forwards only the loop switches into the isolated child env', async () => {
    // The nightly loop arms export the two switches; an inheritEnv:false suite
    // must still receive them, but not the rest of the operator environment.
    // Removing the pass-through reds the two switch assertions.
    // nightly の各ループ構成はこの 2 つの切り替え変数を export している。inheritEnv: false のテストでも
    // この 2 つは受け取る必要があるが、実行者のその他の環境変数は受け取ってはならない。
    // 転送処理を消すと、2 つの切り替え変数のアサーションが失敗する。
    // 【補足】スタブは受け取った環境変数を JSON ファイルに書き出し、テスト側がそれを読んで検査する。
    vi.stubEnv('QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP', '1');
    vi.stubEnv('QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP', '1');
    vi.stubEnv('QWEN_LOOP_PROBE_OPERATOR_VAR', 'should-not-leak');
    const dir = mkdtempSync(join(tmpdir(), 'qwen-interactive-session-'));
    const envFile = join(dir, 'env.json');
    const stub = `require('node:fs').writeFileSync(${JSON.stringify(envFile)}, JSON.stringify({
  unified: process.env.QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP ?? null,
  kernel: process.env.QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP ?? null,
  operator: process.env.QWEN_LOOP_PROBE_OPERATOR_VAR ?? null,
}));
console.log('Type your message');
setTimeout(() => {}, 120_000);`;
    try {
      session = await InteractiveSession.start({
        command: { bin: process.execPath, args: ['-e', stub] },
        inheritEnv: false,
      });
      const captured = JSON.parse(readFileSync(envFile, 'utf8'));
      expect(captured.unified).toBe('1');
      expect(captured.kernel).toBe('1');
      expect(captured.operator).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets a test own env override the forwarded loop switches', async () => {
    // The parity suites pin their control arm by setting the switch in
    // options.env; that value must win over the forwarded ambient one, or the
    // control arm re-arms on the nightly legs. Removing the options.env spread
    // after baseEnv reds this case.
    // 比較用テスト群（parity suite）は、options.env で切り替え変数を設定して対照群（control arm）を固定する。
    // その値は転送されてくる周囲の値より優先されなければならない。そうでないと nightly 構成で対照群まで
    // 新ループが有効になってしまう。baseEnv の後ろにある options.env の展開を消すと、このケースが失敗する。
    vi.stubEnv('QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP', '1');
    vi.stubEnv('QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP', '1');
    const dir = mkdtempSync(join(tmpdir(), 'qwen-interactive-session-'));
    const envFile = join(dir, 'env.json');
    const stub = `require('node:fs').writeFileSync(${JSON.stringify(envFile)}, JSON.stringify({
  unified: process.env.QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP ?? null,
  kernel: process.env.QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP ?? null,
}));
console.log('Type your message');
setTimeout(() => {}, 120_000);`;
    try {
      session = await InteractiveSession.start({
        command: { bin: process.execPath, args: ['-e', stub] },
        inheritEnv: false,
        env: {
          QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP: '',
          QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP: '',
        },
      });
      const captured = JSON.parse(readFileSync(envFile, 'utf8'));
      expect(captured.unified).toBe('');
      expect(captured.kernel).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
