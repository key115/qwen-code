// 【補足】このファイルの役割: シナリオで指定されたコマンドを子プロセスとして起動し、
// その端末出力（ANSI を含む生のバイト列）・終了コード・タイムアウトの有無・TTY 証跡（evidence）を
// 1 つの結果オブジェクトにまとめて返す「キャプチャ層」。
// 呼び出し元: scripts/tui-parity/runner.mjs（ベース/修正版の両サイドを capture() で記録）、
// scripts/tui-parity/self-test.mjs。出力は lib/normalize.mjs と lib/ansi-metrics.mjs で解析される。
// TTY モードは 4 種類: native（node-pty で本物の PTY）、script（script(1) で PTY）、
// fixture（パイプ、TTY 不要な固定出力用）、wrapped（呼び出し側の PTY ラッパー + ハンドシェイク検証）。

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import process from 'node:process';

const KILL_GRACE_MS = 1000;
const TREE_VERIFY_ATTEMPTS = 8;
const TREE_VERIFY_INTERVAL_MS = 250;
// 【補足】タイムアウト時の終了処理の定数: SIGTERM から SIGKILL までの猶予（1 秒）、
// プロセスグループ消滅の確認回数（8 回）と間隔（250ms）。

// POSIX single-quote escaping for the util-linux `script -c` command
// string, which is re-parsed by a shell.
// util-linux の `script -c` に渡すコマンド文字列はシェルで再解釈されるため、
// POSIX のシングルクォートでエスケープする。
// 【補足】例: it's → 'it'\''s'（クォートを一度閉じ、\' を挟んで再度開く定石）。
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// The native PTY backend comes from @lydell/node-pty, a declared repository
// dependency. TUI_PARITY_NO_PTY=1 forces unavailability to exercise the
// refusal path in tests.
//
// 日本語
// ネイティブ PTY バックエンドは、リポジトリの依存として宣言済みの @lydell/node-pty を使う。
// TUI_PARITY_NO_PTY=1 を設定すると「利用不可」を強制でき、テストで拒否経路を検証できる。
// 【補足】戻り値は { kind, spawn } または null。null の場合 capture() は PTY_REFUSAL を返して起動しない。
// createRequire を使うのは、ESM から CommonJS のネイティブモジュールを同期的に読み込むため
// （import() だと非同期になる）。
export function loadPtyBackend() {
  if (process.env.TUI_PARITY_NO_PTY === '1') return null;
  // script(1)-allocated PTY is opt-in (TUI_PARITY_PTY=script) for renderers that
  // reject node-pty; default remains node-pty (works for Ink).
  // script(1) で確保する PTY はオプトイン（TUI_PARITY_PTY=script）で、node-pty を受け付けない
  // レンダラー向け。既定は引き続き node-pty（Ink ではこれで動く）。
  if (process.env.TUI_PARITY_PTY === 'script') {
    return { kind: 'script', spawn: spawnScriptPty };
  }
  try {
    const require = createRequire(import.meta.url);
    const mod = require('@lydell/node-pty');
    const spawnFn = mod?.spawn ?? mod?.default?.spawn;
    if (typeof spawnFn !== 'function') return null;
    return { kind: 'node-pty', spawn: spawnFn };
  } catch {
    return null;
  }
}

