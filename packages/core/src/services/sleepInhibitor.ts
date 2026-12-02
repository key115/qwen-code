/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM 応答待ちやツール実行など長時間処理の間、OS のスリープを抑止する。
// プラットフォームごとに常駐する子プロセスを起動して抑止する:
//   - macOS: `caffeinate -is`
//   - Linux: `systemd-inhibit ... sleep infinity`
//   - Windows: PowerShell から SetThreadExecutionState を呼ぶスクリプト
// 参照カウント方式で、最初の acquire() で子プロセスを起動し、最後の release() で停止する。
// 主な呼び出し元: packages/core/src/core/llm-chat.ts と packages/core/src/core/coreToolScheduler.ts の
// acquireSleepInhibitor()、packages/cli/src/acp-integration/session/Session.ts、
// packages/cli/src/serve/local-control/service.ts（sleepInhibitor.acquire() を直接使う）。
// 設定 getPreventSystemSleepEnabled() が true のときだけ有効になる（acquireSleepInhibitor 参照）。

import {
  spawn as defaultSpawn,
  type ChildProcess,
  type SpawnOptions,
} from 'node:child_process';
import { platform as defaultPlatform } from 'node:os';
import type { Config } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('SLEEP_INHIBITOR');

// 【補足】acquire() が返すハンドル。処理終了時に release() を 1 回呼ぶ（2 回目以降は無視される）。
export interface SleepInhibitorHandle {
  release(): void;
}

// 【補足】コンストラクタ引数。すべて省略可能で、主にテストからプラットフォーム・環境変数・
// spawn 関数・ロガーを差し替える（依存性注入）ために使う。
// `Pick<T, 'a' | 'b'>` は型 T から指定プロパティだけを取り出す TypeScript のユーティリティ型。
export interface SleepInhibitorConfig {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawn?: (
    command: string,
    args: string[],
    options?: SpawnOptions,
  ) => ChildProcess;
  logger?: Pick<ReturnType<typeof createDebugLogger>, 'debug' | 'warn'>;
}

const NOOP_HANDLE: SleepInhibitorHandle = {
  release() {},
};

const MAX_INHIBITOR_REASON_LENGTH = 120;
const LINUX_DISPLAY_ENV_VARS = ['DISPLAY', 'WAYLAND_DISPLAY', 'MIR_SOCKET'];
const SSH_ENV_VARS = ['SSH_CONNECTION', 'SSH_TTY', 'SSH_CLIENT'];

// 【補足】SSH 経由で接続していて、かつ画面（X11/Wayland/Mir）が無い環境かを判定する。
// その場合はリモートサーバー上で動いているとみなし、Linux ではスリープ抑止を行わない
// （getCommand() が undefined を返す）。
function isHeadlessSshSession(env: NodeJS.ProcessEnv): boolean {
  const hasSshSession = SSH_ENV_VARS.some((key) => Boolean(env[key]));
  const hasDisplay = LINUX_DISPLAY_ENV_VARS.some((key) => Boolean(env[key]));
  return hasSshSession && !hasDisplay;
}

/**
 * Sanitize the inhibitor reason before it is passed to `systemd-inhibit
 * --why=`. The string is visible in process listings (`ps`,
 * `systemd-inhibit --list`) on shared systems, so strip control characters
 * and cap the length to avoid leaking large/multiline context.
 *
 * 日本語
 * `systemd-inhibit --why=` に渡す前に抑止理由の文字列を無害化する。この文字列は共有システム上で
 * プロセス一覧（`ps`、`systemd-inhibit --list`）から誰でも見えるため、制御文字を除去し、
 * 長さを上限で切り詰めて、大きな／複数行のコンテキストが漏れないようにする。
 */
