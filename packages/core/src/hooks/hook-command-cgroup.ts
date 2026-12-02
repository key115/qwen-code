/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { getJsInterpreterCommand } from '../utils/runtime-info.js';

// 【補足】このファイルの役割: マネージド（サーバー管理下の）実行環境で、コマンドフック（シェルコマンドとして実行するフック）や
// 拡張機能プロセスを Linux の cgroup v2（コントロールグループ: プロセスをまとめて管理・強制終了できるカーネル機能）の
// 「ユニット（子ディレクトリ）」に閉じ込めて起動・監視・終了するための仕組み。
// cgroup を使う理由: setsid やダブルフォークでプロセスグループから逃げた子孫プロセスも、cgroup のメンバーからは逃げられないため、
// `cgroup.kill` に 1 を書けばツリー全体を確実に止められる（残留プロセスの防止）。
// 主な呼び出し元: packages/core/src/hooks/hookRunner.ts（HookCommandCgroup.create でユニット作成）、
// packages/cli/src/serve/managed-extension-process.ts（create / attach）、
// packages/cli/src/serve/managed-hook-runtime.ts と managed-runtime-tool-executor.ts（HookCommandIsolationUnavailableError の判別）。
// Linux 以外や委譲された cgroup v2 ディレクトリが無い環境では HookCommandIsolationUnavailableError を投げ、推測で続行しない。

/**
 * The recorded-refusal cause discriminator. The recorded refusal is the
 * only place this lands: the design keeps the transport surface free of
 * new public error codes.
 *
 * 日本語
 * 記録される拒否理由の判別値。この値が現れるのは記録された拒否の中だけ:
 * 設計上、通信路（transport）の表面に新しい公開エラーコードを増やさないようにしている。
 * 【補足】各値の意味: platform=Linux 以外 / root_missing=ルート未設定（managed-child-run-supervisor.ts 等が使用） /
 * root_shape=ルートが絶対パスの cgroup v2 の domain でない（本ファイルの resolveRoot では未指定もこれになる） /
 * root_unreadable=ルートが読めない / unit_name_invalid=ユニット名が不正 / unit_name_taken=同名ユニットが既に存在 /
 * unit_not_empty=作成直後のユニットにメンバーがいる / membership_unproven=起動したプロセスの参加を確認できない。
 */
export type HookCommandIsolationUnavailableReason =
  | 'platform'
  | 'root_missing'
  | 'root_shape'
  | 'root_unreadable'
  | 'unit_name_invalid'
  | 'unit_name_taken'
  | 'unit_not_empty'
  | 'membership_unproven';

// 【補足】プロセス隔離（cgroup）が利用できないことを表すエラー。`constructor(readonly reason?: ...)` は
// パラメータプロパティで、reason が読み取り専用フィールドとして公開される。メッセージは理由によらず固定。
export class HookCommandIsolationUnavailableError extends Error {
  constructor(readonly reason?: HookCommandIsolationUnavailableReason) {
    super(
      'Managed command hooks require a delegated Linux cgroup v2 directory.',
    );
    this.name = 'HookCommandIsolationUnavailableError';
  }
}