// Wrap script(1) so it exposes the node-pty-like interface (onData/kill/p).
// script(1) をラップし、node-pty と同じようなインターフェース（onData/kill/pid など）を提供する。
// 【補足】script(1) は「コマンドを PTY 内で実行し、入出力をファイルに記録する」Unix 標準コマンド。
// ここではその stdout を onData で横取りして、node-pty と同じ形で呼び出し側に渡す。
function spawnScriptPty(cmd, args, opts = {}) {
  const tmp = `/tmp/tui-parity-script-${randomUUID()}.log`;
  // BSD script(1) (macOS) takes the command as trailing positionals;
  // util-linux script(1) rejects that ("unexpected number of arguments")
  // and needs `-c` with one shell command string (quote each argv piece so
  // spaces survive the extra shell parse). `-e` propagates the child's
  // exit status, matching the node-pty path's semantics.
  //
  // 日本語
  // BSD 版 script(1)（macOS）はコマンドを末尾の位置引数で受け取る。
  // util-linux 版 script(1) はそれを拒否する（"unexpected number of arguments"）ため、
  // `-c` に 1 つのシェルコマンド文字列を渡す必要がある（追加のシェル解釈でも空白が保たれるよう、
  // argv の各要素をクォートする）。`-e` は子プロセスの終了ステータスを伝播させ、node-pty 経路と挙動を揃える。
  const darwin = process.platform === 'darwin';
  const scriptArgs = darwin
    ? ['-q', tmp, cmd, ...args]
    : ['-q', '-e', '-c', [cmd, ...args].map(shellQuote).join(' '), tmp];
  const child = spawn('script', scriptArgs, {
    env: opts.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return {
    pid: child.pid,
    onData: (cb) => child.stdout.on('data', (d) => cb(d.toString('utf8'))),
    onExit: (cb) =>
      child.on('exit', (code, sig) => cb({ exitCode: code, signal: sig })),
    kill: (sig) => {
      try {
        // 【補足】pid を負数にすると「プロセスグループ全体」にシグナルを送る（POSIX の仕様）。
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // already dead — nothing further to signal
          // （既に終了済み。これ以上シグナルを送る対象はない）
        }
      }
    },
    write: (d) => child.stdin.write(d),
    destroy: () => {
      try {
        child.kill();
      } catch {
        // already dead — nothing further to do
        // （既に終了済み。これ以上することはない）
      }
    },
  };
}

// 【補足】キャプチャした出力の中に、今回の nonce 付き tty-handshake マーカー
// （ESC ] 697 ; tty-handshake ; <nonce> の直後に BEL または ST(ESC \\)）があるかを調べる。
// 終端まで確認するのは、nonce が別の文字列の接頭辞として偶然一致しただけのケースを除外するため。
export function handshakeMarkerFound(stdoutText, nonce) {
  const prefix = `\x1b]697;tty-handshake;${nonce}`;
  let index = stdoutText.indexOf(prefix);
  while (index !== -1) {
    const next = stdoutText[index + prefix.length];
    const next2 = stdoutText[index + prefix.length + 1];
    if (next === '\x07' || (next === '\x1b' && next2 === '\\')) return true;
    index = stdoutText.indexOf(prefix, index + 1);
  }
  return false;
}

// 【補足】PTY バックエンドが無いときに spawnError として返す拒否メッセージ（文言は変更しないこと。
// runner/テストがこの文字列を判定に使う）。
export const PTY_REFUSAL =
  'native TTY capture refused: no PTY backend is available, and the harness ' +
  'captures real-CLI commands through a native PTY instead of non-TTY pipes; ' +
  'use the repository node-pty capability, or declare the command with ' +
  '"pty": "fixture" (deterministic fixtures) or "pty": "wrapped" (a PTY ' +
  'wrapper that completes the tty-handshake)';

// tty modes:
//   'native'  - the harness allocates a real PTY (enforced real-CLI contract)
//   'fixture' - deterministic fixture that needs no TTY; pipe capture, waived
//   'wrapped' - argv runs inside a caller-supplied PTY wrapper; the harness
//               captures over pipes and verifies the tty-handshake marker
//
// 日本語
// tty モード:
//   'native'  - ハーネスが本物の PTY を確保する（実 CLI に課す必須の契約）
//   'fixture' - TTY 不要な決定的フィクスチャ。パイプでキャプチャし、TTY 要件は免除（waived）
//   'wrapped' - argv は呼び出し側が用意した PTY ラッパー内で動く。ハーネスはパイプでキャプチャし、
//               tty-handshake マーカーを検証する
// 【補足】コード上はもう 1 つ 'script'（script(1) で PTY を確保）もある。
// 戻り値は Promise で、reject されることはなく、失敗も spawnError / timedOut などのフィールドで表す。
// options: rows/columns=端末サイズ、timeoutMs=打ち切り時間、input=[{data, delayMs}] の順次入力、
// env=追加の環境変数、tty=上記モード。
export function capture(command, options = {}) {
  const {
    rows = 24,
    columns = 80,
    timeoutMs = 10000,
    input = [],
    env = {},
    tty = 'native',
  } = options;
  return new Promise((resolve) => {
    const startedAt = Date.now();

    // 【補足】later() で登録したタイマー（タイムアウト・入力送信）は settle 時に一括でクリアする。
    // 残しておくと、結果を返した後もイベントループが生き続け、ハーネスが終了しないため。
    const timers = new Set();
    const later = (fn, ms) => {
      const handle = setTimeout(() => {
        timers.delete(handle);
        fn();
      }, ms);
      timers.add(handle);
      return handle;
    };
    const clearAllTimers = () => {
      for (const handle of timers) clearTimeout(handle);
      timers.clear();
    };

    // Kill escalation timers survive settle: the main child closing must not
    // cancel the SIGKILL step, or a descendant that ignores SIGTERM and does
    // not hold the capture stdio would outlive the capture.
    //
    // 日本語
    // kill のエスカレーション用タイマーは settle 後も残す。メインの子プロセスが閉じたことで
    // SIGKILL の段階がキャンセルされてしまうと、SIGTERM を無視し、かつキャプチャの stdio を
    // 握っていない子孫プロセスがキャプチャ終了後も生き残ってしまうため。
    const killTimers = new Set();
    const escalate = (fn, ms) => {
      const handle = setTimeout(() => {
        killTimers.delete(handle);
        fn();
      }, ms);
      killTimers.add(handle);
      return handle;
    };
    const cancelEscalation = () => {
      for (const handle of killTimers) clearTimeout(handle);
      killTimers.clear();
    };

    // 【補足】ttyEvidence は「本当に TTY でキャプチャしたか」の証跡で、summary.json の capture.tty に記録される。
    const ttyEvidence = {
      mode: tty,
      backend: null,
      allocated: false,
      rows,
      columns,
      handshake: null,
    };
    const result = {
      command,
      spawned: false,
      spawnError: null,
      stdoutText: '',
      stderrText: '',
      stdoutBytes: 0,
      stderrBytes: 0,
      exitCode: null,
      signal: null,
      timedOut: false,
      timeoutMs,
      tty: ttyEvidence,
    };
    let done = false;
    let pid;
    // 【補足】シグナル 0 は実際には何も送らず「存在確認」だけを行う。-pid でプロセスグループ単位に確認する。
    const groupAlive = () => {
      if (!Number.isInteger(pid)) return false;
      try {
        process.kill(-pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const settle = (fields) => {
      done = true;
      clearAllTimers();
      // A timed-out capture keeps kill escalation pending until the process
      // group is confirmed gone; only cancel it when nothing is left to kill,
      // so the SIGKILL step survives the main child closing.
      // 日本語: タイムアウトしたキャプチャでは、プロセスグループの消滅を確認できるまで
      // kill エスカレーションを保留したままにする。殺す対象が残っていないときだけキャンセルするので、
      // メインの子プロセスが閉じても SIGKILL の段階は生き残る。
      if (!groupAlive()) cancelEscalation();
      resolve({ ...result, durationMs: Date.now() - startedAt, ...fields });
    };

    // 【補足】子プロセスの環境変数。TERM/LINES/COLUMNS で端末種別とサイズを伝え、
    // TUI_PARITY=1 で「パリティ計測中」であることを CLI 側に知らせる。
    const childEnv = {
      ...process.env,
      ...env,
      TERM: env.TERM ?? 'xterm-256color',
      LINES: String(rows),
      COLUMNS: String(columns),
      TUI_PARITY: '1',
    };

    let backend = null;
    let ptyProc = null;
    let child = null;
    let nonce = null;
    if (tty === 'script') {
      // script(1)-based PTY: some renderers (OpenTUI) accept a script-allocated
      // PTY but not the node-pty backend. Route through spawnScriptPty so the
      // argv form follows the platform (the trailing-positional form below
      // only works on BSD script(1); util-linux rejects it).
      // 日本語: script(1) ベースの PTY。一部のレンダラー（OpenTUI）は script で確保した PTY は受け付けるが、
      // node-pty のバックエンドは受け付けない。spawnScriptPty を経由させ、argv の形をプラットフォームに
      // 合わせる（末尾の位置引数形式は BSD 版 script(1) でしか動かず、util-linux 版は拒否する）。
      ttyEvidence.backend = 'script';
      try {
        ptyProc = spawnScriptPty(command[0], command.slice(1), {
          env: childEnv,
        });
      } catch (err) {
        settle({ spawnError: err.message });
        return;
      }
      ttyEvidence.allocated = true;
    } else if (tty === 'native') {
      backend = loadPtyBackend();
      if (!backend) {
        settle({ spawnError: PTY_REFUSAL });
        return;
      }
      ttyEvidence.backend = backend.kind;
      try {
        ptyProc = backend.spawn(command[0], command.slice(1), {
          name: childEnv.TERM,
          cols: columns,
          rows,
          env: childEnv,
        });
      } catch (err) {
        settle({ spawnError: err.message });
        return;
      }
      ttyEvidence.allocated = true;
    } else {
      // 【補足】fixture / wrapped はパイプで起動する。detached: true で新しいプロセスグループを作り、
      // タイムアウト時に -pid で子孫ごとまとめて kill できるようにする。
      // wrapped の場合は実行ごとの nonce を発行し、ラッパーにマーカー出力をさせる。
      if (tty === 'wrapped') {
        nonce = randomUUID();
        childEnv.TUI_PARITY_PTY_NONCE = nonce;
      }
      try {
        child = spawn(command[0], command.slice(1), {
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
          env: childEnv,
        });
      } catch (err) {
        settle({ spawnError: err.message });
        return;
      }
    }

    const chunks = [];
    const stderrChunks = [];
    if (ptyProc) {
      // A PTY merges stderr into the terminal stream, as a real terminal sees.
      // PTY では、実際の端末と同様に stderr も端末ストリームに混ざる（stdout と区別されない）。
      ptyProc.onData((chunk) => chunks.push(Buffer.from(chunk)));
    } else {
      child.stdout.on('data', (chunk) => chunks.push(chunk));
      child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    }

    let timedOut = false;
    pid = ptyProc ? ptyProc.pid : child.pid;
    const signalPid = (target, signal) => {
      try {
        process.kill(target, signal);
        return true;
      } catch {
        return false;
      }
    };
    // 【補足】プロセスツリーを止める。まずプロセスグループ（-pid）、失敗したら単体の pid、
    // それも失敗したら PTY オブジェクトの kill() の順に試す。
    const killTree = (signal) => {
      if (!Number.isInteger(pid)) return;
      if (signalPid(-pid, signal)) return;
      if (signalPid(pid, signal)) return;
      if (ptyProc) {
        try {
          ptyProc.kill(signal);
        } catch {
          /* best effort （失敗しても無視する） */
        }
      }
    };
    // 【補足】タイムアウト処理の流れ:
    // 1. timeoutMs 経過で timedOut=true にして SIGTERM を送る
    // 2. KILL_GRACE_MS 後に SIGKILL を送る
    // 3. その後 250ms 間隔で最大 8 回、グループの生存を確認し、残っていれば SIGKILL を再送する
    later(() => {
      timedOut = true;
      killTree('SIGTERM');
      escalate(() => {
        killTree('SIGKILL');
        // Explicitly confirm the process group is gone instead of trusting
        // the main child's exit; a descendant that ignored SIGTERM must not
        // survive the capture. Bounded so the harness cannot linger.
        // 日本語: メインの子プロセスの終了を信用せず、プロセスグループが消えたことを明示的に確認する。
        // SIGTERM を無視した子孫がキャプチャ後に生き残ってはならない。試行回数に上限を設け、
        // ハーネス自体がいつまでも居残らないようにする。
        let attemptsLeft = TREE_VERIFY_ATTEMPTS;
        const verify = () => {
          if (!groupAlive()) {
            cancelEscalation();
            return;
          }
          attemptsLeft -= 1;
          if (attemptsLeft <= 0) {
            cancelEscalation();
            return;
          }
          killTree('SIGKILL');
          escalate(verify, TREE_VERIFY_INTERVAL_MS);
        };
        escalate(verify, TREE_VERIFY_INTERVAL_MS);
      }, KILL_GRACE_MS);
    }, timeoutMs);

    // 【補足】シナリオの input を 1 件ずつ、各ステップの delayMs だけ待ってから書き込む（再帰で順次実行）。
    // 全件送り終えたらパイプモードでは stdin を閉じ、子プロセスに入力終了（EOF）を伝える。
    const writeInput = (index) => {
      if (done) return;
      if (index >= input.length) {
        if (child) {
          try {
            child.stdin.end();
          } catch {
            /* already closed （既に閉じている） */
          }
        }
        return;
      }
      const step = input[index];
      const delay = Number.isInteger(step.delayMs) ? step.delayMs : 0;
      later(() => {
        if (done) return;
        try {
          if (ptyProc) ptyProc.write(step.data ?? '');
          else child.stdin.write(step.data ?? '');
        } catch {
          /* child already gone （子プロセスは既に終了している） */
        }
        writeInput(index + 1);
      }, delay);
    };
    writeInput(0);

    // 【補足】子プロセス終了時に 1 回だけ呼ばれ、出力をまとめて結果を確定する。
    // wrapped モードではここでハンドシェイクマーカーの有無を 'verified' / 'missing' として記録する。
    const finish = (fields) => {
      if (done) return;
      const stdoutBuf = Buffer.concat(chunks);
      const stderrBuf = Buffer.concat(stderrChunks);
      if (nonce) {
        ttyEvidence.handshake = handshakeMarkerFound(
          stdoutBuf.toString('utf8'),
          nonce,
        )
          ? 'verified'
          : 'missing';
      }
      if (ptyProc) {
        try {
          ptyProc.destroy();
        } catch {
          /* best effort （失敗しても無視する） */
        }
      }
      settle({
        spawned: true,
        pid,
        stdoutText: stdoutBuf.toString('utf8'),
        stderrText: stderrBuf.toString('utf8'),
        stdoutBytes: stdoutBuf.length,
        stderrBytes: stderrBuf.length,
        timedOut,
        ...fields,
      });
    };

    if (ptyProc) {
      ptyProc.onExit(({ exitCode, signal }) => {
        // 【補足】node-pty は「シグナルなし」を 0 や '' で返すことがあるため null に正規化する。
        const normalized =
          signal === 0 || signal === '' || signal == null ? null : signal;
        // One tick lets the PTY reader drain final output before closing.
        // 1 tick（setImmediate）待つことで、閉じる前に PTY の読み取り側が最後の出力を吸い出せる。
        setImmediate(() => finish({ exitCode, signal: normalized }));
      });
    } else {
      child.on('error', (err) =>
        finish({ spawned: false, spawnError: err.message }),
      );
      child.on('close', (exitCode, signal) => finish({ exitCode, signal }));
    }
  });
}
