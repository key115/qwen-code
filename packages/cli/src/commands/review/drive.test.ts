/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Three facts this command exists to make deterministic, and one it must never
// fake. The measurements behind them, from 260 maintainer-verification
// sessions: 81% waited with `sleep`, 74% captured one screenful with no way to
// know the command had finished, 87% cleaned up by hand.
//
// 日本語
// このコマンドが確定的に扱えるようにする 3 つの事実と、決して偽ってはならない 1 つの事実がある。
// 根拠となる測定は、メンテナーによる検証セッション 260 件から得たもの。81% が `sleep` で待ち、
// 74% がコマンドの完了を知る手段もないまま画面 1 枚分だけを取り込み、87% が手作業で後片付けをしていた。

// 【補足】このファイルの役割: drive.ts（`qwen review drive` サブコマンド）の単体テスト。
// drive は検証担当エージェントが PR を実際に動かすため、専用の tmux サーバー上でスクリプトを実行し、
// (1) 準備完了をポーリングで待つ、(2) 番兵（sentinel）ファイルで完了と終了コードを確定する、(3) 必ず後片付けする、
// という 3 点を保証し、観測していないものを観測したと偽らない。
// テストの多くは exec 引数に偽の tmux/シェル（harness() / driveExec()）を注入して実プロセスを起動せずに振る舞いを確かめ、
// 一部（'the wrapper, driven for real' など）は実際の bash で wrapScript() の挙動を確認する。
// 関連: ab-drive.ts（A/B 版）、lib/agent-briefs.ts（BRIEFS: 検証担当の指示書）、lib/stale-bundle.ts（古いビルドの検出）。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawnSync, execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  truncateSync,
  existsSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  runDrive,
  wrapScript,
  sentinelExitCode,
  trimCapture,
  shellQuote,
  driveCommand,
  DRIVE_SENTINEL,
  parseCaptureSpecs,
  extractCaptures,
  readCapped,
  notStartedReport,
  type DriveArgs,
  type ExecResult,
} from './drive.js';
import { BRIEFS } from './lib/agent-briefs.js';
import {
  writeStdoutLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import { reviewSourceRoots, reviewSourcesDigest } from './lib/stale-bundle.js';
import {
  FOREIGN_DIGEST,
  makeStaleBundleFixture,
  stampDigest,
} from './lib/test-utils.js';
import { expectWithinLatencyBudget } from '../../test-utils/latency-budget.js';

// The handler's output goes through the same helpers the parse-args suite
// mocks; the wiring tests below intercept them so no real terminal is touched.
// ハンドラーの出力は parse-args のテストでもモックしている同じヘルパーを通る。
// 下の配線テストはそれらを横取りし、実際の端末には触れないようにする。
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: vi.fn(),
  writeStderrLine: vi.fn(),
  writeStderrLineSafe: vi.fn(),
}));

// 【補足】偽の exec が返す ExecResult（終了ステータスと標準出力・標準エラー）を作る小さなヘルパー。
// ok は成功（status 0）、fail は失敗（status 1）。
const ok = (stdout = ''): ExecResult => ({ status: 0, stdout, stderr: '' });
const fail = (stderr = ''): ExecResult => ({ status: 1, stdout: '', stderr });

/**
 * A fake tmux + shell. `log` records every argv so a test can assert on the
 * lifecycle itself — which is the only way to pin "cleanup happens even when
 * the drive fails", since nothing in the report says so.
 *
 * 日本語
 * 偽の tmux とシェル。`log` はすべての引数列（argv）を記録するので、テストはライフサイクルそのものを検証できる。
 * 報告には何も書かれないため、「実行が失敗しても後片付けは行われる」ことを確かめるにはこれしか方法がない。
 *
 * 【補足】opts の意味: tmuxAvailable=false なら `tmux -V` が失敗（tmux 未導入）、readyAfter は準備確認（bash で実行される
 * --ready コマンド）が何回目で成功するか、sessionStarts=false なら new-session が失敗する。
 * runDrive() には exec としてこの関数を渡し、子プロセス起動を置き換える（依存性注入）。
 */
function harness(opts: {
  tmuxAvailable?: boolean;
  readyAfter?: number;
  sessionStarts?: boolean;
  paneWrites?: string[];
}) {
  const log: string[][] = [];
  let readyCalls = 0;
  let poll = 0;
  const pane = opts.paneWrites ?? [];
  const exec = (cmd: string, args: string[]): ExecResult => {
    log.push([cmd, ...args]);
    if (cmd === 'tmux' && args[0] === '-V')
      return opts.tmuxAvailable === false ? fail() : ok('tmux 3.4');
    if (cmd === 'sleep') return ok();
    if (cmd === 'bash') {
      readyCalls++;
      return readyCalls >= (opts.readyAfter ?? 1) ? ok() : fail();
    }
    if (cmd === 'tmux' && args[2] === 'new-session')
      return opts.sessionStarts === false ? fail('no server') : ok();
    return ok();
  };
  // The pane log is read from disk by runDrive; emulate growth by writing it.
  // ペインのログは runDrive がディスクから読む。ログの増加はファイルに書き込んで再現する。
  return {
    exec,
    log,
    nextPane: () => pane[Math.min(poll++, pane.length - 1)] ?? '',
  };
}

/**
 * The fake tmux lifecycle shared by every test that fakes a drive:
 * `new-session` writes the drive log, then — unless the run must not
 * finish — the sentinel file. The protocol (log name, sentinel path,
 * sentinel line format) lives in ONE place, so a change to it cannot
 * leave a copy still modelling the old shape while passing.
 *
 * 日本語
 * 実行を偽装するすべてのテストで共有する、偽の tmux ライフサイクル。
 * `new-session` で実行ログを書き、実行が終わらない設定でなければ続けて番兵ファイルを書く。
 * 取り決め（ログ名、番兵ファイルのパス、番兵行の形式）を 1 か所にまとめているので、変更したときに
 * 古い形を再現したままのコピーが残ってテストが通ってしまう、ということが起きない。
 *
 * 【補足】番兵ファイルは drive.ts と同じく `<tmpdir>/qwen-review-drive-<server>/drive.rc` に
 * `__QWEN_REVIEW_DRIVE_DONE__ rc=0` の形式で書く。finish=false ならこれを書かず「終わらない実行」を表す。
 */
function driveExec(opts: {
  server: string;
  logText: string;
  finish?: boolean;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'drv-cap-'));
  const logPath = join(dir, 'drive.log');
  const workDir = join(tmpdir(), `qwen-review-drive-${opts.server}`);
  const exec = (cmd: string, args: string[]): ExecResult => {
    if (cmd === 'tmux' && args[0] === '-V') return ok();
    if (cmd === 'tmux' && args[2] === 'new-session') {
      writeFileSync(logPath, opts.logText);
      if (opts.finish !== false) {
        mkdirSync(workDir, { recursive: true });
        writeFileSync(join(workDir, 'drive.rc'), `${DRIVE_SENTINEL} rc=0\n`);
      }
      return ok();
    }
    return ok();
  };
  return { dir, logPath, workDir, exec };
}

