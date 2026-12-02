/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { isatty } from 'node:tty';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { JsInterpreterCommand } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import {
  RELAUNCH_EXIT_CODE,
  UPDATE_ON_EXIT_MESSAGE,
  UPDATE_RELAUNCH_EXIT_CODE,
  getRelaunchExecArgv,
} from './processUtils.js';
import { runExitCleanup } from './cleanup.js';
import {
  CHECKED_NODE_VERSION_ENV,
  RELAUNCH_SUPERVISED_ENV,
} from './env-provenance.js';
import { writeStderrLine } from './stdioHelpers.js';

const debugLogger = createDebugLogger('RELAUNCH');

// How long a supervised child may run on once its supervisor is gone: longer
// than ACP's own shutdown (SessionEnd hooks, MCP pool and session drains, exit
// cleanup), which the host starts by signalling the process group or closing
// the child's input.
//
// 日本語
// 監視プロセスが終了した後に、監視されていた子プロセスが稼働を続けられる期間。
// SessionEnd フック、MCP プールとセッションの終了待ち、終了時の後片付けを含む ACP 独自の終了処理より長い。
// その終了処理は、ホストがプロセスグループにシグナルを送るか、
// 子プロセスの標準入力を閉じると始まる。
const ORPHAN_GRACE_MS = 120_000;

interface RelaunchOptions {
  interpreter?: JsInterpreterCommand;
  afterSpawn?: () => void;
  childEnv?: Readonly<Record<string, string>>;
  onUpdateRelaunch?: (relaunchOnFailure: boolean) => Promise<number> | number;
  replaceProcess?: boolean;
  /**
   * `.env` files or `settings.env` injected values after this process's
   * modules (and Node itself, e.g. NODE_EXTRA_CA_CERTS) read the environment,
   * so only a fresh image sees them.
   *
   * 日本語
   * `.env` ファイルや `settings.env` が値を追加したのは、このプロセスのモジュールや
   * Node.js 自身（NODE_EXTRA_CA_CERTS など）が環境変数を読んだ後。
   * その値を読み取れるのは、新たに開始したプロセスイメージだけ。
   */
  environmentChangedSinceBoot?: boolean;
}