// 【補足】LAUNCHER は `node --eval` で実行される CommonJS の JavaScript ソース文字列（中のコメントも文字列の一部なので変更不可）。
// String.raw はエスケープシーケンス（\n 等）を解釈せずにそのまま文字列化するタグ関数。
// ランチャーの動作の流れ:
//   1. 自分自身の PID を `<ユニット>/cgroup.procs` に書き込んでユニットに参加する（失敗したら fd 3 に unavailable を書いて終了）。
//   2. 参加できたことを fd 3（親が用意したパイプ）に `joined` と書いて親に証明する。
//   3. REAP_ON_PARENT_EXIT が有効なら、親（ワーカー）の死亡を 100ms ごとに ppid の変化で検知し、cgroup.kill でユニットを全滅させる。
//   4. ユニット参加後に初めて本来のコマンドを spawn する（参加前にはデプロイ側のコマンドや環境変数を一切評価しない）。
//   5. コマンド終了後、REAP 有効時は自分を兄弟ユニット `-reaper-<pid>` に移し、元ユニットが空になるまで待ってから、
//      子と同じ終了コード/シグナルで終了する（監督側が子の終わり方を正しく知るため）。
//      ただし KEPT に列挙したシグナル（コアダンプ系や SIGUSR1/SIGPIPE）で子が終わった場合は再送せず、終了コード 1 で終わる。
const LAUNCHER = String.raw`
const { mkdirSync, readFileSync, writeFileSync, writeSync } = require('node:fs');
const { spawn } = require('node:child_process');
const [group, executable, args] = process.argv.slice(1);
// Cancellation SIGTERMs the unit before escalating to cgroup.kill. An
// opted-in launcher must survive that sweep: if the worker dies before the
// escalation, this process is the only reaper left. exitLikeChild removes
// this handler before re-raising a SIGTERM that ended the command.
if (process.env.QWEN_HOOK_COMMAND_REAP_ON_PARENT_EXIT === '1') {
  process.on('SIGTERM', () => {});
}
try {
  writeFileSync(group + '/cgroup.procs', String(process.pid));
} catch {
  writeSync(3, 'unavailable\n');
  process.exit(1);
}
// The joined proof rides fd 3 when the parent pipes it; without that pipe
// the pid listing in cgroup.procs must carry the proof alone.
try {
  writeSync(3, 'joined\n');
} catch {}
// A Hook command belongs to the worker that launched it. If that worker
// dies without running its handlers, this launcher is reparented and the
// unit would otherwise stay populated forever. Hook commands opt in; a
// background Shell does not, because H3 keeps it across worker restarts.
if (process.env.QWEN_HOOK_COMMAND_REAP_ON_PARENT_EXIT === '1') {
  const parentPid = process.ppid;
  if (parentPid === 1) {
    // The worker died before this launcher started; there is no parent
    // transition left to observe.
    try {
      writeFileSync(group + '/cgroup.kill', '1');
    } catch {
      // The unit is gone or the kernel refused the write.
    }
    process.exit(0);
  }
  setInterval(() => {
    if (process.ppid === parentPid) return;
    try {
      writeFileSync(group + '/cgroup.kill', '1');
    } catch {
      // The unit is gone or the kernel refused the write.
    }
    process.exit(0);
  }, 100).unref();
}
// No deployment command or environment is evaluated before membership.
const child = spawn(executable, JSON.parse(args), {
  env: JSON.parse(process.env.QWEN_HOOK_COMMAND_ENV),
  stdio: ['inherit', 'inherit', 'inherit'],
});
child.on('error', () => process.exit(1));
// A command a signal ended must end this launcher by the same signal: the
// launcher's exit is its supervisor's only evidence, and the nonzero status a
// plain exit substitutes is one the command never returned. A core-dumping
// signal would dump this launcher too, and Node.js owns SIGUSR1 and ignores
// SIGPIPE, so those keep the nonzero fallback. Delivery to self is
// synchronous on POSIX; the timer only covers a signal that somehow left the
// process running. Only names Node.js reports on Linux are listed: it calls
// signal 6 SIGABRT, never SIGIOT, and Linux has no SIGEMT.
const KEPT = ['SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGILL', 'SIGQUIT', 'SIGSEGV',
  'SIGSYS', 'SIGTRAP', 'SIGXCPU', 'SIGXFSZ', 'SIGUSR1', 'SIGPIPE'];
let exitCode = 0;
let exitSignal = null;
function exitLikeChild() {
  if (exitSignal !== null && !KEPT.includes(exitSignal)) {
    // The SIGTERM handler above must not swallow the command's own signal.
    if (exitSignal === 'SIGTERM') process.removeAllListeners('SIGTERM');
    process.kill(process.pid, exitSignal);
    setTimeout(() => process.exit(1), 1000);
    return;
  }
  process.exit(exitCode ?? 1);
}
child.on('exit', (code, signal) => {
  exitCode = code;
  exitSignal = signal;
  if (process.env.QWEN_HOOK_COMMAND_REAP_ON_PARENT_EXIT === '1') {
    // A foreground exit is not the end of the Hook tree. Move this launcher
    // out of the unit so its population is only the remaining members, then
    // keep the reaper alive until the unit is empty. A worker that dies in
    // that drain window still reaches cgroup.kill through the interval.
    let moved = false;
    try {
      // A temporary sibling unit keeps this launcher out of the original
      // unit without moving into the root, which may forbid internal
      // processes while it has children.
      const reaperUnit = group + '-reaper-' + process.pid;
      mkdirSync(reaperUnit, { mode: 0o700 });
      writeFileSync(reaperUnit + '/cgroup.procs', String(process.pid));
      moved = true;
    } catch {
      // The delegated root may refuse the unit; fall back to the old exit.
    }
    if (moved) {
      const drained = () => {
        try {
          return /^populated 0$/m.test(
            readFileSync(group + '/cgroup.events', 'utf8'),
          );
        } catch {
          // A removed unit has no members left.
          return true;
        }
      };
      // The foreground may have been the last member: do not tax every
      // successful command with the poll interval's first tick.
      if (drained()) {
        exitLikeChild();
        return;
      }
      const wait = setInterval(() => {
        if (!drained()) return;
        clearInterval(wait);
        exitLikeChild();
      }, 100);
      // The wait itself keeps this launcher alive; do not unref it.
      return;
    }
  }
  exitLikeChild();
});
`;

