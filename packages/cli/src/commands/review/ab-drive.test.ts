/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// What makes an A/B's difference evidence is exactly what these tests pin:
// same bytes on both arms (one script, digested and pinned to those bytes),
// two DISTINCT trees whose identity is re-checked at use, a shared upstream
// owned end to end — bail paths included, liveness read from the session and
// the sentinel together — and an `observed` gate that goes false the moment a
// difference could be the harness's. The asymmetric fixtures (one arm fails,
// only one arm's upstream dies, one capture trimmed) are here because the
// gate is a conjunction, and `&&` vs `||` only differ on the asymmetric
// inputs no symmetric fixture ever produces.
//
// 日本語
// A/B の差分を「証拠」たらしめるものこそ、これらのテストが固定（pin）している性質である:
// 両方の腕（arm）で同じバイト列（1 つのスクリプトをダイジェスト化し、そのバイト列に固定する）、
// 使用時に同一性を再確認される 2 つの「別々の」ツリー、最初から最後まで（途中で中止する経路も含めて）
// 所有される共有の上流（upstream）とその生存確認（セッションとセンチネルの両方から読む）、
// そして差分がハーネス由来の可能性が出た瞬間に false になる `observed` ゲート。
// 非対称なフィクスチャ（片方の腕だけ失敗、片方の腕の上流だけ死ぬ、片方のキャプチャだけ切り詰め）を
// 用意しているのは、ゲートが論理積（AND）だからである。`&&` と `||` の違いは、対称なフィクスチャでは
// 決して現れない非対称な入力でしか検出できない。
//
// 【補足】このファイルの役割: `qwen review ab-drive`（./ab-drive.ts の runAbDrive / abDriveCommand）のテスト。
// 大部分は exec（tmux / bash の呼び出し）を差し替える偽ハーネス harness() を使い、実際の tmux を起動せずに
// セッションの生死・センチネル・ログ・準備完了プローブを自在に演じさせて、レポートの observed / note / 各腕の
// outcome を検証する。後半には実際の tmux と bash を使うエンドツーエンドのテストもある（tmux が無ければスキップ）。

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { abDriveCommand, runAbDrive, type AbDriveArgs } from './ab-drive.js';
import { DRIVE_SENTINEL, LOG_MAX_BYTES, type ExecResult } from './drive.js';
import {
  ignoreBrokenPipe,
  writeStdoutLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import { arePermissionBitsEnforced } from '../../test-utils/permission-bits.js';

vi.mock('../../utils/stdioHelpers.js', () => ({
  ignoreBrokenPipe: vi.fn(),
  writeStdoutLine: vi.fn(),
  writeStdoutLineSafe: vi.fn(),
  writeStderrLine: vi.fn(),
  writeStderrLineSafe: vi.fn(),
}));

// Every fixture path this suite creates, removed at the end — a suite that
// leaks a directory per test grows /tmp without bound across local runs and
// CI shards.
// このスイートが作るフィクスチャのパスはすべて最後に削除する。
// テストごとにディレクトリを漏らすスイートは、ローカル実行や CI のシャードを重ねるたびに /tmp を際限なく膨らませる。
const tmpDirs: string[] = [];
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

// Clear the stdio-helper mocks per test: they have no auto-clear, so
// `toHaveBeenCalled` / `.mock.calls.at(-1)` would otherwise read across
// prior tests' handler calls and pass vacuously.
// stdio ヘルパーのモックはテストごとにクリアする。自動クリアされないため、
// そのままだと `toHaveBeenCalled` や `.mock.calls.at(-1)` が以前のテストの handler 呼び出しまで読んでしまい、
// 実質何も検証せずに通ってしまう。
beforeEach(() => {
  vi.clearAllMocks();
});

// 【補足】exec の戻り値（ExecResult）を作る小さなヘルパー。ok は終了コード 0、fail は 1。
const ok = (stdout = ''): ExecResult => ({ status: 0, stdout, stderr: '' });
const fail = (stderr = ''): ExecResult => ({ status: 1, stdout: '', stderr });

// 【補足】runAbDrive に渡す最小限の引数を作り、テストごとの差分だけを overrides で上書きする。
// Partial<T> は T の全プロパティを省略可能にするユーティリティ型。タイムアウトはすべて 1 秒と短くしてある。
function baseArgs(overrides: Partial<AbDriveArgs>): AbDriveArgs {
  return {
    script: 'true',
    // Two distinct trees on purpose — the command refuses a self-comparison.
    // 意図的に 2 つの別々のツリーを使う。同じツリー同士の比較はコマンドが拒否するため。
    armA: tempDir('ab-arm-a-'),
    armB: tempDir('ab-arm-b-'),
    readyTimeout: 1,
    timeout: 1,
    sharedReadyTimeout: 1,
    sharedOnce: false,
    server: `t-${process.pid}`,
    ...overrides,
  };
}

/**
 * A fake tmux + shell that plays the run's own file protocol back at it. The
 * per-phase directories are mkdtemp'd by the code under test, so the harness
 * learns each phase's sentinel/log paths the only honest way: by parsing the
 * shell line the session was started with. "This session completed" is faked
 * by writing the sentinel file, "this script hangs" by withholding it, "this
 * upstream died at birth" by writing the SHARED sentinel, and "this upstream
 * was SIGKILLed / exec'd away" by failing `has-session` while writing no
 * sentinel at all. Probes are matched by a marker substring plus the AB_ARM
 * the poll command exports, so one harness can fail exactly one arm's probe.
 *
 * 日本語
 * 実行自身のファイルプロトコルをそのまま演じ返す、偽の tmux + シェル。
 * フェーズごとのディレクトリはテスト対象のコードが mkdtemp で作るので、ハーネスが各フェーズの
 * センチネル/ログのパスを知る唯一の正当な方法は、セッション起動時のシェル行を解析することである。
 * 「このセッションが完了した」はセンチネルファイルを書くことで、「このスクリプトはハングする」はそれを書かないことで、
 * 「この上流は起動直後に死んだ」は共有側のセンチネルを書くことで、
 * 「この上流は SIGKILL された / exec で別プロセスに置き換わった」はセンチネルを一切書かずに `has-session` を失敗させることで演じる。
 * プローブはマーカー文字列と、ポーリングコマンドが export する AB_ARM の組で照合するので、
 * 1 つのハーネスでちょうど片方の腕のプローブだけを失敗させられる。
 * 【補足】戻り値の exec を runAbDrive の args.exec に渡すと、本来 spawnSync で実行される tmux / bash 呼び出しが
 * すべてここに来る。log には全呼び出しが記録され、events() は new-session / kill-session の順序を取り出す。
 */
function harness(opts: {
  server: string;
  tmuxAvailable?: boolean;
  /** Shared sessions that die at birth: true = all of them, or a name list. （起動直後に死ぬ共有セッション。true なら全部、または名前の一覧） */
  deadShared?: boolean | string[];
  /** Sessions whose `has-session` probe fails (SIGKILL / exec'd daemon). （`has-session` 確認が失敗するセッション。SIGKILL されたか exec で置き換わったデーモン） */
  vanishedSessions?: string[];
  /** Sessions whose `new-session` fails outright. （`new-session` 自体が失敗するセッション） */
  failSessions?: string[];
  /** Probes that fail: matched by marker substring, optionally per arm. （失敗させるプローブ。マーカー文字列で照合し、腕ごとの指定も可） */
  failProbes?: Array<{ marker: string; arm?: 'a' | 'b' }>;
  /** Arm sessions whose sentinel never appears — a script that hangs. （センチネルが現れない腕のセッション。ハングするスクリプトの再現） */
  hang?: string[];
  /** Per-session exit code written into the fake sentinel (default 0). （偽センチネルに書くセッションごとの終了コード。既定は 0） */
  rcBySession?: Record<string, number>;
  /** Per-session log content (default `${name} output\n`). （セッションごとのログ内容） */
  logBySession?: Record<string, string>;
  /** Shared sessions whose rc is planted while the session stays alive. （セッションを生かしたまま rc を仕込む共有セッション） */
  plantSharedSentinel?: string[];
  /** Arm rc values planted WITHOUT ending the session (the leak shape). （セッションを終わらせずに仕込む腕の rc。漏れの形の再現） */
  plantArmRc?: Record<string, number>;
  /** Called when a session starts — the TOCTOU hook. （セッション開始時に呼ばれる。TOCTOU 検証用のフック） */
  onSession?: (name: string) => void;
  /**
   * Arm sessions whose log grows past MAX_READ_BYTES the moment the
   * completion gate asks has-session — a backgrounded log writer that
   * outlives the script body.
   *
   * 日本語
   * 完了ゲートが has-session を問い合わせた瞬間にログが MAX_READ_BYTES を超えて伸びる腕のセッション。
   * スクリプト本体より長生きする、バックグラウンドのログ書き込みプロセスの再現。
   */
  burstOnCompletion?: string[];
}) {
  const log: string[][] = [];
  const bashCmds: string[] = [];
  // Arm sessions that wrote a sentinel are "ended": a real wrapper's single
  // window closes when its shell exits, so `has-session` fails afterwards —
  // the second half of the completion gate. A hung arm keeps its session.
  // センチネルを書いた腕のセッションは「終了済み」とする。実際のラッパーの単一ウィンドウはシェル終了時に閉じるので、
  // その後の `has-session` は失敗する。これが完了ゲートの後半の条件。ハングした腕はセッションを保ち続ける。
  const endedSessions = new Set<string>();
  // Per-session log paths recovered at new-session time, for options that act
  // on a session's log after the drive has started. `bursted` keeps the growth
  // to one per session even though has-session is polled.
  // new-session 時に復元したセッションごとのログパス。ドライブ開始後にセッションのログへ作用するオプション用。
  // `bursted` は、has-session が繰り返しポーリングされてもログの増加をセッションごとに 1 回に抑える。
  const logPaths = new Map<string, string>();
  const bursted = new Set<string>();
  // Is a shared instance currently serving? The shared-readiness probe
  // ('SHPROBE') reflects this. A per-arm instance normally stops serving when
  // its session is killed; `sharedSurvivesTeardown` models a detached daemon
  // that keeps serving past kill-session (R7-7).
  // 共有インスタンスが現在サービス中か。共有側の準備完了プローブ（'SHPROBE'）はこれを反映する。
  // 腕ごとのインスタンスは通常、セッションが kill されるとサービスを止める。`sharedSurvivesTeardown` は、
  // kill-session 後もサービスを続けるデタッチ済みデーモンを再現する（R7-7）。
  // 【注意: 実装との差異】このハーネスには `sharedSurvivesTeardown` オプションは存在せず、kill-session で常に sharedServing=false になる。
  let sharedServing = false;
  const sharedDies = (name: string) =>
    opts.deadShared === true ||
    (Array.isArray(opts.deadShared) && opts.deadShared.includes(name));
  const exec = (cmd: string, args: string[]): ExecResult => {
    log.push([cmd, ...args]);
    if (cmd === 'tmux' && args[0] === '-V')
      return opts.tmuxAvailable === false ? fail() : ok('tmux 3.4');
    if (cmd === 'bash') {
      const probe = args[1] ?? '';
      bashCmds.push(probe);
      const arm = /AB_ARM=(a|b)/.exec(probe)?.[1];
      for (const f of opts.failProbes ?? []) {
        if (probe.includes(f.marker) && (!f.arm || f.arm === arm)) {
          return fail();
        }
      }
      if (probe.includes('SHPROBE')) return sharedServing ? ok() : fail();
      return ok();
    }
    if (cmd === 'tmux' && args[2] === 'has-session') {
      // Production targets sessions with tmux's exact-match `=<name>` form; the
      // harness keys on the bare name.
      // 本番コードは tmux の完全一致形式 `=<name>` でセッションを指定するが、ハーネスは素の名前をキーにする。
      const target = args[4].replace(/^=/, '');
      if (
        (opts.burstOnCompletion ?? []).includes(target) &&
        !bursted.has(target)
      ) {
        // Grow the log (sparse: apparent size only) BEFORE answering, so the
        // completion branch's post-sentinel ceiling re-check sees it.
        // 応答する前にログを伸ばす（スパースファイルなので見かけのサイズだけ）。
        // こうすると完了分岐でのセンチネル確認後の上限再チェックがそれを検出する。
        const logPath = logPaths.get(target);
        if (logPath !== undefined) {
          truncateSync(logPath, 300 * 1024 * 1024);
        }
        bursted.add(target);
      }
      if ((opts.vanishedSessions ?? []).includes(target)) return fail();
      // A dead-at-birth shared session has GONE — liveness is the session,
      // not a sentinel file (which the arm's own code could plant).
      // 起動直後に死んだ共有セッションは「消えている」。生存はセッションで判定し、
      // センチネルファイル（腕自身のコードが仕込めてしまう）では判定しない。
      if (target.startsWith('shared-') && sharedDies(target)) return fail();
      return endedSessions.has(target) ? fail() : ok();
    }
    if (cmd === 'tmux' && args[2] === 'kill-session') {
      const target = args[4].replace(/^=/, '');
      if (target.startsWith('shared-')) {
        sharedServing = false;
      }
      return ok();
    }
    if (cmd === 'tmux' && args[2] === 'new-session') {
      const name = args[5];
      if ((opts.failSessions ?? []).includes(name)) return fail('no server');
      // The phase dir is mkdtemp'd by the code under test; recover the
      // sentinel/log paths from the shell line itself.
      // フェーズのディレクトリはテスト対象のコードが mkdtemp で作るので、
      // センチネル/ログのパスはシェル行そのものから復元する。
      const shellLine = args[args.length - 1];
      const m = /bash '([^']+)' > '([^']+)'/.exec(shellLine);
      if (m) {
        const rcPath = m[1].replace(/\.sh$/, '.rc');
        const logPath = m[2];
        // Arms write their sentinel and end; shared sessions are governed by
        // has-session (a dead one is gone there), so they write no sentinel.
        // 腕はセンチネルを書いて終了する。共有セッションは has-session で管理される（死んだものはそこで消えている）ので、センチネルは書かない。
        if (name.startsWith('arm-') && !(opts.hang ?? []).includes(name)) {
          const rc = opts.rcBySession?.[name] ?? 0;
          writeFileSync(rcPath, `${DRIVE_SENTINEL} rc=${rc}\n`);
          endedSessions.add(name);
        }
        if (opts.plantArmRc && name in opts.plantArmRc) {
          // Plant an arm rc while the session stays alive (hung): the leak
          // the exitCode invariant guards against.
          // セッションは生かしたまま（ハング状態）腕の rc を仕込む。exitCode の不変条件が防ぐべき漏れの形。
          writeFileSync(
            rcPath,
            `${DRIVE_SENTINEL} rc=${opts.plantArmRc[name]}\n`,
          );
        }
        if ((opts.plantSharedSentinel ?? []).includes(name)) {
          // Plant a sentinel WITHOUT ending the session — the forgery shape.
          // セッションを終わらせずにセンチネルを仕込む。偽造の形の再現。
          writeFileSync(rcPath, `${DRIVE_SENTINEL} rc=0\n`);
        }
        if (name.startsWith('shared-') && !sharedDies(name)) {
          sharedServing = true;
        }
        if (name.startsWith('arm-')) {
          writeFileSync(
            logPath,
            opts.logBySession?.[name] ?? `${name} output\n`,
          );
          logPaths.set(name, logPath);
        }
      }
      opts.onSession?.(name);
      return ok();
    }
    return ok();
  };
  // Log rows are [cmd, ...args]: the tmux verb sits at index 3, the session
  // name at 6 (new-session) / 5 (kill-session). kill-session names carry the
  // exact-match `=` prefix in production; strip it so events read by bare name.
  // ログの行は [cmd, ...args]。tmux の動詞はインデックス 3、セッション名は 6（new-session）/ 5（kill-session）にある。
  // 本番の kill-session の名前には完全一致用の `=` 接頭辞が付くので、イベントを素の名前で読めるよう取り除く。
  const events = () =>
    log
      .filter((l) => l[3] === 'new-session' || l[3] === 'kill-session')
      .map((l) =>
        l[3] === 'new-session'
          ? `new:${l[6]}`
          : `kill:${l[5].replace(/^=/, '')}`,
      );
  return { exec, log, events, bashCmds };
}

// 【補足】偽ハーネスを使った runAbDrive のテスト群。前半は「何も起動する前に拒否すべき入力」
// （サーバー名、時間予算、空スクリプト、空値、存在しない/ディレクトリでない腕）の検証。
describe('runAbDrive, harnessed', () => {
  it('refuses a server name it cannot safely own, starting nothing', () => {
    const h = harness({ server: 'x' });
    const r = runAbDrive(baseArgs({ server: '../../PWNED', exec: h.exec }));
    expect(r.observed).toBe(false);
    expect(r.note).toContain('restricted');
    expect(h.log).toEqual([]);
  });

  it('refuses a non-finite or non-positive time budget before starting anything', () => {
    // yargs `type:'number'` turns `--timeout abc` into NaN, and
    // `Date.now() >= NaN` is never true — every deadline would be disabled
    // and a hung script would hang the command forever, kill-server never
    // reached. All three budgets are guarded; each entry of the validation
    // loop earns its own case, because deleting one entry leaves the other
    // two green.
    // yargs の `type:'number'` は `--timeout abc` を NaN にし、`Date.now() >= NaN` は決して true にならない。
    // するとすべての期限が無効になり、ハングしたスクリプトがコマンドを永遠に止め、kill-server に到達しない。
    // 3 つの予算すべてを検査している。検証ループの各項目に個別のケースを用意するのは、1 項目を消しても残り 2 つのテストは通ってしまうから。
    for (const bad of [NaN, Infinity, 0, -5]) {
      const h = harness({ server: 'x' });
      const r = runAbDrive(baseArgs({ timeout: bad, exec: h.exec }));
      expect(r.observed).toBe(false);
      expect(r.note).toContain('--timeout');
      expect(h.log).toEqual([]);
    }
    for (const [key, flag] of [
      ['readyTimeout', '--ready-timeout'],
      ['sharedReadyTimeout', '--shared-ready-timeout'],
    ] as const) {
      const h = harness({ server: 'x' });
      const r = runAbDrive(baseArgs({ [key]: NaN, exec: h.exec }));
      expect(r.note).toContain(flag);
      expect(h.log).toEqual([]);
    }
  });

  it('refuses an empty --script — an empty body completes vacuously', () => {
    const h = harness({ server: 'x' });
    const r = runAbDrive(baseArgs({ script: '  ', exec: h.exec }));
    expect(r.observed).toBe(false);
    expect(r.note).toContain('--script is empty');
    expect(h.log).toEqual([]);
  });

  it('refuses a present-but-EMPTY --shared / --ready / --shared-ready', () => {
    // yargs passes `--shared ''` (an unset $UPSTREAM substitution) through as
    // given, but the consumers are falsy checks, so `''` reads as absent — the
    // upstream/readiness gate silently vanishes and a vacuous observed:true
    // follows. Reject the empty value loudly.
    // yargs は `--shared ''`（未設定の $UPSTREAM を展開した結果）をそのまま渡すが、受け取る側は falsy 判定なので
    // `''` は「指定なし」と読まれる。すると上流/準備完了のゲートが黙って消え、中身のない observed:true が続く。
    // 空の値ははっきりと拒否する。
    for (const key of ['shared', 'ready', 'sharedReady'] as const) {
      const h = harness({ server: 'x' });
      const r = runAbDrive(baseArgs({ [key]: '', exec: h.exec }));
      expect(r.observed).toBe(false);
      expect(r.note).toContain('empty value');
      expect(h.log).toEqual([]); // rejected before anything ran （何かを実行する前に拒否されている）
    }
  });

  it('reports the environment gap when tmux is absent', () => {
    const h = harness({ server: 't', tmuxAvailable: false });
    const r = runAbDrive(baseArgs({ exec: h.exec }));
    expect(r.observed).toBe(false);
    expect(r.note).toContain('tmux is not available');
  });

  it('targets tmux sessions by exact match (=name), never bare prefix', () => {
    // tmux resolves a bare `-t <name>` by PREFIX match, so a same-uid driven
    // script (it has $TMUX) can forge the session-liveness channel with a decoy
    // session. Every has-session / kill-session must use the `=<name>` form.
    // tmux は素の `-t <name>` を前方一致で解決するので、同じ uid で動くスクリプト（$TMUX を持つ）が
    // おとりのセッションでセッション生存の判定経路を偽造できてしまう。has-session / kill-session はすべて `=<name>` 形式でなければならない。
    const args = baseArgs({ shared: 'sleep 1', sharedReady: 'true' });
    const h = harness({ server: args.server });
    runAbDrive({ ...args, exec: h.exec });
    const targets = h.log
      .filter(
        (l) =>
          l[0] === 'tmux' &&
          (l[3] === 'has-session' || l[3] === 'kill-session') &&
          l[4] === '-t',
      )
      .map((l) => l[5]);
    expect(targets.length).toBeGreaterThan(0);
    for (const t of targets) expect(t.startsWith('=')).toBe(true);
  });

  it('kills readiness probes with SIGKILL so an untrusted probe cannot outlast the budget', () => {
    // spawnSync's timeout kill is a single SIGTERM, which PR-controlled probe
    // code can trap — then the probe blocks past --ready-timeout forever and
    // the finally never runs. Probes must be killed with the unignorable
    // SIGKILL. Assert every readiness-probe spawn carries it.
    // spawnSync のタイムアウト時の kill は SIGTERM 1 回だけで、PR が制御するプローブのコードはそれをトラップできる。
    // するとプローブが --ready-timeout を超えて永遠にブロックし、finally が実行されない。プローブは無視できない SIGKILL で
    // kill しなければならない。準備完了プローブの全 spawn がそれを指定していることを確認する。
    const killSignals: Array<NodeJS.Signals | undefined> = [];
    const h = harness({ server: `t-kill-${process.pid}` });
    const exec = (
      cmd: string,
      a: string[],
      input?: string,
      timeoutMs?: number,
      killSignal?: NodeJS.Signals,
    ): ExecResult => {
      if (cmd === 'bash') killSignals.push(killSignal);
      return h.exec(cmd, a);
    };
    runAbDrive(baseArgs({ ready: 'true', exec }));
    expect(killSignals.length).toBeGreaterThan(0); // a probe really ran （プローブが実際に走った）
    for (const s of killSignals) expect(s).toBe('SIGKILL');
  });

  // POSIX-only: on Windows Node resolves the temp dir from TMP/TEMP/
  // USERPROFILE and never reads TMPDIR, so this mutation is a no-op there and
  // the run completes (repo precedent gates TMPDIR mutations the same way,
  // e.g. pty-host-process.test.ts).
  // POSIX 専用: Windows の Node は一時ディレクトリを TMP/TEMP/USERPROFILE から決め、TMPDIR を読まないので、
  // この書き換えはそこでは効果がなく、実行が完了してしまう（リポジトリの前例も TMPDIR の書き換えを同様に制限している。
  // 例: pty-host-process.test.ts）。
  it.skipIf(process.platform === 'win32')(
    'returns a fail report, not exit 1, when the run directory cannot be created',
    () => {
      // An unusable TMPDIR (full, unwritable, gone) is an environment gap like a
      // failed keeper session: it must return a JSON fail report, not escape
      // runAbDrive into the handler catch where a non-TypeError throw maps to
      // exit 1 — the coupling-fact class a verifier records against the diff.
      // 使えない TMPDIR（満杯、書き込み不可、消滅）は、キーパーセッションの失敗と同じく環境の欠落である。
      // JSON の失敗レポートを返さなければならず、runAbDrive から handler の catch へ例外を漏らしてはいけない。
      // そこでは TypeError 以外の例外が終了コード 1 になり、検証者が差分に対して記録する「結合事実」の扱いになってしまう。
      const args = baseArgs({}); // arm dirs are created under the REAL TMPDIR （腕のディレクトリは本物の TMPDIR に作られる）
      const h = harness({ server: args.server });
      const saved = process.env['TMPDIR'];
      // A path whose parent exists but whose leaf does not: mkdtemp there throws
      // ENOENT, and only the run-dir mkdtemp (not the earlier arm validation)
      // sees the changed TMPDIR.
      // 親は存在するが末端が存在しないパス。そこでの mkdtemp は ENOENT を投げ、
      // 変更後の TMPDIR を見るのは実行ディレクトリの mkdtemp だけ（先行する腕の検証は見ない）。
      process.env['TMPDIR'] = join(tempDir('ab-gone-'), 'vanished');
      try {
        const r = runAbDrive({ ...args, exec: h.exec });
        expect(r.observed).toBe(false);
        expect(r.a).toBeNull();
        expect(r.b).toBeNull();
        expect(r.note).toContain('run directory');
      } finally {
        if (saved === undefined) delete process.env['TMPDIR'];
        else process.env['TMPDIR'] = saved;
      }
    },
  );

  it('names the missing arm instead of driving what does not exist', () => {
    const h = harness({ server: 't' });
    const r = runAbDrive(
      baseArgs({ armB: '/nope/never/exists', exec: h.exec }),
    );
    expect(r.observed).toBe(false);
    expect(r.note).toContain('--arm-b');
  });

  it('refuses an arm path that exists but is not a directory', () => {
    // `tmux new-session -c <a file>` succeeds with a silent cwd fallback to
    // $HOME — the arm would report `completed` for a script that never ran
    // in its tree, and `observed: true` would license the comparison.
    // `tmux new-session -c <ファイル>` は黙って $HOME を作業ディレクトリにして成功してしまう。
    // すると腕は自分のツリーで一度も走っていないスクリプトについて `completed` を報告し、`observed: true` が比較を正当化してしまう。
    const filePath = join(tempDir('ab-file-'), 'report.json');
    writeFileSync(filePath, '{}');
    const h = harness({ server: 't' });
    const r = runAbDrive(baseArgs({ armA: filePath, exec: h.exec }));
    expect(r.observed).toBe(false);
    expect(r.note).toContain('--arm-a');
    expect(r.note).toContain('not an existing directory');
    // A repairable typo starts nothing: no tmux side effects, no leaked
    // keeper — the gate is global and pre-drive.
    // 修正可能な入力ミスでは何も起動しない。tmux の副作用もキーパーの漏れもない。このゲートは全体に効き、ドライブ開始前に働く。
    expect(h.log).toEqual([]);
    expect(r.a).toBeNull();
    expect(r.b).toBeNull();
    const h2 = harness({ server: 't' });
    const r2 = runAbDrive(
      baseArgs({ shared: 'daemon', sharedCwd: filePath, exec: h2.exec }),
    );
    expect(r2.note).toContain('--shared-cwd');
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'refuses a directory whose search bit is revoked — tmux -c would fall back',
    () => {
      // A mode-000 dir passes isDirectory() but `tmux new-session -c` cannot
      // chdir into it and silently starts elsewhere.
      // パーミッション 000 のディレクトリは isDirectory() を通過するが、`tmux new-session -c` はそこへ chdir できず、黙って別の場所で起動する。
      const locked = tempDir('ab-locked-');
      chmodSync(locked, 0o000);
      const h = harness({ server: 't' });
      const r = runAbDrive(baseArgs({ armA: locked, exec: h.exec }));
      chmodSync(locked, 0o755); // so afterAll can remove it （afterAll で削除できるよう権限を戻す）
      expect(r.observed).toBe(false);
      expect(r.note).toContain('--arm-a');
      expect(h.log).toEqual([]);
    },
  );

  it('refuses the same directory passed as both arms — an A/B needs two trees', () => {
    // A copy-pasted flag runs a self-comparison and returns observed: true,
    // identicalOutput: true — "the PR changes nothing", manufactured from
    // nothing.
    // フラグをコピー＆ペーストすると自分自身との比較になり、observed: true、identicalOutput: true を返してしまう。
    // 「PR は何も変えない」という結論が、何もないところから作り出される。
    const one = tempDir('ab-same-');
    const h = harness({ server: 't' });
    const r = runAbDrive(baseArgs({ armA: one, armB: one, exec: h.exec }));
    expect(r.observed).toBe(false);
    expect(r.note).toContain('same directory');
  });

  it('refuses two DIFFERENT paths that resolve to one tree via symlink', () => {
    // The guard uses realpathSync precisely so "two symlinks to one tree" is
    // caught; a string-equality implementation would pass this.
    // このガードが realpathSync を使うのは、まさに「同じツリーを指す 2 つのシンボリックリンク」を捕まえるため。
    // 文字列の等値比較による実装ならこのケースを通してしまう。
    const real = tempDir('ab-realdir-');
    const linkParent = tempDir('ab-link-');
    const link = join(linkParent, 'alias');
    symlinkSync(real, link);
    const h = harness({ server: 't' });
    const r = runAbDrive(baseArgs({ armA: real, armB: link, exec: h.exec }));
    expect(r.observed).toBe(false);
    expect(r.note).toContain('same directory');
  });

  it('re-validates a tree at its use site — a root swapped mid-run is a harness fact', () => {
    // The pre-flight runs before arm a's whole drive window, and the driven
    // code is the PR's own: a root removed (tmux -c falls back to $HOME) or
    // replaced between validation and use must not have arm b attributed to
    // a tree it never ran in.
    // 事前検証は腕 a のドライブ期間全体より前に行われ、駆動されるのは PR 自身のコードである。
    // 検証から使用までの間にルートが削除される（tmux -c は $HOME にフォールバックする）か置き換えられた場合、
    // 腕 b の結果を、実際には走っていないツリーのものとして扱ってはならない。
    const args = baseArgs({});
    const h = harness({
      server: args.server,
      onSession: (name) => {
        if (name === 'arm-a')
          rmSync(args.armB, { recursive: true, force: true });
      },
    });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.a?.outcome).toBe('completed');
    expect(r.b?.outcome).toBe('unavailable');
    expect(r.observed).toBe(false);
    expect(r.note).toContain('no longer resolves');
    expect(h.events()).not.toContain('new:arm-b');
  });

  // 【補足】キーパーセッション（'hold'）起動後に --shared-cwd の検索権限を剥奪し、使用時の再検証で検出されることを確認する。
  it.skipIf(!arePermissionBitsEnforced())(
    're-validates --shared-cwd for a revoked search bit, not only deletion',
    () => {
      const sharedCwd = tempDir('ab-shcwd3-');
      const args = baseArgs({ shared: 'run-daemon', sharedCwd });
      const h = harness({
        server: args.server,
        onSession: (name) => {
          if (name === 'hold') chmodSync(sharedCwd, 0o000);
        },
      });
      const r = runAbDrive({ ...args, exec: h.exec });
      chmodSync(sharedCwd, 0o755);
      expect(r.a?.outcome).toBe('unavailable');
      expect(r.note).toContain('--shared-cwd');
      expect(r.note).toContain('searchable');
    },
  );

  it('re-validates --shared-cwd at its use site too', () => {
    const sharedCwd = tempDir('ab-shcwd2-');
    const args = baseArgs({ shared: 'run-daemon', sharedCwd });
    const h = harness({
      server: args.server,
      onSession: (name) => {
        // Delete the shared cwd after the keeper starts, before shared-a
        // consumes it.
        // キーパーの起動後、shared-a が使う前に共有用の作業ディレクトリを削除する。
        if (name === 'hold')
          rmSync(sharedCwd, { recursive: true, force: true });
      },
    });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.a?.outcome).toBe('unavailable');
    expect(r.note).toContain('--shared-cwd');
    expect(r.note).toContain('no longer resolves');
  });

  it('re-validates against a symlink SWAP at the use site, not only deletion', () => {
    // The mutant `realpathOf(root) === null` (deletion-only) would pass a
    // swap; checkRoot compares the realpath, so a root replaced by a symlink
    // to another tree mid-run is caught.
    // 変異体（mutant）`realpathOf(root) === null`（削除だけを検出）は差し替えを通してしまう。
    // checkRoot は realpath を比較するので、実行中に別ツリーへのシンボリックリンクに置き換えられたルートを検出できる。
    const args = baseArgs({});
    const other = tempDir('ab-other-');
    const h = harness({
      server: args.server,
      onSession: (name) => {
        if (name === 'arm-a') {
          rmSync(args.armB, { recursive: true, force: true });
          symlinkSync(other, args.armB);
        }
      },
    });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.b?.outcome).toBe('unavailable');
    expect(r.observed).toBe(false);
    expect(h.events()).not.toContain('new:arm-b');
  });

  it('reclaims a stale server FIRST — and reports that it did', () => {
    // A prior run SIGKILLed before its `finally` leaves a server owning the
    // fixed session names; without the leading reclaim, this run's
    // new-session collides and aborts as "an environment gap" instead of
    // self-healing. The report's `killedStale` is quoted into witnesses, so
    // its value is pinned too, not just the call's position.
    // 以前の実行が `finally` の前に SIGKILL されると、固定のセッション名を持つサーバーが残る。
    // 先頭での回収がなければ、今回の new-session が衝突し、自己修復せずに「環境の欠落」として中止してしまう。
    // レポートの `killedStale` は証跡（witness）に引用されるので、呼び出し位置だけでなくその値も固定する。
    const args = baseArgs({});
    const h = harness({ server: args.server });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(h.log[0]).toEqual(['tmux', '-V']);
    expect(h.log[1]).toEqual(['tmux', '-L', args.server, 'kill-server']);
    expect(r.killedStale).toBe(true);
  });

  it('reports killedStale=false when there was no stale server to reclaim', () => {
    const args = baseArgs({});
    // kill-server answers non-zero (nothing to kill) — the normal case.
    // kill-server がゼロ以外を返す（kill する対象がない）。これが通常のケース。
    const base = harness({ server: args.server });
    const exec = (cmd: string, a: string[]): ExecResult => {
      if (cmd === 'tmux' && a[2] === 'kill-server')
        return { status: 1, stdout: '', stderr: 'no server' };
      return base.exec(cmd, a);
    };
    const r = runAbDrive({ ...args, exec });
    expect(r.killedStale).toBe(false);
  });

  it('reports the environment gap when the keeper session cannot start', () => {
    const args = baseArgs({});
    const h = harness({ server: args.server, failSessions: ['hold'] });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.observed).toBe(false);
    expect(r.a).toBeNull();
    expect(r.note).toContain('could not start a session');
  });

  it('drives both arms with one script and pairs the captures', () => {
    const args = baseArgs({});
    // Count inside a PRIVATE TMPDIR, not the machine-wide one: another job's
    // ab-drive run (the review pipeline drives it for real on shared runners)
    // landing a run dir between the two reads is indistinguishable from a
    // leak this run made. On Windows TMPDIR is a no-op and the count reads
    // the global temp dir as before (same precedent as the TMPDIR test above).
    // 件数はマシン全体ではなく「専用の」TMPDIR 内で数える。別ジョブの ab-drive 実行（共有ランナー上でレビューの
    // パイプラインが実際に動かす）が 2 回の読み取りの間に実行ディレクトリを作ると、この実行が漏らしたものと区別できないため。
    // Windows では TMPDIR は効果がなく、件数は従来どおりグローバルの一時ディレクトリを読む（上の TMPDIR テストと同じ前例）。
    const savedTmp = process.env['TMPDIR'];
    process.env['TMPDIR'] = tempDir('ab-privtmp-');
    const runDirs = () =>
      readdirSync(tmpdir()).filter((d) => d.startsWith('qwen-review-ab-drive-'))
        .length;
    try {
      const before = runDirs();
      const h = harness({ server: args.server });
      const r = runAbDrive({ ...args, exec: h.exec });
      expect(r.observed).toBe(true);
      expect(r.a?.outcome).toBe('completed');
      expect(r.b?.outcome).toBe('completed');
      expect(r.a?.output).toContain('arm-a output');
      expect(r.b?.output).toContain('arm-b output');
      expect(r.identicalOutput).toBe(false);
      // The digest is the same-bytes fact a witness quotes — pinned to the
      // script's actual bytes, not merely to being 64 hex characters.
      // ダイジェストは証跡が引用する「同じバイト列」の事実。単に 16 進 64 文字であることではなく、スクリプトの実際のバイト列に固定する。
      expect(r.scriptSha256).toBe(
        createHash('sha256').update('true').digest('hex'),
      );
      // Cleanup is unconditional and last — a leaked server is the next run's
      // wrong observation.
      // 後始末は無条件で最後に行う。漏れたサーバーは次回の実行の誤った観測になる。
      expect(h.log.at(-1)).toEqual(['tmux', '-L', args.server, 'kill-server']);
      // The mkdtemp'd run dir is swept on the success path too.
      // mkdtemp で作った実行ディレクトリは成功経路でも掃除される。
      expect(runDirs()).toBe(before);
    } finally {
      if (savedTmp === undefined) delete process.env['TMPDIR'];
      else process.env['TMPDIR'] = savedTmp;
    }
  });

  it.skipIf(process.platform === 'win32')(
    'the sweep count is hermetic — a foreign run dir in the shared temp dir does not move it',
    () => {
      // Pins the private-TMPDIR redirect above: another job's ab-drive run
      // dir appearing mid-run in the MACHINE-WIDE temp dir must not register.
      // Without the redirect this fails as `expected 1 to be +0` — the exact
      // assertion signature a foreign run dir produced on a shared runner.
      // 上の専用 TMPDIR へのリダイレクトを固定するテスト。別ジョブの ab-drive 実行ディレクトリが実行中に
      // 「マシン全体の」一時ディレクトリに現れても、件数に数えられてはならない。
      // リダイレクトがなければこのテストは `expected 1 to be +0` で失敗する。共有ランナー上で他の実行ディレクトリが
      // 実際に引き起こしたのと全く同じアサーション失敗の形である。
      const sharedTmp = tmpdir();
      const args = baseArgs({});
      let foreignDir = '';
      const h = harness({
        server: args.server,
        onSession: (name) => {
          if (name === 'hold' && foreignDir === '') {
            foreignDir = mkdtempSync(join(sharedTmp, 'qwen-review-ab-drive-'));
          }
        },
      });
      const savedTmp = process.env['TMPDIR'];
      process.env['TMPDIR'] = tempDir('ab-privtmp-');
      const runDirs = () =>
        readdirSync(tmpdir()).filter((d) =>
          d.startsWith('qwen-review-ab-drive-'),
        ).length;
      try {
        const before = runDirs();
        const r = runAbDrive({ ...args, exec: h.exec });
        expect(r.observed).toBe(true);
        // The pollution really landed inside the measured window.
        // 汚染（他の実行ディレクトリ）が計測期間内に実際に作られたことを確認する。
        expect(existsSync(foreignDir)).toBe(true);
        expect(runDirs()).toBe(before);
      } finally {
        if (savedTmp === undefined) delete process.env['TMPDIR'];
        else process.env['TMPDIR'] = savedTmp;
        if (foreignDir !== '')
          rmSync(foreignDir, { recursive: true, force: true });
      }
    },
  );

  it('carries each arm script’s own exit code — never a fabricated zero', () => {
    // The success note quotes `a: exit N`, and a verifier quotes the note;
    // an exit-code-discarding regression would write "exit 0" for a script
    // that failed with 17.
    // 成功時の note は `a: exit N` を引用し、検証者はその note を引用する。終了コードを捨てる退行があると、
    // 17 で失敗したスクリプトについて「exit 0」と書いてしまう。
    const args = baseArgs({});
    const h = harness({
      server: args.server,
      rcBySession: { 'arm-a': 17, 'arm-b': 0 },
    });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.a?.outcome).toBe('completed');
    expect(r.a?.exitCode).toBe(17);
    expect(r.b?.exitCode).toBe(0);
    expect(r.note).toContain('a: exit 17');
  });

  it('polls the per-arm readiness probe and refuses to drive an arm that never comes up', () => {
    const args = baseArgs({ ready: 'ARMPROBE' });
    const h = harness({
      server: args.server,
      failProbes: [{ marker: 'ARMPROBE', arm: 'a' }],
    });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.a?.outcome).toBe('not-ready');
    expect(r.b?.outcome).toBe('completed');
    expect(r.observed).toBe(false);
    // The arm was never driven: no arm-a session exists in the event log.
    // 腕は一度も駆動されていない。イベントログに arm-a のセッションは存在しない。
    expect(h.events()).not.toContain('new:arm-a');
  });

  it('applies the readiness gate to arm b too — the mirrored negative', () => {
    // A mutant that skips polling when arm === 'b' would drive arm b against
    // a tree that never became ready and let bothCompleted license it.
    // arm === 'b' のときにポーリングを省く変異体は、準備完了にならなかったツリーに対して腕 b を駆動し、
    // bothCompleted がそれを正当化してしまう。
    const args = baseArgs({ ready: 'ARMPROBE' });
    const h = harness({
      server: args.server,
      failProbes: [{ marker: 'ARMPROBE', arm: 'b' }],
    });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.a?.outcome).toBe('completed');
    expect(r.b?.outcome).toBe('not-ready');
    expect(r.observed).toBe(false);
    expect(h.events()).not.toContain('new:arm-b');
  });

  it('a timed-out arm is killed before the other arm starts — and fails the gate', () => {
    // A timed-out script is still RUNNING when observation stops; left
    // alive it contends with arm b for the same ports and files. The
    // partial capture must survive into the report — it is the repair
    // pointer the not-observed note sends the verifier to. Cleanup stays
    // unconditional on this failing path too.
    // タイムアウトしたスクリプトは観測を止めた時点でもまだ「実行中」である。生かしておくと、同じポートやファイルを巡って腕 b と競合する。
    // 途中までのキャプチャはレポートに残さなければならない。観測不成立の note が検証者に示す修正の手がかりになるため。
    // この失敗経路でも後始末は無条件に行う。
    const args = baseArgs({ timeout: 1 });
    const h = harness({ server: args.server, hang: ['arm-a'] });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.a?.outcome).toBe('timed-out');
    expect(r.a?.exitCode).toBeNull();
    expect(r.a?.output).toContain('arm-a output');
    expect(r.b?.outcome).toBe('completed');
    expect(r.observed).toBe(false);
    expect(r.identicalOutput).toBeNull();
    const ev = h.events();
    expect(ev.indexOf('kill:arm-a')).toBeGreaterThan(ev.indexOf('new:arm-a'));
    expect(ev.indexOf('kill:arm-a')).toBeLessThan(ev.indexOf('new:arm-b'));
    expect(ev).toContain('kill:arm-b');
    expect(h.log.at(-1)).toEqual(['tmux', '-L', args.server, 'kill-server']);
  });

  it('the mirrored asymmetric case: arm a completes, arm b hangs', () => {
    // bothCompleted is a conjunction; dropping arm b's side must go red.
    // bothCompleted は論理積なので、腕 b 側の条件を落とす変更があればこのテストは失敗しなければならない。
    const args = baseArgs({ timeout: 1 });
    const h = harness({ server: args.server, hang: ['arm-b'] });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.a?.outcome).toBe('completed');
    expect(r.b?.outcome).toBe('timed-out');
    expect(r.observed).toBe(false);
    expect(r.identicalOutput).toBeNull();
  });

  it('an arm whose log crosses the cap ends overflowed — no verdict, gate failed', () => {
    const args = baseArgs({ timeout: 1 });
    const h = harness({
      server: args.server,
      hang: ['arm-a'],
      logBySession: { 'arm-a': 'x'.repeat(LOG_MAX_BYTES + 1) },
    });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.a?.outcome).toBe('overflowed');
    expect(r.a?.exitCode).toBeNull();
    expect(r.observed).toBe(false);
    // The overflowed session is killed (its writer keeps growing the log
    // otherwise) and arm b is still driven — the same early-stop teardown
    // the timed-out path gets.
    // 上限を超えたセッションは kill される（そうしないと書き込み側がログを伸ばし続ける）。腕 b はそれでも駆動される。
    // タイムアウト経路と同じ早期停止時の後片付けである。
    const ev = h.events();
    expect(ev).toContain('kill:arm-a');
    expect(ev).toContain('new:arm-b');
    expect(r.b?.outcome).toBe('completed');
  });

  it('an arm whose log bursts past the read ceiling AT completion ends overflowed with no verdict', () => {
    // A backgrounded log writer that outlives the script body can push the
    // log past MAX_READ_BYTES during the very poll that reads the sentinel.
    // The completion branch must stop unread and report overflowed with a
    // null exit code — never the sentinel's value beside an overflowed note,
    // which a caller branching on exitCode !== null would read as completed.
    // スクリプト本体より長生きするバックグラウンドのログ書き込みは、センチネルを読むまさにそのポーリング中に
    // ログを MAX_READ_BYTES 超まで伸ばしうる。完了分岐は読まずに止まり、終了コード null で overflowed と報告しなければならない。
    // overflowed の note の横にセンチネルの値を載せてはいけない。exitCode !== null で分岐する呼び出し側がそれを完了と読んでしまうため。
    const args = baseArgs({});
    const h = harness({ server: args.server, burstOnCompletion: ['arm-a'] });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.a?.outcome).toBe('overflowed');
    expect(r.a?.exitCode).toBeNull();
    expect(r.observed).toBe(false);
    // The burst stops observation of arm a, not the run — arm b is still
    // driven, as with the timed-out and soft-cap siblings.
    // 急増で止まるのは腕 a の観測であって実行全体ではない。タイムアウトやソフト上限の兄弟ケースと同様、腕 b は駆動される。
    expect(r.b?.outcome).toBe('completed');
  });

  it('per-arm mode stands the shared process up fresh for EACH arm, interleaved, torn down in place', () => {
    // The ORDER is the isolation claim: shared-a must be dead before
    // shared-b starts, or arm b binds against arm a's instance — the false
    // difference the command exists to rule out.
    // この「順序」こそが分離の主張である。shared-b の起動前に shared-a は死んでいなければならない。
    // そうでないと腕 b が腕 a のインスタンスに接続してしまい、このコマンドが排除するために存在する偽の差が生じる。
    const args = baseArgs({ shared: 'run-daemon', sharedReady: 'SHPROBE' });
    const h = harness({ server: args.server });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.mode).toBe('per-arm');
    expect(r.observed).toBe(true);
    expect(h.events()).toEqual([
      'new:hold',
      'new:shared-a',
      'new:arm-a',
      'kill:arm-a',
      'kill:shared-a',
      'new:shared-b',
      'new:arm-b',
      'kill:arm-b',
      'kill:shared-b',
    ]);
  });

  it('a timed-out arm reports exitCode null even with a planted rc value', () => {
    // R3-1 invariant: the poll loop reads the rc every iteration, so a
    // timed-out arm must not leak a late or planted exit code.
    // R3-1 の不変条件: ポーリングループは毎回 rc を読むので、タイムアウトした腕が遅れて来た、あるいは仕込まれた終了コードを漏らしてはならない。
    const args = baseArgs({ timeout: 1 });
    const h = harness({
      server: args.server,
      hang: ['arm-a'],
      plantArmRc: { 'arm-a': 9 },
    });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.a?.outcome).toBe('timed-out');
    expect(r.a?.exitCode).toBeNull();
  });

  it('per-arm shared-ready failure bails THAT arm — tearing its instance down — and still drives the other', () => {
    // Half an A/B is not evidence, but the other half's capture is the
    // repair pointer; and the bailed arm's shared instance must not outlive
    // the bail, or it holds its port through arm b's whole window.
    // A/B の半分は証拠ではないが、もう半分のキャプチャは修正の手がかりになる。そして中止した腕の共有インスタンスは
    // 中止後まで生き残ってはならない。生き残ると腕 b の期間中ずっとそのポートを握り続ける。
    const args = baseArgs({ shared: 'run-daemon', sharedReady: 'SHPROBE' });
    const h = harness({
      server: args.server,
      failProbes: [{ marker: 'SHPROBE', arm: 'a' }],
    });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.a?.outcome).toBe('not-ready');
    expect(r.b?.outcome).toBe('completed');
    expect(r.observed).toBe(false);
    const ev = h.events();
    expect(ev.indexOf('kill:shared-a')).toBeGreaterThan(-1);
    expect(ev.indexOf('kill:shared-a')).toBeLessThan(
      ev.indexOf('new:shared-b'),
    );
  });

  it('a shared instance that fails to START is that arm’s loss in per-arm mode, the run’s in once mode', () => {
    // The mode split is deliberate semantics: per-arm keeps the other arm's
    // capture as the repair pointer; once mode has nothing arm b could
    // salvage and must not spend its budgets polling a nonexistent upstream.
    // モードによる違いは意図的な意味付けである。per-arm（腕ごと）では他方の腕のキャプチャを修正の手がかりとして残す。
    // once モードでは腕 b が救えるものは何もなく、存在しない上流のポーリングに時間予算を費やしてはならない。
    const perArm = baseArgs({ shared: 'run-daemon' });
    const h1 = harness({ server: perArm.server, failSessions: ['shared-a'] });
    const r1 = runAbDrive({ ...perArm, exec: h1.exec });
    expect(r1.a?.outcome).toBe('unavailable');
    expect(r1.b?.outcome).toBe('completed');
    expect(r1.observed).toBe(false);
    // Arm b still gets its OWN fresh instance — a mutant that skips shared-b
    // after shared-a's failure would drive arm b against no upstream.
    // 腕 b はそれでも自分専用の新しいインスタンスを得る。shared-a の失敗後に shared-b を省く変異体は、上流なしで腕 b を駆動してしまう。
    expect(h1.events()).toContain('new:shared-b');

    const once = baseArgs({ shared: 'run-daemon', sharedOnce: true });
    const h2 = harness({ server: once.server, failSessions: ['shared-a'] });
    const r2 = runAbDrive({ ...once, exec: h2.exec });
    expect(r2.a).toBeNull();
    expect(r2.b).toBeNull();
    expect(h2.events()).not.toContain('new:arm-a');
  });

  it('an arm session that fails to start is unavailable, not silently skipped', () => {
    const args = baseArgs({});
    const h = harness({ server: args.server, failSessions: ['arm-a'] });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.a?.outcome).toBe('unavailable');
    expect(r.b?.outcome).toBe('completed');
    expect(r.observed).toBe(false);
  });

  // 【補足】--shared-once では共有プロセスを腕 a の前に 1 度だけ起動し、両方の腕が同じインスタンスを観測する。
  // per-arm モードと違い、腕 a の後で shared-a を kill しない（最後の kill-server で片付く）ことをイベント順で確認する。
  it('--shared-once starts ONE instance, on arm a, and both arms see it', () => {
    const args = baseArgs({ shared: 'run-daemon', sharedOnce: true });
    const h = harness({ server: args.server });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.mode).toBe('once');
    expect(r.observed).toBe(true);
    expect(h.events()).toEqual([
      'new:hold',
      'new:shared-a',
      'new:arm-a',
      'kill:arm-a',
      'new:arm-b',
      'kill:arm-b',
    ]);
    expect(r.a?.sharedAliveAtEnd).toBe(true);
    expect(r.b?.sharedAliveAtEnd).toBe(true);
  });

  it('a shared process that never becomes ready stops a --shared-once run outright', () => {
    const args = baseArgs({
      shared: 'run-daemon',
      sharedReady: 'SHPROBE',
      sharedOnce: true,
    });
    const h = harness({
      server: args.server,
      failProbes: [{ marker: 'SHPROBE' }],
    });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.observed).toBe(false);
    expect(r.a).toBeNull();
    expect(r.b).toBeNull();
    expect(r.note).toContain('never became ready');
    expect(h.events()).not.toContain('new:arm-a');
  });

  it('a shared process that dies before its arm finishes fails the observed gate', () => {
    const args = baseArgs({ shared: 'run-daemon' });
    const h = harness({ server: args.server, deadShared: true });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.a?.outcome).toBe('completed');
    expect(r.b?.outcome).toBe('completed');
    expect(r.a?.sharedAliveAtEnd).toBe(false);
    expect(r.observed).toBe(false);
    expect(r.note).toContain('died');
  });

  it('a planted shared sentinel does not forge death — liveness is the session', () => {
    // The arm's code could write a fake rc for the shared daemon; reading it
    // as death would forge observed:false with a misdirecting note. The
    // daemon's session is still alive, so it must read as alive.
    // 腕のコードは共有デーモン用の偽の rc を書けてしまう。それを死と読むと、誤誘導する note 付きの observed:false を偽造できる。
    // デーモンのセッションはまだ生きているので、生存と読まなければならない。
    const args = baseArgs({ shared: 'run-daemon' });
    const h = harness({
      server: args.server,
      plantSharedSentinel: ['shared-a', 'shared-b'],
    });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.a?.sharedAliveAtEnd).toBe(true);
    expect(r.b?.sharedAliveAtEnd).toBe(true);
    expect(r.observed).toBe(true);
  });

  it('a SIGKILLed or exec’d upstream — no sentinel, no session — reads as dead, not alive', () => {
    // The sentinel is one-directional: its presence proves an exit, its
    // absence proves nothing (no EXIT trap fires under SIGKILL, and an
    // `exec`'d daemon replaced the shell holding the trap). Liveness must
    // require the session to still exist.
    // センチネルは一方向にしか証明しない。存在すれば終了の証明になるが、無いことは何も証明しない
    // （SIGKILL では EXIT トラップが発火せず、`exec` されたデーモンはトラップを持つシェルを置き換えている）。
    // 生存の判定にはセッションがまだ存在することを必須にしなければならない。
    const args = baseArgs({ shared: 'exec run-daemon' });
    const h = harness({
      server: args.server,
      vanishedSessions: ['shared-a'],
    });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.a?.outcome).toBe('completed');
    expect(r.a?.sharedAliveAtEnd).toBe(false);
    expect(r.observed).toBe(false);
  });

  // 【補足】片方の腕の上流だけが死ぬ非対称ケース。ゲートが論理積（&&）であることを検証する。
  it('ONE arm’s upstream dying is enough to fail the gate — the asymmetric case', () => {
    const args = baseArgs({ shared: 'run-daemon' });
    const h = harness({ server: args.server, deadShared: ['shared-b'] });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.a?.sharedAliveAtEnd).toBe(true);
    expect(r.b?.sharedAliveAtEnd).toBe(false);
    expect(r.observed).toBe(false);
  });

  it('--shared-once with a dead instance fast-fails arm b instead of driving against a corpse', () => {
    const args = baseArgs({ shared: 'run-daemon', sharedOnce: true });
    const h = harness({ server: args.server, deadShared: true });
    const r = runAbDrive({ ...args, exec: h.exec });
    expect(r.a?.outcome).toBe('completed');
    expect(r.a?.sharedAliveAtEnd).toBe(false);
    expect(r.b?.outcome).toBe('not-ready');
    expect(r.observed).toBe(false);
    expect(r.note).toContain('exited before arm b');
    expect(h.events()).not.toContain('new:arm-b');
  });

  it('keeps the shared probe’s cwd and its AB_ARM_ROOT split under --shared-cwd', () => {
    // The daemon runs in --shared-cwd but received the ARM's root as
    // AB_ARM_ROOT; a probe polled with the daemon's cwd and a different
    // AB_ARM_ROOT would look for the readiness file in a directory the
    // daemon never wrote.
    // デーモンは --shared-cwd で動くが、AB_ARM_ROOT としては腕のルートを受け取っている。
    // デーモンの作業ディレクトリと異なる AB_ARM_ROOT でプローブをポーリングすると、デーモンが書いたことのない
    // ディレクトリで準備完了ファイルを探すことになる。
    const sharedCwd = tempDir('ab-shcwd-');
    const args = baseArgs({
      shared: 'run-daemon',
      sharedReady: 'SHPROBE',
      sharedCwd,
    });
    const h = harness({ server: args.server });
    runAbDrive({ ...args, exec: h.exec });
    const probe = h.bashCmds.find((c) => c.includes('SHPROBE'));
    expect(probe).toBeDefined();
    expect(probe).toContain(`cd '${sharedCwd}'`);
    expect(probe).toContain(`AB_ARM_ROOT='${args.armA}'`);
  });

  it.skipIf(process.platform === 'win32')(
    'does not hang when the arm log path is a FIFO — reads non-blocking',
    () => {
      // The untrusted arm swaps its log for a FIFO; a blocking read would wait
      // forever. The read returns '' from a non-file, the arm times out, and
      // cleanup still runs.
      // 信頼できない腕がログを FIFO（名前付きパイプ）に差し替える。ブロッキング読み取りなら永遠に待ってしまう。
      // 読み取りは通常ファイル以外からは '' を返し、腕はタイムアウトし、後始末はそれでも実行される。
      const args = baseArgs({ timeout: 1 });
      const h = harness({
        server: args.server,
        hang: ['arm-a'],
        onSession: (name) => {
          if (name === 'arm-a') {
            // Replace the (not-yet-written) log path with a FIFO.
            // （まだ書かれていない）ログのパスを FIFO に置き換える。
            const shell = h.log.find(
              (l) => l[3] === 'new-session' && l[6] === 'arm-a',
            );
            const m = /bash '[^']+' > '([^']+)'/.exec(
              shell?.[shell.length - 1] ?? '',
            );
            if (m) {
              rmSync(m[1], { force: true });
              spawnSync('mkfifo', [m[1]]);
            }
          }
        },
      });
      const r = runAbDrive({ ...args, exec: h.exec });
      expect(r.a?.outcome).toBe('timed-out');
      expect(r.observed).toBe(false);
      // The server was still torn down — a hung read would have leaked it.
      // サーバーはそれでも片付けられた。読み取りがハングしていれば漏れていたはず。
      expect(h.log.at(-1)).toEqual(['tmux', '-L', args.server, 'kill-server']);
    },
  );

  it('identicalOutput is true only for identical, untrimmed captures — and null when ANY head was cut', () => {
    // Equality of two tails whose heads are gone is not equality — and the
    // guard is a conjunction over BOTH arms, so the asymmetric shape (one
    // giant capture, one tiny) is the fixture that keeps `&&` from decaying
    // to a single-arm check.
    // 先頭が失われた 2 つの末尾が等しくても、等しいとは言えない。ガードは「両方の」腕にわたる論理積なので、
    // 非対称な形（片方は巨大なキャプチャ、片方は小さい）こそが `&&` を片方の腕だけの検査へ劣化させないためのフィクスチャである。
    const args = baseArgs({});
    const same = harness({
      server: args.server,
      logBySession: { 'arm-a': 'same bytes\n', 'arm-b': 'same bytes\n' },
    });
    expect(runAbDrive({ ...args, exec: same.exec }).identicalOutput).toBe(true);

    const big = `x`.repeat(200_001);
    for (const logs of [
      { 'arm-a': big, 'arm-b': big },
      { 'arm-a': big, 'arm-b': 'ten lines\n' },
      { 'arm-a': 'ten lines\n', 'arm-b': big },
    ]) {
      const h = harness({ server: args.server, logBySession: logs });
      const r = runAbDrive({ ...args, exec: h.exec });
      expect(r.identicalOutput).toBeNull();
    }
  });
});