function sanitizeInhibitorReason(reason: string): string {
  // Strip C0 control characters and DEL.
  // C0 制御文字（0x00〜0x1F）と DEL（0x7F）を取り除く（スペースに置換する）。
  // eslint-disable-next-line no-control-regex
  const controlChars = /[\x00-\x1f\x7f]/g;
  return reason
    .replace(controlChars, ' ')
    .slice(0, MAX_INHIBITOR_REASON_LENGTH)
    .trim();
}

// 【補足】スリープ抑止の本体クラス。状態フィールドの意味:
//   - activeCount: 現在 acquire 中のハンドル数（参照カウント）。0→1 で起動、1→0 で停止。
//   - child: 起動中の抑止用子プロセス（未起動なら undefined）。
//   - spawnFailedForCurrentRun: 今回の「実行期間」（activeCount>0 の間）で起動に失敗したか。
//     失敗後に acquire のたびに再試行・再ログしないためのラッチ。
//   - exitedWhileActiveLogged: 抑止中に子プロセスが終了したことをログ済みか（ログの重複防止）。
//   - noAskPasswordSupported: systemd-inhibit が --no-ask-password に対応しているかのキャッシュ
//     （undefined は未調査）。probing は調査中フラグ。
export class SleepInhibitor {
  private activeCount = 0;
  private child: ChildProcess | undefined;
  private spawnFailedForCurrentRun = false;
  private exitedWhileActiveLogged = false;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly spawn: NonNullable<SleepInhibitorConfig['spawn']>;
  private readonly logger: NonNullable<SleepInhibitorConfig['logger']>;
  private noAskPasswordSupported: boolean | undefined;
  private probing = false;

  constructor(config: SleepInhibitorConfig = {}) {
    this.platform = config.platform ?? defaultPlatform();
    this.env = config.env ?? process.env;
    this.spawn =
      config.spawn ??
      ((command, args, options) => defaultSpawn(command, args, options ?? {}));
    this.logger = config.logger ?? debugLogger;
  }

  // 【補足】抑止を 1 件取得する。最初の取得（activeCount が 1 になったとき）で子プロセスを起動する。
  // 2 件目以降でも、子プロセスが居ない（途中で終了した）かつ失敗ラッチ・調査中でなければ再起動を試みる。
  // 戻り値のハンドルはクロージャ内の released フラグで二重解放を防ぐ。
  acquire(reason = 'Qwen Code is processing a request'): SleepInhibitorHandle {
    this.activeCount += 1;

    if (this.activeCount === 1) {
      this.spawnFailedForCurrentRun = false;
      this.start(reason);
    } else if (!this.child && !this.spawnFailedForCurrentRun && !this.probing) {
      this.start(reason);
    }

    let released = false;
    return {
      release: () => {
        if (released) {
          return;
        }
        released = true;
        this.release();
      },
    };
  }

  getActiveCount(): number {
    return this.activeCount;
  }

  isRunning(): boolean {
    return this.child !== undefined;
  }

  private release(): void {
    if (this.activeCount === 0) {
      return;
    }

    this.activeCount -= 1;
    if (this.activeCount === 0) {
      this.stop();
      this.spawnFailedForCurrentRun = false;
      this.exitedWhileActiveLogged = false;
    }
  }

  // 【補足】起動の入口。Linux（ヘッドレス SSH 以外）で --no-ask-password 対応が未調査なら、
  // まず systemd-inhibit --help で非同期に調査し、完了時点でまだ取得中（activeCount>0）なら起動する。
  // 調査完了前に全件 release された場合は起動しない。
  private start(reason: string): void {
    if (this.child || this.spawnFailedForCurrentRun || this.probing) {
      return;
    }

    if (this.platform === 'linux' && !isHeadlessSshSession(this.env)) {
      if (this.noAskPasswordSupported === undefined) {
        this.probing = true;
        this.probeNoAskPassword(() => {
          this.probing = false;
          if (this.activeCount > 0) {
            this.doStart(reason);
          }
        });
        return;
      }
    }
    this.doStart(reason);
  }