// 【補足】1 つの cgroup ユニット（委譲ルート配下の子ディレクトリ）を表すクラス。
// コンストラクタは private で、生成は create()（新規作成）か attach()（既存ユニットに接続）経由に限定している
// （Java のファクトリメソッドパターンと同じ）。
export class HookCommandCgroup {
  private constructor(readonly directory: string) {}

  // 【補足】委譲された cgroup ルートを検証して実体パスを返す。条件: Linux であること、絶対パスであること、
  // ファイルシステム種別が cgroup2（マジックナンバー 0x63677270 = "cgrp"）であること、cgroup.type が domain であること。
  private static resolveRoot(root: string | undefined): string {
    if (process.platform !== 'linux')
      throw new HookCommandIsolationUnavailableError('platform');
    if (!root || !isAbsolute(root))
      throw new HookCommandIsolationUnavailableError('root_shape');
    try {
      const resolved = realpathSync(root);
      if (statfsSync(resolved).type !== 0x63677270)
        throw new HookCommandIsolationUnavailableError('root_shape');
      if (
        readFileSync(join(resolved, 'cgroup.type'), 'utf8').trim() !== 'domain'
      )
        throw new HookCommandIsolationUnavailableError('root_shape');
      return resolved;
    } catch (cause) {
      if (cause instanceof HookCommandIsolationUnavailableError) throw cause;
      throw new HookCommandIsolationUnavailableError('root_unreadable');
    }
  }