// 【補足】ここから下は実際の tmux と bash を起動するエンドツーエンドのテスト。
// tmux が無い環境や Windows では describe.skipIf でスイートごとスキップする。
const hasTmux = spawnSync('tmux', ['-V']).status === 0;

describe.skipIf(!hasTmux || process.platform === 'win32')(
  'runAbDrive, driven for real',
  () => {
    it('same bytes, two trees: each arm reports its own root and its own content', () => {
      const armA = tempDir('ab-real-a-');
      const armB = tempDir('ab-real-b-');
      writeFileSync(join(armA, 'marker.txt'), 'CONTENT-OF-A\n');
      writeFileSync(join(armB, 'marker.txt'), 'CONTENT-OF-B\n');
      const r = runAbDrive({
        script: 'cat marker.txt; echo "arm=$AB_ARM root=$AB_ARM_ROOT"',
        armA,
        armB,
        readyTimeout: 5,
        timeout: 30,
        sharedReadyTimeout: 5,
        sharedOnce: false,
        server: `abreal-${process.pid}`,
      });
      expect(r.observed).toBe(true);
      expect(r.a?.exitCode).toBe(0);
      expect(r.a?.output).toContain('CONTENT-OF-A');
      expect(r.a?.output).toContain('arm=a');
      expect(r.a?.output).toContain(armA);
      expect(r.b?.output).toContain('CONTENT-OF-B');
      expect(r.b?.output).toContain('arm=b');
      // AB_ARM_ROOT is one of the two documented arm-identity channels; a
      // script deriving paths from it must land in ITS tree on both arms.
      // AB_ARM_ROOT は、文書化された 2 つの腕識別経路の 1 つ。これからパスを導くスクリプトは、両方の腕で「その腕の」ツリーに行き着かなければならない。
      expect(r.b?.output).toContain(armB);
      expect(r.identicalOutput).toBe(false);
    });

    // 【補足】スペースやシングルクォートを含むパスでも動くこと。シェル行の組み立てで使う shellQuote（./drive.ts）の
    // クォート処理が正しくないと、コマンド注入やパス誤りになる。
    it('survives arm paths carrying shell metacharacters — the quoting layer is load-bearing', () => {
      const armA = join(tempDir('ab-real-q-'), "we ird'a");
      const armB = join(tempDir('ab-real-q-'), 'we irdb');
      mkdirSync(armA, { recursive: true });
      mkdirSync(armB, { recursive: true });
      writeFileSync(join(armA, 'marker.txt'), 'QA\n');
      writeFileSync(join(armB, 'marker.txt'), 'QB\n');
      const r = runAbDrive({
        script: 'cat marker.txt; echo "root=$AB_ARM_ROOT"',
        armA,
        armB,
        readyTimeout: 5,
        timeout: 30,
        sharedReadyTimeout: 5,
        sharedOnce: false,
        server: `abrealq-${process.pid}`,
      });
      expect(r.observed).toBe(true);
      expect(r.a?.output).toContain('QA');
      expect(r.a?.output).toContain(armA);
      expect(r.b?.output).toContain('QB');
    });

    it('per-arm shared: each arm reads its OWN instance, and teardown leaves nothing', () => {
      const armA = tempDir('ab-real-sa-');
      const armB = tempDir('ab-real-sb-');
      const server = `abreals-${process.pid}`;
      const r = runAbDrive({
        // The shared process writes its identity, then stays up past the arm.
        // 共有プロセスは自分の識別情報を書き、その後は腕より長く生き続ける。
        shared: 'echo "upstream-for-$AB_ARM" > up.txt; sleep 30',
        sharedReady: 'test -f up.txt',
        script: 'cat up.txt',
        armA,
        armB,
        readyTimeout: 5,
        timeout: 30,
        sharedReadyTimeout: 10,
        sharedOnce: false,
        server,
      });
      expect(r.observed).toBe(true);
      expect(r.a?.output).toContain('upstream-for-a');
      expect(r.b?.output).toContain('upstream-for-b');
      expect(r.a?.sharedAliveAtEnd).toBe(true);
      expect(r.b?.sharedAliveAtEnd).toBe(true);
      // The namespaced server is gone: a leaked one would be the next run's
      // wrong observation.
      // 名前空間付きのサーバーは消えている。漏れたサーバーは次回の実行の誤った観測になる。
      expect(spawnSync('tmux', ['-L', server, 'ls']).status).not.toBe(0);
    });

    it('an upstream that exits at birth is a confound, not a comparison — and still cleans up', () => {
      // Private TMPDIR for the same reason as the harnessed sweep count
      // above — and this drive runs for seconds against real tmux, a far
      // wider window for another job's run dir to land mid-measurement.
      // 上の偽ハーネスでの掃除件数テストと同じ理由で専用の TMPDIR を使う。しかもこのドライブは実際の tmux に対して数秒走るので、
      // 別ジョブの実行ディレクトリが計測途中に作られる余地がはるかに大きい。
      const savedTmp = process.env['TMPDIR'];
      process.env['TMPDIR'] = tempDir('ab-privtmp-');
      const runDirs = () =>
        readdirSync(tmpdir()).filter((d) =>
          d.startsWith('qwen-review-ab-drive-'),
        ).length;
      try {
        const before = runDirs();
        const r = runAbDrive({
          shared: 'true',
          script: 'sleep 1; echo watched-nothing',
          armA: tempDir('ab-real-da-'),
          armB: tempDir('ab-real-db-'),
          readyTimeout: 5,
          timeout: 30,
          sharedReadyTimeout: 5,
          sharedOnce: false,
          server: `abreald-${process.pid}`,
        });
        expect(r.a?.outcome).toBe('completed');
        expect(r.a?.sharedAliveAtEnd).toBe(false);
        expect(r.observed).toBe(false);
        expect(r.note).toContain('died');
        // The mkdtemp'd run dir is swept on this failing path too.
        // mkdtemp で作った実行ディレクトリはこの失敗経路でも掃除される。
        expect(runDirs()).toBe(before);
      } finally {
        if (savedTmp === undefined) delete process.env['TMPDIR'];
        else process.env['TMPDIR'] = savedTmp;
      }
    });

    it('an arm path that is a FILE is refused with the directory message', () => {
      const filePath = join(tempDir('ab-real-f-'), 'plan.json');
      writeFileSync(filePath, '{}');
      const r = runAbDrive({
        script: 'true',
        armA: filePath,
        armB: tempDir('ab-real-g-'),
        readyTimeout: 5,
        timeout: 30,
        sharedReadyTimeout: 5,
        sharedOnce: false,
        server: `abrealf-${process.pid}`,
      });
      expect(r.observed).toBe(false);
      expect(r.note).toContain('not an existing directory');
      expect(statSync(filePath).isFile()).toBe(true);
    });
  },
);