  /**
   * Spawn `systemd-inhibit --help` and inspect the output to determine whether
   * `--no-ask-password` is supported. The result is cached so the probe only
   * runs once per process lifetime.
   *
   * 日本語
   * `systemd-inhibit --help` を起動して出力を調べ、`--no-ask-password` に対応しているかを判定する。
   * 結果はキャッシュされるため、調査はプロセスの生存期間中 1 回だけ実行される。
   * 【補足】--no-ask-password が無いと、権限不足時に polkit のパスワード入力ダイアログが出る可能性がある。
   * settle() は 'error' と 'close' の両方から呼ばれうるため、settled フラグで 1 回だけ callback する。
   */
  private probeNoAskPassword(callback: () => void): void {
    try {
      const probe = this.spawn('systemd-inhibit', ['--help'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      let settled = false;
      const settle = (supported: boolean): void => {
        if (settled) return;
        settled = true;
        this.noAskPasswordSupported = supported;
        callback();
      };
      probe.stdout?.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      probe.stderr?.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      probe.on('error', () => settle(false));
      probe.on('close', () => settle(output.includes('--no-ask-password')));
    } catch {
      this.noAskPasswordSupported = false;
      callback();
    }
  }

  private doStart(reason: string): void {
    const command = this.getCommand(reason);
    if (!command) {
      this.logger.debug(this.getUnavailableMessage());
      // Latch so we don't re-check and re-log the unsupported platform on
      // every subsequent acquire() within the same run.
      // 同じ実行期間内の後続の acquire() のたびに、未対応プラットフォームの再判定と
      // 再ログが起きないようにラッチ（フラグを立てたままに）する。
      this.spawnFailedForCurrentRun = true;
      return;
    }

    try {
      const child = this.spawn(command.command, command.args, {
        stdio: 'ignore',
        detached: false,
        windowsHide: true,
        env: this.getSpawnEnv(),
      });
      this.child = child;

      child.once('error', (error) => {
        // Guard the whole handler: a stale child (already replaced by a
        // newer spawn) must not flip spawnFailedForCurrentRun and poison the
        // current run's respawn logic.
        // ハンドラ全体をガードする: すでに新しい spawn に置き換えられた古い子プロセスが
        // spawnFailedForCurrentRun を立てて、現在の実行期間の再起動ロジックを壊してはならない。
        // 【補足】spawn の失敗（ENOENT など）は同期例外ではなく非同期の 'error' イベントで通知される。
        if (this.child !== child) {
          return;
        }
        this.logger.debug(`Failed to start sleep inhibitor: ${error.message}`);
        this.spawnFailedForCurrentRun = true;
        this.child = undefined;
      });

      // 【補足】子プロセスが（kill 以外の理由も含め）終了したら参照を外す。抑止中の予期せぬ終了は
      // 1 回だけデバッグログに残す。次の acquire() で child が無ければ再起動が試みられる。
      child.once('exit', (code, signal) => {
        if (this.child === child) {
          this.child = undefined;
        }
        if (
          this.activeCount > 0 &&
          !this.spawnFailedForCurrentRun &&
          !this.exitedWhileActiveLogged
        ) {
          this.exitedWhileActiveLogged = true;
          this.logger.debug(
            `Sleep inhibitor exited while active: code=${String(code)} signal=${String(signal)}`,
          );
        }
      });
    } catch (error) {
      this.spawnFailedForCurrentRun = true;
      this.logger.debug(
        `Failed to spawn sleep inhibitor: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Kill any active inhibitor subprocess and reset state. Safe to call
   * multiple times; used by the process-exit handler to avoid orphaning the
   * subprocess.
   *
   * 日本語
   * 起動中の抑止用サブプロセスを kill し、状態をリセットする。複数回呼んでも安全。
   * プロセス終了ハンドラ（ファイル末尾の process.on('exit')）から呼ばれ、
   * サブプロセスが孤児として残るのを防ぐ。
   */
  dispose(): void {
    this.activeCount = 0;
    this.spawnFailedForCurrentRun = false;
    this.exitedWhileActiveLogged = false;
    this.stop();
  }

  /**
   * Build a minimal environment for the inhibitor subprocess instead of
   * passing an empty env. An empty env strips PATH (so the command cannot be
   * resolved) and DBUS_SESSION_BUS_ADDRESS/XDG_RUNTIME_DIR (which
   * systemd-inhibit needs to reach the user's systemd over D-Bus on Linux).
   * On Windows, PowerShell needs SYSTEMROOT/WINDIR.
   *
   * 日本語
   * 抑止用サブプロセスに、空の env ではなく必要最小限の環境変数だけを渡す。空の env だと PATH が
   * 消えてコマンドを解決できず、Linux で systemd-inhibit が D-Bus 経由でユーザーの systemd に
   * 接続するのに必要な DBUS_SESSION_BUS_ADDRESS / XDG_RUNTIME_DIR も失われる。
   * Windows では PowerShell に SYSTEMROOT / WINDIR が必要。
   * 【補足】【推測】許可リスト方式にしているのは、API キー等の秘密情報を含む環境変数を子プロセスへ渡さないため。
   */
  private getSpawnEnv(): NodeJS.ProcessEnv {
    const allowList = [
      'PATH',
      'DBUS_SESSION_BUS_ADDRESS',
      'XDG_RUNTIME_DIR',
      'SYSTEMROOT',
      'WINDIR',
      'TEMP',
      'TMP',
    ];
    const env: NodeJS.ProcessEnv = {};
    for (const key of allowList) {
      const value = this.env[key];
      if (value !== undefined) {
        env[key] = value;
      }
    }
    return env;
  }

  private stop(): void {
    const child = this.child;
    this.child = undefined;
    // `child.pid` is undefined when the spawn failed (e.g. `systemd-inhibit`
    // is absent, as in the container sandbox, which rejects with ENOENT on the
    // next tick). Calling `kill()` on such a pidless child does not kill the
    // intended process — it signals the caller's own process group, which
    // inside a container delivers SIGTERM to this process and aborts the run.
    // Only kill a child that actually started.
    //
    // 日本語
    // spawn が失敗した場合（例: コンテナサンドボックスのように `systemd-inhibit` が無く、
    // 次のティックで ENOENT により失敗する）は `child.pid` が undefined になる。pid の無い子に
    // `kill()` を呼んでも目的のプロセスは止まらず、呼び出し側自身のプロセスグループにシグナルが
    // 送られてしまい、コンテナ内ではこのプロセス自身に SIGTERM が届いて実行が中断される。
    // 実際に起動した子プロセスだけを kill する。
    if (!child || child.killed || child.pid == null) {
      return;
    }

    try {
      child.kill();
    } catch (error) {
      this.logger.warn(
        `Failed to stop sleep inhibitor: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // 【補足】プラットフォーム別に起動するコマンドと引数を返す。対応外（またはヘッドレス SSH）なら undefined。
  // Linux の `--mode=block ... sleep infinity` は「sleep infinity が生きている間ずっとスリープを
  // ブロックする」という意味で、stop() で kill すると抑止が解除される。
  private getCommand(
    reason: string,
  ): { command: string; args: string[] } | undefined {
    switch (this.platform) {
      case 'darwin':
        // -i prevents idle sleep; -s prevents system sleep but, per the
        // caffeinate(8) man page, only while on AC power. On battery -s is
        // ignored and lid-close sleep still occurs — macOS does not expose a
        // way to block that, so this does not fully match the Linux
        // systemd-inhibit semantics on battery.
        //
        // 日本語
        // -i はアイドルスリープを防ぎ、-s はシステムスリープを防ぐが、caffeinate(8) の man ページに
        // よれば AC 電源接続時のみ有効。バッテリー駆動時は -s が無視され、蓋を閉じるとスリープする
        // （macOS にはそれを防ぐ手段が無い）ため、バッテリー時は Linux の systemd-inhibit と
        // 完全には同じ挙動にならない。
        return { command: 'caffeinate', args: ['-is'] };
      case 'linux': {
        if (isHeadlessSshSession(this.env)) {
          return undefined;
        }
        const args: string[] = [];
        if (this.noAskPasswordSupported) {
          args.push('--no-ask-password');
        }
        args.push(
          '--what=sleep',
          '--who=Qwen Code',
          `--why=${sanitizeInhibitorReason(reason)}`,
          '--mode=block',
          'sleep',
          'infinity',
        );
        return { command: 'systemd-inhibit', args };
      }
      case 'win32':
        return {
          command: 'powershell.exe',
          args: [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            WINDOWS_INHIBIT_SCRIPT,
          ],
        };
      default:
        return undefined;
    }
  }

  private getUnavailableMessage(): string {
    if (this.platform === 'linux' && isHeadlessSshSession(this.env)) {
      return 'Sleep inhibition skipped for headless SSH session.';
    }
    return `Sleep inhibition is unsupported on platform ${this.platform}.`;
  }
}

// 【補足】Windows 用の PowerShell スクリプト。kernel32.dll の SetThreadExecutionState を
// ES_CONTINUOUS | ES_SYSTEM_REQUIRED（0x80000001）で呼んでスリープを防ぎ、無限ループで常駐する。
// プロセスが終了すると抑止は OS 側で解除される（finally では ES_CONTINUOUS（0x80000000）のみを
// 設定し直して抑止を解除する）。
// const はホイスティングされないが、getCommand() は実行時に参照するのでクラスより後の定義で問題ない。
const WINDOWS_INHIBIT_SCRIPT = `
Add-Type -Namespace QwenCode -Name SleepUtil -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);';
[QwenCode.SleepUtil]::SetThreadExecutionState(0x80000001) | Out-Null;
try {
  while ($true) { Start-Sleep -Seconds 3600 }
} finally {
  [QwenCode.SleepUtil]::SetThreadExecutionState(0x80000000) | Out-Null;
}
`.trim();

// 【補足】プロセス全体で共有するシングルトン。参照カウントはこのインスタンス 1 つで管理される。
export const sleepInhibitor = new SleepInhibitor();

// Kill the inhibitor subprocess if the parent process exits; otherwise an
// orphaned `caffeinate`/`systemd-inhibit`/PowerShell process would keep
// blocking system sleep indefinitely. Mirrors the exit handling in
// shellExecutionService.
//
// 日本語
// 親プロセスが終了したら抑止用サブプロセスを kill する。そうしないと孤児になった
// `caffeinate` / `systemd-inhibit` / PowerShell プロセスがいつまでもシステムスリープを妨げてしまう。
// shellExecutionService の終了時処理と同じ方針。
// 【補足】モジュール読み込み時（import された時点）に一度だけ登録される副作用。
process.on('exit', () => {
  sleepInhibitor.dispose();
});

// 【補足】通常の利用口。設定でスリープ抑止が有効（getPreventSystemSleepEnabled() === true）なら
// シングルトンから取得し、無効なら何もしないダミーハンドル（NOOP_HANDLE）を返す。
// 呼び出し側は有効/無効を気にせず常に try/finally で release() すればよい。
// `?.()` はメソッドが未定義なら呼ばずに undefined を返すオプショナル呼び出し。
export function acquireSleepInhibitor(
  config: Pick<Config, 'getPreventSystemSleepEnabled'>,
  reason?: string,
): SleepInhibitorHandle {
  if (config.getPreventSystemSleepEnabled?.() !== true) {
    return NOOP_HANDLE;
  }
  return sleepInhibitor.acquire(reason);
}