  // 【補足】新しいユニットを作成する。名前省略時は `qwen-hook-<UUID>`。手順:
  //   1. ユニット名を検証（`/` や NUL を含めばルート外を指しうるので拒否）。
  //   2. ルートを検証し、ユニットディレクトリを 0o700 で mkdir（既存なら unit_name_taken）。
  //   3. 作成直後にメンバーがいないことを確認し、cgroup.procs / cgroup.kill が書き込み可能かを open で確かめる。
  // 途中で失敗したら、自分が作ったユニットだけを削除してからエラーを投げる。
  static create(
    root: string | undefined,
    unitName?: string,
  ): HookCommandCgroup {
    let directory: string | undefined;
    let created = false;
    try {
      // A caller-supplied name must stay one unit: the same containment
      // rule attach() applies before it joins the name into the root.
      //
      // 日本語
      // 呼び出し側が指定した名前は、1 つのユニットを指すものでなければならない:
      // attach() が名前をルートに結合する前に適用するのと同じ封じ込めルール。
      if (
        unitName !== undefined &&
        (unitName.includes('/') || unitName.includes('\0'))
      ) {
        throw new HookCommandIsolationUnavailableError('unit_name_invalid');
      }
      const resolved = HookCommandCgroup.resolveRoot(root);
      directory = join(resolved, unitName ?? `qwen-hook-${randomUUID()}`);
      try {
        mkdirSync(directory, { mode: 0o700 });
        created = true;
      } catch (cause) {
        throw new HookCommandIsolationUnavailableError(
          (cause as NodeJS.ErrnoException)?.code === 'EEXIST'
            ? 'unit_name_taken'
            : 'unit_name_invalid',
        );
      }
      const unit = new HookCommandCgroup(directory);
      if (!unit.empty())
        throw new HookCommandIsolationUnavailableError('unit_not_empty');
      for (const file of ['cgroup.procs', 'cgroup.kill']) {
        const fd = openSync(join(directory, file), 'w');
        closeSync(fd);
      }
      return unit;
    } catch (cause) {
      // Only a unit this call created may be removed: a named unit that
      // already exists belongs to whoever made it, never to us.
      //
      // 日本語
      // 削除してよいのは、この呼び出しが作成したユニットだけ: すでに存在していた名前付きユニットは
      // 作成した誰かのものであり、決して自分のものではない。
      if (created && directory) {
        try {
          rmdirSync(directory);
        } catch {
          // A nonempty unit must remain available to the deployment owner.
          // 空でないユニットは、デプロイの所有者が使えるよう残しておかなければならない。
        }
      }
      if (cause instanceof HookCommandIsolationUnavailableError) throw cause;
      throw new HookCommandIsolationUnavailableError('root_unreadable');
    }
  }

  /**
   * Opens a unit somebody else created, for a worker that (re)attaches a
   * supervised process after a replacement. A missing unit answers
   * `undefined`; an unusable root answers the isolation error, never a guess.
   *
   * 日本語
   * 他者が作成したユニットを開く。ワーカーが置き換え（再起動）後に、監督下のプロセスへ（再）接続するためのもの。
   * ユニットが存在しなければ `undefined` を返し、ルートが使えなければ推測せずに隔離エラーを投げる。
   * 【補足】realpath 後のパスがルート配下にあること（シンボリックリンクでの脱出防止）と、cgroup2 であることを確認する。
   * 末尾の Reflect.construct は、private コンストラクタを static メソッド内から呼ぶための書き方
   * 【推測】（new でも呼べるはずだが、何らかの理由で Reflect を使っている）。
   */
  static attach(
    root: string | undefined,
    unitName: string,
  ): HookCommandCgroup | undefined {
    const resolved = HookCommandCgroup.resolveRoot(root);
    if (unitName.includes('/') || unitName.includes('\0')) return undefined;
    let directory: string;
    try {
      directory = realpathSync(join(resolved, unitName));
      if (!directory.startsWith(resolved + '/')) return undefined;
      if (statfsSync(directory).type !== 0x63677270) return undefined;
      readFileSync(join(directory, 'cgroup.events'), 'utf8');
    } catch {
      return undefined;
    }
    return Reflect.construct(HookCommandCgroup, [directory]);
  }

  // 【補足】実際にはプロセスを起動せず、「LAUNCHER 経由で executable を起動するための spawn 引数」を組み立てて返す。
  // 戻り値の executable は Node.js 自身、args は `--eval LAUNCHER <ユニット> <実行ファイル> <JSON 化した引数>`。
  // ランチャー自身の環境変数は最小限（PATH / LANG）に絞り、本来の環境変数は QWEN_HOOK_COMMAND_ENV に JSON で渡す。
  // こうすることで、cgroup 参加前のランチャーにはユーザー指定の環境変数（NODE_OPTIONS 等）が影響しない。
  launch(
    executable: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    options?: { reapOnParentExit?: boolean },
  ) {
    return {
      executable: getJsInterpreterCommand(import.meta.url).command,
      args: [
        '--input-type=commonjs',
        '--eval',
        LAUNCHER,
        this.directory,
        executable,
        JSON.stringify(args),
      ],
      env: {
        PATH: '/usr/bin:/bin',
        LANG: 'C.UTF-8',
        QWEN_HOOK_COMMAND_ENV: JSON.stringify(env),
        ...(options?.reapOnParentExit
          ? { QWEN_HOOK_COMMAND_REAP_ON_PARENT_EXIT: '1' }
          : {}),
      },
    };
  }