// 【補足】yargs の handler（abDriveCommand.handler）経由の配線を検証する。引数名の対応（--arm-a/--arm-b）、
// 標準出力と --out へのレポート出力、終了コード（観測不成立は 1、修正可能な呼び出しミスは 2）を確認する。
describe.skipIf(!hasTmux || process.platform === 'win32')(
  'the command wiring',
  () => {
    it('installs the broken-pipe guard before writing its result', () => {
      (abDriveCommand.handler as (a: unknown) => void)({
        script: 'true',
        'arm-a': tempDir('ab-wire-p-a-'),
        'arm-b': tempDir('ab-wire-p-b-'),
        readyTimeout: 5,
        timeout: 30,
        sharedReadyTimeout: 5,
        sharedOnce: false,
        server: `abrealp-${process.pid}`,
      });
      expect(vi.mocked(ignoreBrokenPipe)).toHaveBeenCalled();
    });

    const handlerArgs = (over: Record<string, unknown>) => ({
      script: 'cat marker.txt',
      readyTimeout: 5,
      timeout: 30,
      sharedReadyTimeout: 5,
      sharedOnce: false,
      server: `abrealw-${process.pid}`,
      ...over,
    });

    it('maps --arm-a/--arm-b onto the right arms, prints the report, and honours --out', () => {
      // The transposition mutation (armA from arm-b and vice versa) is an
      // easy copy-paste error that inverts every verdict a verifier reads
      // off the report — same-typed strings, no type error.
      // 入れ替えの変異（armA に arm-b を、またその逆を割り当てる）は、コピー＆ペーストで起きやすい誤りで、
      // 検証者がレポートから読み取るすべての判定を反転させる。どちらも同じ string 型なので型エラーにもならない。
      const armA = tempDir('ab-wire-a-');
      const armB = tempDir('ab-wire-b-');
      writeFileSync(join(armA, 'marker.txt'), 'WIRE-A\n');
      writeFileSync(join(armB, 'marker.txt'), 'WIRE-B\n');
      const out = join(tempDir('ab-wire-out-'), 'report.json');
      process.exitCode = 0;
      (abDriveCommand.handler as (a: unknown) => void)(
        handlerArgs({ 'arm-a': armA, 'arm-b': armB, out }),
      );
      expect(process.exitCode).toBe(0);
      const printed = vi
        .mocked(writeStdoutLine)
        .mock.calls.at(-1)?.[0] as string;
      const r = JSON.parse(printed) as {
        a: { root: string; output: string };
        b: { root: string; output: string };
      };
      expect(r.a.root).toBe(armA);
      expect(r.a.output).toContain('WIRE-A');
      expect(r.b.root).toBe(armB);
      expect(r.b.output).toContain('WIRE-B');
      // --out carries the same bytes the caller saw on stdout.
      // --out には呼び出し側が標準出力で見たのと同じバイト列が書かれる。
      expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(
        JSON.parse(printed),
      );
    });

    it('a not-observed run exits 1; an unusable --out exits 2 before any driving', () => {
      const filePath = join(tempDir('ab-wire-f-'), 'plan.json');
      writeFileSync(filePath, '{}');
      process.exitCode = 0;
      (abDriveCommand.handler as (a: unknown) => void)(
        handlerArgs({
          'arm-a': tempDir('ab-wire-na-a-'),
          'arm-b': tempDir('ab-wire-na-b-'),
          shared: 'true',
        }),
      );
      // A not-observed run exits 1 AND still prints its report — the report
      // is the repair pointer, and suppressing it on this path strands the
      // caller.
      // 観測不成立の実行は終了コード 1 で終わり、かつレポートも出力する。レポートは修正の手がかりであり、
      // この経路でそれを抑止すると呼び出し側が立ち往生する。
      expect(process.exitCode).toBe(1);
      const naPrinted = vi
        .mocked(writeStdoutLine)
        .mock.calls.at(-1)?.[0] as string;
      expect((JSON.parse(naPrinted) as { observed: boolean }).observed).toBe(
        false,
      );

      // The repairable-invocation class, matching every sibling caller of
      // assertWritableOutPath — and it must fire BEFORE the arms drive.
      // 修正可能な呼び出しミスの分類（終了コード 2）。assertWritableOutPath を呼ぶ他の兄弟コマンドすべてと一致させる。
      // しかも腕を駆動する「前に」発火しなければならない。
      process.exitCode = 0;
      (abDriveCommand.handler as (a: unknown) => void)(
        handlerArgs({
          'arm-a': tempDir('ab-wire-h-'),
          'arm-b': tempDir('ab-wire-i-'),
          out: tempDir('ab-wire-dir-'),
        }),
      );
      expect(process.exitCode).toBe(2);
      process.exitCode = 0;
    });

    it('exits 2, not the yargs exit-1 fail path, when a required flag is missing', () => {
      // demandOption would fire the CLI-wide .fail() (exit 1, coupling-fact
      // class) before the handler; the handler validates the three required
      // flags itself and exits 2, matching --out and the sibling callers.
      // demandOption を使うと handler より前に CLI 全体の .fail()（終了コード 1、結合事実の分類）が発火してしまう。
      // handler は 3 つの必須フラグを自分で検証して終了コード 2 で終わる。--out や兄弟コマンドと同じ扱い。
      for (const drop of ['script', 'arm-a', 'arm-b'] as const) {
        const args = handlerArgs({
          'arm-a': tempDir('ab-req-a-'),
          'arm-b': tempDir('ab-req-b-'),
        }) as Record<string, unknown>;
        delete args[drop];
        process.exitCode = 0;
        (abDriveCommand.handler as (a: unknown) => void)(args);
        expect(process.exitCode).toBe(2);
        expect(vi.mocked(writeStderrLineSafe)).toHaveBeenCalledWith(
          expect.stringContaining(`--${drop}`),
        );
        process.exitCode = 0;
      }
    });
  },
);