/** A full runDrive against a faked tmux lifecycle that writes `logText`. （`logText` を書き出す偽の tmux ライフサイクルに対して runDrive を最後まで実行する） */
function driveWithLog(
  logText: string,
  opts: { server: string; capture?: string[]; finish?: boolean },
) {
  const { dir, logPath, workDir, exec } = driveExec({
    server: opts.server,
    logText,
    finish: opts.finish,
  });
  const report = runDrive({
    script: 'drive it',
    cwd: dir,
    readyTimeout: 1,
    timeout: opts.finish === false ? 0 : 30,
    server: opts.server,
    capture: opts.capture,
    exec,
    logPath,
  });
  rmSync(dir, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
  return report;
}

// 【補足】番兵（sentinel）行の生成（wrapScript）と解析（sentinelExitCode）を検証するグループ。
// 番兵行は「完了した」ことと「終了コード」を 1 行で同時に伝える。
describe('the sentinel', () => {
  it('carries the exit code on the same line it announces completion', () => {
    // Two facts read from one capture. A capture holding the marker but not the
    // code would report `completed` with an unknown result.
    // 1 回の取り込みから 2 つの事実を読む。目印はあるがコードがない取り込みでは、結果不明のまま `completed` と報告してしまう。
    expect(wrapScript('/tmp/body.sh', '/tmp/rc')).toContain(
      `${DRIVE_SENTINEL} rc=`,
    );
    expect(sentinelExitCode(`x\n${DRIVE_SENTINEL} rc=0\n`)).toBe(0);
    expect(sentinelExitCode(`x\n${DRIVE_SENTINEL} rc=17\n`)).toBe(17);
  });

  // 【補足】途中までしか書かれていない番兵行（rc= の値なし）や実行中の出力では null（未完了）を返すことを確認する。
  it('is absent until it is really there — a partial capture yields null', () => {
    expect(sentinelExitCode('still running…')).toBeNull();
    expect(sentinelExitCode(`${DRIVE_SENTINEL} rc=`)).toBeNull();
  });

  it("reads the LAST occurrence, so the script's own output cannot decide the code", () => {
    // The trap writes the real sentinel last, by construction. A drive script
    // that cats a previous log — or replays a capture — emits a
    // sentinel-shaped line of its own, and taking the first match would let
    // that text set the exit code this command reports.
    // 構造上、本物の番兵は trap が最後に書く。以前のログを cat したり取り込み結果を再生したりするスクリプトは、
    // 番兵と同じ形の行を自分で出力する。最初の一致を採用すると、その文字列がこのコマンドの報告する終了コードを決めてしまう。
    const replayed = `${DRIVE_SENTINEL} rc=0\nnow the real run\n${DRIVE_SENTINEL} rc=42\n`;
    expect(sentinelExitCode(replayed)).toBe(42);
  });

  it('survives an explicit `exit N` — the way a drive script reports its result', () => {
    // The first version put the sentinel in a trailing `echo`, which `exit`
    // never reaches. Measured end to end: `echo failing; exit 17` came back
    // `timed-out` with a null exit code — a run that answered in milliseconds
    // reported as one that never finished. A `set +e` assertion did not catch
    // it, because `set +e` has no bearing on `exit`; the trap does.
    // 最初の版は番兵を末尾の `echo` で書いていたが、`exit` するとそこに到達しない。
    // 実際に通しで測ると、`echo failing; exit 17` は終了コード null の `timed-out` として返り、数ミリ秒で終わった実行が
    // 終わらなかったものとして報告された。`set +e` の有無を確かめる検証では見つからなかった。`set +e` は `exit` に影響せず、
    // 影響するのは trap（EXIT トラップ）だからである。
    expect(wrapScript('/tmp/body.sh', '/tmp/rc')).toMatch(/^trap .* EXIT/);
  });
});

// 【補足】describe.skipIf は条件が真ならグループ全体を飛ばす。Windows には bash がない前提で除外している。
describe.skipIf(process.platform === 'win32')(
  'the wrapper, driven for real',
  () => {
    // Four ways a script can leave, all of which a reviewer's drive script uses.
    // These run real bash — the harness tests above cannot see a shell semantic —
    // and read the verdict from the sentinel FILE, the channel that has to
    // survive a bounded log.
    // スクリプトが終了する 4 つの経路で、どれもレビュー担当の実行スクリプトが実際に使う。
    // ここでは本物の bash を実行する（上の偽装テストではシェルの意味論を確認できない）。結果は番兵ファイルから読む。
    // ログに上限があっても失われてはならない経路だからである。
    const realExit = (script: string): number | null => {
      const dir = mkdtempSync(join(tmpdir(), 'drv-'));
      const rc = join(dir, 'drive.rc');
      const body = join(dir, 'body.sh');
      writeFileSync(body, `${script}\n`);
      spawnSync('bash', ['-c', wrapScript(body, rc)], { encoding: 'utf8' });
      return existsSync(rc) ? sentinelExitCode(readFileSync(rc, 'utf8')) : null;
    };

    // 【補足】正常終了・exit N・set -e による中断・exit 0 のいずれでも番兵ファイルに正しい終了コードが残ることを確認する。
    it('reports the code for every exit path', () => {
      expect(realExit('echo ok')).toBe(0);
      expect(realExit('echo failing; exit 17')).toBe(17);
      expect(realExit('set -e; false; echo unreachable')).toBe(1);
      expect(realExit('exit 0')).toBe(0);
    });

    it('survives a body that ends in exec — the child bash takes the image swap, not the trap', () => {
      // A verifier script whose last line is `exec <cmd>` replaces the shell
      // image; if that were the trap-owning shell the EXIT trap would never fire
      // and the sentinel never be written, so the driver would read a null
      // verdict for a run that actually finished. Running the body as its own
      // `bash <file>` child gives exec a child to replace while the wrapper's
      // trap still stamps that child's real exit code.
      // 最終行が `exec <cmd>` の検証スクリプトはシェルのプロセスイメージを置き換える。それが trap を持つシェルだと
      // EXIT トラップは発火せず番兵も書かれないので、実際には終わった実行の結果を null と読んでしまう。
      // 本体を独立した `bash <file>` の子プロセスとして実行すれば、exec が置き換えるのはその子であり、
      // ラッパー側の trap が子の本当の終了コードを記録できる。
      expect(realExit('exec true')).toBe(0);
      expect(realExit('exec bash -c "exit 5"')).toBe(5);
    });

    it('runs a body that ends in an unterminated heredoc instead of eating the wrapper', () => {
      // The body is its own file, so `cat <<EOF` with no closing delimiter is
      // delimited by the end of that file and runs (bash warns, exit 0). An
      // inlined subshell would have let the dangling heredoc swallow the
      // wrapper's own closing `)`, turning the whole body into a syntax error
      // that stamped rc=2 for a body that never ran.
      // 本体は独立したファイルなので、終端のない `cat <<EOF` はそのファイルの終わりで区切られて実行される（bash は警告し、exit 0）。
      // サブシェルとして埋め込んでいたら、閉じていないヒアドキュメントがラッパー自身の閉じ括弧 `)` を飲み込み、
      // 全体が構文エラーとなって、一度も実行されていない本体に rc=2 を記録していた。
      expect(realExit('echo ran; cat <<EOF\nsome text')).toBe(0);
    });

    it('keeps the script output on stdout and the verdict in its own file', () => {
      // Two channels on purpose. The log is bounded; the verdict must not be
      // bounded with it, and the next test shows what happens when it is.
      // 経路を 2 つに分けているのは意図的。ログには上限があるが、結果まで一緒に上限を受けてはならない。
      // 受けるとどうなるかは次のテストが示す。
      const dir = mkdtempSync(join(tmpdir(), 'drv-'));
      const rc = join(dir, 'drive.rc');
      const body = join(dir, 'body.sh');
      writeFileSync(body, 'echo hello-there\n');
      const r = spawnSync('bash', ['-c', wrapScript(body, rc)], {
        encoding: 'utf8',
      });
      expect(r.stdout).toContain('hello-there');
      expect(r.stdout).not.toContain(DRIVE_SENTINEL);
      expect(sentinelExitCode(readFileSync(rc, 'utf8'))).toBe(0);
    });

    it('capping the STREAM never yields the true exit code — measured, not assumed', () => {
      // Why the log is bounded by watching its size rather than by `head -c`.
      // Piping the drive through `head` kills the writer with SIGPIPE mid-loop,
      // and what survives is bash-version-dependent — measured, per version:
      //   - bash 5.2 (CI's ubuntu): the EXIT trap fires with `$?` from the last
      //     successful echo — rc=0, a FABRICATED clean pass;
      //   - bash 5.3 (homebrew macOS): the trap's redirect creates the sentinel
      //     file but the write is LOST — an empty file, no verdict;
      //   - bash 3.2 (stock macOS): the trap records the echo's EPIPE write
      //     error — rc=1, a fabricated FAILURE code, with a stray padding line
      //     leaked into the sentinel file for good measure.
      // Three shells, three different wrong answers — which is why the
      // assertion pins the one invariant they share instead of any version's
      // flavor of wrong: the script's real `exit 5` NEVER survives the cap.
      // (The first draft of this fix enumerated the wrong answers and was
      // immediately falsified by running it on a fourth shell; the enumeration
      // is a moving target, the invariant is not.)
      // ログの上限を `head -c` ではなくサイズの監視で設けている理由。
      // 実行結果を `head` にパイプすると、ループの途中で書き込み側が SIGPIPE で終了させられ、何が残るかは bash のバージョンに依存する。実測結果:
      //   - bash 5.2（CI の Ubuntu）: EXIT トラップが最後に成功した echo の `$?` で発火し、rc=0 という偽の成功になる。
      //   - bash 5.3（Homebrew の macOS）: トラップのリダイレクトで番兵ファイルは作られるが書き込みが失われ、空ファイルで結果がない。
      //   - bash 3.2（macOS 標準）: トラップが echo の EPIPE 書き込みエラーを記録し、rc=1 という偽の失敗になる。
      //     さらに余分な埋め草の行まで番兵ファイルに漏れる。
      // 3 つのシェルで 3 通りの誤答になる。だから検証では各バージョン固有の誤り方ではなく、共通する唯一の不変条件
      // 「スクリプトの本当の `exit 5` は上限処理を経ると決して残らない」を確かめる。
      // （この修正の最初の案は誤答を列挙していたが、4 つ目のシェルで実行してすぐに反証された。列挙は変わりうるが、不変条件は変わらない。）
      const dir = mkdtempSync(join(tmpdir(), 'drv-'));
      const rc = join(dir, 'drive.rc');
      const sh = join(dir, 's.sh');
      const body = join(dir, 'body.sh');
      writeFileSync(
        body,
        'for i in $(seq 1 20000); do echo padding-line-$i-aaaaaaaaaaaaaaaaaaaa; done; exit 5\n',
      );
      writeFileSync(sh, wrapScript(body, rc));
      spawnSync(
        'bash',
        ['-c', `bash ${sh} 2>&1 | head -c 4096 > ${join(dir, 'log')}`],
        { encoding: 'utf8' },
      );
      const reported = existsSync(rc)
        ? sentinelExitCode(readFileSync(rc, 'utf8'))
        : null;
      // Fabricated (0, 1, …) or lost (null) — any of them is an untrustworthy
      // verdict, and all prove the design point. What must never appear is the
      // truth.
      // 偽の値（0、1 など）でも消失（null）でも、どれも信頼できない結果であり、すべてが設計上の要点を裏付ける。
      // ここで決して現れてはならないのは本当の値（5）である。
      expect(reported).not.toBe(5);
    });
  },
);

// 【補足】trimCapture() の検証。出力が上限を超えたら、結果が出やすい末尾（tail）を残して先頭を省略し、
// 省略したことを本文と truncated フラグで明示する。
describe('the capture', () => {
  it('keeps the TAIL when it must trim, and says that it trimmed', () => {
    const big = 'x'.repeat(300_000) + 'THE-RESULT';
    const { text, truncated } = trimCapture(big);
    expect(truncated).toBe(true);
    expect(text).toContain('THE-RESULT');
    expect(text).toContain('omitted from the head');
  });

  it('leaves a capture under the cap exactly as it was', () => {
    const { text, truncated } = trimCapture('small output');
    expect(text).toBe('small output');
    expect(truncated).toBe(false);
  });
});

// 【補足】--ready（準備完了の確認コマンド）のポーリングを検証するグループ。固定の sleep ではなく、
// 確認が通るまで一定間隔で繰り返し、かかった時間（readyAfterMs）を報告する。
describe('readiness', () => {
  it('polls until the probe passes, and reports how long that took', () => {
    // The whole point: `sleep 2` on a slower machine captures an empty screen,
    // and an empty screen reads as "the feature does not work".
    // 要点はこれに尽きる。遅いマシンで `sleep 2` だけ待つと空の画面を取り込み、空の画面は「機能が動かない」と読まれてしまう。
    const h = harness({ readyAfter: 3 });
    const r = runDrive({
      script: 'true',
      cwd: '/tmp',
      ready: 'curl -sf localhost:1/health',
      readyTimeout: 60,
      timeout: 1,
      server: 't1',
      exec: h.exec,
    });
    const probes = h.log.filter((l) => l[0] === 'bash').length;
    expect(probes).toBe(3);
    expect(r.readyAfterMs).not.toBeNull();
  });

  it('polls at a bounded RATE — the wait cannot depend on the platform', () => {
    // The first version shelled out to `sleep 0.25`. Fractional operands are a
    // GNU/BSD extension, so where POSIX rules `sleep` fails, returns instantly,
    // and this loop goes tight. Measured through this very seam before the fix:
    // 8.2 MILLION readiness probes in one second — which does not just spin a
    // CPU, it hammers the daemon the probe is waiting for and then reports that
    // it never came up. A false negative built by the harness.
    // 最初の版は外部コマンドの `sleep 0.25` を使っていた。小数の引数は GNU/BSD の拡張なので、POSIX どおりの環境では
    // `sleep` が失敗して即座に戻り、このループが空回りする。修正前にまさにこの差し替え口（exec）で測ると、
    // 1 秒間に 820 万回の準備確認が行われた。CPU を空転させるだけでなく、確認対象のデーモンに負荷をかけ続け、
    // その上で起動しなかったと報告してしまう。検証の仕組み自体が作り出した偽陰性である。
    let probes = 0;
    const exec = (cmd: string, args: string[]): ExecResult => {
      if (cmd === 'tmux' && args[0] === '-V') return ok();
      if (cmd === 'bash') {
        probes++;
        return fail();
      }
      return ok();
    };
    const t0 = Date.now();
    runDrive({
      script: 'true',
      cwd: '/tmp',
      ready: 'curl -sf localhost:1/health',
      readyTimeout: 1,
      timeout: 1,
      server: 'rate',
      exec,
    });
    const perSecond = probes / Math.max(0.2, (Date.now() - t0) / 1000);
    // Generous ceiling: the point is orders of magnitude, not a tuned figure.
    // 上限は緩めにしている。調整した数値ではなく桁違いでないことを確かめるのが目的。
    expect(perSecond).toBeLessThan(50);
    expect(probes).toBeGreaterThan(0);
  });

  it('refuses to drive when readiness never arrives, and attributes nothing', () => {
    // `not-ready` is a third outcome, not a failure of the diff: nothing ran,
    // so nothing observed is evidence either way.
    // `not-ready` は差分の失敗ではなく第 3 の結果である。何も実行していないので、観測したものはどちらの証拠にもならない。
    const h = harness({ readyAfter: Number.MAX_SAFE_INTEGER });
    const r = runDrive({
      script: 'true',
      cwd: '/tmp',
      ready: 'false',
      readyTimeout: 0,
      timeout: 1,
      server: 't2',
      exec: h.exec,
    });
    expect(r.outcome).toBe('not-ready');
    expect(r.observed).toBe(false);
    expect(r.exitCode).toBeNull();
    expect(r.note).toContain('nothing was driven');
    expect(h.log.some((l) => l[2] === 'new-session')).toBe(false);
  });
});

// 【補足】--server（tmux サーバー名）の検証グループ。名前は一時ディレクトリのパスと tmux に渡すシェル行の両方に入るため、
// パストラバーサルやシェル注入を防ぐ必要がある（drive.ts の SERVER_NAME_RE で文字種を制限）。
describe('the server name', () => {
  it('refuses a name that would escape the temp dir', () => {
    // Measured: `--server '../../PWNED'` put drive.sh and its log at the
    // FILESYSTEM ROOT, because join(tmpdir(), 'qwen-review-drive-' + server)
    // normalises the `..` away.
    // 実測: `--server '../../PWNED'` を渡すと drive.sh とそのログがファイルシステムのルートに置かれた。
    // join(tmpdir(), 'qwen-review-drive-' + server) が `..` を正規化して取り除くためである。
    const h = harness({});
    const r = runDrive({
      script: 'true',
      cwd: '/tmp',
      readyTimeout: 1,
      timeout: 1,
      server: '../../PWNED',
      exec: h.exec,
    });
    expect(r.outcome).toBe('unavailable');
    expect(r.note).toContain('not a name this command will own');
    // and nothing was started, so nothing needs cleaning up
    // そして何も起動していないので、後片付けも不要
    expect(h.log.some((l) => l.includes('new-session'))).toBe(false);
  });

  // 【補足】`;` を含む名前は tmux が実行するシェル行を分割して任意コマンドを実行できるため拒否する。
  it('refuses a name that would split the shell line tmux runs', () => {
    const h = harness({});
    const r = runDrive({
      script: 'true',
      cwd: '/tmp',
      readyTimeout: 1,
      timeout: 1,
      server: 'a; touch /tmp/x; b',
      exec: h.exec,
    });
    expect(r.outcome).toBe('unavailable');
    expect(h.log.some((l) => l.includes('new-session'))).toBe(false);
  });

  // 【補足】逆に、実際に使われる形（英数字・ハイフン・アンダースコア・ドット）は受け入れることを確認する。
  it('accepts the shapes a caller actually needs', () => {
    for (const name of ['qr-1234', 'pr8349', 'ok-name_1.2', 'A']) {
      const h = harness({});
      const r = runDrive({
        script: 'true',
        cwd: '/tmp',
        readyTimeout: 1,
        timeout: 0,
        server: name,
        exec: h.exec,
      });
      expect(r.outcome).not.toBe('unavailable');
    }
  });

  it('quotes the paths anyway — the charset and the quoting are two guards', () => {
    // Redundant on purpose: whoever widens the charset should not also have to
    // notice the shell line. Asserted by ROUND TRIP through real bash rather
    // than against a hand-written expected string: hand-escaping this through
    // a test file is how the first attempt came to emit `'''` where POSIX
    // wants `'\''`, which bash answers with `unexpected EOF`.
    // 意図的な二重防御。文字種を広げる人がシェル行のことまで気付かなくても済むようにする。
    // 手書きの期待文字列と比べるのではなく、本物の bash で往復（クォート → 展開して元に戻るか）させて検証する。
    // テストファイル上で手作業でエスケープしたせいで、最初の試みは POSIX が求める `'\''` の代わりに `'''` を出力し、
    // bash に `unexpected EOF` と返されていた。
    for (const v of [
      '/tmp/plain',
      '/tmp/a b',
      "/tmp/it's",
      "/tmp/'",
      '/tmp/a;b',
      '/tmp/$X`id`',
    ]) {
      const back = execFileSync('bash', ['-c', `printf %s ${shellQuote(v)}`], {
        encoding: 'utf8',
      });
      expect(back).toBe(v);
    }
  });
});

// 【補足】後片付け（tmux サーバーの kill-server、一時ファイルの削除）を検証するグループ。
// 開始前に古いサーバーを消し、終了時（失敗・タイムアウトを含む）にも必ず消すことを、偽の exec の記録から確かめる。
describe('cleanup', () => {
  it('kills a stale server BEFORE starting, and says it did', () => {
    // Inheriting another run's server means capturing another program's pane —
    // the one way this command could report an observation of the wrong thing.
    // 別の実行のサーバーを引き継ぐと、別のプログラムのペインを取り込むことになる。
    // このコマンドが間違った対象の観測結果を報告しうる唯一の経路である。
    const h = harness({});
    const r = runDrive({
      script: 'true',
      cwd: '/tmp',
      readyTimeout: 1,
      timeout: 0,
      server: 't3',
      exec: h.exec,
    });
    const kills = h.log.filter((l) => l.includes('kill-server'));
    expect(kills.length).toBeGreaterThanOrEqual(2); // before and after （開始前と終了後）
    expect(h.log.findIndex((l) => l.includes('kill-server'))).toBeLessThan(
      h.log.findIndex((l) => l.includes('new-session')),
    );
    expect(r.killedStale).toBe(true);
  });

  it('kills the server even when the drive never finishes', () => {
    // The 87% who cleaned up by hand are the 87% who remembered.
    // 手作業で片付けていた 87% は、覚えていた 87% にすぎない（忘れれば残る）。
    const h = harness({});
    const r = runDrive({
      script: 'sleep 999',
      cwd: '/tmp',
      readyTimeout: 1,
      timeout: 0,
      server: 't4',
      exec: h.exec,
    });
    expect(r.outcome).toBe('timed-out');
    expect(
      h.log.filter((l) => l.includes('kill-server')).length,
    ).toBeGreaterThanOrEqual(2);
  });
});

// 【補足】runDrive が作る作業ディレクトリ（<tmpdir>/qwen-review-drive-<server>）は報告作成後に削除し、
// 呼び出し側が指定したログ（logPath）は残すことを検証するグループ。
describe('the working directory', () => {
  it('is removed after the report is built, output intact', () => {
    // The default server name carries the pid, so every invocation would
    // otherwise leave its own tree behind — measured, six runs left five. The
    // report is already in memory by the time this runs, so nothing the caller
    // needs is in there.
    // 既定のサーバー名にはプロセス ID が入るため、削除しなければ実行のたびに専用のディレクトリが残る。実測では 6 回の実行で 5 個残った。
    // 削除する時点で報告はすでにメモリ上にあるので、呼び出し側が必要とするものはディレクトリに残っていない。
    const probe = mkdtempSync(join(tmpdir(), 'drv-'));
    const log = join(probe, 'seen.log');
    writeFileSync(log, 'the output\n');
    const exec = (cmd: string, args: string[]): ExecResult => {
      if (cmd === 'tmux' && args[0] === '-V') return ok();
      return ok();
    };
    const r = runDrive({
      script: 'true',
      cwd: '/tmp',
      readyTimeout: 1,
      timeout: 0,
      server: 'wd1',
      exec,
      logPath: log,
    });
    expect(r.output).toContain('the output');
    // A caller-supplied log is the caller's to keep.
    // 呼び出し側が指定したログは呼び出し側の所有物なので残す。
    expect(existsSync(log)).toBe(true);
  });

  it('keeps a caller-supplied log path but never its own scratch tree', () => {
    const exec = (cmd: string, args: string[]): ExecResult => {
      if (cmd === 'tmux' && args[0] === '-V') return ok();
      return ok();
    };
    runDrive({
      script: 'true',
      cwd: '/tmp',
      readyTimeout: 1,
      timeout: 0,
      server: 'wd2',
      exec,
    });
    expect(existsSync(join(tmpdir(), 'qwen-review-drive-wd2'))).toBe(false);
  });
});

// 【補足】notStartedReport()（何も起動しなかった場合の報告を作るファクトリ）の検証グループ。
describe('the all-zero report factory', () => {
  it('builds the complete zero-valued report, with the note passed through', () => {
    expect(notStartedReport('a note')).toEqual({
      outcome: 'unavailable',
      observed: false,
      exitCode: null,
      readyAfterMs: null,
      droveForMs: 0,
      output: '',
      truncated: false,
      killedStale: false,
      note: 'a note',
    });
  });

  it('is what every path that starts nothing actually returns', () => {
    // Four exits share every field but `note`. Pinning them to the factory,
    // rather than to four hand-copied literals, is what keeps a field added
    // later from landing in three of the four.
    // 4 つの終了経路は `note` 以外のすべてのフィールドが共通である。手でコピーした 4 つのリテラルではなくファクトリと比較することで、
    // 後からフィールドを追加したときに 4 つのうち 3 つにしか入らない、という事態を防ぐ。
    // 【補足】4 経路 = 不正なサーバー名、負のタイムアウト、不正な --capture、tmux 未導入。
    const cases: Array<{
      opts: Parameters<typeof harness>[0];
      args: Partial<DriveArgs>;
    }> = [
      { opts: {}, args: { server: '../../PWNED' } },
      { opts: {}, args: { timeout: -1 } },
      { opts: {}, args: { capture: ['noequals'] } },
      { opts: { tmuxAvailable: false }, args: {} },
    ];
    for (const c of cases) {
      const h = harness(c.opts);
      const r = runDrive({
        script: 'true',
        cwd: '/tmp',
        readyTimeout: 1,
        timeout: 1,
        server: 'factory',
        exec: h.exec,
        ...c.args,
      });
      expect(r.outcome).toBe('unavailable');
      expect(r).toEqual(notStartedReport(r.note));
    }
  });
});

// 【補足】実行環境の問題（tmux がない、セッションが起動しない）は差分の欠陥ではないので、
// `unavailable` として「指摘（finding）ではない」と明記して報告することを検証する。
describe('the environment gate', () => {
  it('reports `unavailable`, not a finding, when tmux is missing', () => {
    const h = harness({ tmuxAvailable: false });
    const r = runDrive({
      script: 'true',
      cwd: '/tmp',
      readyTimeout: 1,
      timeout: 1,
      server: 't5',
      exec: h.exec,
    });
    expect(r.outcome).toBe('unavailable');
    expect(r.observed).toBe(false);
    expect(r.note).toContain('not a finding about the diff');
  });

  it('reports `unavailable` when the session will not start', () => {
    const h = harness({ sessionStarts: false });
    const r = runDrive({
      script: 'true',
      cwd: '/tmp',
      readyTimeout: 1,
      timeout: 1,
      server: 't6',
      exec: h.exec,
    });
    expect(r.outcome).toBe('unavailable');
    expect(r.note).toContain('not a finding');
  });
});

// 【補足】ログサイズの上限と、ログ・番兵ファイルの安全な読み込み（readCapped）、時間予算の検証を検証するグループ。
// 出力が多すぎる実行は `overflowed` という独立した結果で止め、終了コードは報告しない。
describe('the log cap', () => {
  it('stops a too-loud drive as its OWN outcome, with no exit code', () => {
    // A run this command had to stop is not a run that finished. Reporting an
    // exit code here would be inventing one; reporting `timed-out` would blame
    // the clock for a size problem.
    // このコマンドが止めざるを得なかった実行は、終わった実行ではない。ここで終了コードを報告すれば捏造になり、
    // `timed-out` と報告すればサイズの問題を時間のせいにしてしまう。
    const dir = mkdtempSync(join(tmpdir(), 'drv-'));
    const log = join(dir, 'drive.log');
    let poll = 0;
    const exec = (cmd: string, args: string[]): ExecResult => {
      if (cmd === 'tmux' && args[0] === '-V') return ok();
      if (cmd === 'tmux' && args[2] === 'new-session') {
        // stand in for a drive that writes fast and never finishes
        // 高速に書き込み続けて終わらない実行の代わり
        writeFileSync(log, 'x'.repeat(16 * 1024 * 1024));
        return ok();
      }
      poll++;
      return ok();
    };
    const r = runDrive({
      script: 'noisy',
      cwd: dir,
      readyTimeout: 1,
      timeout: 30,
      server: 'loud',
      exec,
      logPath: log,
    });
    expect(r.outcome).toBe('overflowed');
    expect(r.exitCode).toBeNull();
    expect(r.observed).toBe(false);
    expect(r.note).toContain('was stopped');
    expect(poll).toBeLessThan(20); // stopped early, did not sit out the timeout （早期に停止し、タイムアウトまで待たなかった）
  });

  it('classifies a log past the hard read ceiling as overflowed WITHOUT reading it', () => {
    // A log can grow past V8's ~512 MiB string limit between polls; reading it
    // then throws ERR_STRING_TOO_LONG out of the loop. The poll loop must stat
    // first and stop unread past MAX_READ_BYTES. A sparse file gives the
    // apparent size (300 MiB > the 256 MiB ceiling) without the bytes; the
    // proof it was never read is that `output` is empty rather than the
    // trimmed tail a read would have produced.
    // ポーリングの間にログが V8 の文字列上限（約 512 MiB）を超えることがあり、そのまま読むと ERR_STRING_TOO_LONG がループの外へ投げられる。
    // ポーリングのループは先に stat でサイズを確認し、MAX_READ_BYTES を超えていれば読まずに止める必要がある。
    // スパースファイルを使えば、実際のバイトなしに見かけのサイズ（300 MiB > 上限 256 MiB）だけを作れる。
    // 読まれなかった証拠は、`output` が（読んでいれば得られたはずの）切り詰めた末尾ではなく空であることである。
    const dir = mkdtempSync(join(tmpdir(), 'drv-huge-'));
    const log = join(dir, 'drive.log');
    const exec = (cmd: string, args: string[]): ExecResult => {
      if (cmd === 'tmux' && args[0] === '-V') return ok();
      if (cmd === 'tmux' && args[2] === 'new-session') {
        writeFileSync(log, '');
        truncateSync(log, 300 * 1024 * 1024); // sparse: apparent size only （スパース: 見かけのサイズだけ）
        return ok();
      }
      return ok();
    };
    const r = runDrive({
      script: 'noisy',
      cwd: dir,
      readyTimeout: 1,
      timeout: 30,
      server: 'huge',
      exec,
      logPath: log,
    });
    rmSync(dir, { recursive: true, force: true });
    expect(r.outcome).toBe('overflowed');
    expect(r.exitCode).toBeNull(); // a stopped run never carries a verdict （止めた実行は結果を持たない）
    expect(r.output).toBe(''); // never read — not the 300 MiB (trimmed) tail （読んでいない。300 MiB の切り詰めた末尾でもない）
  });

  it('readCapped reads a file bounded by its size at open, not a concurrent writer', () => {
    // The load-bearing property: the read is bounded by the fstat AT open, so a
    // writer that appends after the fstat cannot enlarge the allocation into an
    // ERR_STRING_TOO_LONG throw. A sparse file grown past the cap after this
    // handle opened would still stat over-cap here, so this pins the two
    // reachable outcomes directly: a normal read, an absent read, and an
    // over-cap file classified overflow WITHOUT allocating it.
    // 肝心な性質は、読み込み量が open 時点の fstat で決まること。fstat の後に追記する書き手がいても、確保するメモリが増えて
    // ERR_STRING_TOO_LONG になることはない。このハンドルを開いた後に上限を超えたスパースファイルも、ここでは stat で上限超えと出るので、
    // 到達可能な結果を直接確かめる。通常の読み込み、存在しないファイルの読み込み、そして上限超えのファイルをメモリ確保せずに overflow と分類すること。
    // 【注意: 実装との差異】英文は「two reachable outcomes」と書いているが、続けて挙げているのは 3 つ（通常・不在・上限超え）。
    const dir = mkdtempSync(join(tmpdir(), 'drv-cap-'));
    const small = join(dir, 'small.log');
    writeFileSync(small, 'hello');
    expect(readCapped(small, 1024)).toEqual({ overflow: false, text: 'hello' });
    // Absent file: an empty snapshot, never an overflow.
    // ファイルがない場合は空のスナップショットで、overflow にはしない。
    expect(readCapped(join(dir, 'missing.log'), 1024)).toEqual({
      overflow: false,
      text: '',
    });
    // Over the cap: overflow, and the bytes are never allocated (empty text).
    // 上限超え: overflow とし、バイトは確保しない（text は空）。
    const huge = join(dir, 'huge.log');
    writeFileSync(huge, '');
    truncateSync(huge, 300 * 1024 * 1024); // sparse （スパースファイル）
    expect(readCapped(huge, 256 * 1024 * 1024)).toEqual({
      overflow: true,
      text: '',
    });
    // Exactly AT the cap is allowed (boundary is strictly greater-than).
    // 上限ちょうどは許される（境界判定は「より大きい」の厳密な比較）。
    writeFileSync(small, 'abc');
    expect(readCapped(small, 3)).toEqual({ overflow: false, text: 'abc' });
    rmSync(dir, { recursive: true, force: true });
  });

  it("drive's own --ready probe is bounded by the remaining budget and killed with SIGKILL (R15-3)", () => {
    // The same contract ab-drive's probeOnce carries: without the budget a
    // hanging probe spends the fixed 30s default per call (any --ready-timeout
    // under 30s is overrun by one probe); without SIGKILL a TERM-trapping probe
    // is waited on by spawnSync forever, hanging the CLI with no report.
    // ab-drive の probeOnce と同じ契約。残り時間による制限がないと、ハングした確認は 1 回ごとに既定の 30 秒を使う
    // （30 秒未満の --ready-timeout は 1 回の確認で超過する）。SIGKILL でないと、TERM を trap する確認を spawnSync が永久に待ち、
    // CLI が報告もなくハングする。
    // 【補足】exec の第 4・第 5 引数（timeoutMs, killSignal）を記録し、毎回 SIGKILL かつ 5 秒以下で呼ばれたかを確かめる。
    // R15-3 などはレビュー指摘の通し番号と思われる【推測】。
    const seen: Array<{ timeoutMs?: number; killSignal?: NodeJS.Signals }> = [];
    const dir = mkdtempSync(join(tmpdir(), 'drv-ready-'));
    const exec = (
      cmd: string,
      args: string[],
      _input?: string,
      timeoutMs?: number,
      killSignal?: NodeJS.Signals,
    ): ExecResult => {
      if (cmd === 'bash' && args[1] === 'true') {
        seen.push({ timeoutMs, killSignal });
      }
      return ok();
    };
    runDrive({
      script: 'noop',
      cwd: dir,
      ready: 'true',
      readyTimeout: 5,
      timeout: 0, // one poll, then timed-out — we only care about the probe （1 回ポーリングして timed-out。確認したいのは準備確認だけ）
      server: 'ready-budget',
      exec,
      logPath: join(dir, 'drive.log'),
    });
    rmSync(dir, { recursive: true, force: true });
    expect(seen.length).toBeGreaterThan(0); // the probe really ran （確認が実際に実行された）
    for (const s of seen) {
      expect(s.killSignal).toBe('SIGKILL');
      expect(s.timeoutMs).toBeGreaterThan(0);
      expect(s.timeoutMs).toBeLessThanOrEqual(5_000); // ≤ --ready-timeout, not 30s （--ready-timeout 以下であり、30 秒ではない）
    }
  });

  it('refuses a non-finite or non-positive time budget up front instead of throwing (R15-2)', () => {
    // The readiness probe's budget goes to spawnSync's `timeout`, validated as
    // an unsigned integer: NaN (yargs on `--ready-timeout abc`), Infinity and
    // a fraction would throw ERR_OUT_OF_RANGE out of the ready loop into the
    // handler catch-all — exit 1, no report. ab-drive already refuses these.
    // 準備確認の時間予算は spawnSync の `timeout` に渡され、符号なし整数として検証される。NaN（yargs が `--ready-timeout abc` を
    // 解析した結果）、Infinity、小数をそのまま渡すと、ERR_OUT_OF_RANGE が準備ループからハンドラーの包括的な catch まで投げられ、
    // 報告なしの終了コード 1 になる。ab-drive はすでにこれらを拒否している。
    // 【注意: 実装との差異】テスト名は「non-positive（0 以下）」を拒否するとあるが、実装（drive.ts の `!Number.isFinite(v) || v < 0`）と
    // 下のコメントのとおり 0 は受け入れ、拒否するのは非有限値と負の値だけ。小数は拒否せず整数に切り詰める。
    const dir = mkdtempSync(join(tmpdir(), 'drv-budget-'));
    const exec = (cmd: string, args: string[]): ExecResult => {
      if (cmd === 'tmux' && args[0] === '-V') return ok();
      return ok();
    };
    // 0 is a legitimate "one poll" budget the suite itself uses; 1e306 is
    // finite and merely clamped. Only non-finite and negative are refused.
    // 0 はこのテストスイート自身も使う正当な「1 回だけポーリング」の予算であり、1e306 は有限なので上限に丸められるだけ。
    // 拒否するのは非有限値と負の値だけ。
    for (const readyTimeout of [NaN, Infinity, -1]) {
      const r = runDrive({
        script: 'noop',
        cwd: dir,
        ready: 'true',
        readyTimeout,
        timeout: 1,
        server: 'budget',
        exec,
        logPath: join(dir, 'drive.log'),
      });
      expect(r.outcome).toBe('unavailable');
      expect(r.note).toContain('--ready-timeout');
    }
    // A fractional budget must be truncated, not passed through.
    // 小数の予算はそのまま渡さず、整数に切り詰めなければならない。
    const seen: number[] = [];
    runDrive({
      script: 'noop',
      cwd: dir,
      ready: 'true',
      readyTimeout: 0.5,
      timeout: 0,
      server: 'frac',
      exec: (cmd, args, _i, timeoutMs) => {
        if (cmd === 'bash' && args[1] === 'true' && timeoutMs !== undefined) {
          seen.push(timeoutMs);
        }
        return ok();
      },
      logPath: join(dir, 'drive.log'),
    });
    rmSync(dir, { recursive: true, force: true });
    for (const t of seen) expect(Number.isInteger(t)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'a FIFO planted at the sentinel path cannot hang the poll loop (R15-6)',
    () => {
      // The sentinel is arm-controlled like the log; a bare blocking read on a
      // writer-less FIFO would block forever, past --timeout, with the finally
      // never reached. Read through readCapped: non-blocking, non-file → "no
      // sentinel yet" → the run times out normally.
      // 番兵ファイルもログと同様、実行される側（arm）が操作できる。書き手のいない FIFO（名前付きパイプ）を素朴にブロッキング読み込みすると、
      // --timeout を過ぎても永久にブロックし、finally にも到達しない。readCapped 経由で読めば、非ブロッキングで通常ファイルでないものは
      // 「番兵はまだない」とみなされ、実行は通常どおりタイムアウトする。
      const dir = mkdtempSync(join(tmpdir(), 'drv-fifo-'));
      const workDir = join(tmpdir(), 'qwen-review-drive-fifo-sentinel');
      const exec = (cmd: string, args: string[]): ExecResult => {
        if (cmd === 'tmux' && args[0] === '-V') return ok();
        if (cmd === 'tmux' && args[2] === 'new-session') {
          mkdirSync(workDir, { recursive: true });
          rmSync(join(workDir, 'drive.rc'), { force: true });
          spawnSync('mkfifo', [join(workDir, 'drive.rc')]);
          return ok();
        }
        return ok();
      };
      const started = Date.now();
      const r = runDrive({
        script: 'noop',
        cwd: dir,
        readyTimeout: 1,
        timeout: 0,
        server: 'fifo-sentinel',
        exec,
        logPath: join(dir, 'drive.log'),
      });
      rmSync(dir, { recursive: true, force: true });
      rmSync(workDir, { recursive: true, force: true });
      expect(r.outcome).toBe('timed-out'); // returned — did not block on the FIFO （戻ってきた。FIFO でブロックしなかった）
      expect(r.exitCode).toBeNull();
      expectWithinLatencyBudget(Date.now() - started, 10_000);
    },
  );

  it('readCapped returns an empty snapshot for a non-regular file (R14-5)', () => {
    // An untrusted arm can swap its log for a DIRECTORY (`rm log; mkdir log`).
    // openSync succeeds, fstat reports a dir, and readSync would throw EISDIR
    // out of the poll loop into the handler catch-all — the run's report lost.
    // The isFile guard treats it as an empty snapshot instead of throwing.
    // 信頼できない実行側は、ログをディレクトリに差し替えられる（`rm log; mkdir log`）。openSync は成功し、fstat はディレクトリと返し、
    // readSync は EISDIR をポーリングループからハンドラーの包括的な catch へ投げるので、その実行の報告が失われる。
    // isFile の検査により、例外を投げる代わりに空のスナップショットとして扱う。
    const dir = mkdtempSync(join(tmpdir(), 'drv-dircap-'));
    const asDir = join(dir, 'log');
    mkdirSync(asDir);
    expect(readCapped(asDir, 1024)).toEqual({ overflow: false, text: '' });
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('--capture', () => {
  // The address a service BOUND is not the address it was asked for. `qwen
  // serve` handed a taken port prints `port 8931 is in use, trying 8932...`
  // and listens on the next one; a caller that keeps addressing 8931 reads a
  // different, stale process for the rest of the run while the drive completes
  // and looks clean. These pin the one thing that makes that detectable: the
  // value in the report came out of this run's own output.
  // サービスが実際に待ち受けた（bind した）アドレスは、指定したアドレスと同じとは限らない。使用中のポートを渡された `qwen serve` は
  // `port 8931 is in use, trying 8932...` と出力して次のポートで待ち受ける。8931 に接続し続ける呼び出し側は、残りの実行中ずっと
  // 別の古いプロセスを読むことになり、それでも実行は完了して問題なく見える。以下のテストは、これを検出可能にする唯一の性質、
  // つまり「報告の値はこの実行自身の出力から取り出したものである」ことを確かめる。
  // 【補足】--capture は `名前=正規表現` の形式で、ログから値（第 1 グループ、なければ一致全体）を抜き出して report.captured に入れる。

  it('reports the address the service bound, not the one it was asked for', () => {
    const r = driveWithLog(
      [
        'port 8931 is in use, trying 8932...',
        'qwen serve listening on http://127.0.0.1:8932',
        'ready',
      ].join('\n'),
      {
        server: 'cap1',
        capture: ['baseUrl=listening on (http://\\S+)'],
      },
    );
    expect(r.outcome).toBe('completed');
    expect(r.captured).toEqual({ baseUrl: 'http://127.0.0.1:8932' });
    // The requested port appears in the log too; the capture must not be it.
    // 指定したポートもログに出ているが、取り出す値がそれであってはならない。
    expect(r.captured?.['baseUrl']).not.toContain('8931');
  });

  it('reads the UNTRIMMED log, so a value printed at startup survives a noisy run', () => {
    // `trimCapture` keeps the TAIL, and the line a service prints when it binds
    // is at the HEAD. Capturing from the report's `output` would lose exactly
    // the value this flag exists for — on the loudest runs, which are the ones
    // most likely to need it.
    // `trimCapture` は末尾を残すが、サービスが待ち受け開始時に出す行は先頭にある。報告の `output` から取り出すと、
    // このフラグの目的であるまさにその値を失ってしまう。しかも最も出力の多い、最もそれを必要とする実行で起きる。
    const head = 'listening on http://127.0.0.1:8432\n';
    const r = driveWithLog(head + 'x'.repeat(400_000), {
      server: 'cap2',
      capture: ['baseUrl=listening on (http://\\S+)'],
    });
    expect(r.truncated).toBe(true);
    expect(r.output).not.toContain('listening on');
    expect(r.captured).toEqual({ baseUrl: 'http://127.0.0.1:8432' });
  });

  it('names an unmatched pattern in the note instead of reporting a blank', () => {
    // null, never ''. A service that did not print what it was expected to
    // print is a different fact from one that printed nothing, and the note
    // has to say WHICH value a witness is about to quote by assumption.
    // 値は '' ではなく null にする。出力されるはずのものを出さなかったサービスと、何も出力しなかったサービスは別の事実であり、
    // note には、証言（witness）がどの値を推測で引用しようとしているかを明記しなければならない。
    const r = driveWithLog('started, but quietly\n', {
      server: 'cap3',
      capture: ['baseUrl=listening on (http://\\S+)', 'pid=pid=(\\d+)'],
    });
    expect(r.captured).toEqual({ baseUrl: null, pid: null });
    expect(r.note).toContain('"baseUrl"');
    expect(r.note).toContain('"pid"');
    expect(r.note).toContain('addressed by assumption');
  });

  it('phrases a miss neutrally when the pattern matched but its group did not', () => {
    // "no output matched" is falsified by a declared group that did not
    // participate: the pattern's text IS present in the log, and a reader
    // grepping for it would blame the extraction instead of the pattern.
    // 宣言したグループが一致に参加しなかった場合、「出力に一致しなかった」という表現は誤りになる。パターンの文字列はログに実在するので、
    // それを grep した読み手はパターンではなく抽出処理を疑ってしまう。
    const r = driveWithLog('b\n', {
      server: 'cap7',
      capture: ['v=(?:a(x))?b'],
    });
    expect(r.captured).toEqual({ v: null });
    expect(r.note).toContain('produced no value for "v"');
    expect(r.note).toContain(
      'the pattern never matched, or its group did not participate',
    );
    expect(r.note).not.toContain('no output matched');
  });

  it('captures on a drive that did NOT finish', () => {
    // A timed-out drive still bound its port, and that address is often what
    // explains where the rest of it went.
    // タイムアウトした実行でもポートは bind しており、そのアドレスが残りの挙動を説明する手がかりになることが多い。
    const r = driveWithLog('listening on http://127.0.0.1:9001\n', {
      server: 'cap4',
      capture: ['baseUrl=listening on (http://\\S+)'],
      finish: false,
    });
    expect(r.observed).toBe(false);
    expect(r.captured).toEqual({ baseUrl: 'http://127.0.0.1:9001' });
  });

  it('omits the field entirely when nothing was asked for', () => {
    // An empty object would claim a result set; a drive that asked for nothing
    // has none.
    // 空のオブジェクトは「結果の集合がある」と主張することになる。何も要求しなかった実行には結果の集合がない。
    const r = driveWithLog('anything\n', { server: 'cap5' });
    expect(r.captured).toBeUndefined();
    expect(r.note).not.toContain('--capture');
  });

  it('refuses a malformed pattern before starting anything', () => {
    // Discovering it after a 300-second drive costs the drive. `tmux -V` is
    // the first thing runDrive would otherwise touch, so its absence from the
    // log is the proof that nothing was started.
    // 300 秒の実行の後で発覚すると、その実行が無駄になる。`tmux -V` は runDrive が最初に呼ぶものなので、
    // 記録にそれがないことが、何も起動しなかった証拠になる。
    const seen: string[][] = [];
    const exec = (cmd: string, args: string[]): ExecResult => {
      seen.push([cmd, ...args]);
      return ok();
    };
    const r = runDrive({
      script: 's',
      cwd: '/tmp',
      readyTimeout: 1,
      timeout: 1,
      server: 'cap6',
      capture: ['baseUrl=[unclosed'],
      exec,
    });
    expect(r.outcome).toBe('unavailable');
    expect(r.note).toContain('not a valid regular expression');
    expect(r.note).toContain('Nothing was started.');
    expect(seen).toEqual([]);
  });

  it('rejects the whole set rather than dropping the bad entry', () => {
    // A silently dropped capture reports the others beside a missing key,
    // which reads as "the service never printed it" — the one meaning null is
    // reserved for.
    // 黙って 1 件を落とすと、他の値の横にキーが欠けた状態で報告され、「サービスがそれを出力しなかった」と読まれてしまう。
    // それは null だけに割り当てた意味である。
    // 【補足】拒否されるのは、数字で始まる名前、重複した名前、`=` のない指定、空のパターン、9 件以上（上限 8 件）の指定。
    const bad = parseCaptureSpecs(['ok=a', '9bad=b']);
    expect('error' in bad).toBe(true);
    expect(parseCaptureSpecs(['a=x', 'a=y'])).toHaveProperty('error');
    expect(parseCaptureSpecs(['noequals'])).toHaveProperty('error');
    expect(parseCaptureSpecs(['empty='])).toHaveProperty('error');
    expect(
      parseCaptureSpecs(Array.from({ length: 9 }, (_, i) => `n${i}=x`)),
    ).toHaveProperty('error');
  });

  it('refuses a bare --capture — an empty ask must not pass as no ask', () => {
    // A bare flag or an empty array expansion parses to [], and without a
    // rejection the drive runs to its timeout and reports identically to
    // never having asked — the one malformed shape that would escape the
    // rejects-rather-than-skips rule.
    // 値のないフラグや空配列の展開は [] として解析される。拒否しなければ実行はタイムアウトまで走り、何も要求しなかった場合と
    // 同じ報告になる。「飛ばさずに拒否する」という規則をすり抜けてしまう唯一の不正な形である。
    expect(parseCaptureSpecs([])).toHaveProperty('error');
    expect(parseCaptureSpecs(undefined)).toEqual({ specs: [] });
  });

  it('holds the length caps at their documented boundary', () => {
    // "A pattern of 1 to 200 characters" existed only in prose: deleting the
    // cap check survives the rest of this suite (mutation-verified).
    // 「パターンは 1〜200 文字」は文章にしか書かれていなかった。上限の検査を削除しても、このスイートの他のテストはすべて通る
    // （ミューテーションテストで確認済み）。
    // 【補足】名前の上限（ここでは n + 31 文字 = 32 文字まで可、33 文字で拒否）も同時に境界値で確かめている。
    expect('specs' in parseCaptureSpecs(['p=' + 'x'.repeat(200)])).toBe(true);
    expect(parseCaptureSpecs(['p=' + 'x'.repeat(201)])).toHaveProperty('error');
    expect('specs' in parseCaptureSpecs([`n${'a'.repeat(31)}=x`])).toBe(true);
    expect(parseCaptureSpecs([`n${'a'.repeat(32)}=x`])).toHaveProperty('error');
  });

  // 【補足】`名前=パターン` の分割は最初の `=` だけで行うので、パターン側に `=` を含められることを確認する。
  it('splits on the first = only, so a pattern may hold its own', () => {
    const parsed = parseCaptureSpecs(['port=listening=(\\d+)']);
    expect('specs' in parsed).toBe(true);
    if (!('specs' in parsed)) throw new Error('unreachable');
    expect(parsed.specs[0].name).toBe('port');
    expect(parsed.specs[0].re.source).toBe('listening=(\\d+)');
  });

  // 【補足】第 1 キャプチャグループがあればその値、なければ一致全体を返し、一致しなければ null を返すことを確認する。
  it('prefers group 1, falls back to the whole match', () => {
    const grouped = parseCaptureSpecs(['a=on (\\d+)']);
    const whole = parseCaptureSpecs(['a=on \\d+']);
    if (!('specs' in grouped) || !('specs' in whole))
      throw new Error('unreachable');
    expect(extractCaptures('on 42', grouped.specs)).toEqual({ a: '42' });
    expect(extractCaptures('on 42', whole.specs)).toEqual({ a: 'on 42' });
    expect(extractCaptures('nothing', grouped.specs)).toEqual({ a: null });
  });

  it('reads the FIRST match when a log holds several', () => {
    // The sentinel takes the LAST occurrence because its decoys come from the
    // driven script's own text; the value this flag exists for is printed
    // once, at startup. Two occurrences are not exotic — a wrapper echoing
    // the startup line, or a script that restarts the service — and the
    // last-match mutant passes the rest of this suite (mutation-verified).
    // 番兵が最後の出現を採るのは、紛らわしい偽物が実行スクリプト自身の出力から来るからである。一方、このフラグが対象とする値は
    // 起動時に 1 回だけ出力される。2 回出現するのは珍しくなく（起動行を echo するラッパーや、サービスを再起動するスクリプト）、
    // 最後の一致を採る変異版（mutant）でもこのスイートの他のテストは通ってしまう（ミューテーションテストで確認済み）。
    const parsed = parseCaptureSpecs(['baseUrl=listening on (http://\\S+)']);
    if (!('specs' in parsed)) throw new Error('unreachable');
    expect(
      extractCaptures(
        'listening on http://127.0.0.1:1\nlistening on http://127.0.0.1:2\n',
        parsed.specs,
      ),
    ).toEqual({ baseUrl: 'http://127.0.0.1:1' });
  });

  it("keeps an empty group-1 as '' — a printed empty value is a measurement", () => {
    // The ?? is what distinguishes it from null: the || mutant turns an
    // empty group-1 into the whole match and passes the rest of this suite
    // (mutation-verified).
    // null と区別しているのは `??` である。`||` に変えた変異版は空の第 1 グループを一致全体に置き換えてしまうが、
    // このスイートの他のテストは通ってしまう（ミューテーションテストで確認済み）。
    // 【補足】`??` は左辺が null/undefined のときだけ右辺を使い、`||` は空文字など偽値（falsy）でも右辺を使う。
    const parsed = parseCaptureSpecs(['v=value: (.*)']);
    if (!('specs' in parsed)) throw new Error('unreachable');
    expect(extractCaptures('value: ', parsed.specs)).toEqual({ v: '' });
  });

  it('caps each captured VALUE — the one channel no other cap covers', () => {
    // Extraction reads the UNTRIMMED log before trimCapture, so one group
    // could otherwise carry megabytes into the report — written to BOTH
    // stdout and the --out file — and the brief tells agents to quote
    // captured values in the witness.
    // 抽出は trimCapture より前に切り詰めていないログを読むので、上限がなければ 1 つのグループが数 MB を報告に持ち込めてしまう。
    // 報告は標準出力と --out ファイルの両方に書かれ、指示書はエージェントに取り出した値を証言に引用するよう指示している。
    const parsed = parseCaptureSpecs(['data=data=(.*)']);
    if (!('specs' in parsed)) throw new Error('unreachable');
    const out = extractCaptures(`data=${'d'.repeat(1_000_000)}`, parsed.specs);
    const v = out['data'] as string;
    expect(v.length).toBeLessThan(10_000);
    expect(v.startsWith('d'.repeat(4096))).toBe(true);
    expect(v).toContain('[truncated, 1000000 characters total]');
  });
});

// 【補足】drive.ts の JSDoc（docblock）に書かれた --capture の不変条件を、それぞれ専用のケースで確かめるグループ。
// specsOf() は parseCaptureSpecs() が成功した前提で specs を取り出すヘルパー。
describe('--capture: the invariants the docblocks claim', () => {
  const specsOf = (entries: string[]) => {
    const parsed = parseCaptureSpecs(entries);
    if (!('specs' in parsed))
      throw new Error(`unexpected error: ${parsed.error}`);
    return parsed.specs;
  };

  it('a declared group the match left unfilled is null, not the whole match', () => {
    // `m[1] ?? m[0]` reads as "group 1, or else the match", and for an OPTIONAL
    // group that is a silent substitution: the caller asked what `x` matched
    // and would receive the whole match under the same name, with nothing in
    // the report saying a different question had been answered.
    // `m[1] ?? m[0]` は「第 1 グループ、なければ一致全体」と読めるが、省略可能なグループではこれが黙った置き換えになる。
    // 呼び出し側は `x` が何に一致したかを尋ねたのに、同じ名前で一致全体を受け取り、別の問いに答えたことが報告のどこにも示されない。
    expect(extractCaptures('b', specsOf(['v=(?:a(x))?b']))).toEqual({
      v: null,
    });
    // ...while a pattern that declares NO group still yields the whole match.
    // ……一方、グループを 1 つも宣言しないパターンは引き続き一致全体を返す。
    expect(extractCaptures('b', specsOf(['v=(?:ax)?b']))).toEqual({ v: 'b' });
  });

  it('keeps an empty capture as "", which is a measurement, not an absence', () => {
    // The two are different claims and the report must not merge them: `null`
    // is "nothing was captured", `''` is "the group captured zero characters".
    // この 2 つは別の主張であり、報告で混同してはならない。`null` は「何も取り出せなかった」、`''` は「グループが 0 文字に一致した」。
    expect(extractCaptures('pid=abc', specsOf(['pid=pid=(\\d*)']))).toEqual({
      pid: '',
    });
    expect(extractCaptures('pid=abc', specsOf(['pid=pid=(\\d+)']))).toEqual({
      pid: null,
    });
  });

  it('takes the FIRST match, so a restart later in the log cannot rewrite it', () => {
    // Every other capture test has exactly one occurrence, where first and last
    // are the same value — which pins nothing about the rule the docblock
    // states. This one differs on purpose.
    // 他の取り出しのテストは出現が 1 回だけで、最初と最後が同じ値になるため、docblock が述べる規則について何も確かめていない。
    // このテストは意図的に最初と最後を異なる値にしている。
    const log = [
      'listening on http://127.0.0.1:8932',
      'restarting',
      'listening on http://127.0.0.1:9999',
    ].join('\n');
    expect(extractCaptures(log, specsOf(['u=listening on (\\S+)']))).toEqual({
      u: 'http://127.0.0.1:8932',
    });
  });

  it('rejects a pattern past the length cap, not just an empty one', () => {
    // The cap's lower bound was pinned and its upper bound was not, so the
    // number could drift to anything without a test noticing.
    // 上限検査の下限は確かめていたが上限は確かめていなかったため、数値が何に変わってもテストが気付けなかった。
    expect(parseCaptureSpecs([`v=${'a'.repeat(200)}`])).toHaveProperty('specs');
    expect(parseCaptureSpecs([`v=${'a'.repeat(201)}`])).toHaveProperty('error');
  });
});

// 【補足】出力の先頭を切り詰めた（head-trim）ことと --capture の結果が矛盾して見えないよう、note に整合の説明を入れるかを検証するグループ。
// 説明は完了した実行で切り詰めが起きたときだけ入れ、overflowed / timed-out / 切り詰めなしでは入れない。
describe('--capture and the head-trim are reconciled in the note', () => {
  it('says captures survive the trim, for the matched and the missed alike', () => {
    // Without this the report reads as a self-contradiction: "early output is
    // missing" sits directly beside a value that came OUT of the missing head,
    // and beside a null the reader would reasonably blame the trim for.
    // これがないと報告は自己矛盾に見える。「前半の出力は欠けている」という記述のすぐ横に、その欠けた先頭から取り出した値が並び、
    // さらに読み手がもっともな理由で切り詰めのせいだと考える null も並ぶからである。
    const r = driveWithLog(
      `listening on http://127.0.0.1:8432\n${'x'.repeat(400_000)}`,
      {
        server: 'trim1',
        capture: ['baseUrl=listening on (\\S+)', 'pid=pid=(\\d+)'],
      },
    );

    expect(r.truncated).toBe(true);
    expect(r.captured).toEqual({
      baseUrl: 'http://127.0.0.1:8432',
      pid: null,
    });
    // the trim clause, the reconciliation, and the named miss — in that order
    // 切り詰めの記述、整合の説明、名前付きの未取得、の順に並ぶこと
    expect(r.note).toContain('trimmed at the head');
    expect(r.note).toContain('--capture reads the untrimmed log');
    expect(r.note).toContain('"pid"');
    expect(r.note.indexOf('trimmed at the head')).toBeLessThan(
      r.note.indexOf('--capture reads the untrimmed log'),
    );
    expect(r.note.indexOf('--capture reads the untrimmed log')).toBeLessThan(
      r.note.indexOf('"pid"'),
    );
  });

  it('scopes the reconciliation to completed drives', () => {
    // The clause points at "the head-trim above" — emitted only in the
    // completed note — and claims "the whole run". An overflowed drive was
    // stopped at the log cap, so extraction never saw past it and a null
    // there is NOT a miss against the whole run; the clause must not fire.
    // この説明文は「上の先頭切り詰め」（完了時の note にだけ出る）を指し、「実行全体」について述べている。overflowed の実行は
    // ログ上限で止められたので、抽出はそれより先を見ておらず、そこでの null は実行全体に対する未取得ではない。したがって説明文を出してはならない。
    const r = driveWithLog('x'.repeat(9 * 1024 * 1024), {
      server: 'trim3',
      capture: ['baseUrl=listening on (\\S+)'],
      finish: false,
    });
    expect(r.outcome).toBe('overflowed');
    expect(r.truncated).toBe(true);
    expect(r.captured).toEqual({ baseUrl: null });
    expect(r.note).not.toContain('--capture reads the untrimmed log');
  });

  it('stays silent on a timed-out drive too', () => {
    // The run had not ended either, so the same two claims do not hold.
    // この実行も終わっていないので、同じ 2 つの主張は成り立たない。
    const r = driveWithLog(
      `listening on http://127.0.0.1:9001\n${'x'.repeat(400_000)}`,
      {
        server: 'trim4',
        capture: ['baseUrl=listening on (\\S+)'],
        finish: false,
      },
    );
    expect(r.outcome).toBe('timed-out');
    expect(r.truncated).toBe(true);
    expect(r.note).not.toContain('--capture reads the untrimmed log');
  });

  it('adds no reconciliation when nothing was trimmed', () => {
    // The clause is scoped to the case it explains; a short log gets no
    // sentence about a trim that did not happen.
    // 説明文は、それが説明する場合に限って出す。短いログには、起きていない切り詰めについての文を付けない。
    const r = runDrive({
      script: 's',
      cwd: '/tmp',
      readyTimeout: 1,
      timeout: 0,
      server: 'trim2',
      capture: ['v=nope'],
      exec: harness({}).exec,
    });
    expect(r.truncated).toBe(false);
    expect(r.note).not.toContain('--capture reads the untrimmed log');
  });
});

describe("the verify brief's bound-address recipe actually captures", () => {
  // The recipe is what agents copy, and a recipe that cannot work is worse
  // than none: measured on the first version of it, the service was redirected
  // to a file of its own, so `captured.baseUrl` came back null on every
  // faithful run while the miss note said the value "was never measured".
  //
  // So this runs the brief's OWN text rather than a retyped copy — the script
  // body and the capture pattern are both extracted from it — under the same
  // redirect contract runDrive imposes (`bash <script> > <log> 2>&1`). No tmux
  // is involved: what broke was the shell, and the shell is what this drives.
  // この手順（recipe）はエージェントがそのまま写すものであり、動かない手順はないより悪い。最初の版で測ったところ、
  // サービスの出力が専用のファイルにリダイレクトされていたため、忠実に実行しても毎回 `captured.baseUrl` が null になり、
  // 未取得の note は値が「一度も測定されなかった」と述べていた。
  //
  // そこでこのテストは書き写したものではなく指示書自身の文面を実行する（スクリプト本体と取り出しパターンの両方を指示書から抽出する）。
  // 実行は runDrive が課すのと同じリダイレクトの取り決め（`bash <script> > <log> 2>&1`）で行う。
  // tmux は使わない。壊れていたのはシェルであり、ここで動かすのもシェルだからである。
  // 【補足】BRIEFS.verify は lib/agent-briefs.ts にある検証担当向け指示書の各節（文字列）。
  const briefText = () =>
    Object.values(BRIEFS.verify)
      .filter((v): v is string => typeof v === 'string')
      .join('\n\n');

  const recipe = () => {
    const text = briefText();
    const start = text.indexOf("--capture 'baseUrl=");
    expect(start).toBeGreaterThan(-1);
    const fence = text.indexOf('```', start);
    const body = text.slice(text.lastIndexOf('```bash', start), fence);
    const pattern = /--capture '([^']+)'/.exec(body)?.[1];
    const script = /--script '([\s\S]*?)'\s*$/m.exec(body)?.[1];
    // If either is missing the brief no longer teaches the recipe at all,
    // which is a change this test exists to make somebody notice.
    // どちらかが欠けていれば、指示書はもはやこの手順を教えていない。それこそ、このテストが誰かに気付かせるために存在する変更である。
    expect(pattern).toBeTruthy();
    expect(script).toBeTruthy();
    return { pattern: pattern as string, script: script as string };
  };

  // 【補足】指定したコマンドが PATH 上にあるかを `command -v` で調べるヘルパー。curl/mktemp がない環境ではテストを飛ばす。
  const have = (bin: string) =>
    spawnSync('sh', ['-lc', `command -v ${bin}`]).status === 0;

  it.skipIf(!have('curl') || !have('mktemp'))(
    "puts the service's own address in the drive log, not the response body",
    async () => {
      const { pattern, script } = recipe();
      const dir = mkdtempSync(join(tmpdir(), 'drv-recipe-'));
      // A service whose RESPONSE BODY also carries a listening-on line: if the
      // capture came from the request rather than the service, this is the
      // address it would report, and the assertion below would catch it.
      // レスポンス本文にも listening-on の行を含むサービス。取り出した値がサービスではなくリクエストの結果から来ていれば、
      // 報告されるのはこのアドレス（59999）になり、下の検証で検出できる。
      const svc = join(dir, 'svc.mjs');
      writeFileSync(
        svc,
        [
          "import http from 'node:http';",
          "const s=http.createServer((_q,r)=>{r.writeHead(200);r.end('listening on http://127.0.0.1:59999\\n')});",
          "s.listen(0,'127.0.0.1',()=>console.log(`svc listening on http://127.0.0.1:${s.address().port}`));",
          'setTimeout(()=>process.exit(0),5000);',
        ].join('\n'),
      );

      const filled = script
        .replace(
          '<start the service; --port 0 wherever it allows one>',
          `${JSON.stringify(process.execPath)} ${JSON.stringify(svc)}`,
        )
        .replace('<the endpoint the claim is about>', 'whatever');
      const scriptPath = join(dir, 'recipe.sh');
      writeFileSync(scriptPath, filled);
      const logPath = join(dir, 'drive.log');

      // Exactly what runDrive does with the script it is given.
      // runDrive が渡されたスクリプトに対して行うことと全く同じ。
      const ran = spawnSync(
        'bash',
        ['-lc', `bash ${shellQuote(scriptPath)} > ${shellQuote(logPath)} 2>&1`],
        { cwd: dir, timeout: 30_000, encoding: 'utf8' },
      );
      // Thrown rather than asserted so the shell's own stderr reaches the
      // failure message — a recipe that dies takes its reason with it.
      // expect ではなく例外を投げ、シェル自身の標準エラーが失敗メッセージに含まれるようにする。失敗した手順はその理由も一緒に示す。
      if (ran.status !== 0) {
        throw new Error(`the recipe exited ${ran.status}: ${ran.stderr}`);
      }

      // `pattern` already carries its `name=` prefix, straight from the brief.
      // `pattern` は指示書から直接取ったもので、すでに `name=` の接頭辞を含んでいる。
      const parsed = parseCaptureSpecs([pattern]);
      if (!('specs' in parsed)) throw new Error(parsed.error);
      const captured = extractCaptures(
        readFileSync(logPath, 'utf8'),
        parsed.specs,
      );

      // The whole point: a value, and the SERVICE's value.
      // 要点: 値が取れていること、そしてそれがサービス自身の値であること。
      expect(captured['baseUrl']).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(captured['baseUrl']).not.toContain('59999');
      // ...and the recipe left nothing behind in the working directory.
      // ……そして手順が作業ディレクトリに何も残していないこと。
      expect(
        readdirSync(dir).filter((f) => f.endsWith('.log') && f !== 'drive.log'),
      ).toEqual([]);

      // On Windows the backgrounded service keeps the working directory
      // busy (EBUSY) until its self-exit timer fires; retry the removal
      // until the handle is released.
      // Windows ではバックグラウンドのサービスが自身の終了タイマーが発火するまで作業ディレクトリを使用中（EBUSY）にするので、
      // ハンドルが解放されるまで削除を再試行する（250ms 間隔で最大 40 回）。
      for (let attempt = 0; ; attempt++) {
        try {
          rmSync(dir, { recursive: true, force: true });
          break;
        } catch (error) {
          if (attempt >= 40) throw error;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
    },
  );
});

describe('--capture reaches runDrive through the real CLI seam', () => {
  // The handler casts `argv as unknown as DriveArgs`, which type-checks
  // whatever the option is called. Rename `DriveArgs.capture` — or the yargs
  // option — and `--capture` silently stops working end to end while every
  // runDrive test above stays green and tsc exits 0. This drives the real
  // builder with a real flag string and asserts the value lands in the report
  // the handler prints.
  // ハンドラーは `argv as unknown as DriveArgs` とキャストしており、オプション名が何であっても型チェックを通ってしまう。
  // `DriveArgs.capture` か yargs のオプションの名前を変えると、上の runDrive のテストはすべて成功し tsc も 0 で終わるのに、
  // `--capture` は端から端まで黙って動かなくなる。このテストは本物の builder に本物のフラグ文字列を与え、
  // 値がハンドラーの出力する報告に届くことを確かめる。
  it('parses the flag and the captured value reaches the printed report', async () => {
    const { default: yargs } = await import('yargs');
    const { dir, logPath, workDir, exec } = driveExec({
      server: 'seam1',
      logText: 'listening on http://127.0.0.1:8932\n',
    });

    const argv = (
      yargs([
        'drive',
        '--script',
        'true',
        '--cwd',
        dir,
        '--server',
        'seam1',
        '--capture',
        'baseUrl=listening on (\\S+)',
      ]).command({
        ...driveCommand,
        handler: () => {},
      }) as unknown as { parseSync: () => Record<string, unknown> }
    ).parseSync();

    // The flag string reached the option name the handler reads.
    // フラグ文字列が、ハンドラーの読むオプション名まで届いた。
    expect(argv['capture']).toEqual(['baseUrl=listening on (\\S+)']);

    vi.mocked(writeStdoutLine).mockClear();
    const originalExit = process.exitCode;
    try {
      (driveCommand.handler as (a: unknown) => void)({
        ...argv,
        readyTimeout: 1,
        timeout: 30,
        exec,
        logPath,
      });
    } finally {
      process.exitCode = originalExit;
      rmSync(dir, { recursive: true, force: true });
      rmSync(workDir, { recursive: true, force: true });
    }

    const printed = vi.mocked(writeStdoutLine).mock.calls.at(-1)?.[0] as string;
    expect(JSON.parse(printed).captured).toEqual({
      baseUrl: 'http://127.0.0.1:8932',
    });
  });
});

// 【補足】タイムアウトした実行の出力は部分的な観測にすぎないので、observed=false とし、note で PARTIAL（部分的）と明示することを検証する。
describe('a partial observation is never presented as a whole one', () => {
  it('a timed-out drive sets observed=false and says the capture is partial', () => {
    const h = harness({});
    const r = runDrive({
      script: 'sleep 999',
      cwd: '/tmp',
      readyTimeout: 1,
      timeout: 0,
      server: 't7',
      exec: h.exec,
    });
    expect(r.observed).toBe(false);
    expect(r.exitCode).toBeNull();
    expect(r.note).toContain('PARTIAL');
    expect(r.note).toContain('not evidence that the run produced nothing');
  });
});

describe('drive warns when the bundle is not built from these sources', () => {
  // The wiring is what is under test: the notice derives from
  // `process.argv[1]` and leaves through `writeStderrLineSafe` BEFORE
  // `runDrive` runs — a missing seam there would ship while every `runDrive`
  // test above stayed green. tmux is gated off through the exec seam, so the
  // drive itself goes nowhere and nothing real is spawned.
  // ここで検証するのは配線である。通知は `process.argv[1]` から導かれ、`runDrive` の実行より前に `writeStderrLineSafe` から出力される。
  // そこが繋がっていなくても、上の `runDrive` のテストはすべて成功したまま出荷されてしまう。tmux は exec の差し替え口で
  // 使えない状態にしているので、実行自体はどこにも進まず、本物のプロセスは何も起動しない。
  // 【補足】古いバンドル（ビルド済み dist/cli.js がソースと一致しない）で検証すると、修正前のコードを測ってしまう。
  // lib/stale-bundle.ts がソースのダイジェストとバンドル横のスタンプを比べ、不一致なら警告する。
  let repo: string;
  let argv1: string;

  const exec = (cmd: string, args: string[]): ExecResult =>
    cmd === 'tmux' && args[0] === '-V'
      ? { status: 1, stdout: '', stderr: '' }
      : { status: 0, stdout: '', stderr: '' };

  // Real bindings by construction: this file never mocks `node:fs`.
  // このファイルは `node:fs` をモックしないので、構造上これらは本物の関数である。
  const realFs = { mkdtempSync, mkdirSync, writeFileSync };

  beforeEach(() => {
    ({ repo, argv1 } = makeStaleBundleFixture(realFs, 'drive-stale-'));
    vi.mocked(writeStderrLineSafe).mockClear();
    vi.mocked(writeStdoutLine).mockClear();
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  const stamp = (digest: string) => stampDigest(realFs, repo, digest);
  const run = () => {
    const originalArgv = process.argv[1];
    const originalExit = process.exitCode;
    process.argv[1] = argv1;
    try {
      (driveCommand.handler as (a: unknown) => void)({
        script: 'true',
        cwd: repo,
        readyTimeout: 1,
        timeout: 1,
        server: 'wiring',
        exec,
        _: ['review', 'drive'],
      });
    } finally {
      process.argv[1] = originalArgv;
      process.exitCode = originalExit;
    }
  };

  it('warns when the stamp does not match the sources', () => {
    stamp(FOREIGN_DIGEST);
    run();
    expect(vi.mocked(writeStderrLineSafe).mock.calls[0]?.[0]).toContain(
      'NOT built from the review sources',
    );
    // …and BEFORE the first result: relocating the loop below `runDrive`
    // keeps every substring assertion green while the warning lands only once
    // the reviewer has already consumed results measured from the stale
    // bundle — the failure mode this check exists to prevent.
    // ……しかも最初の結果より前に出ること。警告のループを `runDrive` の後ろへ移しても部分文字列の検証はすべて通るが、
    // その場合、レビュー担当が古いバンドルで測った結果をすでに読んだ後で警告が届く。それこそこの検査が防ぐべき失敗である。
    expect(
      vi.mocked(writeStderrLineSafe).mock.invocationCallOrder[0],
    ).toBeLessThan(vi.mocked(writeStdoutLine).mock.invocationCallOrder[0]);
  });

  // 【補足】スタンプがソースのダイジェストと一致すれば何も出力しないことを確認する。
  it('says nothing when the stamp matches', () => {
    stamp(reviewSourcesDigest(repo, reviewSourceRoots(repo))!);
    run();
    expect(writeStderrLineSafe).not.toHaveBeenCalled();
  });

  it('says it could not check when sources exist but the stamp does not', () => {
    // The brief unmeasured form: the state of every existing checkout the
    // day this ships — sources on disk, no stamp beside the bundle yet.
    // 未測定を示す短い形式。これが出荷された日の既存チェックアウトはすべてこの状態になる（ソースはディスクにあるが、バンドルの横にスタンプはまだない）。
    run();
    const line = vi.mocked(writeStderrLineSafe).mock.calls[0]?.[0] as string;
    expect(line).toContain('could not check whether the bundle is current');
    expect(line).toContain('Rebuild with `npm run bundle` to record one.');
  });

  it('prints the one-line form — the full paragraph belongs to parse-args', () => {
    // One review can invoke `drive` many times, and each invocation prints
    // into an agent's tool output; the repeat keeps the trigger and the
    // remedy and drops the explanation.
    // 1 回のレビューで `drive` は何度も呼ばれ、そのたびにエージェントのツール出力に表示される。
    // 繰り返し出す版は、原因と対処だけを残して説明を省く。
    stamp(FOREIGN_DIGEST);
    run();
    const line = vi.mocked(writeStderrLineSafe).mock.calls[0]?.[0] as string;
    expect(line).toContain('NOT built from the review sources');
    expect(line).toContain('npm run bundle');
    expect(line).not.toContain('runs the BUILT bundle, not the working tree');
  });

  // 【補足】警告は診断情報であって関門ではないので、古いバンドルでも実行は続き報告が出力されることを確認する。
  it('still drives — the notice is a diagnostic, not a gate', () => {
    stamp(FOREIGN_DIGEST);
    run();
    expect(writeStdoutLine).toHaveBeenCalled();
  });
});