  // 【補足】ユニットにメンバー（プロセス）がいないか。cgroup.events の `populated 0` 行で判定する。読めなければ false（安全側）。
  empty(): boolean {
    try {
      return /^populated 0$/m.test(
        readFileSync(join(this.directory, 'cgroup.events'), 'utf8'),
      );
    } catch {
      return false;
    }
  }

  // 【補足】指定 PID がこのユニット（または対応する reaper 兄弟ユニット）のメンバーかどうか（参加の証明に使う）。
  covers(pid: number): boolean {
    // A launcher that outlived its foreground waits in the reaper sibling
    // unit, so the original listing alone would misread it as unjoined.
    //
    // 日本語
    // 前景のコマンドより長生きしたランチャーは reaper 兄弟ユニットで待機しているので、
    // 元のユニットの一覧だけを見ると、参加していないと誤認してしまう。
    for (const file of [
      join(this.directory, 'cgroup.procs'),
      join(`${this.directory}-reaper-${pid}`, 'cgroup.procs'),
    ]) {
      try {
        if (
          readFileSync(file, 'utf8')
            .split('\n')
            .some((line) => Number(line) === pid)
        ) {
          return true;
        }
      } catch {
        // A missing unit holds no members.
        // 存在しないユニットにはメンバーはいない。
      }
    }
    return false;
  }

  // 【補足】ユニットが空になるまで 50ms 間隔でポーリングして待つ。空になれば true、
  // タイムアウトまたは stopped() が true を返したら false。
  async waitForEmpty(
    timeoutMs: number,
    stopped?: () => boolean,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!this.empty()) {
      if (stopped?.()) return false;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return true;
  }

  // 【補足】cgroup.kill に 1 を書き、ユニット内の全プロセスを SIGKILL で即時終了させる（カーネル機能）。
  kill(): void {
    writeFileSync(join(this.directory, 'cgroup.kill'), '1');
  }

  // 【補足】穏当な終了: 各メンバーに SIGTERM を送り、graceMs 以内に空にならなければ kill() で強制終了する。
  async terminate(graceMs: number): Promise<void> {
    // Membership survives setsid and double-fork. cgroup.kill closes the fork
    // race left by the graceful per-process signal pass.
    //
    // 日本語
    // cgroup のメンバーシップは setsid やダブルフォークでも外れない。プロセスごとに穏当にシグナルを送る段階では、
    // その間に新たに fork されたプロセスを取りこぼす競合が残るが、最後の cgroup.kill がそれを塞ぐ。
    for (const line of readFileSync(
      join(this.directory, 'cgroup.procs'),
      'utf8',
    ).split('\n')) {
      const pid = Number(line);
      if (!Number.isSafeInteger(pid) || pid <= 1) continue;
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // The member may already have exited.
        // メンバーはすでに終了しているかもしれない。
      }
    }
    if (!(await this.waitForEmpty(graceMs))) this.kill();
  }

  // 【補足】ユニットが空ならディレクトリを削除する（cgroup ディレクトリはメンバーがいると rmdir できない）。
  remove(): void {
    if (this.empty()) rmdirSync(this.directory);
  }

  // 【補足】ランチャーが待機に使った reaper 兄弟ユニット（`<ユニット>-reaper-<pid>`）が空なら削除する。
  removeReaper(pid: number): void {
    const reaper = `${this.directory}-reaper-${pid}`;
    try {
      if (
        /^populated 0$/m.test(
          readFileSync(join(reaper, 'cgroup.events'), 'utf8'),
        )
      ) {
        rmdirSync(reaper);
      }
    } catch {
      // Missing or still populated: the worker-start sweep owns it.
      // 存在しない、またはまだメンバーがいる場合: ワーカー起動時の一掃処理がその後始末を担う。
    }
  }
}