export async function relaunchOnExitCode(
  runner: () => Promise<number>,
  options?: Pick<RelaunchOptions, 'onUpdateRelaunch'>,
) {
  while (true) {
    try {
      const exitCode = await runner();

      if (exitCode === UPDATE_RELAUNCH_EXIT_CODE && options?.onUpdateRelaunch) {
        const updatedExitCode = await options.onUpdateRelaunch(true);
        process.exit(updatedExitCode);
      }

      if (exitCode !== RELAUNCH_EXIT_CODE) {
        process.exit(exitCode);
      }
    } catch (error) {
      process.stdin.resume();
      writeStderrLine('Fatal error: Failed to relaunch the CLI process.');
      writeStderrLine(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  }
}

/**
 * Makes a supervised child exit once its supervisor is gone. A host stops the
 * CLI by signalling the process it started, which is the supervisor, so the
 * child watches the IPC channel it was spawned with and, when that closes,
 * exits after a grace period instead of running on indefinitely. `graceMs` is
 * for tests.
 *
 * 日本語
 * 監視プロセスが終了したら、監視されていた子プロセスも終了させる。
 * ホストは自分が起動したプロセス、すなわち監視プロセスにシグナルを送って CLI を止める。
 * 子は起動時に渡された IPC チャンネルを監視し、閉じられたら、無期限に稼働する代わりに猶予期間後に終了する。
 * `graceMs` はテスト用。
 */
export function exitWhenSupervisorExits(graceMs = ORPHAN_GRACE_MS): void {
  const supervision = process.env[RELAUNCH_SUPERVISED_ENV];
  if (supervision !== '1' && supervision !== 'terminal') {
    return;
  }
  // Tools and subagents this process spawns are not the supervisor's children.
  //
  // 日本語
  // このプロセスから起動したツールやサブエージェントは、監視プロセスが直接起動した子ではない。
  delete process.env[RELAUNCH_SUPERVISED_ENV];
  // A process that never had a channel was not spawned by a supervisor, and
  // the marker it carries is not one (a disconnected channel keeps `send`).
  //
  // 日本語
  // 一度もチャンネルを持たないプロセスは監視プロセスから起動されていない。
  // 保持しているマーカーはチャンネルではない。切断済みのチャンネルには `send` が残る。
  if (typeof process.send !== 'function') {
    return;
  }
  // The npm Bun handoff keeps a terminal child alive behind Node even when
  // only Node is killed. Other terminal relaunches keep their existing policy.
  //
  // 日本語
  // npm 版で Bun に処理を渡すと、Node.js だけが強制終了されても端末の子プロセスが
  // バックグラウンドで動き続ける。端末でのほかの再起動は既存の方針に従う。
  const onTerminal = isatty(0);
  if (onTerminal && supervision !== 'terminal') {
    return;
  }
  // 129, as for SIGHUP: the side that started this process hung up.
  //
  // 日本語
  // SIGHUP と同じ 129。このプロセスを起動した側が接続を切ったことを示す。
  const exit = () => void runExitCleanup().finally(() => process.exit(129));
  if (!process.connected || !process.channel) {
    debugLogger.debug('Supervisor gone before startup; exiting.');
    exit();
    return;
  }
  process.once('disconnect', () => {
    if (onTerminal) {
      debugLogger.debug('Terminal supervisor gone; exiting.');
      exit();
      return;
    }
    debugLogger.debug('Supervisor gone; exiting after the grace period.');
    // Nothing is signalled here: a host that signals the process group, or
    // closes this process's input, starts the mode's own shutdown, and a
    // second signal would kill the SessionEnd hooks it runs. This only bounds
    // how long the process may run on.
    //
    // 日本語
    // ここではシグナルを送らない。ホストがプロセスグループにシグナルを送るか、
    // このプロセスの標準入力を閉じると、動作モード自身の終了処理が始まる。
    // 再びシグナルを送ると実行中の SessionEnd フックが終了してしまう。
    // ここでは、プロセスがその後も稼働できる時間だけを制限する。
    setTimeout(exit, graceMs).unref();
  });
  // The listener would otherwise hold the channel, and so this process, open.
  //
  // 日本語
  // リスナーが残ると、チャンネルが開いたままになり、このプロセスも終了できない。
  process.channel.unref();
}

export async function relaunchAppInChildProcess(
  additionalNodeArgs: string[],
  additionalScriptArgs: string[],
  options?: RelaunchOptions,
) {
  if (process.env['QWEN_CODE_NO_RELAUNCH']) {
    return;
  }

  const script = process.argv[1];
  const scriptArgs = process.argv.slice(2);
  const command = options?.interpreter?.command ?? process.execPath;
  const nodeArgs = [
    ...(options?.interpreter?.runtime === 'bun'
      ? ['--expose-gc']
      : [...getRelaunchExecArgv(), ...additionalNodeArgs]),
    script,
    ...additionalScriptArgs,
    ...scriptArgs,
  ];
  const createChildEnv = (): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...options?.childEnv,
      QWEN_CODE_NO_RELAUNCH: 'true',
      // The CLI entrypoint already checked this runtime before relaunching.
      //
      // 日本語
      // CLI のエントリーポイントが再起動前にこのランタイムを確認済み。
      [CHECKED_NODE_VERSION_ENV]: process.versions.node,
    };
    // Only the supervised spawn below marks its child.
    //
    // 日本語
    // 子プロセスに印を付けるのは、下の監視付きの起動だけ。
    delete env[RELAUNCH_SUPERVISED_ENV];
    if (env['QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE'] === '1') {
      env['ELECTRON_RUN_AS_NODE'] = '1';
    }
    return env;
  };

  // `afterSpawn` runs once `createChildEnv()` has already snapshotted the
  // environment, so it only ever scrubbed the *parent's* copy for the next
  // relaunch iteration or subprocess — never the child's. Process replacement
  // inherits that same snapshot and leaves no parent behind, so there is
  // nothing for the hook to protect on this path.
  //
  // 日本語
  // `afterSpawn` が実行される時点で `createChildEnv()` はすでに環境のスナップショットを取得している。
  // そのため除去の対象は、次の再起動や子プロセスに備えて親が持つコピーだけで、
  // すでに作った子の環境には影響しない。プロセスを置き換える場合は、
  // 同じスナップショットを継承し、親は残らないので、
  // この経路でフックが保護すべきプロセスはない。
  if (
    options?.replaceProcess &&
    !options.interpreter &&
    typeof process.execve === 'function' &&
    !['win32', 'os400'].includes(process.platform)
  ) {
    // With no new Node or script arguments and no environment change since
    // boot, the replacement image would be this process booted a second
    // time: continue in place instead.
    // `childEnv` only carries state (env provenance) that a fresh image must
    // re-read and this process already holds, so only the no-relaunch guard
    // is published.
    //
    // 日本語
    // Node.js やスクリプトに渡す新しい引数がなく、起動時から環境も変わっていない場合、
    // イメージを置き換えても、このプロセスが同じ条件でもう一度起動するだけ。
    // 現在のプロセスのまま処理を続ける。
    // `childEnv` が持つのは、新しいプロセスイメージが読み直す必要のある環境変数の出所で、
    // 現在のプロセスはその状態をすでに保持している。
    // そのため、再起動を防ぐフラグだけを設定する。
    if (
      additionalNodeArgs.length === 0 &&
      additionalScriptArgs.length === 0 &&
      !options?.environmentChangedSinceBoot
    ) {
      process.env['QWEN_CODE_NO_RELAUNCH'] = 'true';
      return;
    }
    try {
      return process.execve(
        process.execPath,
        [process.execPath, ...nodeArgs],
        createChildEnv(),
      );
    } catch (error) {
      // Fall back when the runtime supports execve but the replacement
      // fails; surface the reason so a persistent failure (e.g. E2BIG) is
      // visible instead of silently voiding the optimization.
      //
      // 日本語
      // ランタイムは execve に対応しているが、プロセスの置き換えに失敗した場合は代替経路を使う。
      // E2BIG などで継続的に失敗して最適化が効かない場合にも、
      // 理由が分かるよう失敗を通知する。
      writeStderrLine(
        `Process replacement failed, using a supervised relaunch instead: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  const runner = () => {
    let updateOnExitRequested = false;
    const terminalHandoff =
      options?.interpreter?.runtime === 'bun' && isatty(0);
    const newEnv = {
      ...createChildEnv(),
      [RELAUNCH_SUPERVISED_ENV]: terminalHandoff ? 'terminal' : '1',
    };

    // The parent process should not be reading from stdin while the child is running.
    //
    // 日本語
    // 子プロセスが動いている間、親プロセスは標準入力を読み取らない。
    process.stdin.pause();

    const child = spawn(command, nodeArgs, {
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      env: newEnv,
    });
    // The terminal sends SIGINT to both processes; the interactive child owns
    // its confirmation window. Exiting Node on the first signal would orphan it.
    //
    // 日本語
    // 端末は両方のプロセスに SIGINT を送る。対話中の確認 UI は子プロセスが管理するため、
    // 最初のシグナルで Node.js を終了すると、子プロセスが孤立する。
    const keepSupervisor = () => {};
    if (terminalHandoff) process.on('SIGINT', keepSupervisor);
    const removeSignalHandler = () => {
      if (terminalHandoff) process.removeListener('SIGINT', keepSupervisor);
    };

    child.on('message', (message) => {
      if (
        typeof message === 'object' &&
        message !== null &&
        'type' in message &&
        message.type === UPDATE_ON_EXIT_MESSAGE
      ) {
        updateOnExitRequested = true;
      }
    });

    // Allow the parent to clean up process.env after spawn copies it
    // but before the next relaunch iteration.
    //
    // 日本語
    // spawn が process.env をコピーした後、次の再起動を始める前に、
    // 親プロセスが process.env を掃除できるようにする。
    try {
      options?.afterSpawn?.();
    } catch (err) {
      removeSignalHandler();
      child.kill();
      throw err;
    }

    return new Promise<number>((resolve, reject) => {
      child.on('error', (error) => {
        removeSignalHandler();
        reject(error);
      });
      child.on('close', (code) => {
        removeSignalHandler();
        // Resume stdin before the parent process exits.
        //
        // 日本語
        // 親プロセスが終了する前に標準入力を再開する。
        process.stdin.resume();
        const exitCode = code ?? 1;
        if (
          exitCode === 0 &&
          updateOnExitRequested &&
          options?.onUpdateRelaunch
        ) {
          updateOnExitRequested = false;
          void Promise.resolve(options.onUpdateRelaunch(false)).then(
            (updatedExitCode) => resolve(updatedExitCode),
            reject,
          );
          return;
        }
        resolve(exitCode);
      });
    });
  };

  await relaunchOnExitCode(runner, options);
}
