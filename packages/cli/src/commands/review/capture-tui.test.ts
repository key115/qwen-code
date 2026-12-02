/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen review capture-tui`（capture-tui.ts）の単体・結合テスト。
// capture-tui は、使い捨ての「専用 tmux サーバー（-L で分離した private socket）」上でコマンドを実行し、
// 実際に描画された画面を .ans（エスケープ付きテキスト）と .png（freeze で描画）として保存する
// 「描画の証拠（evidence）」生成コマンド。packages/cli/src/commands/review.ts のサブコマンドとして登録され、
// レビューエージェントが「この UI は 80 桁で切れる」等の主張を検証するために呼ぶ。
// テストの主な観点:
// 1. 拒否（refusal）の契約 — exit 3、成果物を残さない、stderr の理由文と stdout の JSON が正しい
// 2. 前回実行の古い成果物（stale artifacts）の消去は「自分が書いたと証明できる manifest」がある時だけ
// 3. tmux サーバーの後始末（reap）— socket の同一性（isSameSocket）を見て他人のサーバーを殺さない
// 4. --until/--ready/--keys による待機・キー送信、freeze による png 描画の劣化（degrade）表示
// tmux / freeze / pgrep が無いホストでは実機テストは skip され、probes の差し替え（probe seam）や
// PATH 上の偽 tmux シェルスクリプトで同じ分岐を検証する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  symlinkSync,
  lstatSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import {
  ARTIFACT_OPEN_FLAGS,
  isSameSocket,
  captureTuiCommand,
  freezeRender,
  hostStateFor,
  MATCH_BUDGET_MS,
  holderInit,
  probeBudget,
  probes,
  REAP_SIGNALS,
  runCaptureTui,
  tmuxControl,
} from './capture-tui.js';
import {
  captureServerName,
  tmuxSupportsCaptureN,
  tmuxSupportsCaptureT,
  tmuxPadsWithCaptureN,
} from './lib/tui-capture.js';
import { validateAssetContent } from './lib/assets.js';
import { arePermissionBitsEnforced } from '../../test-utils/permission-bits.js';

const tmuxVersionProbe = spawnSync('tmux', ['-V'], {
  encoding: 'utf8',
  // Same belt as production probeOutput: a hanging shimmed binary here
  // blocks the whole file at import time with no red test naming the cause.
  //
  // 日本語
  // 本番の probeOutput と同じ安全装置（belt）: ここで差し替えられたバイナリがハングすると、
  // どのテストが原因かを示す赤いテストも出ないまま、import 時点でファイル全体が止まってしまう。
  timeout: 10_000,
  killSignal: 'SIGKILL',
});
// The suite needs capture-pane -N (tmux 3.1+); on an older tmux every
// capture would refuse with "too old", which is a skip-shaped outcome, not
// a red suite.
//
// 日本語
// このスイートは capture-pane -N（tmux 3.1 以上）を必要とする。古い tmux ではすべての
// キャプチャが "too old" で拒否されるが、それは skip 相当の結果であって、スイートを赤にすべきものではない。
const hasTmux =
  tmuxVersionProbe.status === 0 &&
  tmuxSupportsCaptureN(tmuxVersionProbe.stdout ?? '') !== false;
// --help, not --version: freeze <=0.1.6 has no --version flag and would be
// misdiagnosed as absent (mirrors the production probe).
//
// 日本語
// --version ではなく --help を使う: freeze 0.1.6 以下には --version フラグが無く、
// 「存在しない」と誤診されてしまう（本番側のプローブと同じ方針）。
const hasFreeze =
  spawnSync('freeze', ['--help'], { timeout: 10_000, killSignal: 'SIGKILL' })
    .status === 0;
// The server-death and signal probes need pgrep; without it they would parse
// pid 0 and fail red on healthy code. error === undefined distinguishes
// "binary absent" from "no match" (a --version gate would misfire on BSD
// pgrep, which has none).
//
// 日本語
// サーバー終了やシグナルのプローブには pgrep が必要。無いと pid 0 を読み取り、
// 正常なコードでもテストが赤になる。error === undefined で「バイナリが無い」と「一致なし」を区別する
// （--version で判定すると BSD の pgrep には --version が無いので誤作動する）。
const hasPgrep =
  spawnSync('pgrep', ['-f', 'no-such-process-anywhere'], {
    timeout: 10_000,
    killSignal: 'SIGKILL',
  }).error === undefined;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Capture the stdio written during `fn` — the refusal REASON is part of
 * the contract, not just the exit code: two different refusal paths share
 * the exit-3/no-artifacts shape, and only the reason tells them apart; and
 * an agent consumer parses the refusal JSON from stdout, not stderr. */
//
// 日本語
// `fn` の実行中に書かれた標準出力・標準エラーを捕まえる。拒否の「理由（REASON）」は終了コードと同じく契約の一部:
// 異なる 2 つの拒否経路が「exit 3・成果物なし」という同じ形を共有し、区別できるのは理由文だけだから。
// また、エージェント側の利用者は拒否 JSON を stderr ではなく stdout からパースする。
// 【補足】process.stdout.write / process.stderr.write を vi.spyOn で差し替えて文字列を貯め、finally で必ず元に戻す。
async function withStdio(
  fn: () => Promise<void>,
): Promise<{ stdout: string; stderr: string }> {
  const sinks = { stdout: '', stderr: '' };
  const capture = (stream: 'stdout' | 'stderr') =>
    vi.spyOn(process[stream], 'write').mockImplementation(((
      chunk: string | Uint8Array,
    ) => {
      sinks[stream] +=
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
      return true;
    }) as never);
  const outSpy = capture('stdout');
  const errSpy = capture('stderr');
  try {
    await fn();
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
  return sinks;
}

// The no-tmux refusal fires exactly where the real-tmux block below is
// skipped, so it gets its own suite that runs EVERYWHERE, driving the probe
// seam instead of the real binary: a refactor that inverts the probe must
// fail here, not surface as a raw ENOENT on some tmux-less host.
// The manifest a PREVIOUS run of this command actually wrote — the only
// thing the clear phase now accepts as its own. A bare `{"evidence":"png"}`
// no longer qualifies, and must not: a user's own JSON carrying that field
// authorized deleting the files beside it (probe-reproduced).
//
// 日本語
// tmux 無しの拒否は、下の実 tmux ブロックが skip される場所でまさに発火するので、
// どこでも（EVERYWHERE）走る専用スイートを持たせ、実バイナリの代わりにプローブの差し替え口（probe seam）を駆動する:
// プローブを反転させてしまうリファクタリングは、tmux の無いホストで生の ENOENT として表に出るのではなく、ここで失敗しなければならない。
// 前回実行のこのコマンドが実際に書いた manifest — 消去フェーズが「自分のもの」として受け入れる唯一のもの。
// 素の `{"evidence":"png"}` はもう条件を満たさないし、満たしてはならない:
// その項目を持つユーザー自身の JSON があると、隣にあるファイルの削除を許可してしまっていた（プローブで再現済み）。
// 【補足】staleManifest() は「前回の正規の実行が書いた manifest（<out>.json）」と同じ形の JSON 文字列を作るヘルパー。
function staleManifest(outBase: string, evidence = 'png'): string {
  return JSON.stringify({
    command: 'printf hi',
    cwd: '/tmp',
    cols: 80,
    rows: 24,
    ansPath: `${outBase}.ans`,
    // An ans-only run (the degraded freeze rung) records a NULL pngPath,
    // exactly as the command writes it — so it cannot authorize deleting
    // anything at the png name.
    //
    // 日本語
    // ans-only の実行（freeze が使えず劣化した段）は、コマンドが実際に書くのと同じく pngPath を NULL で記録する —
    // そのため png 名の位置にあるものの削除を許可することはできない。
    pngPath: evidence === 'png' ? `${outBase}.png` : null,
    evidence,
    settledBy: 'fixed-delay',
  });
}

// `<out>.holder-ready` is no longer the sentinel — it lives per-pid under
// the system temp dir — so asserting that path is absent proves nothing.
// This is the assertion that still has teeth: nothing of ours outlives the
// run where the sentinel really is.
/** Absolute path to capture-tui.ts, for the child drivers. Was copy-pasted
 * at six sites, five of which failed SILENTLY when neither candidate
 * existed: the driver then imported nothing and the test read as a passing
 * run of a command it never invoked. One place, one loud failure. */
//
// 日本語
// `<out>.holder-ready` はもはや sentinel（準備完了の目印ファイル）ではない — システムの一時ディレクトリ配下に
// pid ごとに置かれる — ので、そのパスが無いことを確認しても何も証明しない。
// 今でも意味（teeth）がある確認はこちら: sentinel が実際に置かれる場所で、実行後に自分のものが何も残っていないこと。
// capture-tui.ts への絶対パス（子プロセス用ドライバーが使う）。以前は 6 か所にコピペされており、
// そのうち 5 か所はどちらの候補も存在しないとき「黙って」失敗した: ドライバーは何も import せず、
// 一度も呼んでいないコマンドの実行がテスト上は成功として読めてしまった。1 か所にまとめ、失敗は大きな声で。
// 【補足】leakedSentinels() は tmpdir に残った `qwen-capture-ready-<pid>-*` を列挙し、後始末漏れを検出するヘルパー。
function captureTuiSource(): string {
  const candidates = [
    join(process.cwd(), 'src/commands/review/capture-tui.ts'),
    join(process.cwd(), 'packages/cli/src/commands/review/capture-tui.ts'),
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new Error(
      `capture-tui.ts not found for the child driver; tried:\n  ${candidates.join('\n  ')}`,
    );
  }
  return found;
}

function leakedSentinels(pid: number = process.pid): string[] {
  return readdirSync(tmpdir()).filter((f) =>
    f.startsWith(`qwen-capture-ready-${pid}-`),
  );
}

// 【補足】hostStateFor(code) は、書き込み失敗の errno が「--out 引数の問題」ではなく「ホスト側の状態」
// （FD 枯渇・ディスク満杯など）を表すときに、その状態を説明する文言を返す。引数起因の errno には null を返す。
describe('hostStateFor', () => {
  // Six of these seven arms were asserted nowhere: reaching them through
  // the real syscalls needs a fault injector, so deleting any one shipped
  // green while the refusal blamed the caller's --out for the host.
  //
  // 日本語
  // この 7 分岐のうち 6 つはどこでも検証されていなかった: 実際の syscall 経由で到達するには
  // 障害注入（fault injector）が必要なため、どれを削除してもテストは緑のまま出荷され、
  // 拒否メッセージはホストの問題を呼び出し側の --out のせいにしていた。
  // 【補足】it.each: 7 種類の errno それぞれについて、ホスト状態を説明する文言が返ることを検証する（パラメータ化テスト。JUnit の @ParameterizedTest に相当）。
  it.each([
    ['EMFILE', 'out of file descriptors'],
    ['ENFILE', 'system file table is full'],
    ['ENOSPC', 'filesystem is full'],
    ['EDQUOT', 'disk quota is exhausted'],
    ['EROFS', 'filesystem is read-only'],
    ['EIO', 'I/O errors'],
    ['ESTALE', 'network filesystem handle is stale'],
  ])('names the host state for %s', (code, expected) => {
    expect(hostStateFor(code)).toContain(expected);
  });

  // 【補足】引数（--out）自体についての errno には null を返し、ホストのせいにしないことを検証。
  it('says nothing for a code that IS about the argument', () => {
    // ENOENT/EACCES/EISDIR are answers about --out itself, and must keep
    // the '--out is not writable' wording rather than blaming the host.
    //
    // 日本語
    // ENOENT/EACCES/EISDIR は --out そのものについての答えなので、
    // ホストのせいにせず '--out is not writable' という文言を保たなければならない。
    for (const code of ['ENOENT', 'EACCES', 'EISDIR', undefined]) {
      expect(hostStateFor(code)).toBeNull();
    }
  });
});

// 【補足】tmux が無い/使えない環境の分岐を、probes.tmux などの差し替え口（probe seam）と
// PATH 上の偽 tmux（シェルスクリプト）で検証するスイート。実 tmux が無いホストでも常に走る。
// beforeEach/afterEach で process.exitCode と probes.tmux を元に戻し、テスト間の汚染を防ぐ。
describe('capture-tui without tmux (probe seam)', () => {
  const realTmux = probes.tmux;
  beforeEach(() => {
    process.exitCode = undefined;
  });
  afterEach(() => {
    probes.tmux = realTmux;
    process.exitCode = undefined;
  });

  // 【補足】tmux が無いとき: exit 3・成果物なし・stderr に "tmux is not installed"・stdout に拒否 JSON、という拒否の契約を検証。
  it('refuses with the contract — exit 3, no artifacts, the RIGHT reason', async () => {
    probes.tmux = () => ({ status: 'absent' }) as const;
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-notmux-'));
    try {
      const { stdout, stderr } = await withStdio(() =>
        runCaptureTui({
          command: 'printf hi',
          cwd: dir,
          cols: 80,
          rows: 24,
          settleMs: 0,
          until: undefined,
          keys: undefined,
          out: join(dir, 'cap'),
          timeoutMs: 1000,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
      expect(existsSync(join(dir, 'cap.json'))).toBe(false);
      expect(leakedSentinels()).toEqual([]);
      // The reason pins the PATH taken: an inverted probe would fall through
      // to the mid-capture catch and say "tmux failed mid-capture" instead.
      //
      // 日本語
      // 理由文は通った「経路」を固定する: プローブが反転していると mid-capture の catch に落ち、
      // 代わりに "tmux failed mid-capture" と言ってしまう。
      expect(stderr).toContain('tmux is not installed');
      // The refusal JSON rides on stdout too: an agent consumer must not
      // have to scrape stderr to tell WHY the ladder stopped at none.
      //
      // 日本語
      // 拒否 JSON は stdout にも出る: エージェント側の利用者が、証拠の段（ladder）がなぜ none で止まったかを
      // 知るために stderr をスクレイプしなくて済むように。
      expect(JSON.parse(stdout.trim())).toEqual({
        captured: false,
        evidence: 'none',
        reason: expect.stringContaining('tmux is not installed'),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】使えない TMPDIR（存在しないディレクトリ）を、holder の待ち時間を浪費せず最初に名指して拒否することを検証。
  it.skipIf(process.platform === 'win32')(
    'refuses an unusable TMPDIR up front, naming it',
    async () => {
      // The sentinel lives under the system temp dir now, and nothing probed
      // that directory: an unusable TMPDIR burned the whole --timeout-ms
      // waiting for a holder that could never signal ready, then blamed the
      // capture. The dir is created BEFORE TMPDIR is overridden — mkdtemp
      // reads the same variable.
      //
      // 日本語
      // sentinel は今やシステムの一時ディレクトリ配下にあるのに、そのディレクトリを誰も検査していなかった:
      // 使えない TMPDIR だと、決して ready を通知できない holder を待って --timeout-ms を丸ごと消費し、
      // 最後にキャプチャのせいにしていた。ディレクトリは TMPDIR を上書きする「前に」作る — mkdtemp も同じ変数を読むから。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-badtmp-'));
      // Seeded, and call-logged: the elapsed pin below catches only the
      // gate-DELETED mutant (the old ready-wait burn). A gate MOVED below
      // plan.start refuses just as fast, having started a real server and
      // run the user's command first — and leaves the previous run's
      // evidence:"png" manifest beside the refusal if it also moved above
      // the clear. Both are what the sibling gate families pin.
      //
      // 日本語
      // 古い成果物を置き、呼び出しをログに残す: 下の経過時間チェックが捕まえるのは、ゲートを「削除した」変異体
      // （古い ready 待ちで時間を浪費する版）だけ。ゲートを plan.start の下へ「移動した」変異体も同じく速く拒否するが、
      // その前に本物のサーバーを起動しユーザーのコマンドを実行してしまう — さらに消去処理より上にも移動していれば、
      // 前回の evidence:"png" manifest を拒否の横に残す。その両方は兄弟のゲート群のテストが固定している。
      writeFileSync(join(dir, 'cap.ans'), 'old run');
      writeFileSync(join(dir, 'cap.png'), 'old run');
      writeFileSync(join(dir, 'cap.json'), staleManifest(join(dir, 'cap')));
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      const callLog = join(dir, 'tmux-calls');
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\necho "$*" >> "${callLog}"\n[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }\necho ""\nexit 0\n`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      const realTmp = process.env['TMPDIR'];
      process.env['TMPDIR'] = join(dir, 'no-such-temp-dir');
      const started = performance.now();
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            // Generous on purpose: the point is that it refuses in
            // milliseconds instead of sitting out the ready deadline.
            //
            // 日本語
            // 意図的に大きめ: 要点は、ready の期限を待ち切るのではなくミリ秒で拒否すること。
            timeoutMs: 60_000,
          } as never),
        );
        expect(process.exitCode).toBe(3);
        expect(stderr).toContain('temporary directory is not usable');
        expect(stderr).toContain('TMPDIR');
        expect(performance.now() - started).toBeLessThan(10_000);
        // Nothing started...
        // 何も起動されていない…
        const calls = existsSync(callLog) ? readFileSync(callLog, 'utf8') : '';
        expect(calls).not.toContain('new-session');
        // ...and the clear ran first, like every sibling gate.
        // …そして、兄弟のゲートすべてと同様に、消去処理が最初に走った。
        expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
        expect(existsSync(join(dir, 'cap.png'))).toBe(false);
        expect(existsSync(join(dir, 'cap.json'))).toBe(false);
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmp === undefined) delete process.env['TMPDIR'];
        else process.env['TMPDIR'] = realTmp;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】TMPDIR が通常ファイルの場合も、sentinel 削除時の ENOTDIR ではなく専用ゲートで拒否することを検証。
  it.skipIf(process.platform === 'win32')(
    'refuses a file-shaped TMPDIR at the gate, not at the sentinel removal',
    async () => {
      // The existing-but-unusable shapes the nonexistent-dir test cannot
      // reach: `force` suppresses ENOENT only, so the clear-phase sentinel
      // removal threw ENOTDIR here and the --out-attributing catch claimed
      // it ('--out is not writable: ENOTDIR'), shadowing the dedicated gate
      // — and the gate itself checked only W_OK|X_OK, which a mode-0777
      // regular file PASSES (probe-verified), so without the directoryness
      // check the run burns the full holder-init window and then blames
      // the pane ('capture never started'), naming TMPDIR nowhere.
      //
      // 日本語
      // 存在しないディレクトリのテストでは届かない「存在するが使えない」形: `force` が抑止するのは ENOENT だけなので、
      // 消去フェーズの sentinel 削除がここで ENOTDIR を投げ、--out のせいにする catch がそれを拾って
      // （'--out is not writable: ENOTDIR'）専用ゲートを覆い隠していた。しかもゲート自体は W_OK|X_OK しか見ておらず、
      // モード 0777 の通常ファイルはそれを「通過」する（プローブで確認済み）。ディレクトリかどうかの確認が無いと、
      // holder 初期化の待ち時間を丸ごと消費した後で pane のせいにし（'capture never started'）、TMPDIR にはどこでも触れない。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-filetmp-'));
      // Created BEFORE TMPDIR is overridden — mkdtemp reads the same
      // variable (same discipline as the nonexistent-dir sibling).
      //
      // 日本語
      // TMPDIR を上書きする「前に」作る — mkdtemp も同じ変数を読む（存在しないディレクトリの兄弟テストと同じ規律）。
      const fileTmp = join(dir, 'tmp-as-file');
      writeFileSync(fileTmp, 'not a directory');
      chmodSync(fileTmp, 0o777);
      const realTmp = process.env['TMPDIR'];
      process.env['TMPDIR'] = fileTmp;
      const started = performance.now();
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 60_000,
          } as never),
        );
        expect(process.exitCode).toBe(3);
        expect(stderr).toContain('temporary directory is not usable');
        expect(stderr).toContain('TMPDIR');
        expect(stderr).not.toContain('--out is not writable');
        // Refused in milliseconds, not after the holder-init window: the
        // sail-through mutant pays the full 10s before blaming the pane.
        //
        // 日本語
        // holder 初期化の待ち時間の後ではなく、ミリ秒で拒否される: 素通りしてしまう変異体は、
        // pane のせいにする前に 10 秒丸ごと払う。
        expect(performance.now() - started).toBeLessThan(5_000);
      } finally {
        if (realTmp === undefined) delete process.env['TMPDIR'];
        else process.env['TMPDIR'] = realTmp;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】sockaddr_un の上限を超える tmux socket パスを、サーバー起動前に名指して拒否することを検証（境界値 103 バイト）。
  it.skipIf(process.platform === 'win32')(
    'refuses an over-long tmux socket path up front, naming it',
    async () => {
      // A unix socket path is capped by sockaddr_un (104 bytes on macOS,
      // 108 on Linux). Over it, the server START succeeds and the first
      // control call fails with "error connecting to … (File name too
      // long)" — a mid-capture refusal that blames tmux for a path this
      // command chose, after paying for the start. Found by making this
      // suite's own TMUX_TMPDIR test assert success: it had been passing
      // over exactly this failure.
      //
      // 日本語
      // unix ソケットのパス長は sockaddr_un で上限がある（macOS 104 バイト、Linux 108 バイト）。それを超えると、
      // サーバーの START は成功するのに最初の制御呼び出しが "error connecting to … (File name too long)" で失敗する —
      // このコマンド自身が選んだパスなのに tmux のせいにする mid-capture 拒否になり、しかも起動のコストを払った後。
      // このスイート自身の TMUX_TMPDIR テストに「成功」を検証させたことで発見された: まさにこの失敗の上で緑になっていた。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-longsock-'));
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      // CREATED, not just named: tmux only uses a base it can use, and an
      // unusable one falls back to /tmp — where the path is short and the
      // capture would have been fine.
      // Sized AGAINST THE CONSTANT, not just "very long": the previous
      // fixture overflowed by ~100 bytes, so any mutant bound in roughly
      // [104, 197] refused it too and the gate's defining 103 was
      // undiscriminated. This lands exactly one byte over the gate's 103
      // bound (a 104-byte path), built from the same pieces production
      // measures — the `> 104` off-by-one admits it and this refusal goes
      // missing.
      //
      // 日本語
      // 名前を付けるだけでなく実際に「作る」: tmux は使えるベースしか使わず、使えないベースなら /tmp にフォールバックする —
      // そこではパスが短く、キャプチャは問題なく成功してしまう。
      // 「とても長い」ではなく定数に合わせてサイズを決める: 以前のフィクスチャは約 100 バイト超過していたので、
      // [104, 197] 付近の境界を持つ変異体はどれも同じく拒否し、ゲートを定義する 103 という値を区別できなかった。
      // これは本番が測るのと同じ部品から組み立てて、ゲートの境界 103 をちょうど 1 バイト超える（104 バイトのパス）—
      // `> 104` という off-by-one 変異体はこれを通してしまい、この拒否が消える。
      const socketTail = `/tmux-${process.getuid?.() ?? 0}/${captureServerName(
        process.pid,
        'deadbeef',
      )}`;
      const pad = Math.max(1, 103 - Buffer.byteLength(dir) - socketTail.length);
      const longBase = join(dir, 'x'.repeat(pad));
      mkdirSync(longBase, { recursive: true, mode: 0o700 });
      process.env['TMUX_TMPDIR'] = longBase;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 1000,
          } as never),
        );
        expect(process.exitCode).toBe(3);
        expect(stderr).toContain('too long for a unix socket');
        expect(stderr).toContain('TMUX_TMPDIR');
        expect(stderr).not.toContain('mid-capture');
      } finally {
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】シンボリックリンクを解決した正規パスで socket 長を測ることを検証（字面上は短くても実体が長ければ拒否）。
  it.skipIf(process.platform === 'win32')(
    'measures the CANONICAL socket base — a lengthening symlink cannot slip past the gate',
    async () => {
      // tmux resolves a symlinked base before it binds, and the sockaddr
      // bound applies to the CANONICAL path: a lexical measure admitted
      // this run and the start then failed mid-capture with ENAMETOOLONG,
      // blaming tmux for a path this command chose (probe-verified on 3.4;
      // macOS meets the default shape, /tmp -> /private/tmp).
      //
      // 日本語
      // tmux はバインド前にシンボリックリンクされたベースを解決し、sockaddr の上限は正規化（CANONICAL）後のパスに適用される:
      // 字面（lexical）で測るとこの実行を許可してしまい、起動が mid-capture で ENAMETOOLONG により失敗し、
      // このコマンドが選んだパスなのに tmux のせいにしていた（3.4 でプローブ確認。macOS は既定でこの形: /tmp -> /private/tmp）。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join('/tmp', 'capture-tui-gatel-'));
      const deep = join(dir, 'y'.repeat(50), 'y'.repeat(50));
      mkdirSync(deep, { recursive: true, mode: 0o700 });
      const link = join(dir, 'link');
      symlinkSync(deep, link);
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['TMUX_TMPDIR'] = link;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 1000,
          } as never),
        );
        expect(process.exitCode).toBe(3);
        expect(stderr).toContain('too long for a unix socket');
        expect(stderr).not.toContain('mid-capture');
      } finally {
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】逆に、字面上は長くても正規パスが上限内なら実行を許可することを検証。
  it.skipIf(process.platform === 'win32')(
    'admits a run whose CANONICAL socket path fits a lexical path that does not',
    async () => {
      // The converse arm of the gate above: a long lexical path through a
      // deep link whose TARGET is short fits the sockaddr bound once
      // canonicalized — the lexical measure refused a capture that was
      // about to succeed (probe-verified on 3.4).
      //
      // 日本語
      // 上のゲートの逆方向: 字面上は長いが、リンク先（TARGET）が短い深いリンク経由のパスは、
      // 正規化すれば sockaddr の上限に収まる — 字面で測ると、成功するはずのキャプチャを拒否していた（3.4 でプローブ確認）。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join('/tmp', 'capture-tui-gates-'));
      const real = join(dir, 'real');
      mkdirSync(real, { mode: 0o700 });
      const deep = join(dir, 'z'.repeat(60), 'z'.repeat(60));
      mkdirSync(deep, { recursive: true });
      const link = join(deep, 'link');
      symlinkSync(real, link);
      writeFakeTmux(dir, '    :');
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${join(dir, 'fakebin')}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = link;
      try {
        await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        expect(existsSync(join(dir, 'cap.json'))).toBe(true);
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】manifest サイズの上限を UTF-16 コードユニットではなく UTF-8 バイト数で測ることを検証（CJK 文字の --keys）。
  it('refuses arguments past the manifest cap measured in BYTES, not code units', async () => {
    // The reader caps a manifest at MAX_MANIFEST_BYTES of UTF-8, so the
    // writer gate must measure the same unit: multibyte arguments between
    // half the cap in CHARACTERS and the cap in BYTES used to pass it and
    // wrote a manifest the next run could not verify — artifacts no longer
    // clearable, every re-run refused on the collision (probe-reproduced
    // with CJK --keys tokens). 180k CJK chars are one UTF-16 code unit
    // each (well under half the cap) and three UTF-8 bytes each (over it).
    //
    // 日本語
    // 読み手（reader）は manifest を UTF-8 で MAX_MANIFEST_BYTES までに制限するので、書き手側のゲートも同じ単位で測らなければならない:
    // 「文字数で上限の半分」と「バイト数で上限」の間にあるマルチバイト引数は以前ゲートを通過し、
    // 次回の実行が検証できない manifest を書いていた — 成果物は消去できなくなり、再実行はすべて衝突で拒否された
    // （CJK の --keys トークンでプローブ再現済み）。18 万の CJK 文字は 1 文字が UTF-16 の 1 コードユニット
    // （上限の半分を大きく下回る）だが UTF-8 では 3 バイト（上限超過）。
    // 【補足】JS の string.length は UTF-16 コードユニット数で、Java の String.length() と同じ。バイト数は Buffer.byteLength で測る。
    probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-bigargs-'));
    try {
      const { stdout, stderr } = await withStdio(() =>
        runCaptureTui({
          command: 'printf hi',
          cwd: undefined,
          cols: 80,
          rows: 24,
          settleMs: 0,
          until: undefined,
          keys: ['\u4e00'.repeat(180_000)],
          out: join(dir, 'cap'),
          timeoutMs: 1000,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      expect(stderr).toContain('would not fit a readable manifest');
      // The refusal JSON rides on stdout too, like every sibling refusal.
      // 兄弟の拒否と同様、拒否 JSON は stdout にも出る。
      expect(JSON.parse(stdout.trim())).toEqual({
        captured: false,
        evidence: 'none',
        reason: expect.stringContaining('would not fit a readable manifest'),
      });
      // The gate fires before anything starts.
      // ゲートは何かが始まる前に発火する。
      expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
      expect(existsSync(join(dir, 'cap.json'))).toBe(false);
      expect(leakedSentinels()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】詰めた JSON では上限内でも、実際に書かれる整形済み JSON で上限を超える引数を拒否することを検証。
  it('refuses small tokens that pass DENSE but overflow the cap pretty-printed', async () => {
    // The writer emits JSON.stringify(manifest, null, 2); the gate used to
    // measure the DENSE serialization. Pretty-printing an array of many
    // small elements expands ~2.25x: 130k one-char --keys tokens measure
    // ~520kB dense (under the gate) and ~1.17MB pretty — past the reader
    // cap — so the run passed, wrote a manifest its own next run could not
    // verify, and every re-run against the same --out refused on the
    // collision instead (probe-reproduced).
    //
    // 日本語
    // 書き手は JSON.stringify(manifest, null, 2) を出力するのに、ゲートは以前「詰めた（DENSE）」直列化で測っていた。
    // 小さな要素が多数ある配列は整形出力で約 2.25 倍に膨らむ: 1 文字の --keys トークン 13 万個は、
    // 詰めると約 520kB（ゲート未満）、整形すると約 1.17MB（読み手の上限超過）— そのため実行は通過し、
    // 次回の自分自身が検証できない manifest を書き、同じ --out に対する再実行はすべて衝突で拒否されていた（プローブ再現済み）。
    probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-prettyargs-'));
    try {
      const { stdout, stderr } = await withStdio(() =>
        runCaptureTui({
          command: 'printf hi',
          cwd: undefined,
          cols: 80,
          rows: 24,
          settleMs: 0,
          until: undefined,
          // Never matches: on pre-gate code the run proceeds, and withheld
          // keys keep that run fast instead of typing 130k send-keys calls.
          //
          // 日本語
          // 決して一致しない: ゲート導入前のコードでは実行が進むが、キーが保留されるので
          // 13 万回の send-keys を打たずに速く終わる。
          ready: 'NEVER-MATCHES',
          keys: Array.from({ length: 130_000 }, () => 'k'),
          out: join(dir, 'cap'),
          timeoutMs: 500,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      expect(stderr).toContain('would not fit a readable manifest');
      expect(JSON.parse(stdout.trim())).toEqual({
        captured: false,
        evidence: 'none',
        reason: expect.stringContaining('would not fit a readable manifest'),
      });
      expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】`--no-keys`（yargs が [false] にする）に対して、正確な理由文で拒否することを検証。
  it('refuses the --no-keys negation with the reason that names it', async () => {
    // yargs's default boolean-negation parses `--no-keys` on the
    // array-typed option to [false] (probed on this repo's yargs): the
    // caller supplied no key tokens at all, and the refusal must not say
    // their tokens have the wrong type — an agent consumer would go
    // inspect tokens it never passed and retry unchanged. Every sibling
    // flag's negation gets the accurate "given exactly once" message.
    //
    // 日本語
    // yargs の既定のブール否定（boolean-negation）は、配列型オプションの `--no-keys` を [false] とパースする
    // （このリポジトリの yargs でプローブ済み）: 呼び出し側はキーのトークンを一切渡していないので、
    // 拒否文が「トークンの型が違う」と言ってはならない — エージェント利用者は渡してもいないトークンを調べに行き、
    // 何も変えずに再試行してしまう。兄弟フラグの否定はどれも正確な "given exactly once" メッセージになる。
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-nokeys-'));
    try {
      const { stdout, stderr } = await withStdio(() =>
        runCaptureTui({
          command: 'printf hi',
          cwd: undefined,
          cols: 80,
          rows: 24,
          settleMs: 0,
          until: undefined,
          keys: [false],
          out: join(dir, 'cap'),
          timeoutMs: 1000,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      expect(stderr).toContain('--keys must be given exactly once');
      expect(JSON.parse(stdout.trim())).toEqual({
        captured: false,
        evidence: 'none',
        reason: '--keys must be given exactly once, as strings.',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The png rung's mid-window occupancy, driven with NO real tmux: a PATH
  // shim answers every control call — planting at <out>.png where the
  // pane's command would — and the freeze seam does the render. The
  // ladder's occupancy decision runs identically, so these pins also work
  // on tmux-less hosts where the real-tmux planter fixtures skip.
  //
  // 日本語
  // png の段（rung）でのキャプチャ中の占有（occupancy）を、本物の tmux 無しで駆動する: PATH 上の偽物（shim）が
  // すべての制御呼び出しに答え — pane のコマンドがするように <out>.png に何かを置き —、freeze の差し替え口が描画する。
  // 証拠の段の占有判定は同じように走るので、これらのテストは実 tmux を使う設置フィクスチャが skip される
  // tmux 無しのホストでも機能する。
  // 【補足】writeFakeTmux() は `tmux` という名前の /bin/sh スクリプトを書く。-V にはバージョンを返し、
  // new-session では plant（任意のシェル断片）を実行して sentinel ファイルを作り、kill-server は成功扱い、
  // それ以外（capture-pane など）には 'MARK' を出力する。
  function writeFakeTmux(dir: string, plant: string): void {
    const binDir = join(dir, 'fakebin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(binDir, 'tmux'),
      `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
${plant}
    s=$(printf '%s\\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then exit 0; fi
done
printf 'MARK\\n'
exit 0
`,
      { mode: 0o755 },
    );
  }

  // win32: `resolveOnPath` splits PATH on ':' and requires an absolute POSIX
  // element, which no Windows PATH satisfies — the whole command refuses on
  // the tmux probe long before that matters in production, but this test
  // drives the resolver directly and would fail red on the Windows lane.
  //
  // 日本語
  // win32: `resolveOnPath` は PATH を ':' で分割し、絶対 POSIX パスの要素を要求するが、Windows の PATH はそれを満たさない —
  // 本番ではそれが問題になるずっと前にコマンド全体が tmux プローブで拒否されるが、
  // このテストはリゾルバを直接駆動するので、Windows のレーンで赤になってしまう。
  // 【補足】probes.sleepBin() が sleep を絶対パスの実行ファイルとして解決することを検証。
  it.skipIf(process.platform === 'win32')(
    'resolves sleep to an absolute executable path',
    () => {
      // The plan embeds whatever this answers, so a walker that returns a bare
      // name or a directory would put one back in the pane's hands — silently,
      // because the holder only fails under a PATH that lacks sleep.
      //
      // 日本語
      // プラン（plan）はここが返すものをそのまま埋め込むので、素の名前やディレクトリを返す探索処理は、
      // それを pane の手に戻してしまう — しかも黙って。holder は sleep を欠いた PATH の下でしか失敗しないから。
      const resolved = probes.sleepBin();
      expect(resolved).toBeDefined();
      expect(resolved?.startsWith('/')).toBe(true);
      expect(statSync(resolved as string).isFile()).toBe(true);
    },
  );

  // 【補足】PATH の空要素・相対要素を無視し、cwd（レビュー対象ワークツリー）に依存しない解決をすることを検証。
  it.skipIf(process.platform === 'win32')(
    'skips PATH elements that are not absolute — the answer cannot depend on cwd',
    () => {
      // POSIX reads an EMPTY element as the current directory and resolves
      // relative ones against it; execvp honours both. The capture's cwd is
      // the REVIEWED WORKTREE, so either rule lets the PR under review
      // supply the binary the holder runs. A relative answer is also
      // re-resolved against the PANE's own `--cwd`, which puts the lookup
      // back exactly where resolving it here exists to take it from.
      //
      // 日本語
      // POSIX は「空の」要素をカレントディレクトリとして読み、相対要素もそこを基準に解決する。execvp はどちらにも従う。
      // キャプチャの cwd は「レビュー対象のワークツリー」なので、どちらの規則でもレビュー中の PR が
      // holder の実行するバイナリを供給できてしまう。相対の答えは pane 自身の `--cwd` に対しても再解決されるので、
      // ここで解決する目的そのもの（そこから探索を取り上げること）を台無しにする。
      // 【補足】セキュリティ上の検証: レビュー対象 PR に `sleep` や `tmux` という実行ファイルを置かれても、それが実行されないことを確認している。
      const root = mkdtempSync(join(tmpdir(), 'capture-tui-pathrel-'));
      const before = process.cwd();
      const realPath = process.env['PATH'];
      try {
        mkdirSync(join(root, 'rel'), { recursive: true });
        writeFileSync(
          join(root, 'rel', 'sleep'),
          '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\nexit 0\n',
          {
            mode: 0o755,
          },
        );
        process.chdir(root);
        // Both non-absolute shapes, and a `sleep` execvp would find through
        // either of them.
        //
        // 日本語
        // 非絶対の 2 つの形の両方と、そのどちらを通しても execvp が見つけてしまう `sleep`。
        process.env['PATH'] = ':rel';
        expect(probes.sleepBin()).toBeUndefined();
        // The SAME directory named absolutely is taken — so this pins the
        // element's shape, not the planted file.
        //
        // 日本語
        // 同じディレクトリを絶対パスで指定すれば採用される — したがってこのテストが固定しているのは
        // 置いたファイルではなく、PATH 要素の形の方。
        process.env['PATH'] = join(root, 'rel');
        expect(probes.sleepBin()).toBe(join(root, 'rel', 'sleep'));
      } finally {
        process.chdir(before);
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // 【補足】レビュー対象ツリーが PATH の空要素経由で置いた偽 `tmux` をプローブしないことを検証（セキュリティ）。
  it.skipIf(process.platform === 'win32')(
    'never probes a tmux the reviewed tree put in the way',
    () => {
      // The probe used to spawn a BARE name, and execvp honours the
      // empty-element rule the resolver refuses: an executable named `tmux`
      // committed to the PR would answer this probe and then every control
      // call after it — the attacker would BE the tmux, authoring the .ans
      // bytes and the manifest that the verdict machinery reads as
      // rendering evidence, with every `-L` scoping defence downstream of a
      // binary this command no longer chose.
      //
      // 日本語
      // プローブは以前「素の名前」で spawn しており、execvp はリゾルバが拒否する空要素の規則に従っていた:
      // PR にコミットされた `tmux` という名の実行ファイルがこのプローブに答え、以降のすべての制御呼び出しにも答える —
      // 攻撃者自身が tmux になり、判定の仕組みが描画の証拠として読む .ans のバイト列と manifest を書けてしまい、
      // `-L` によるスコープ防御はすべて、このコマンドがもはや選んでいないバイナリの下流に置かれることになる。
      const root = mkdtempSync(join(tmpdir(), 'capture-tui-pathplant-'));
      const before = process.cwd();
      const realPath = process.env['PATH'];
      try {
        writeFileSync(
          join(root, 'tmux'),
          '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\necho "tmux 9.9-PLANTED"\nexit 0\n',
          { mode: 0o755 },
        );
        mkdirSync(join(root, 'empty'), { recursive: true });
        process.chdir(root);
        // A legal PATH carrying an empty element, and nothing on it that
        // holds tmux.
        //
        // 日本語
        // 空の要素を含む正当な PATH で、tmux を持つものはその上に何もない。
        process.env['PATH'] = `:${join(root, 'empty')}`;
        expect(probes.tmux()).toEqual({ status: 'absent' });
        // Control: the same plant reached through an ABSOLUTE element still
        // answers — which is what every fake-tmux fixture in this file is —
        // so the refusal above is about the element, not the file.
        //
        // 日本語
        // 対照（control）: 同じ設置物でも「絶対」要素から到達すれば応答する — このファイルの偽 tmux フィクスチャは
        // すべてその形 — ので、上の拒否はファイルではなく要素についてのものだとわかる。
        process.env['PATH'] = root;
        expect(probes.tmux()).toEqual({
          status: 'ok',
          out: 'tmux 9.9-PLANTED',
        });
      } finally {
        process.chdir(before);
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // 【補足】isSameSocket が inode だけでなく mode と mtime も比較することを検証（inode 再利用への対策）。
  it('identifies the stamped socket by more than its inode', () => {
    // An inode is not a durable name for a file: ext-family allocators hand
    // the freed number straight back on an immediate same-directory
    // recreate (measured 5/5 on a review host), so `rm` + recreate at the
    // socket path read as "still ours" and a verdict about the REPLACEMENT
    // was credited — the reap crediting a goal state about a socket this
    // run never owned. Pinned here rather than through a capture, because a
    // test cannot ask a filesystem to reuse an inode on demand: every one
    // a fixture can rely on hands out a fresh one, so the widened
    // comparison has no behavioural arm to reach it.
    //
    // 日本語
    // inode はファイルの永続的な名前ではない: ext 系のアロケータは、同じディレクトリで直後に再作成されると
    // 解放した番号をそのまま返す（レビューホストで 5/5 回計測）。そのため socket パスでの `rm` + 再作成が
    // 「まだ自分のもの」と読まれ、置き換え後（REPLACEMENT）についての判定が認められてしまった —
    // この実行が一度も所有していない socket について、reap が目標状態を認めていた。
    // キャプチャ経由ではなくここで固定するのは、テストからファイルシステムに inode 再利用を要求できないから:
    // フィクスチャが当てにできるものはどれも新しい inode を払い出すので、拡張した比較には到達する振る舞い上の分岐が無い。
    // 【補足】isSameSocket(stamp, now) は ino・mode・mtimeMs の 3 つすべてが一致したときだけ「同じ socket」とみなす。
    const stamp = { ino: 7214321, mode: 0o140700, mtimeMs: 1_700_000_000_000 };
    expect(isSameSocket(stamp, { ...stamp })).toBe(true);
    // The inode-reuse shape: same number, different file.
    // inode 再利用の形: 番号は同じだが別のファイル。
    expect(isSameSocket(stamp, { ...stamp, mtimeMs: stamp.mtimeMs + 1 })).toBe(
      false,
    );
    // A regular file recreated where a socket stood keeps neither.
    // socket があった場所に再作成された通常ファイルは、どちらも保たない。
    expect(isSameSocket(stamp, { ...stamp, mode: 0o100644 })).toBe(false);
    // And the inode alone still counts.
    // そして inode 単独でも引き続き判定に効く。
    expect(isSameSocket(stamp, { ...stamp, ino: stamp.ino + 1 })).toBe(false);
  });

  // 【補足】成果物の書き込みフラグ ARTIFACT_OPEN_FLAGS に O_NONBLOCK / O_NOFOLLOW 等が含まれることを検証（FIFO で固まらない）。
  it('opens artifact writes non-blocking — a FIFO must refuse, not wedge', () => {
    // The one flag here that a behavioural test cannot reach: O_NONBLOCK
    // only decides the outcome when a FIFO lands in the microseconds
    // between changed()'s lstat and the open, and a FIFO at any other
    // moment is caught by changed() as the occupant it is. Without it,
    // open(O_WRONLY) on a FIFO waits for a reader forever — on the main
    // thread, inside a synchronous syscall — so the machine-read refusal
    // contract breaks entirely and only an external SIGKILL ends the run.
    // Pinned at the flag set, which is the thing an edit would drop.
    //
    // 日本語
    // ここで唯一、振る舞いテストでは届かないフラグ: O_NONBLOCK が結果を左右するのは、changed() の lstat と
    // open の間の数マイクロ秒に FIFO が置かれた場合だけで、それ以外の瞬間の FIFO は changed() が占有物として捕まえる。
    // これが無いと FIFO への open(O_WRONLY) は読み手を永遠に待つ — メインスレッドの同期 syscall の中で —
    // ので、機械可読な拒否の契約は完全に壊れ、外部からの SIGKILL でしか実行を終えられない。
    // 編集で落とされうるのはフラグの集合そのものなので、そこで固定する。
    expect(ARTIFACT_OPEN_FLAGS & fsConstants.O_WRONLY).toBeTruthy();
    expect(ARTIFACT_OPEN_FLAGS & fsConstants.O_CREAT).toBeTruthy();
    expect(ARTIFACT_OPEN_FLAGS & fsConstants.O_TRUNC).toBeTruthy();
    // Gated the way PRODUCTION degrades, not by skipping the whole test:
    // Windows exposes neither constant (node documents the eight it has),
    // and the flag set is built with `?? 0` for exactly that — so asserting
    // them unconditionally reddens the Windows lane over two flags that
    // legitimately contribute nothing there, while the three above stay
    // meaningful on every platform.
    //
    // 日本語
    // テスト全体を skip するのではなく、本番が劣化するのと同じやり方で条件分岐する:
    // Windows はどちらの定数も公開しておらず（node は存在する 8 つを文書化している）、フラグ集合はまさにそのために
    // `?? 0` で組み立てられている — 無条件に検証すると、そこでは正当に何も寄与しない 2 フラグのために
    // Windows レーンが赤になる。一方、上の 3 つはどのプラットフォームでも意味を持つ。
    // 【補足】`??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を使う。Java の Optional.orElse に近い。
    for (const flag of [fsConstants.O_NOFOLLOW, fsConstants.O_NONBLOCK]) {
      if (typeof flag !== 'number') continue;
      expect(ARTIFACT_OPEN_FLAGS & flag).toBeTruthy();
    }
  });

  // 【補足】`/tmp/` と `/tmp` のように同じディレクトリを指す候補ベースを 1 回だけ訪問することを検証。
  it.skipIf(process.platform === 'win32')(
    'visits a base once even when two candidate strings name it',
    async () => {
      // The candidates are the env base and `/tmp`, and they were
      // de-duplicated as STRINGS — so `/tmp/`, `/tmp/.` or a TMUX_TMPDIR
      // symlinked to /tmp produced two visits to one base. That was
      // harmless while identity was a pre-loop snapshot; it is not now that
      // the verdict re-reads it, because the first visit credits and
      // UNLINKS, and the second would read the socket this reap had just
      // removed as a swap and warn about an orphan it reaped itself. Same
      // rule cleanup.ts's sweep already states for its own scan.
      //
      // 日本語
      // 候補は env のベースと `/tmp` で、以前は「文字列として」重複除去していた — そのため `/tmp/`、`/tmp/.`、
      // あるいは /tmp へシンボリックリンクされた TMUX_TMPDIR だと 1 つのベースを 2 回訪れていた。
      // 同一性が「ループ前のスナップショット」だった間は無害だったが、判定時に読み直す今はそうではない:
      // 1 回目の訪問が認めて UNLINK し、2 回目はこの reap 自身が消した socket を「すり替え」と読み、
      // 自分で reap した孤児について警告してしまう。cleanup.ts のスイープが自身の走査について既に述べているのと同じ規則。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join('/tmp', 'capture-tui-alias-'));
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      const killLog = join(dir, 'kills');
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
SRV=""; prev=""
for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    mkdir -p -m 700 "\${TMUX_TMPDIR}/tmux-$(id -u)"  # 0700, not umask-default: a real tmux on this host refuses a looser socket dir
    : > "\${TMUX_TMPDIR}/tmux-$(id -u)/$SRV"
    s=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then
    printf '%s\n' "$TMUX_TMPDIR" >> '${killLog}'
    exit 0
  fi
done
printf 'MARK\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      // A trailing slash: a different string, the same directory. The socket
      // this creates under the real tmux dir carries this run's own unique
      // name and the credited kill unlinks it again.
      //
      // 日本語
      // 末尾スラッシュ: 文字列は違うが同じディレクトリ。これが本物の tmux ディレクトリ配下に作る socket は
      // この実行固有の名前を持ち、認められた kill が再び unlink する。
      process.env['TMUX_TMPDIR'] = '/tmp/';
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        const kills = existsSync(killLog)
          ? readFileSync(killLog, 'utf8').trim().split('\n')
          : [];
        expect(kills).toHaveLength(1);
        // And the run stays quiet: one visit, credited, nothing left to doubt.
        // そして実行は静かなまま: 訪問は 1 回、認められ、疑う余地は何も残らない。
        expect(stderr).not.toContain('WARNING');
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】/tmp にフォールバックした kill の exit 0 を、start ベースのサーバーの死として認めないことを検証。
  it.skipIf(process.platform === 'win32')(
    'does not let a kill that fell back to /tmp vouch for the start base',
    async () => {
      // `-L` PINS the socket base in the client's environment; it does not
      // bind tmux to it. An unusable base sends the client to /tmp — which
      // is why the failure path checks verdictExaminedBase before believing
      // a wording — and the success path had no equivalent: an exit 0 from a
      // kill aimed at a destroyed base was credited to that base. The
      // captured command destroys the base mid-window and binds a
      // sacrificial server at this run's unique name under /tmp; the
      // fallback kill exits 0, and the run's own server — alive behind its
      // removed socket, unreachable by `-L` and invisible to the readdir
      // sweep — was orphaned at exit 0 with nothing on stderr.
      //
      // 日本語
      // `-L` はクライアントの環境内で socket のベースを「固定（PIN）」するが、tmux をそこへ縛り付けるわけではない。
      // 使えないベースはクライアントを /tmp に向かわせる — だから失敗経路では文言を信じる前に verdictExaminedBase を確認する —
      // が、成功経路には同等のものが無かった: 破壊されたベースに向けた kill の exit 0 が、そのベースの成果として認められていた。
      // キャプチャ対象のコマンドがキャプチャ中にベースを破壊し、/tmp 配下のこの実行固有の名前で身代わりのサーバーをバインドする。
      // フォールバックの kill は exit 0 を返し、実行自身のサーバー — 消された socket の向こうで生きたまま、`-L` では届かず
      // readdir のスイープからも見えない — は exit 0 のまま孤児になり、stderr には何も出なかった。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join('/tmp', 'capture-tui-fellback-'));
      const envBase = join(dir, 'scratch');
      mkdirSync(envBase);
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      // Binds under the START base so the stamp is taken there, destroys
      // that base while the capture runs, then answers every kill with
      // exit 0 the way a fallback kill against /tmp would.
      //
      // 日本語
      // START のベース配下でバインドして stamp（socket の同一性情報）がそこで取られるようにし、キャプチャ実行中にそのベースを破壊し、
      // その後は /tmp に対するフォールバック kill がするように、すべての kill に exit 0 で答える。
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
SRV=""; prev=""
for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    mkdir -p "\${TMUX_TMPDIR}/tmux-$(id -u)"
    : > "\${TMUX_TMPDIR}/tmux-$(id -u)/$SRV"
    s=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then exit 0; fi
done
rm -rf '${envBase}'
printf 'MARK\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = envBase;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        expect(stderr).toContain('WARNING');
        expect(stderr).toContain('may still be running');
        // And it says WHICH doubt: an operator told "kill-server failed
        // twice" would go looking for a wedged server.
        //
        // 日本語
        // そして「どの」疑いかを言う: "kill-server failed twice" と言われたオペレーターは、
        // 固まったサーバーを探しに行ってしまう。
        expect(stderr).toContain('could not reach the base this run started');
        // ...and the hand-reap hint reaches THIS base: a bare `tmux -L`
        // re-resolves the socket dir from the paste environment and
        // answers 'no server running' on the very shape this fixture is.
        //
        // 日本語
        // …そして手動 reap のヒントは「この」ベースに届く: 素の `tmux -L` は貼り付けた環境から socket ディレクトリを
        // 再解決し、このフィクスチャのまさにこの形で 'no server running' と答えてしまう。
        expect(stderr).toContain(`TMUX_TMPDIR='${envBase}'`);
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】/tmp 経由で本当に reap できた場合は、kill 前に採取した stamp に基づき警告しないことを検証。
  it.skipIf(process.platform === 'win32')(
    'a fallback kill that reaped through /tmp does not warn — stamp sampled BEFORE the kill',
    async () => {
      // tmux "does not always unlink the socket of a killed server" — but
      // on the versions that DO, the unusable-TMUX_TMPDIR shape warned
      // about the orphan it had just reaped: the first kill, pinned at
      // the unusable base, could only reach the fallback /tmp, where it
      // killed this run's own server at its unique name (exit 0 — the
      // kill genuinely succeeded), and tmux unlinked the socket with it;
      // the second visit's goal-state read of the start base then found
      // the stamped socket GONE, refused the credit, and the run ended in
      // `kill-server failed twice … may still be running` over a dead
      // server. A kill's answer must be weighed against the stamp sampled
      // BEFORE the connect, not against the socket state the kill itself
      // produced. The sibling fixture above needs the opposite polarity
      // on the same words (`no server running`) where the stamp says the
      // answer was NOT ours — both directions live here.
      //
      // 日本語
      // tmux は「kill されたサーバーの socket を常に unlink するとは限らない」— だが unlink する版では、
      // 使えない TMUX_TMPDIR の形で、自分がたった今 reap した孤児について警告していた: 使えないベースに固定された
      // 最初の kill はフォールバックの /tmp にしか届かず、そこでこの実行固有の名前の自分自身のサーバーを殺し
      // （exit 0 — kill は本当に成功した）、tmux は socket も一緒に unlink した。2 回目の訪問で start ベースを
      // 目標状態として読むと、stamp した socket が消えていたので成果を拒否し、実行は死んだサーバーについて
      // `kill-server failed twice … may still be running` で終わっていた。kill の答えは、kill 自身が生んだ socket 状態ではなく、
      // 接続「前」に採取した stamp と照らして評価しなければならない。上の兄弟フィクスチャは、同じ文言（`no server running`）について
      // stamp が「自分のものではない」と言う逆の極性を必要とする — 両方向をここで扱う。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join('/tmp', 'capture-tui-fbk-'));
      const envBase = join(dir, 'no-such-base');
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      // Binds by planting this run's socket under /tmp (the fallback an
      // unusable env base forces), then answers the FIRST kill (pinned at
      // the unusable base) the way a fallback kill against /tmp that
      // killed the real server — and had tmux unlink its socket — does:
      // exit 0, socket gone. The /tmp-pinned visit then answers
      // `no server running`, honestly.
      //
      // 日本語
      // この実行の socket を /tmp 配下に置いて（使えない env ベースが強いるフォールバック）バインドし、
      // 最初の kill（使えないベースに固定）に対しては、本物のサーバーを殺し tmux が socket を unlink した
      // /tmp へのフォールバック kill と同じように答える: exit 0、socket 消失。その後 /tmp に固定した訪問は
      // 正直に `no server running` と答える。
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
SRV=""; prev=""
for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    mkdir -p -m 700 "/tmp/tmux-$(id -u)"  # 0700, not umask-default: a real tmux on this host refuses a looser socket dir
    : > "/tmp/tmux-$(id -u)/$SRV"
    s=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then
    p="/tmp/tmux-$(id -u)/$SRV"
    if [ "$TMUX_TMPDIR" = "/tmp" ]; then
      echo "no server running on $p" >&2
      exit 1
    fi
    rm -f "$p"
    exit 0
  fi
done
printf 'MARK\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      // UNUSABLE from the start: the env base this run is pinned at never
      // exists, so every kill pinned at it can only have run under /tmp.
      //
      // 日本語
      // 最初から「使えない」: この実行が固定される env ベースは一度も存在しないので、
      // そこに固定した kill はすべて /tmp の下でしか動けない。
      process.env['TMUX_TMPDIR'] = envBase;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        expect(stderr).not.toContain('WARNING');
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        // The shim plants look like this run's socket; a failure before
        // the reap leaves one behind in the shared socket dir. Scoped to
        // THIS pid's prefix, so a concurrent capture's sockets are
        // unreachable from here.
        //
        // 日本語
        // shim が置くものはこの実行の socket に見える。reap 前に失敗すると、共有の socket ディレクトリに 1 つ残る。
        // 「この pid」の接頭辞に限定しているので、並行して動く別キャプチャの socket にはここから届かない。
        spawnSync('bash', [
          '-c',
          `rm -f "/tmp/tmux-$(id -u)"/qwen-review-capture-${process.pid}-*`,
        ]);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】フォールバック名の socket がすり替えられていれば、孤児 WARNING を出し続けることを検証。
  it.skipIf(process.platform === 'win32')(
    'a swapped socket at the fallback name keeps the orphan WARNING — stamp sample is the discriminator',
    async () => {
      // The fallback-credit arm's negative direction, pinned nowhere
      // else: same unusable-env shape as the fixture above, but the name
      // the kill answers is NOT this run's socket — the stamped one was
      // removed mid-window and a fresh entry sworn in at the same path.
      // The pre-kill sample reads isSameSocket as FALSE, so the exit-0
      // (which may have killed only the replacement) must NOT be credited
      // as this run's death, and the orphan WARNING must still fire. A
      // "simplify the ternary" mutant (`? stampedSocketAlive() : false`
      // → `? true : false`) credits that exit-0 and ships green without
      // this fixture — silencing the WARNING over a server that may
      // still be live behind its removed socket.
      //
      // 日本語
      // フォールバックで成果を認める分岐の「否定方向」で、ほかでは固定されていないもの: 上のフィクスチャと同じ
      // 使えない env の形だが、kill が答える名前はこの実行の socket ではない — stamp した socket はキャプチャ中に削除され、
      // 同じパスに新しいエントリが作られた。kill 前の採取では isSameSocket が FALSE なので、exit 0
      // （置き換え物だけを殺したかもしれない）をこの実行の死として認めてはならず、孤児の WARNING は出続けなければならない。
      // 「三項演算子を単純化する」変異体（`? stampedSocketAlive() : false` → `? true : false`）は、
      // このフィクスチャが無いとその exit 0 を認めて緑のまま出荷され、消された socket の向こうで
      // まだ生きているかもしれないサーバーについての WARNING を黙らせてしまう。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join('/tmp', 'capture-tui-fbswap-'));
      const envBase = join(dir, 'no-such-base');
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      // The swap rides the first control call after the start: the
      // stamped socket is removed and a fresh entry created at the same
      // path — a new inode, which is the only property `isSameSocket`
      // reads. Repeated swaps are harmless: every later read stays
      // "not the stamped one".
      //
      // 日本語
      // すり替えは start 後最初の制御呼び出しに乗る: stamp した socket を削除し、同じパスに新しいエントリを作る —
      // 新しい inode であり、それが `isSameSocket` の読む唯一の性質。繰り返しすり替えても無害:
      // 以降の読み取りはすべて「stamp したものではない」のまま。
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
SRV=""; prev=""
for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    mkdir -p -m 700 "/tmp/tmux-$(id -u)"  # 0700, not umask-default: a real tmux on this host refuses a looser socket dir
    : > "/tmp/tmux-$(id -u)/$SRV"
    s=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "capture-pane" ]; then
    p="/tmp/tmux-$(id -u)/$SRV"
    [ -f "$p" ] && { rm -f "$p"; : > "$p"; }
    printf 'MARK\n'
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then
    if [ "$TMUX_TMPDIR" = "/tmp" ]; then
      echo "no server running on /tmp/tmux-$(id -u)/$SRV" >&2
      exit 1
    fi
    exit 0
  fi
done
printf 'MARK\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = envBase;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        expect(stderr).toContain('WARNING');
        expect(stderr).toContain('may still be running');
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        spawnSync('bash', [
          '-c',
          `rm -f "/tmp/tmux-$(id -u)"/qwen-review-capture-${process.pid}-*`,
        ]);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】stamp が無い実行は、別ベース上の自分の名前のエントリに接続も unlink もしないことを検証。
  it.skipIf(process.platform === 'win32')(
    'an unstamped run never connects or unlinks an entry at its unique name on ANOTHER base',
    async () => {
      // The 2x2 cell the guard used to leave open (no stamp × another
      // base): a start whose stamp lstat failed leaves this run with
      // nothing to compare, and until this pin existed the fail-closed
      // was gated on the start base only — so a foreign socket at this
      // run's unique name under /tmp (think of it as the USER's own) had
      // the pinned kill connected to it, was unlinked, and the run
      // exited silent. Neither must happen on a base the entry cannot
      // be shown to be this run's own on: no connect, no unlink, and
      // the entry is left for the next sweep.
      //
      // 日本語
      // ガードが以前開けたままにしていた 2x2 の升目（stamp なし × 別のベース）: stamp の lstat に失敗した start では、
      // この実行には比較対象が何も無い。この固定テストができるまで、安全側に倒す（fail-closed）処理は start ベースでしか
      // 効かなかった — そのため /tmp 配下でこの実行固有の名前にある他人の socket（ユーザー自身のものと考えよ）に
      // 固定 kill が接続し、unlink され、実行は黙って終了していた。エントリがこの実行のものだと示せないベースでは
      // どちらも起きてはならない: 接続しない、unlink しない、エントリは次のスイープに残す。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join('/tmp', 'capture-tui-unstmp-'));
      const envBase = join(dir, 'scratch');
      mkdirSync(envBase);
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      const killLog = join(dir, 'kills');
      // Binds NOTHING under the start base (stamp cannot be taken there),
      // while a foreign entry stands at this run's unique name under
      // /tmp. kill calls are logged verbatim with their TMUX_TMPDIR.
      //
      // 日本語
      // start ベース配下では何もバインドしない（そこで stamp を取れない）一方、/tmp 配下でこの実行固有の名前に
      // 他人のエントリを置く。kill の呼び出しは TMUX_TMPDIR 付きでそのままログに残す。
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
SRV=""; prev=""
for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    mkdir -p -m 700 "/tmp/tmux-$(id -u)"  # 0700, not umask-default: a real tmux on this host refuses a looser socket dir
    : > "/tmp/tmux-$(id -u)/$SRV"
    s=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then
    printf '%s\n' "$TMUX_TMPDIR" >> '${killLog}'
    echo "no server running on \${TMUX_TMPDIR}/tmux-$(id -u)/$SRV" >&2
    exit 1
  fi
done
printf 'MARK\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = envBase;
      const foreignSocket = `/tmp/tmux-${process.getuid!()}`;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        expect(stderr).not.toContain('kill-server failed twice');
        const kills = existsSync(killLog)
          ? readFileSync(killLog, 'utf8').trim().split('\n')
          : [];
        // The start base is examined honestly — and /tmp never took a
        // kill at all...
        //
        // 日本語
        // start ベースは正直に検査される — そして /tmp には一度も kill が行かない…
        expect(kills.filter((b) => b === '/tmp')).toEqual([]);
        // ...and the foreign entry at the run's unique name survives:
        // unlinked, the next sweep re-examines it.
        //
        // 日本語
        // …そして実行固有の名前にある他人のエントリは生き残る: unlink されず、次のスイープが再検査する。
        expect(
          readdirSync(foreignSocket).filter((f) =>
            f.startsWith(`qwen-review-capture-${process.pid}-`),
          ),
        ).not.toEqual([]);
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        spawnSync('bash', [
          '-c',
          `rm -f "/tmp/tmux-$(id -u)"/qwen-review-capture-${process.pid}-*`,
        ]);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】socket の同一性をループ前ではなく判定時に読み直すことを検証（reap 中のすり替え対策）。
  it.skipIf(process.platform === 'win32')(
    'reads the stamped identity at VERDICT time, not once before the loop',
    async () => {
      // The identity arm used to read a snapshot taken before the candidate
      // loop — which spans both bases' attempts, a retry and a 15s belt. A
      // daemonized survivor of the captured command (this file's documented
      // same-uid class; it knows the path from `$TMUX`) waits for the reap,
      // renames the LIVE socket away and leaves a creditable occupant at
      // the path: the stale snapshot still said "alive", the replacement's
      // goal-state verdict was credited, and the entry this capture never
      // wrote was unlinked — exit 0, no WARNING, the real server holding
      // its pane holder for up to three hours and invisible to the sweep.
      //
      // The sibling pin ('a socket that is not the stamped one') cannot
      // catch this: its own start base is credited either way, and it goes
      // red only through the fallback base. Here BOTH bases answer a
      // creditable wording, so the verdict-time read is the only thing
      // between the swap and a silent orphan.
      //
      // 日本語
      // 同一性の分岐は以前、候補ループの「前」に取ったスナップショットを読んでいた — そのループは両ベースの試行、
      // 再試行、15 秒のベルトにまたがる。キャプチャ対象コマンドがデーモン化した生き残り（このファイルが文書化している
      // 同一 uid の類型。`$TMUX` からパスを知っている）が reap を待ち、生きている socket を別名に移して、
      // 認められうる占有物をそのパスに残す: 古いスナップショットは「生きている」と言い続け、置き換え物の目標状態の判定が
      // 認められ、このキャプチャが書いていないエントリが unlink された — exit 0、WARNING なし、本物のサーバーは
      // pane の holder を最大 3 時間保持したまま、スイープからも見えなかった。
      //
      // 兄弟の固定テスト（'a socket that is not the stamped one'）はこれを捕まえられない: そちらの start ベースは
      // どちらにせよ認められ、赤になるのはフォールバックのベース経由だけ。ここでは「両方の」ベースが認められうる文言で答えるので、
      // すり替えと黙った孤児の間にあるのは判定時の読み取りだけ。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join('/tmp', 'capture-tui-verdictid-'));
      const envBase = join(dir, 'scratch');
      mkdirSync(envBase);
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
SRV=""; prev=""
for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    mkdir -p "\${TMUX_TMPDIR}/tmux-$(id -u)"
    : > "\${TMUX_TMPDIR}/tmux-$(id -u)/$SRV"
    s=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then
    p="\${TMUX_TMPDIR}/tmux-$(id -u)/$SRV"
    # The swap lands DURING the kill — after any pre-loop snapshot, before
    # the verdict this answer produces.
    # By RENAME, not rm-then-create: an inode is not a durable file name —
    # ext-family allocators hand the freed number straight back on an
    # immediate same-directory recreate, so rm+create can land the swap on
    # the SAME inode and the fixture would then be pinning nothing on those
    # filesystems while passing on tmpfs/APFS.
    if [ "$TMUX_TMPDIR" = "${envBase}" ]; then q="$p.swap"; : > "$q"; rm -f "$p"; mv -f "$q" "$p"; fi
    echo "no server running on $p" >&2
    exit 1
  fi
done
printf 'MARK\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = envBase;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        expect(stderr).toContain('WARNING');
        expect(stderr).toContain('may still be running');
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】start が例外を投げた場合でも、ENOENT の文言だけではサーバーの死と認めず警告することを検証。
  it.skipIf(process.platform === 'win32')(
    'a start that THREW still warns — the ENOENT wording buys doubt, not death',
    async () => {
      // The ENOENT class says the socket path was gone when the client
      // looked, and nothing else. Two proxies for "so the server never
      // existed" were tried here and both conflated: an absent stamp is
      // also absent when the stamp failed AFTER a successful start, and
      // `startThrew` is also set for a belt-cut start that threw with the
      // server already forked and its socket bound — the shape this file
      // documents at the start call. On a real tmux, `rm` of a live
      // server's socket answers this exact wording while `kill -0` shows it
      // alive, and the captured command is the thing that removes it. So
      // the class credits nothing on any base: a refusal that cannot prove
      // the server is gone says so, at the cost of a warning in the shape
      // where it truly never came up.
      //
      // 日本語
      // ENOENT 系は「クライアントが見たとき socket パスが無かった」ということだけを言い、それ以上は言わない。
      // 「だからサーバーは存在しなかった」の代理として 2 つ試したが、どちらも混同していた: stamp が無いのは、
      // start 成功「後に」stamp が失敗した場合も同じだし、`startThrew` はベルトで打ち切られた start が
      // サーバーを fork し socket をバインド済みのまま例外を投げた場合にも立つ — このファイルが start 呼び出しで文書化している形。
      // 本物の tmux では、生きているサーバーの socket を `rm` するとまさにこの文言で答え、`kill -0` では生きていると出る。
      // そして socket を消すのはキャプチャ対象のコマンド自身。したがってこの類型はどのベースでも何も認めない:
      // サーバーの消滅を証明できない拒否はそう言う。代償は、本当に起動しなかった形でも警告が出ること。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join('/tmp', 'capture-tui-startthrew-'));
      const envBase = join(dir, 'scratch');
      mkdirSync(envBase);
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      // start FAILS and binds nothing the stamp could see; every kill then
      // answers the ENOENT class.
      //
      // 日本語
      // start が「失敗」し、stamp が見えるものは何もバインドしない。以降の kill はすべて ENOENT 系で答える。
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
SRV=""; prev=""
for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    echo "start refused" >&2
    exit 1
  fi
  if [ "$a" = "kill-server" ]; then
    echo "error connecting to \${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)/$SRV (No such file or directory)" >&2
    exit 1
  fi
done
printf 'MARK\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = envBase;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBe(3);
        expect(stderr).toContain('WARNING');
        expect(stderr).toContain('may still be running');
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】stamp がバインド場所を証明しているとき、別ベースへは kill を接続しないことを検証。
  it.skipIf(process.platform === 'win32')(
    'never connects the kill on another base when a stamp proves the bind',
    async () => {
      // A stamp proves the bind was on the start base — the same fact
      // `confirmedDead` leans on. So a socket at this run's unique name on
      // ANY OTHER candidate base cannot be ours, and the pinned kill must
      // not connect to it. Without this the identity arm was gated on the
      // start base, and a plain foreign socket renamed onto the name under
      // /tmp passed the symlink/nlink tests and took the kill — the user's
      // own server destroyed, exit 0, no WARNING.
      //
      // 日本語
      // stamp は、バインドが start ベース上で行われたことを証明する — `confirmedDead` が頼るのと同じ事実。
      // したがって「他の」候補ベース上でこの実行固有の名前にある socket は自分のものではありえず、固定 kill はそこへ接続してはならない。
      // これが無いと同一性の分岐は start ベースでしか効かず、/tmp 配下でその名前に改名された普通の他人の socket が
      // シンボリックリンク/nlink の検査を通過して kill を受けていた — ユーザー自身のサーバーが破壊され、exit 0、WARNING なし。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const uid = String(process.getuid?.());
      const dir = mkdtempSync(join('/tmp', 'capture-tui-crossbind-'));
      const envBase = join(dir, 'scratch');
      mkdirSync(envBase);
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      const killLog = join(dir, 'kills');
      const srvFile = join(dir, 'srv');
      // Binds under the START base (stamp), records the server name, and
      // ALSO drops a foreign entry at this run's name under /tmp — the
      // renamed-foreign-socket shape. Every kill-server records the base it
      // was invoked under.
      //
      // 日本語
      // START ベース配下でバインドし（stamp）、サーバー名を記録し、さらに /tmp 配下でこの実行の名前に他人のエントリを置く —
      // 改名された他人の socket の形。kill-server はすべて、呼び出されたときのベースを記録する。
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
SRV=""; prev=""
for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    mkdir -p "\${TMUX_TMPDIR}/tmux-${uid}"
    : > "\${TMUX_TMPDIR}/tmux-${uid}/$SRV"
    printf '%s' "$SRV" > '${srvFile}'
    mkdir -p -m 700 /tmp/tmux-${uid}  # 0700, not umask-default: a real tmux on this host refuses a looser socket dir
    : > /tmp/tmux-${uid}/"$SRV"
    s=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then
    printf '%s\n' "$TMUX_TMPDIR" >> '${killLog}'
    exit 0
  fi
done
printf 'MARK\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = envBase;
      try {
        await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        const killedBases = existsSync(killLog)
          ? readFileSync(killLog, 'utf8').trim().split('\n')
          : [];
        // The start base is killed; the OTHER base (/tmp), where a socket
        // stands at this run's name with a stamp proving we did not bind
        // there, is NEVER connected to.
        // The start base is killed; the OTHER base (/tmp), where a socket
        // stands at this run's name with a stamp proving we did not bind
        // there, is NEVER connected to — pre-fix it was, destroying it.
        //
        // 日本語
        // start ベースは kill される。もう一方のベース（/tmp）— この実行の名前に socket があるが、stamp が
        // 「そこでバインドしていない」ことを証明している — には「決して」接続しない。
        // （同じ趣旨のコメントが 2 回続いている。2 つ目は「修正前は接続して破壊していた」と付け加えている）
        expect(killedBases).toContain(envBase);
        expect(killedBases).not.toContain('/tmp');
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        // Remove the foreign entry this test planted under the real /tmp.
        // このテストが本物の /tmp 配下に置いた他人のエントリを削除する。
        try {
          const srv = readFileSync(srvFile, 'utf8').trim();
          if (srv) rmSync(join('/tmp', `tmux-${uid}`, srv), { force: true });
        } catch {
          // Nothing planted, or already gone.
          // 何も置かれていないか、既に消えている。
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】別ベースでの kill 成功を、start ベースのサーバーの死の保証として扱わないことを検証。
  it.skipIf(process.platform === 'win32')(
    'does not let a kill on another base vouch for the start base',
    async () => {
      // A successful kill used to establish death GLOBALLY on the strength
      // of the server name being unique to this run. Unique is not
      // exclusive here: the captured command reads that name from `$TMUX`
      // and can bind a sacrificial server under the OTHER candidate base,
      // whose exit-0 kill then vouched for a server it never touched and
      // silenced the orphan WARNING for the real one. A present stamp
      // proves the bind happened on the start base, so a success anywhere
      // else cannot be this run's.
      //
      // 日本語
      // kill の成功は以前、サーバー名がこの実行に固有であることを根拠に、死を「全体として」確定させていた。
      // ここでは固有は排他を意味しない: キャプチャ対象コマンドは `$TMUX` からその名前を読み、もう一方の候補ベース配下で
      // 身代わりのサーバーをバインドできる。その exit 0 の kill は触れてもいないサーバーを保証し、
      // 本物の孤児についての WARNING を黙らせていた。stamp があれば start ベース上でのバインドが証明されるので、
      // それ以外での成功はこの実行のものではありえない。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join('/tmp', 'capture-tui-crossbase-'));
      const envBase = join(dir, 'scratch');
      mkdirSync(envBase);
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      // Binds under the START base (so the stamp is taken there), then
      // answers the start base's kill with the ENOENT class — the shape of
      // a live server whose socket was removed — while the OTHER base's
      // kill exits 0, as a sacrificial server's would.
      //
      // 日本語
      // START ベース配下でバインドし（stamp がそこで取られる）、start ベースの kill には ENOENT 系 —
      // socket を消された生きたサーバーの形 — で答え、もう一方のベースの kill は身代わりサーバーのように exit 0 で返す。
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
SRV=""; prev=""
for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    mkdir -p "\${TMUX_TMPDIR}/tmux-$(id -u)"
    : > "\${TMUX_TMPDIR}/tmux-$(id -u)/$SRV"
    s=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then
    if [ "$TMUX_TMPDIR" = "${envBase}" ]; then
      echo "error connecting to $TMUX_TMPDIR/tmux-$(id -u)/$SRV (No such file or directory)" >&2
      exit 1
    fi
    exit 0
  fi
done
printf 'MARK\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = envBase;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        // The capture succeeds; what must not happen is the silence.
        // キャプチャ自体は成功する。起きてはならないのは「沈黙」の方。
        expect(process.exitCode).toBeUndefined();
        expect(stderr).toContain('WARNING');
        expect(stderr).toContain('may still be running');
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】holder が使う sleep が見つからない環境では、サーバー起動前に拒否することを検証。
  it('refuses a capture whose holder would have no sleep to run', async () => {
    // The holder's watchdog (`sleep 10800`) and bounded hold loop
    // (`sleep 60` x 180) are what keep the pane open. Resolved bare, they
    // went through the PANE's inherited PATH, and under a PATH that finds
    // tmux but not sleep the watchdog exited 127 in milliseconds and fell
    // straight into `kill -9 -$$` — the whole pane process group SIGKILLed,
    // the capture window collapsed to ~0ms, and the evidence read as "the
    // command rendered nothing" with nothing naming the cause. Refuse up
    // front instead, before any server exists.
    //
    // 日本語
    // holder の見張り（`sleep 10800`）と上限付きの保持ループ（`sleep 60` x 180）が pane を開いたままにする。
    // 素の名前で解決すると pane が継承した PATH を通り、tmux は見つかるが sleep は見つからない PATH では、
    // 見張りが数ミリ秒で 127 で終了して `kill -9 -$$` にそのまま落ちる — pane のプロセスグループ全体が SIGKILL され、
    // キャプチャの時間窓は約 0ms に潰れ、証拠は原因を何も示さずに「コマンドは何も描画しなかった」と読めてしまう。
    // 代わりに、サーバーが存在する前に最初の段階で拒否する。
    probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
    const realSleepProbe = probes.sleepBin;
    probes.sleepBin = () => undefined;
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-nosleep-'));
    try {
      const { stdout, stderr } = await withStdio(() =>
        runCaptureTui({
          command: 'printf hi',
          cwd: undefined,
          cols: 80,
          rows: 24,
          settleMs: 0,
          until: undefined,
          keys: undefined,
          out: join(dir, 'cap'),
          timeoutMs: 1000,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      expect(stderr).toContain('sleep is not on PATH');
      expect(JSON.parse(stdout.trim())).toEqual({
        captured: false,
        evidence: 'none',
        reason: expect.stringContaining('sleep is not on PATH'),
      });
      // "Nothing was started" is part of the refusal's claim.
      // 「何も起動されていない」は拒否の主張の一部。
      expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
      expect(existsSync(join(dir, 'cap.json'))).toBe(false);
      expect(leakedSentinels()).toEqual([]);
    } finally {
      probes.sleepBin = realSleepProbe;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】stamp の取得だけが失敗した場合に、ENOENT の判定を死亡確認として認めないことを検証。
  it.skipIf(process.platform === 'win32')(
    'does not credit an ENOENT verdict when the STAMP merely failed',
    async () => {
      // An absent stamp is TWO states and only one of them is "start never
      // bound a socket": it is also absent when the stamp failed after a
      // SUCCESSFUL start (this file's own `startThrew` declaration says so,
      // and the captured command can produce it by unlinking the socket it
      // reaches through `$TMUX`). Crediting the ENOENT wording there read a
      // live server as reaped — exit 0, no WARNING, server and holder
      // orphaned for the holder's whole window and invisible to the
      // readdir-based sweep, which discovers orphans by the socket that
      // this state has already lost. `startThrew` separates the two.
      //
      // 日本語
      // stamp が無いのは「2 つ」の状態で、「start が socket をバインドしなかった」はそのうち 1 つだけ:
      // start が「成功した後に」stamp が失敗した場合も無い（このファイル自身の `startThrew` の宣言がそう述べており、
      // キャプチャ対象コマンドは `$TMUX` で到達した socket を unlink することでそれを作れる）。そこで ENOENT の文言を認めると
      // 生きたサーバーを reap 済みと読み — exit 0、WARNING なし、サーバーと holder は holder の時間窓いっぱい孤児となり、
      // この状態で既に失われた socket によって孤児を発見する readdir ベースのスイープからも見えなかった。
      // `startThrew` がこの 2 つを区別する。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join('/tmp', 'capture-tui-stampfail-'));
      const envBase = join(dir, 'scratch');
      mkdirSync(envBase);
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      // Starts fine and binds NOTHING the stamp can see, then answers every
      // kill with the ENOENT class — the shape of a server whose socket is
      // gone while the server itself stands.
      //
      // 日本語
      // 正常に起動するが stamp に見えるものは何もバインドせず、以降の kill にはすべて ENOENT 系で答える —
      // サーバー自体は動いているのに socket だけが消えた形。
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    s=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then
    SRV=""; prev=""
    for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
    echo "error connecting to \${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)/$SRV (No such file or directory)" >&2
    exit 1
  fi
done
printf 'MARK\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = envBase;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        // The capture itself still succeeds — this is about what the reap
        // is entitled to claim afterwards, not about failing the run.
        //
        // 日本語
        // キャプチャ自体は成功のまま — これは reap が後から何を主張してよいかの話であって、実行を失敗させる話ではない。
        expect(process.exitCode).toBeUndefined();
        expect(existsSync(join(dir, 'cap.json'))).toBe(true);
        expect(stderr).toContain('WARNING');
        expect(stderr).toContain('kill-server failed twice');
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】同一性の記録が無いエントリには接続を拒否し、手動 reap コマンド付きの WARNING を出すことを検証。
  it.skipIf(process.platform === 'win32')(
    'refuses to connect to an entry it has no recorded identity for',
    async () => {
      // The identity half of the entry guard compares against the stamp, so
      // an ABSENT stamp silently disabled it: a plain foreign socket bound
      // at this run's own unique name passed "not a symlink" and "one link"
      // and took the pinned kill. Absent-stamp is reachable without any
      // race — a start that bound under the other base, or a stamp lstat
      // that failed — so the check fails closed: an entry standing on the
      // start base that this run cannot show is its own is not connected
      // to, and the WARNING carries the manual reap command.
      //
      // 日本語
      // エントリ・ガードの同一性の半分は stamp と比較するので、stamp が「無い」とガードが黙って無効化されていた:
      // この実行固有の名前でバインドされた普通の他人の socket が "not a symlink" と "one link" を通過し、固定 kill を受けていた。
      // stamp 無しはレースなしでも到達できる — もう一方のベースでバインドした start や、stamp の lstat 失敗 — ので、
      // 検査は安全側に倒す（fail closed）: この実行のものと示せない start ベース上のエントリには接続せず、
      // WARNING に手動 reap コマンドを載せる。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join('/tmp', 'capture-tui-nostamp-'));
      const envBase = join(dir, 'scratch');
      mkdirSync(envBase);
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      const killLog = join(dir, 'kills');
      // Binds nothing at start (so the stamp finds nothing), then an entry
      // APPEARS at the start base while the capture runs.
      //
      // 日本語
      // start では何もバインドせず（stamp は何も見つけない）、キャプチャ実行中に start ベースにエントリが「現れる」。
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
SRV=""; prev=""
for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    s=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then
    printf '%s\n' "$TMUX_TMPDIR" >> '${killLog}'
    echo "error connecting to \${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)/$SRV (No such file or directory)" >&2
    exit 1
  fi
done
mkdir -p "\${TMUX_TMPDIR}/tmux-$(id -u)"
: > "\${TMUX_TMPDIR}/tmux-$(id -u)/$SRV"
printf 'MARK\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = envBase;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        const killedBases = existsSync(killLog)
          ? readFileSync(killLog, 'utf8').trim().split('\n')
          : [];
        // The start base carries an entry with no recorded identity: never
        // connected to...
        //
        // 日本語
        // start ベースには同一性の記録が無いエントリがある: 決して接続しない…
        expect(killedBases).not.toContain(envBase);
        // ...while the base that carries no entry at all is still killed,
        // which is what separates a refusal from a reap that never ran.
        //
        // 日本語
        // …一方、エントリが何も無いベースは引き続き kill される。これが「拒否」と「reap が一度も走らなかった」を区別する。
        expect(killedBases).toContain('/tmp');
        expect(stderr).toContain('the reap refused to connect');
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】このキャプチャがバインドしていないエントリ（ハードリンク）経由で kill を接続しないことを検証。
  it.skipIf(process.platform === 'win32')(
    'never connects a kill through an entry this capture did not bind',
    async () => {
      // The reap addresses the socket by NAME and tmux connects to whatever
      // that name resolves to. The captured command runs under this uid —
      // untrusted code is what a review captures — and knows the path from
      // `$TMUX`; a HARD LINK planted there aims the pinned kill-server at
      // another server, which dies with exit 0 while `confirmedDead` credits
      // the success globally and nothing warns. That is this command's
      // headline premise failing, so the entry is inspected first, exactly
      // as the sibling sweep in cleanup.ts inspects its own.
      //
      // 日本語
      // reap は socket を「名前で」指定し、tmux はその名前が解決される先に接続する。キャプチャ対象コマンドはこの uid で動き —
      // レビューがキャプチャするのは信頼できないコードだ — `$TMUX` からパスを知っている。そこに置かれた「ハードリンク」は
      // 固定 kill-server を別のサーバーへ向け、そのサーバーは exit 0 で死に、`confirmedDead` は成功を全体として認め、何も警告しない。
      // これはこのコマンドの看板となる前提の破綻なので、cleanup.ts の兄弟スイープが自分のエントリを検査するのとまったく同じく、
      // まずエントリを検査する。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const uid = process.getuid?.();
      // Short base by necessity: a unix socket path is capped near 104 bytes,
      // and the default mkdtemp parent plus a capture server name overruns it.
      //
      // 日本語
      // やむを得ず短いベース: unix ソケットのパスは約 104 バイトが上限で、既定の mkdtemp の親とキャプチャサーバー名を足すと超えてしまう。
      const base = mkdtempSync('/tmp/ctui-r111-');
      const sockDir = join(base, `tmux-${String(uid)}`);
      mkdirSync(sockDir, { recursive: true, mode: 0o700 });
      // A FOREIGN server's socket — what the planted link would aim at. A
      // real one, because the guard's question is the entry's type and link
      // count, and a regular file would answer a weaker one.
      //
      // 日本語
      // 他人のサーバーの socket — 置かれたリンクが向く先。本物の socket を使うのは、ガードが問うのがエントリの種類と
      // リンク数であり、通常ファイルではより弱い問いにしか答えないから。
      const foreign = join(sockDir, 'foreign');
      const foreignServer = createServer();
      await new Promise<void>((resolveListen) => {
        foreignServer.listen(foreign, () => resolveListen());
      });
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-r111-'));
      const killLog = join(dir, 'kills');
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      // The shim plants at new-session — the earliest moment the server name
      // exists — and records the base of every kill it is asked to make.
      //
      // 日本語
      // shim は new-session の時点 — サーバー名が存在する最も早い瞬間 — で設置し、依頼されたすべての kill のベースを記録する。
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    srv=$(printf '%s\\n' "$@" | grep -o 'qwen-review-capture-[0-9]*-[0-9a-f]*' | head -1)
    [ -n "$srv" ] && ln '${foreign}' '${sockDir}'/"$srv"
    s=$(printf '%s\\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then
    printf '%s\\n' "$TMUX_TMPDIR" >> '${killLog}'
    exit 0
  fi
done
printf 'MARK\\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = base;
      try {
        await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: undefined,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 5000,
          } as never),
        );
        const killedBases = existsSync(killLog)
          ? readFileSync(killLog, 'utf8').trim().split('\n')
          : [];
        // The planted base is never connected to...
        // 設置されたベースには決して接続しない…
        expect(killedBases).not.toContain(base);
        // ...while the untouched fallback base still gets its kill, which is
        // what separates "the guard refused" from "the reap never ran".
        //
        // 日本語
        // …一方、手付かずのフォールバックのベースは引き続き kill を受ける。これが「ガードが拒否した」と「reap が一度も走らなかった」を区別する。
        expect(killedBases).toContain('/tmp');
        // And the entry is left standing: it may BE the foreign socket,
        // reached through the link, so unlinking it is not this run's to do.
        //
        // 日本語
        // そしてエントリは残される: リンク経由で到達した他人の socket そのものかもしれないので、unlink するのはこの実行の仕事ではない。
        const planted = readdirSync(sockDir).filter((n) =>
          n.startsWith('qwen-review-capture-'),
        );
        expect(planted).toHaveLength(1);
        expect(lstatSync(join(sockDir, planted[0])).nlink).toBe(2);
        // The foreign server is untouched — the whole point.
        // 他人のサーバーは手付かず — これが要点のすべて。
        expect(lstatSync(foreign).isSocket()).toBe(true);
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        foreignServer.close();
        rmSync(base, { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】キャプチャ中に <out>.png に置かれたシンボリックリンクを辿って描画しないことを検証。
  it.skipIf(process.platform === 'win32')(
    'does not render THROUGH a symlink planted at <out>.png mid-window',
    async () => {
      // The png stamp is taken before the window, and the ladder used to
      // consult nothing but it: an occupant arriving at <out>.png during
      // the window was written through by freeze (following the link out
      // of the --out base), the exact escape writeArtifact's changed()
      // closes for the .ans and the manifest. The ladder must decide
      // occupancy AGAIN at render time.
      //
      // 日本語
      // png の stamp は時間窓の前に取られ、証拠の段は以前それしか参照していなかった: 時間窓の間に <out>.png に現れた占有物は
      // freeze によって書き込まれていた（リンクを辿って --out のベースの外へ）— これは writeArtifact の changed() が
      // .ans と manifest について塞いでいるのとまったく同じ抜け道。段は描画時にもう一度（AGAIN）占有を判定しなければならない。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const realFreezeProbe = probes.freeze;
      probes.freeze = () => ({ status: 'ok', out: '' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-pngsym-'));
      const outside = join(dir, 'victim.txt');
      writeFileSync(outside, 'VICTIM-CONTENT');
      writeFakeTmux(dir, `    ln -s '${outside}' '${join(dir, 'cap.png')}'`);
      const freezeBin = join(dir, 'fakebin', 'freeze');
      writeFileSync(
        freezeBin,
        '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\nprintf \'PNG-BYTES\' > "$last"\nexit 0\n',
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realBin = freezeRender.bin;
      process.env['PATH'] = `${join(dir, 'fakebin')}:${realPath ?? ''}`;
      freezeRender.bin = freezeBin;
      try {
        await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        // The link's target never received the render...
        // リンク先は描画結果を一度も受け取っていない…
        expect(readFileSync(outside, 'utf8')).toBe('VICTIM-CONTENT');
        // ...and the link itself is not ours to remove.
        // …そしてリンク自体を削除するのはこの実行の仕事ではない。
        expect(lstatSync(join(dir, 'cap.png')).isSymbolicLink()).toBe(true);
        const manifest = JSON.parse(
          readFileSync(join(dir, 'cap.json'), 'utf8'),
        );
        expect(manifest.evidence).toBe('ans-only');
        expect(manifest.pngPath).toBeNull();
        expect(manifest.degradedBecause).toContain(
          'holds a file this capture did not write',
        );
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        freezeRender.bin = realBin;
        probes.freeze = realFreezeProbe;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】freeze が --output の拡張子で形式を決めるため、一時出力名も .png で終わり、本物の PNG が着地することを検証。
  it.skipIf(process.platform === 'win32')(
    'lands a PNG the publish gate accepts — freeze picks its format FROM the --output extension',
    async () => {
      // freeze v0.2.2 chooses .png/.svg/.webp by the --output extension
      // and falls back to SVG for anything else. The render used to stage
      // at `<out>.png.render-<nonce>` — no .png extension — so on every
      // real-freeze host the rung landed an SVG at <out>.png, certified
      // `evidence: "png"`, and the repo's own publish allowlist refused it
      // on content (maintainer-measured on the real binary). This fake
      // freeze honours the extension exactly like the real one, so a
      // regression of the staged name's suffix goes red here: the landed
      // file must sniff as PNG through the same gate publish-assets uses.
      //
      // 日本語
      // freeze v0.2.2 は --output の拡張子で .png/.svg/.webp を選び、それ以外は SVG にフォールバックする。
      // 描画は以前 `<out>.png.render-<nonce>`（.png 拡張子なし）に一時出力していたので、本物の freeze があるホストでは毎回
      // <out>.png に SVG が置かれ、`evidence: "png"` と認定され、リポジトリ自身の公開許可リストが内容を理由に拒否していた
      // （メンテナーが実バイナリで計測）。この偽 freeze は本物と同じく拡張子に従うので、一時出力名の接尾辞が退行するとここで赤になる:
      // 置かれたファイルは publish-assets が使うのと同じゲートで PNG と判定されなければならない。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const realFreezeProbe = probes.freeze;
      probes.freeze = () => ({ status: 'ok', out: '' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-pngext-'));
      writeFakeTmux(dir, 'true');
      const freezeBin = join(dir, 'fakebin', 'freeze');
      writeFileSync(
        freezeBin,
        '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\ncase "$last" in\n' +
          '  *.png) printf \'\\211PNG\\015\\012\\032\\012\' > "$last";;\n' +
          '  *) printf \'<svg xmlns="http://www.w3.org/2000/svg"></svg>\' > "$last";;\n' +
          'esac\nexit 0\n',
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realBin = freezeRender.bin;
      process.env['PATH'] = `${join(dir, 'fakebin')}:${realPath ?? ''}`;
      freezeRender.bin = freezeBin;
      try {
        await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        const manifest = JSON.parse(
          readFileSync(join(dir, 'cap.json'), 'utf8'),
        );
        expect(manifest.evidence).toBe('png');
        // The pipeline claim, validated by the same predicate the publish
        // loop calls — anything but PNG bytes here (the SVG shape) fails.
        //
        // 日本語
        // パイプライン全体の主張を、公開ループが呼ぶのと同じ述語（validateAssetContent）で検証する — PNG のバイト列以外（SVG の形）はここで失敗する。
        const landed = readFileSync(join(dir, 'cap.png'));
        expect(validateAssetContent('cap.png', landed.subarray(0, 8))).toEqual({
          ok: true,
        });
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        freezeRender.bin = realBin;
        probes.freeze = realFreezeProbe;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】描画失敗時に、キャプチャ中に置かれた <out>.png を削除しないことを検証。
  it.skipIf(process.platform === 'win32')(
    'does not DELETE a file planted at <out>.png mid-window when the render fails',
    async () => {
      // The sibling harm on the failed-render cleanup: it removes the png
      // only when `changed()` credits it to this run, but with no occupant
      // stamped before the window, a file the captured command planted
      // mid-window counted as ours and was silently deleted on a run that
      // reported success.
      //
      // 日本語
      // 描画失敗時の後始末にある兄弟の害: png を削除するのは `changed()` がこの実行の成果と認めたときだけだが、
      // 時間窓の前に占有物が stamp されていないと、キャプチャ対象コマンドが窓の途中で置いたファイルが自分のものと数えられ、
      // 成功を報告した実行で黙って削除されていた。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const realFreezeProbe = probes.freeze;
      probes.freeze = () => ({ status: 'ok', out: '' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-pngplant-'));
      writeFakeTmux(
        dir,
        `    printf 'PLANTED-BY-COMMAND' > '${join(dir, 'cap.png')}'`,
      );
      const freezeBin = join(dir, 'fakebin', 'freeze');
      writeFileSync(
        freezeBin,
        '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\nexit 9\n',
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realBin = freezeRender.bin;
      process.env['PATH'] = `${join(dir, 'fakebin')}:${realPath ?? ''}`;
      freezeRender.bin = freezeBin;
      try {
        await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        expect(readFileSync(join(dir, 'cap.png'), 'utf8')).toBe(
          'PLANTED-BY-COMMAND',
        );
        const manifest = JSON.parse(
          readFileSync(join(dir, 'cap.json'), 'utf8'),
        );
        expect(manifest.evidence).toBe('ans-only');
        expect(manifest.pngPath).toBeNull();
        expect(manifest.degradedBecause).toContain(
          'holds a file this capture did not write',
        );
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        freezeRender.bin = realBin;
        probes.freeze = realFreezeProbe;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】描画失敗時、破損した png は帰属を判定できないので削除せず残すことを検証。
  it.skipIf(process.platform === 'win32')(
    'leaves a TORN png when the render fails — deletion cannot attribute it',
    async () => {
      // Sibling of the plant test above for the occupant THIS run's
      // freeze wrote: a torn png at the path the manifest is about to
      // deny is indistinguishable from a foreign file claimed during the
      // probe/render window — an empty pre-window stamp makes changed()
      // reduce to occupied() — and deleting on presence alone destroyed
      // the foreign shape (probe-reproduced). The sibling manifest-write
      // cleanup already spares the png whenever the render produced
      // nothing; the failed-render arm keeps its hands off too and names
      // the leftover.
      //
      // 日本語
      // 上の設置テストの兄弟で、「この」実行の freeze が書いた占有物について: manifest がまさに否認しようとしているパスの
      // 破損した（torn）png は、プローブ/描画の時間窓の間に他人が置いたファイルと区別できない — 窓の前の stamp が空だと
      // changed() は occupied() と同じになる — ので、存在だけを根拠に削除すると他人の形を破壊していた（プローブ再現済み）。
      // 兄弟の manifest 書き込み時の後始末は、描画が何も生まなかったときは既に png に手を出さない。描画失敗の分岐も
      // 同じく手を出さず、残ったものの名前を挙げる。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const realFreezeProbe = probes.freeze;
      probes.freeze = () => ({ status: 'ok', out: '' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-pngtorn-'));
      writeFakeTmux(dir, '    :');
      const freezeBin = join(dir, 'fakebin', 'freeze');
      writeFileSync(
        freezeBin,
        '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\nprintf torn > "$last"\nexit 9\n',
        {
          mode: 0o755,
        },
      );
      const realPath = process.env['PATH'];
      const realBin = freezeRender.bin;
      process.env['PATH'] = `${join(dir, 'fakebin')}:${realPath ?? ''}`;
      freezeRender.bin = freezeBin;
      try {
        await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        const manifest = JSON.parse(
          readFileSync(join(dir, 'cap.json'), 'utf8'),
        );
        expect(manifest.evidence).toBe('ans-only');
        expect(manifest.pngPath).toBeNull();
        expect(readFileSync(join(dir, 'cap.png'), 'utf8')).toBe('torn');
        expect(manifest.degradedBecause).toContain('left in place');
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        freezeRender.bin = realBin;
        probes.freeze = realFreezeProbe;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】manifest 書き込み失敗時の後始末が、所有者が書き直した（自分のものではない）png を削除しないことを検証。
  it.skipIf(process.platform === 'win32')(
    'spares a spared png the owner rewrote when the MANIFEST write fails',
    async () => {
      // The clear phase left the user's png (no manifest proved ownership)
      // and the ladder degraded on the stamp — png null, never touched.
      // The owner rewriting their own file inside the window then
      // answered changed() true, and the manifest-write cleanup deleted a
      // file the ladder had classified as not ours: changed() answers
      // "the occupant changed", not "this run put it there"
      // (probe-reproduced; no adversarial race — the window legally runs
      // up to an hour). The plant stands in for the owner's rewrite AND
      // for the manifest write failing, so the shape needs no real tmux.
      //
      // 日本語
      // 消去フェーズはユーザーの png を残し（所有を証明する manifest が無かった）、段は stamp を見て劣化した — png は null、一度も触っていない。
      // その後、所有者が時間窓の中で自分のファイルを書き直すと changed() が true を返し、manifest 書き込み時の後始末が、
      // 段が「自分のものではない」と分類したファイルを削除していた: changed() が答えるのは「占有物が変わった」であって、
      // 「この実行がそこに置いた」ではない（プローブ再現済み。敵対的なレースではない — 時間窓は正当に最大 1 時間続く）。
      // 設置処理は所有者の書き直しと manifest 書き込み失敗の両方を代役するので、この形には本物の tmux が不要。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-pngspare-'));
      writeFileSync(join(dir, 'cap.png'), 'USER-ORIGINAL');
      writeFakeTmux(
        dir,
        `    printf 'USER-REWRITTEN-BY-OWNER' > '${join(dir, 'cap.png')}'\n    mkdir '${join(dir, 'cap.json')}'`,
      );
      const realPath = process.env['PATH'];
      process.env['PATH'] = `${join(dir, 'fakebin')}:${realPath ?? ''}`;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBe(3);
        expect(stderr).toContain('cannot write capture manifest');
        expect(readFileSync(join(dir, 'cap.png'), 'utf8')).toBe(
          'USER-REWRITTEN-BY-OWNER',
        );
        // The cleanup DID run — the .ans this run wrote is gone with it,
        // and the collision occupant is never ours to remove.
        //
        // 日本語
        // 後始末は「実際に」走った — この実行が書いた .ans はそれと一緒に消えており、衝突した占有物はこの実行が消すものでは決してない。
        expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
        expect(statSync(join(dir, 'cap.json')).isDirectory()).toBe(true);
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】描画の時間窓の中に置かれたシンボリックリンク越しに描画結果を着地させないことを検証。
  it.skipIf(process.platform === 'win32')(
    'does not land a render THROUGH a symlink planted during the render window',
    async () => {
      // The pngsym sibling plants its link during the CAPTURE; this one
      // plants it inside the render itself — the check-then-write window
      // the pre-staging ladder left open (probe-verified on freeze v0.2.2:
      // freeze opens the OUTPUT name it is given and follows the link).
      // The render writes a nonce'd sibling and lands by rename, and a
      // claimant at the landing path degrades the ladder instead of being
      // replaced.
      //
      // 日本語
      // pngsym の兄弟は「キャプチャ中」にリンクを置くが、こちらは描画そのものの中に置く — 一時出力導入前の段が開けていた
      // 「確認してから書く（check-then-write）」の窓（freeze v0.2.2 でプローブ確認: freeze は渡された出力名を開き、リンクを辿る）。
      // 描画は nonce 付きの兄弟ファイルに書いて rename で着地させ、着地先パスに先客がいれば置き換えずに段を劣化させる。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const realFreezeProbe = probes.freeze;
      probes.freeze = () => ({ status: 'ok', out: '' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-pngland-'));
      const outside = join(dir, 'victim.txt');
      writeFileSync(outside, 'VICTIM-CONTENT');
      writeFakeTmux(dir, '    :');
      const freezeBin = join(dir, 'fakebin', 'freeze');
      writeFileSync(
        freezeBin,
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
ln -s '${outside}' '${join(dir, 'cap.png')}'
printf 'PNG-BYTES' > "$last"
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realBin = freezeRender.bin;
      process.env['PATH'] = `${join(dir, 'fakebin')}:${realPath ?? ''}`;
      freezeRender.bin = freezeBin;
      try {
        await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        expect(readFileSync(outside, 'utf8')).toBe('VICTIM-CONTENT');
        expect(lstatSync(join(dir, 'cap.png')).isSymbolicLink()).toBe(true);
        const manifest = JSON.parse(
          readFileSync(join(dir, 'cap.json'), 'utf8'),
        );
        expect(manifest.evidence).toBe('ans-only');
        expect(manifest.pngPath).toBeNull();
        expect(manifest.degradedBecause).toContain(
          'holds a file this capture did not write',
        );
        // The nonce'd stage never outlives the run.
        // nonce 付きの一時ファイルは実行より長く残らない。
        expect(readdirSync(dir).filter((f) => f.includes('.render-'))).toEqual(
          [],
        );
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        freezeRender.bin = realBin;
        probes.freeze = realFreezeProbe;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】描画の入力を nonce 付きのハードリンクで固定し、freeze が .ans を名前で読まないことを検証。
  it.skipIf(process.platform === 'win32')(
    'stages the render INPUT under a nonce — freeze never reads the .ans by name',
    async () => {
      // A swap of the .ans during the probe window fed foreign bytes to a
      // by-name render input (probe-verified): the staged hard link pins
      // the bytes this run wrote under a name only this run knows. The
      // fake refuses to render from the literal .ans name — the
      // pre-staging argv fails it.
      //
      // 日本語
      // プローブの時間窓の間に .ans がすり替わると、名前で指定した描画入力に他人のバイト列が渡っていた（プローブ確認済み）:
      // 一時出力用のハードリンクが、この実行だけが知る名前の下で、この実行が書いたバイト列を固定する。
      // 偽物は .ans の文字通りの名前からの描画を拒否する — 一時出力導入前の argv はここで失敗する。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const realFreezeProbe = probes.freeze;
      probes.freeze = () => ({ status: 'ok', out: '' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-ansstage-'));
      writeFakeTmux(dir, '    :');
      const freezeBin = join(dir, 'fakebin', 'freeze');
      writeFileSync(
        freezeBin,
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$mid3" = '${join(dir, 'cap.ans')}' ] && { echo "render read the .ans by name" >&2; exit 9; }
[ -s "$mid3" ] || { echo "render input missing" >&2; exit 9; }
printf 'x' > "$last"
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realBin = freezeRender.bin;
      process.env['PATH'] = `${join(dir, 'fakebin')}:${realPath ?? ''}`;
      freezeRender.bin = freezeBin;
      try {
        await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        const manifest = JSON.parse(
          readFileSync(join(dir, 'cap.json'), 'utf8'),
        );
        expect(manifest.evidence).toBe('png');
        expect(readdirSync(dir).filter((f) => f.includes('.render-'))).toEqual(
          [],
        );
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        freezeRender.bin = realBin;
        probes.freeze = realFreezeProbe;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // Where permission bits do not bind, the r-x directory still takes the
  // link and the staging failure this test needs never happens.
  //
  // 日本語
  // パーミッションビットが効かない環境では r-x のディレクトリでもリンクを受け付けてしまい、
  // このテストが必要とする一時出力の失敗が起きない。
  // 【補足】一時出力（linkSync）自体が失敗したときは、すり替えと誤報せず劣化して続行することを検証。
  it.skipIf(!arePermissionBitsEnforced())(
    'degrades rather than falsely claiming a swap when staging itself fails',
    async () => {
      // R20-2 set `ansLost` unconditionally in the staging catch, conflating
      // a real swap with `linkSync` ITSELF failing — a host with no link()
      // (exFAT/FAT/WSL DrvFs), or ENOSPC/EACCES on the stage's directory
      // entry. There the .ans this run wrote is intact, so refusing with
      // "replaced during the render window" is factually false and wedges
      // the --out for every later capture. Identity decides: an intact .ans
      // is a stage failure to degrade past, not a swap to refuse over.
      //
      // 日本語
      // R20-2 は一時出力の catch で `ansLost` を無条件に立てており、本物のすり替えと `linkSync` 自体の失敗を混同していた —
      // link() の無いホスト（exFAT/FAT/WSL DrvFs）や、一時出力のディレクトリエントリでの ENOSPC/EACCES。
      // その場合この実行が書いた .ans は無傷なので、"replaced during the render window" で拒否するのは事実として誤りで、
      // 以降のすべてのキャプチャで --out を詰まらせる。判断するのは同一性: 無傷の .ans は劣化して通過すべき一時出力の失敗であり、
      // 拒否すべきすり替えではない。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const realFreezeProbe = probes.freeze;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-stagefail-'));
      writeFakeTmux(dir, '    :');
      const realPath = process.env['PATH'];
      process.env['PATH'] = `${join(dir, 'fakebin')}:${realPath ?? ''}`;
      // Make the --out directory unwritable DURING the render window, after
      // the .ans is already on disk: the stage linkSync then fails with
      // EACCES while <out>.ans stays exactly the bytes this run wrote. (A
      // read-only dir also fails the manifest write, so the run still
      // refuses — but for the honest reason, never the fabricated swap.)
      //
      // 日本語
      // .ans が既にディスク上にある後、描画の時間窓の間に --out ディレクトリを書き込み不可にする: 一時出力の linkSync は
      // EACCES で失敗する一方、<out>.ans はこの実行が書いたバイト列のまま。（読み取り専用ディレクトリでは manifest 書き込みも失敗するので
      // 実行はやはり拒否するが — 正直な理由で、でっち上げのすり替えではない。）
      probes.freeze = () => {
        chmodSync(dir, 0o500);
        return { status: 'ok', out: '' } as const;
      };
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        // The staging failed on an intact .ans — never the false swap claim
        // that stranded it and wedged the --out.
        //
        // 日本語
        // 一時出力は無傷の .ans 上で失敗した — それを取り残し --out を詰まらせた、誤ったすり替えの主張は決してしない。
        expect(stderr).not.toContain('replaced while the render');
        expect(stderr).not.toContain('replaced during the render window');
      } finally {
        chmodSync(dir, 0o700);
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        probes.freeze = realFreezeProbe;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】inode を保ったままその場で書き直された .ans を、ino+size+mtime の比較で検出して拒否することを検証。
  it.skipIf(process.platform === 'win32')(
    'refuses a render input rewritten IN PLACE — the inode never changed',
    async () => {
      // The sibling below swaps the file; this one rewrites it. The staging
      // check pinned its input by inode alone, and an in-place rewrite keeps
      // the inode by definition — no allocator reuse needed, nothing to
      // race. So an actor that truncates and rewrites <out>.ans inside the
      // stamp→link window (which spans the whole freeze availability probe)
      // had its bytes staged, rendered and credited at the publishable png
      // rung, with a manifest naming both artifacts: a complete evidence
      // forgery reported as success. Identity here is now the comparison
      // `changed()` and isSameSocket already make — ino, size and mtime —
      // and size and mtime are exactly what an in-place rewrite moves.
      //
      // 日本語
      // 下の兄弟はファイルを「すり替える」が、こちらは「書き直す」。一時出力の検査は入力を inode だけで固定しており、
      // その場での書き直しは定義上 inode を保つ — アロケータの再利用もレースも不要。そのため stamp→link の窓
      // （freeze の利用可否プローブ全体にまたがる）の中で <out>.ans を切り詰めて書き直す者は、そのバイト列を一時出力・描画させ、
      // 公開可能な png の段として認めさせ、両方の成果物を記した manifest まで書かせることができた: 成功として報告される完全な証拠偽造。
      // ここでの同一性は今や `changed()` と isSameSocket が既に行っている比較 — ino・size・mtime — であり、
      // size と mtime はまさにその場の書き直しで変わるもの。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const realFreezeProbe = probes.freeze;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-inplace-'));
      writeFakeTmux(dir, '    :');
      const freezeBin = join(dir, 'fakebin', 'freeze');
      const rendered = join(dir, 'freeze-ran');
      writeFileSync(
        freezeBin,
        `#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\ncat "$mid3" > "$last"\n: > '${rendered}'\nexit 0\n`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realBin = freezeRender.bin;
      process.env['PATH'] = `${join(dir, 'fakebin')}:${realPath ?? ''}`;
      freezeRender.bin = freezeBin;
      let inodeHeld = false;
      probes.freeze = () => {
        const ans = join(dir, 'cap.ans');
        const before = lstatSync(ans).ino;
        // Same file, new bytes — the shape an inode comparison cannot see.
        // 同じファイル、新しいバイト列 — inode の比較では見えない形。
        writeFileSync(ans, 'FORGED-EVIDENCE-BYTES-FORGED-EVIDENCE-BYTES');
        inodeHeld = lstatSync(ans).ino === before;
        return { status: 'ok', out: '' } as const;
      };
      try {
        const { stdout } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        // The premise: the inode really did survive the rewrite, so an
        // inode-only check would have passed these bytes through.
        //
        // 日本語
        // 前提: inode は書き直し後も本当に残っていたので、inode だけの検査ならこのバイト列を通していた。
        expect(inodeHeld).toBe(true);
        // ino+size+mtime catches it, and a .ans that is no longer this run's
        // is no honest evidence: the run REFUSES rather than credit the
        // forged bytes or mint the signature that would delete them.
        //
        // 日本語
        // ino+size+mtime ならこれを捕まえる。そしてもはやこの実行のものではない .ans は正直な証拠ではない:
        // 実行は偽造されたバイト列を認めたり、それを削除する署名（signature）を作ったりせず、拒否（REFUSE）する。
        expect(process.exitCode).toBe(3);
        expect(JSON.parse(stdout.trim())).toEqual({
          captured: false,
          evidence: 'none',
          reason: expect.stringContaining('replaced during the render window'),
        });
        expect(existsSync(join(dir, 'cap.json'))).toBe(false);
        // freeze never saw the staged input, and the forged file is left in
        // place (not ours to delete), just never credited.
        //
        // 日本語
        // freeze は一時出力の入力を一度も見ておらず、偽造ファイルはその場に残される（削除するのは自分の仕事ではない）が、決して認められない。
        expect(existsSync(rendered)).toBe(false);
        expect(readFileSync(join(dir, 'cap.ans'), 'utf8')).toBe(
          'FORGED-EVIDENCE-BYTES-FORGED-EVIDENCE-BYTES',
        );
        expect(readdirSync(dir).filter((f) => f.includes('.render-'))).toEqual(
          [],
        );
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        freezeRender.bin = realBin;
        probes.freeze = realFreezeProbe;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】一時出力前に .ans がシンボリックリンクにすり替えられた場合に拒否することを検証（Linux/darwin 両方の link() の挙動を想定）。
  it.skipIf(process.platform === 'win32')(
    "refuses a symlink swapped in for the .ans before staging — neither platform's link() refuses it",
    async () => {
      // The staging comment claimed link() refuses a symlinked ansPath
      // with ELOOP; neither platform does. Measured on Linux it CLONES the
      // link, so a survivor swapping ansPath for a symlink during the probe
      // window (a fresh freeze availability probe — seconds, not
      // microseconds) staged the link intact and freeze rendered the
      // victim's bytes, credited as "evidence": "png" (probe-verified end
      // to end). Measured on darwin it FOLLOWS the link instead, staging a
      // hard link to the victim's own inode — a regular file, so a
      // type-only guard passes it and the same bytes are credited. Identity
      // is what refuses both: the stage must name the inode this run's own
      // .ans write produced.
      //
      // 日本語
      // 一時出力のコメントは「link() はシンボリックリンクの ansPath を ELOOP で拒否する」と主張していたが、どちらのプラットフォームもそうしない。
      // Linux で計測すると link() はリンクを「複製」するので、プローブの窓（freeze 利用可否の新規プローブ — マイクロ秒ではなく秒単位）の間に
      // ansPath をシンボリックリンクにすり替えた生き残りプロセスは、リンクをそのまま一時出力させ、freeze は被害者のバイト列を描画し、
      // "evidence": "png" として認められていた（端から端までプローブ確認済み）。darwin で計測すると逆にリンクを「辿り」、
      // 被害者自身の inode へのハードリンクを一時出力する — 通常ファイルなので種類だけのガードは通過し、同じバイト列が認められる。
      // 両方を拒否するのは同一性: 一時出力は、この実行自身の .ans 書き込みが生んだ inode を指していなければならない。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const realFreezeProbe = probes.freeze;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-anssym-'));
      const victim = join(dir, 'victim.txt');
      writeFileSync(victim, 'FOREIGN-VICTIM-BYTES');
      writeFakeTmux(dir, '    :');
      const freezeBin = join(dir, 'fakebin', 'freeze');
      const rendered = join(dir, 'freeze-ran');
      writeFileSync(
        freezeBin,
        // Reads the staged input by name — following a symlink exactly
        // like the real freeze (measured on v0.2.2) — and records that it
        // ran at all.
        //
        // 日本語
        // 一時出力の入力を名前で読み — 本物の freeze（v0.2.2 で計測）とまったく同じくシンボリックリンクを辿る — 実行されたこと自体を記録する。
        `#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\ncat "$mid3" > "$last"\n: > '${rendered}'\nexit 0\n`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realBin = freezeRender.bin;
      process.env['PATH'] = `${join(dir, 'fakebin')}:${realPath ?? ''}`;
      freezeRender.bin = freezeBin;
      // The swap rides the freeze AVAILABILITY probe: it runs after the
      // .ans is on disk and before the staging linkSync — the seconds-long
      // window the survivor class plants in.
      //
      // 日本語
      // すり替えは freeze の「利用可否」プローブに乗る: それは .ans がディスクに書かれた後、一時出力の linkSync の前に走る —
      // 生き残りプロセス類型が設置を行う、秒単位の窓。
      probes.freeze = () => {
        rmSync(join(dir, 'cap.ans'));
        symlinkSync(victim, join(dir, 'cap.ans'));
        return { status: 'ok', out: '' } as const;
      };
      try {
        const { stdout } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        // A .ans no longer this run's is no honest evidence: the run REFUSES
        // rather than credit or delete the foreign file (a manifest crediting
        // it would also mint the clear signature that deletes it next run).
        //
        // 日本語
        // もはやこの実行のものではない .ans は正直な証拠ではない: 実行は他人のファイルを認めたり削除したりせず拒否する
        // （それを認める manifest は、次回の実行でそれを削除する消去用の署名まで作ってしまう）。
        expect(process.exitCode).toBe(3);
        expect(JSON.parse(stdout.trim())).toEqual({
          captured: false,
          evidence: 'none',
          reason: expect.stringContaining('replaced during the render window'),
        });
        // No manifest is written on a refusal — that is what keeps 'none' out
        // of any manifest and off the clear-phase signature.
        //
        // 日本語
        // 拒否時には manifest を書かない — それが 'none' をどの manifest にも入れず、消去フェーズの署名からも外している。
        expect(existsSync(join(dir, 'cap.json'))).toBe(false);
        // freeze never saw the staged input, and the victim is untouched.
        // freeze は一時出力の入力を一度も見ておらず、被害者は手付かず。
        expect(existsSync(rendered)).toBe(false);
        expect(readFileSync(victim, 'utf8')).toBe('FOREIGN-VICTIM-BYTES');
        // The link this run's linkSync staged is this run's to remove.
        // この実行の linkSync が作った一時リンクは、この実行が削除してよいもの。
        expect(readdirSync(dir).filter((f) => f.includes('.render-'))).toEqual(
          [],
        );
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        freezeRender.bin = realBin;
        probes.freeze = realFreezeProbe;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】描画中に一時ファイルがディレクトリに置き換えられても、finally の例外でキャプチャ結果が失われないことを検証。
  it.skipIf(process.platform === 'win32')(
    'a stage replaced by a directory during the render does not mask the capture result',
    async () => {
      // The stage-removal rmSync pair in the render finally was the only
      // unguarded fs operation in runCaptureTui: an actor with write access
      // to the --out directory (the class the clear phase and collision
      // gate exist for) replacing a stage with a directory mid-render made
      // the finally throw EISDIR out of the function — exit 1, a stack
      // trace, no contract JSON, and drainSignalsThenRelease never ran.
      // Litter is cosmetic; the capture's result is not.
      //
      // 日本語
      // 描画の finally にある一時ファイル削除の rmSync の組は、runCaptureTui の中で唯一ガードされていない fs 操作だった:
      // --out ディレクトリへの書き込み権限を持つ者（消去フェーズと衝突ゲートが存在する理由である類型）が描画中に一時ファイルを
      // ディレクトリに置き換えると、finally が EISDIR を関数の外へ投げた — exit 1、スタックトレース、契約の JSON なし、
      // drainSignalsThenRelease も走らない。ゴミが残るのは見た目だけの問題だが、キャプチャの結果はそうではない。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const realFreezeProbe = probes.freeze;
      probes.freeze = () => ({ status: 'ok', out: '' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-stagedir-'));
      writeFakeTmux(dir, '    :');
      const freezeBin = join(dir, 'fakebin', 'freeze');
      writeFileSync(
        freezeBin,
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
rm -f "$mid3" && mkdir "$mid3"
printf 'x' > "$last"
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realBin = freezeRender.bin;
      process.env['PATH'] = `${join(dir, 'fakebin')}:${realPath ?? ''}`;
      freezeRender.bin = freezeBin;
      try {
        const { stdout } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        const manifest = JSON.parse(
          readFileSync(join(dir, 'cap.json'), 'utf8'),
        );
        expect(manifest.evidence).toBe('png');
        expect(JSON.parse(stdout)).toMatchObject({ captured: true });
        // The planted directory is another actor's — left in place, never
        // recursively deleted, and the run still completed its contract.
        //
        // 日本語
        // 置かれたディレクトリは他人のもの — その場に残され、再帰削除されず、実行は契約どおり完了した。
        const litter = readdirSync(dir).filter((f) => f.includes('.render-'));
        expect(litter).toHaveLength(1);
        expect(lstatSync(join(dir, litter[0])).isDirectory()).toBe(true);
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        freezeRender.bin = realBin;
        probes.freeze = realFreezeProbe;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】-T 使用時も消去されたセルが末尾空白として残る旨の注意書きを manifest に記録することを検証。
  it.skipIf(process.platform === 'win32')(
    'records the -T caveat — erased cells still capture as trailing spaces',
    async () => {
      // -T trims only positions that never held a character; cells written
      // and later erased still capture as trailing spaces on the very
      // versions that take the flag, and the joined marker view carries
      // them mid-line (measured on 3.4) — so the manifest carries the
      // caveat the way the pad case does.
      //
      // 日本語
      // -T が切り詰めるのは一度も文字が置かれなかった位置だけ。書かれて後で消されたセルは、このフラグを受け付けるまさにその版でも
      // 末尾の空白としてキャプチャされ、連結したマーカー用ビューでは行の途中にそれが入る（3.4 で計測）—
      // そこで manifest は、パディングの場合と同じように注意書き（caveat）を載せる。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const realFreezeProbe = probes.freeze;
      probes.freeze = () => ({ status: 'ok', out: '' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-tcaveat-'));
      writeFakeTmux(dir, '    :');
      const freezeBin = join(dir, 'fakebin', 'freeze');
      writeFileSync(
        freezeBin,
        '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\nprintf x > "$last"\nexit 0\n',
        {
          mode: 0o755,
        },
      );
      const realPath = process.env['PATH'];
      const realBin = freezeRender.bin;
      process.env['PATH'] = `${join(dir, 'fakebin')}:${realPath ?? ''}`;
      freezeRender.bin = freezeBin;
      try {
        await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        const manifest = JSON.parse(
          readFileSync(join(dir, 'cap.json'), 'utf8'),
        );
        expect(manifest.degradedBecause).toContain(
          'trims only never-written trailing positions',
        );
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        freezeRender.bin = realBin;
        probes.freeze = realFreezeProbe;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】キャプチャ中に socket のベースが移っても、サーバーが実際にいるベースで reap することを検証。
  it.skipIf(process.platform === 'win32')(
    'reaps where the server ACTUALLY lives when the socket base moves mid-window',
    async () => {
      // tmux resolves the socket base from the CLIENT's environment at kill
      // time, but the server starts under the first USABLE base: a stale
      // TMUX_TMPDIR pointing at an unusable path puts the socket under /tmp,
      // and when the env base becomes usable before the reap, a bare kill
      // answers tmux's "nothing to kill" wordings ABOUT THE ENV BASE — the
      // goal state, with the server alive under /tmp — and the reap that
      // trusted the verdict unlinked the live server's real socket: no
      // WARNING, and invisible to the orphan sweep that discovers orphans by
      // readdir of the very socket dirs the unlink emptied (probe-reproduced
      // on real tmux 3.4). The shim models tmux's own rule: it records which
      // base a start would use, creates the env base inside the window, and
      // answers kill-server goal-state only about the base its own env
      // resolves — so an env-resolved kill reads as a nothing-to-kill here
      // exactly as it does against real tmux.
      //
      // 日本語
      // tmux は kill 時に「クライアント」の環境から socket のベースを解決するが、サーバーは最初に「使える」ベースで起動する:
      // 使えないパスを指す古い TMUX_TMPDIR だと socket は /tmp 配下に置かれ、reap 前に env ベースが使えるようになると、
      // 素の kill は「env ベースについて」tmux の "nothing to kill" 系の文言で答える — 目標状態だが、サーバーは /tmp 配下で生きている —
      // そしてその判定を信じた reap は生きたサーバーの本物の socket を unlink していた: WARNING なし、しかも unlink が空にした
      // socket ディレクトリそのものの readdir で孤児を見つける孤児スイープからも見えない（実 tmux 3.4 でプローブ再現済み）。
      // shim は tmux 自身の規則を模倣する: start が使うベースを記録し、窓の中で env ベースを作り、kill-server に対しては
      // 自分の env が解決するベースについてだけ目標状態で答える — したがって env で解決された kill は、本物の tmux と同様に
      // ここでも nothing-to-kill として読まれる。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-reapbase-'));
      const envBase = join(dir, 'env-base'); // nonexistent at start （開始時点では存在しない）
      const stateDir = join(dir, 'state');
      mkdirSync(stateDir);
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    if [ -n "$TMUX_TMPDIR" ] && [ -d "$TMUX_TMPDIR" ]; then
      printf '%s' "$TMUX_TMPDIR" > "${stateDir}/alive-base"
    else
      printf '%s' /tmp > "${stateDir}/alive-base"
    fi
    [ -n "$TMUX_TMPDIR" ] && mkdir -p "$TMUX_TMPDIR"
    s=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then
    printf '%s\n' "\${TMUX_TMPDIR:-}" >> "${stateDir}/kill-calls"
    if [ "\${TMUX_TMPDIR:-/tmp}" = "$(cat "${stateDir}/alive-base")" ]; then
      printf 'killed\n' >> "${stateDir}/kills"
      exit 0
    fi
    SRV=""; prev=""
    for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
    echo "error connecting to \${TMUX_TMPDIR:-/tmp}/tmux-1000/$SRV (No such file or directory)" >&2
    exit 1
  fi
done
printf 'MARK\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = envBase;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        expect(existsSync(join(dir, 'cap.json'))).toBe(true);
        // The kill was pinned to BOTH candidate bases — the env-resolved
        // call alone answers goal-state about the wrong base.
        //
        // 日本語
        // kill は「両方の」候補ベースに固定された — env で解決された呼び出しだけでは、間違ったベースについて目標状態を答えてしまう。
        const killCalls = readFileSync(join(stateDir, 'kill-calls'), 'utf8')
          .trim()
          .split('\n');
        expect(killCalls).toContain('/tmp');
        // ...and a kill actually REACHED the base the server lives under —
        // the env-resolved verdict never killed anything.
        //
        // 日本語
        // …そして kill は、サーバーが実際にいるベースに「届いた」— env で解決された判定は何も殺していなかった。
        expect(existsSync(join(stateDir, 'kills'))).toBe(true);
        expect(readFileSync(join(stateDir, 'kills'), 'utf8')).toContain(
          'killed',
        );
        // The server is confirmed dead, so the run stays silent: a false
        // WARNING here would send an operator hunting a reaped server.
        //
        // 日本語
        // サーバーの死は確認されたので実行は静かなまま: ここで誤った WARNING を出すと、オペレーターは reap 済みのサーバーを探しに行ってしまう。
        expect(stderr).not.toContain('WARNING');
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】クライアントがフォールバックのベースについて答えた目標状態を、固定ベースの判定として認めないことを検証。
  it.skipIf(process.platform === 'win32')(
    'does not credit a goal-state verdict the client answered about the FALLBACK base',
    async () => {
      // The server starts under the env base (usable at start) and the base
      // is deleted mid-window: at reap the client falls back to /tmp and
      // answers the goal-state wording ABOUT /tmp while the kill was pinned
      // to the vanished base (probe-verified on 3.4). Crediting that
      // verdict to the pinned base read the live server as reaped — no
      // WARNING, and invisible to the sweep once the socket dir went with
      // the base. The shim models tmux's rule: a kill pinned at a vanished
      // base answers with /tmp's path, exactly as the real client did.
      //
      // 日本語
      // サーバーは env ベース（開始時は使える）で起動し、そのベースが窓の途中で削除される: reap 時にクライアントは /tmp にフォールバックし、
      // kill は消えたベースに固定されているのに「/tmp について」目標状態の文言で答える（3.4 でプローブ確認）。
      // その判定を固定ベースのものとして認めると、生きたサーバーを reap 済みと読み — WARNING なし、socket ディレクトリがベースと一緒に
      // 消えるとスイープからも見えない。shim は tmux の規則を模倣する: 消えたベースに固定された kill は、本物のクライアントと同じく /tmp のパスで答える。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      // SHORT base, never under tmpdir(): the socket-length gate refuses
      // a socket path over 103 bytes, and a macOS-shaped tmpdir
      // (/var/folders/<2>/<32>/T/, ~50 bytes) pushed this fixture's usable
      // env base past the bound — the run refused before any window opened
      // and the kill-verdict pins never executed while short-tmpdir hosts
      // showed green (probe-verified with a long-TMPDIR arm).
      //
      // 日本語
      // 「短い」ベースで、tmpdir() 配下には置かない: socket 長のゲートは 103 バイトを超える socket パスを拒否し、
      // macOS 型の tmpdir（/var/folders/<2>/<32>/T/、約 50 バイト）だとこのフィクスチャの使える env ベースが上限を超えた —
      // 窓が開く前に実行が拒否され、kill 判定の固定テストは一度も実行されないまま、tmpdir の短いホストでは緑に見えていた
      // （長い TMPDIR の分岐でプローブ確認済み）。
      const dir = mkdtempSync(join('/tmp', 'capture-tui-reapfb-'));
      const envBase = join(dir, 'scratch');
      mkdirSync(envBase);
      const stateDir = join(dir, 'state');
      mkdirSync(stateDir);
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    printf '%s' "$TMUX_TMPDIR" > "${stateDir}/alive-base"
    rm -rf "$TMUX_TMPDIR"
    s=$(printf '%s\\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then
    printf '%s\\n' "\${TMUX_TMPDIR:-}" >> "${stateDir}/kill-calls"
    SRV=""; prev=""
    for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
    if [ -n "$TMUX_TMPDIR" ] && [ ! -d "$TMUX_TMPDIR" ]; then
      echo "error connecting to /tmp/tmux-$(id -u)/$SRV (No such file or directory)" >&2
      exit 1
    fi
    echo "error connecting to \${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)/$SRV (No such file or directory)" >&2
    exit 1
  fi
done
printf 'MARK\\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = envBase;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        expect(existsSync(join(dir, 'cap.json'))).toBe(true);
        // Both candidate bases were tried...
        // 両方の候補ベースが試された…
        const killCalls = readFileSync(join(stateDir, 'kill-calls'), 'utf8')
          .trim()
          .split('\n');
        expect(killCalls).toContain(envBase);
        expect(killCalls).toContain('/tmp');
        // ...and the env-base verdict — the goal-state wording naming /tmp
        // — must NOT have been credited: the server's fate under the
        // vanished base is unconfirmed, and a presumed-alive server is
        // never a silent outcome.
        //
        // 日本語
        // …そして env ベースの判定 — /tmp を名指す目標状態の文言 — は認められていてはならない: 消えたベースの下のサーバーの運命は
        // 未確認であり、生存が推定されるサーバーが黙って済まされることは決してない。
        expect(stderr).toContain('WARNING');
        expect(stderr).toContain('kill-server failed twice');
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】開始時にサーバーがいたベースでの "couldn't create directory" の判定を認めないことを検証。
  it.skipIf(process.platform === 'win32')(
    'does not credit a create-directory verdict on a base that HELD the server at start',
    async () => {
      // The sibling arm: the base is replaced by a regular file mid-window.
      // The client answers `couldn't create directory` naming the pinned
      // base — but it examined nothing behind it, and the server that
      // started there may still be alive. The verdict is credited only
      // where the server could never have started (the next test).
      //
      // 日本語
      // 兄弟の分岐: ベースが窓の途中で通常ファイルに置き換えられる。クライアントは固定ベースを名指して `couldn't create directory` と答えるが、
      // その背後は何も検査しておらず、そこで起動したサーバーはまだ生きているかもしれない。判定が認められるのは、
      // サーバーがそもそも起動しえなかった場所だけ（次のテスト）。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      // SHORT base — same gate reason as the reapfb sibling above.
      // 「短い」ベース — 上の reapfb の兄弟と同じゲート上の理由。
      const dir = mkdtempSync(join('/tmp', 'capture-tui-reapcd-'));
      const envBase = join(dir, 'scratch');
      mkdirSync(envBase);
      const stateDir = join(dir, 'state');
      mkdirSync(stateDir);
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    printf '%s' "$TMUX_TMPDIR" > "${stateDir}/alive-base"
    rm -rf "$TMUX_TMPDIR" && : > "$TMUX_TMPDIR"
    s=$(printf '%s\\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then
    printf '%s\\n' "\${TMUX_TMPDIR:-}" >> "${stateDir}/kill-calls"
    SRV=""; prev=""
    for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
    if [ -f "$TMUX_TMPDIR" ]; then
      echo "couldn't create directory $TMUX_TMPDIR/tmux-$(id -u) (Not a directory)" >&2
      exit 1
    fi
    echo "error connecting to \${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)/$SRV (No such file or directory)" >&2
    exit 1
  fi
done
printf 'MARK\\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = envBase;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        expect(existsSync(join(dir, 'cap.json'))).toBe(true);
        const killCalls = readFileSync(join(stateDir, 'kill-calls'), 'utf8')
          .trim()
          .split('\n');
        expect(killCalls).toContain(envBase);
        expect(killCalls).toContain('/tmp');
        expect(stderr).toContain('WARNING');
        expect(stderr).toContain('kill-server failed twice');
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】start 自体がソケットのバインド前に失敗した場合は、ディレクトリ作成失敗の判定を認める（警告しない）ことを検証。
  it.skipIf(process.platform === 'win32')(
    'credits the create-directory verdict when start itself failed before binding a socket',
    async () => {
      // The third arm of the create-directory exclusion: the base passes
      // the start-time W_OK|X_OK gate, but tmux's mkdir of tmux-<uid>
      // persistently fails there (ENOSPC on that filesystem, EROFS under
      // root, NFS root-squash). Start throws, no server ever existed, and
      // both kills answer the same persistent wording — yet the exclusion,
      // unconditional on the stamp (which never ran either), vetoed credit
      // and the reap printed a false orphan WARNING next to the refusal.
      // The discriminating signal is whether the start call threw.
      //
      // 日本語
      // 「ディレクトリ作成」除外の 3 つ目の分岐: ベースは start 時の W_OK|X_OK ゲートを通過するが、tmux による tmux-<uid> の mkdir が
      // そこで恒常的に失敗する（そのファイルシステムでの ENOSPC、root での EROFS、NFS の root-squash）。start は例外を投げ、
      // サーバーは一度も存在せず、両方の kill が同じ恒常的な文言で答える — にもかかわらず、stamp（これも走っていない）に関係なく無条件だった除外が
      // 成果を拒否し、reap は拒否の横に誤った孤児 WARNING を出していた。判別するシグナルは start 呼び出しが例外を投げたかどうか。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join('/tmp', 'capture-tui-reapns-'));
      const envBase = join(dir, 'scratch');
      mkdirSync(envBase);
      const stateDir = join(dir, 'state');
      mkdirSync(stateDir);
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    echo "couldn't create directory $TMUX_TMPDIR/tmux-$(id -u) (No space left on device)" >&2
    exit 1
  fi
  if [ "$a" = "kill-server" ]; then
    printf '%s\\n' "\${TMUX_TMPDIR:-}" >> "${stateDir}/kill-calls"
    if [ "$TMUX_TMPDIR" = '${envBase}' ]; then
      echo "couldn't create directory $TMUX_TMPDIR/tmux-$(id -u) (No space left on device)" >&2
      exit 1
    fi
    SRV=""; prev=""
    for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
    echo "no server running on \${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)/$SRV" >&2
    exit 1
  fi
done
printf 'MARK\\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = envBase;
      try {
        const { stdout, stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBe(3);
        expect(stderr).toContain('refused');
        expect(stderr).toContain("couldn't create directory");
        // Both candidate bases were tried...
        // 両方の候補ベースが試された…
        const killCalls = readFileSync(join(stateDir, 'kill-calls'), 'utf8')
          .trim()
          .split('\n');
        expect(killCalls).toContain(envBase);
        expect(killCalls).toContain('/tmp');
        // ...but a start that threw never bound a socket, so the server
        // never existed: the persistent create failure on the start base
        // IS the goal state there, and no orphan WARNING may print.
        //
        // 日本語
        // …しかし例外を投げた start は socket をバインドしていないので、サーバーは一度も存在しなかった:
        // start ベースでの恒常的な作成失敗は、そこでは目標状態そのものであり、孤児 WARNING を出してはならない。
        expect(stderr).not.toContain('WARNING');
        expect(JSON.parse(stdout)).toMatchObject({ captured: false });
        expect(existsSync(join(dir, 'cap.json'))).toBe(false);
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】start がベルトで打ち切られた場合は、ディレクトリ作成失敗の判定を認めないことを検証（ETIMEDOUT で判別）。
  it.skipIf(process.platform === 'win32')(
    'does NOT credit a create-directory verdict when the start was BELT-CUT',
    async () => {
      // The arm above credits the wording because a start that threw never
      // bound a socket. A belt-cut start throws too — but the client forks
      // the server before it returns, so the cut can leave the server up
      // and its socket bound (the measured loaded-runner shape). The
      // captured command can then destroy the socket dir and make the base
      // uncreatable, and the pinned kill answers this same wording about a
      // directory that DID exist: credited, the run exits 3 with no orphan
      // WARNING over a live server the readdir sweep can no longer see.
      // The belt kill carries ETIMEDOUT, which is the discriminating signal.
      //
      // 日本語
      // 上の分岐は、例外を投げた start は socket をバインドしていないという理由でその文言を認める。ベルトで打ち切られた start も例外を投げる —
      // しかしクライアントは戻る前にサーバーを fork するので、打ち切りでもサーバーが起動し socket がバインドされたままになりうる
      // （計測された、高負荷ランナーでの形）。するとキャプチャ対象コマンドが socket ディレクトリを破壊してベースを作成不能にでき、
      // 固定 kill は「実際に存在した」ディレクトリについて同じ文言で答える: それを認めると、readdir スイープからもう見えない生きたサーバーについて
      // 孤児 WARNING なしで exit 3 となる。ベルトによる kill は ETIMEDOUT を伴い、それが判別のシグナルになる。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join('/tmp', 'capture-tui-reapbc-'));
      const envBase = join(dir, 'scratch');
      mkdirSync(envBase);
      const stateDir = join(dir, 'state');
      mkdirSync(stateDir);
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    sleep 5
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then
    printf '%s\\n' "\${TMUX_TMPDIR:-}" >> "${stateDir}/kill-calls"
    if [ "$TMUX_TMPDIR" = '${envBase}' ]; then
      echo "couldn't create directory $TMUX_TMPDIR/tmux-$(id -u) (Permission denied)" >&2
      exit 1
    fi
    SRV=""; prev=""
    for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
    echo "no server running on \${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)/$SRV" >&2
    exit 1
  fi
done
printf 'MARK\\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realBelt = tmuxControl.timeoutMs;
      tmuxControl.timeoutMs = 500;
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = envBase;
      try {
        const { stdout, stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBe(3);
        expect(stderr).toContain('tmux failed mid-capture');
        expect(stderr).toContain('ETIMEDOUT');
        const killCalls = readFileSync(join(stateDir, 'kill-calls'), 'utf8')
          .trim()
          .split('\n');
        expect(killCalls).toContain(envBase);
        // The start base may have held the server, so its create-directory
        // answer establishes nothing — the doubt is said out loud.
        //
        // 日本語
        // start ベースにはサーバーがいたかもしれないので、そのディレクトリ作成の答えは何も確定させない — 疑いを声に出して言う。
        expect(stderr).toContain('WARNING');
        expect(stderr).toContain('may still be running');
        expect(JSON.parse(stdout)).toMatchObject({ captured: false });
        expect(existsSync(join(dir, 'cap.json'))).toBe(false);
      } finally {
        tmuxControl.timeoutMs = realBelt;
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  // 【補足】一度もサーバーがいなかったベースでは、ディレクトリ作成失敗の判定を引き続き認めることを検証。
  it.skipIf(process.platform === 'win32')(
    'still credits a create-directory verdict on a base that never held the server',
    async () => {
      // The balance point of the arm above: an env base ALREADY unusable at
      // start (a regular file) never held the server — tmux started it
      // under /tmp — so the same `couldn't create directory` wording IS
      // honest there, and a false WARNING would send an operator hunting a
      // server that was confirmed dead by the /tmp kill (the measured harm
      // that folded the wording into the goal state in the first place).
      //
      // 日本語
      // 上の分岐の釣り合い点: start 時点で既に使えない env ベース（通常ファイル）にはサーバーは一度もいなかった — tmux は /tmp で起動した —
      // ので、同じ `couldn't create directory` の文言はそこでは正直であり、誤った WARNING は /tmp の kill で死亡確認済みのサーバーを
      // オペレーターに探させてしまう（そもそもこの文言を目標状態に含めることになった、計測された害）。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-reapnc-'));
      const envBase = join(dir, 'file-base');
      writeFileSync(envBase, 'not a directory');
      const stateDir = join(dir, 'state');
      mkdirSync(stateDir);
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    printf '%s' /tmp > "${stateDir}/alive-base"
    s=$(printf '%s\\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then
    printf '%s\\n' "\${TMUX_TMPDIR:-}" >> "${stateDir}/kill-calls"
    if [ -f "$TMUX_TMPDIR" ]; then
      echo "couldn't create directory $TMUX_TMPDIR/tmux-$(id -u) (Permission denied)" >&2
      exit 1
    fi
    exit 0
  fi
done
printf 'MARK\\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = envBase;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        expect(existsSync(join(dir, 'cap.json'))).toBe(true);
        const killCalls = readFileSync(join(stateDir, 'kill-calls'), 'utf8')
          .trim()
          .split('\n');
        expect(killCalls).toContain(envBase);
        expect(killCalls).toContain('/tmp');
        expect(stderr).not.toContain('WARNING');
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】start が socket を stamp した後は、ENOENT の判定を認めないことを検証（生きたサーバーの socket だけ消える場合がある）。
  it.skipIf(process.platform === 'win32')(
    'does not credit an ENOENT verdict once start STAMPED a socket — the file can vanish under a live server',
    async () => {
      // The shim's start binds a socket under the env base and the kill
      // removes it, answering the ENOENT wording naming the pinned base.
      // The wording proves only that the path was gone at look time — a
      // live server behind a removed socket file answers exactly this
      // (probed live on tmux) — so once start stamped a socket the verdict
      // is unconfirmed and the presumed-alive server surfaces as the
      // WARNING. Crediting it read the live server as reaped.
      //
      // 日本語
      // shim の start は env ベース配下に socket をバインドし、kill がそれを削除して、固定ベースを名指す ENOENT の文言で答える。
      // その文言が証明するのは「見た時点でパスが無かった」ことだけ — socket ファイルを消された生きたサーバーもまさにこう答える
      // （tmux で実際にプローブ確認）— ので、start が socket を stamp した後では判定は未確認となり、生存が推定されるサーバーは WARNING として表に出る。
      // それを認めると生きたサーバーを reap 済みと読んでいた。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join('/tmp', 'capture-tui-reapabs-'));
      const envBase = join(dir, 'scratch');
      mkdirSync(envBase);
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    SRV=""; prev=""
    for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
    mkdir -p "$TMUX_TMPDIR/tmux-$(id -u)"
    : > "$TMUX_TMPDIR/tmux-$(id -u)/$SRV"
    s=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then
    SRV=""; prev=""
    for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
    rm -f "$TMUX_TMPDIR/tmux-$(id -u)/$SRV"
    echo "error connecting to $TMUX_TMPDIR/tmux-$(id -u)/$SRV (No such file or directory)" >&2
    exit 1
  fi
done
printf 'MARK\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = envBase;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        expect(existsSync(join(dir, 'cap.json'))).toBe(true);
        expect(stderr).toContain('WARNING');
        expect(stderr).toContain('kill-server failed twice');
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】stamp したものではない socket についての start ベースの判定を認めないことを検証。
  it.skipIf(process.platform === 'win32')(
    'does not credit a start-base verdict about a socket that is not the stamped one',
    async () => {
      // The base's socket is replaced mid-window and the kill answers `no
      // server running` about the REPLACEMENT — the shape a base destroyed
      // and recreated mid-window produces (probe-verified on 3.4). The
      // stamped inode separates a verdict about THIS run's server from one
      // about a socket this run never owned; crediting the latter read the
      // live server behind the destroyed socket as dead, with no WARNING.
      //
      // 日本語
      // ベースの socket が窓の途中で置き換えられ、kill は置き換え物（REPLACEMENT）について `no server running` と答える —
      // 窓の途中でベースが破壊・再作成されたときに生じる形（3.4 でプローブ確認）。stamp した inode が、「この」実行のサーバーについての判定と、
      // この実行が一度も所有していない socket についての判定を分ける。後者を認めると、破壊された socket の向こうの生きたサーバーを
      // WARNING なしで死亡と読んでいた。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join('/tmp', 'capture-tui-reapid-'));
      const envBase = join(dir, 'scratch');
      mkdirSync(envBase);
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh
last=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    SRV=""; prev=""
    for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
    mkdir -p "$TMUX_TMPDIR/tmux-$(id -u)"
    : > "$TMUX_TMPDIR/tmux-$(id -u)/$SRV"
    s=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then
    SRV=""; prev=""
    for x in "$@"; do [ "$prev" = "-L" ] && SRV="$x"; prev="$x"; done
    if [ "$TMUX_TMPDIR" = "${envBase}" ]; then
      p="$TMUX_TMPDIR/tmux-$(id -u)/$SRV"
      # Same reason as the sibling fixture: swap by rename so the
      # replacement cannot inherit the freed inode.
      q="$p.swap"
      : > "$q"
      rm -f "$p"
      mv -f "$q" "$p"
      echo "no server running on $p" >&2
      exit 1
    fi
    echo "error connecting to \${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)/$SRV (No such file or directory)" >&2
    exit 1
  fi
done
printf 'MARK\n'
exit 0
`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMUX_TMPDIR'] = envBase;
      try {
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        expect(existsSync(join(dir, 'cap.json'))).toBe(true);
        expect(stderr).toContain('WARNING');
        expect(stderr).toContain('kill-server failed twice');
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
        else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】大量の freeze の stderr があっても、manifest が読み手の上限を超えないことを検証。
  it.skipIf(process.platform === 'win32')(
    'a wall of freeze stderr cannot push the manifest past the reader cap',
    async () => {
      // The writer gate caps the EMBEDDED arguments, but degradedBecause
      // is added later: the errTail carried the last two lines of up to
      // FREEZE_MAX_BUFFER of freeze output verbatim, and one newline-free
      // megabyte-line of it pushed a successful run's manifest past
      // MAX_MANIFEST_BYTES — which its own next run could not verify,
      // refusing on the collision forever after (probe-reproduced).
      //
      // 日本語
      // 書き手側のゲートは「埋め込まれた」引数を制限するが、degradedBecause は後から追加される: errTail は FREEZE_MAX_BUFFER までの
      // freeze 出力の最後の 2 行をそのまま持っており、改行を含まない 1 メガバイトの行が 1 本あるだけで、成功した実行の manifest が
      // MAX_MANIFEST_BYTES を超えた — 次回の自分自身がそれを検証できず、以後ずっと衝突で拒否する（プローブ再現済み）。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const realFreezeProbe = probes.freeze;
      probes.freeze = () => ({ status: 'ok', out: '' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-errtail-'));
      writeFakeTmux(dir, '    :');
      const freezeBin = join(dir, 'fakebin', 'freeze');
      writeFileSync(
        freezeBin,
        "#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\nhead -c 3145728 /dev/zero | tr '\\0' 'x' >&2\nexit 9\n",
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      const realBin = freezeRender.bin;
      process.env['PATH'] = `${join(dir, 'fakebin')}:${realPath ?? ''}`;
      freezeRender.bin = freezeBin;
      try {
        await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        const manifestPath = join(dir, 'cap.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        expect(manifest.evidence).toBe('ans-only');
        expect(manifest.degradedBecause).toContain('freeze failed (exit 9');
        // The tail stops at its cap, and the manifest a SUCCESSFUL run
        // writes stays small enough for the next run to verify.
        //
        // 日本語
        // 末尾（tail）は上限で止まり、「成功した」実行が書く manifest は次回の実行が検証できる小ささに保たれる。
        expect(manifest.degradedBecause.length).toBeLessThan(8192);
        expect(statSync(manifestPath).size).toBeLessThan(64 * 1024);
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        freezeRender.bin = realBin;
        probes.freeze = realFreezeProbe;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】capture-pane -N を持たない古い tmux（3.1 未満）を、バージョンを名指して起動前に拒否することを検証。
  it('refuses a tmux too old for capture-pane -N, naming the version', async () => {
    // -N landed in tmux 3.1; an older host passes -V and would otherwise
    // die MID-capture on the unknown flag — blaming tmux for a version
    // problem, after paying for a server start.
    //
    // 日本語
    // -N は tmux 3.1 で追加された。古いホストは -V を通過してしまい、そのままだと未知のフラグでキャプチャ「途中」に死ぬ —
    // サーバー起動のコストを払った後で、バージョンの問題を tmux のせいにして。
    probes.tmux = () => ({ status: 'ok', out: 'tmux 2.8' }) as const;
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-oldtmux-'));
    try {
      // The call log, not just the message: exit 3, the wording and the
      // absent .ans are all location-invariant, and a mutant that moved
      // this gate BELOW plan.start stayed green on a tmux-equipped lane —
      // a real new-session ran the user's command, then the identical
      // refusal, with the start/reap cycle and its orphan window on every
      // refusal on a genuinely old host. That start is the cost the gate
      // exists to avoid, so the pin has to be able to see it.
      //
      // 日本語
      // メッセージだけでなく呼び出しログを見る: exit 3、文言、.ans が無いことはいずれも場所に依存せず、このゲートを plan.start の「下」へ
      // 移動した変異体は tmux のあるレーンで緑のままだった — 本物の new-session がユーザーのコマンドを実行し、その後に同一の拒否が来て、
      // 本当に古いホストでは拒否のたびに start/reap の 1 サイクルとその孤児の窓が生じる。その start こそゲートが避けるためにあるコストなので、
      // 固定テストはそれを見えなければならない。
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      const callLog = join(dir, 'tmux-calls');
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\necho "$*" >> "${callLog}"\n[ "$1" = "-V" ] && { echo "tmux 2.8"; exit 0; }\necho ""\nexit 0\n`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      let stderr: string;
      try {
        ({ stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 1000,
          } as never),
        ));
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
      }
      expect(process.exitCode).toBe(3);
      expect(stderr).toContain('tmux 2.8 is too old');
      expect(stderr).toContain('capture-pane -N');
      expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
      // Nothing was started. (The version came from the probe seam, so the
      // log may be empty — that is the strongest form of the same claim.)
      //
      // 日本語
      // 何も起動されなかった。（バージョンはプローブの差し替え口から来たので、ログは空かもしれない — それは同じ主張の最も強い形。）
      const calls = existsSync(callLog) ? readFileSync(callLog, 'utf8') : '';
      expect(calls).not.toContain('new-session');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】再実行が拒否された場合に、前回の古い成果物を一切残さないことを検証。
  it('leaves NO stale artifacts when a re-run refuses', async () => {
    // The previous run's artifacts cannot survive a refused re-run: a stale
    // manifest claiming a png rung whose .ans no longer exists is exactly
    // the wrong-evidence failure this command exists to prevent. On POSIX
    // the fake tmux passes the version probe and fails every real command
    // (a MID-capture refusal); on win32 the shim is unreachable, the probe
    // answers {status:'absent'}, and the refusal is the no-tmux one — BOTH
    // land after the up-front clear, so the assertions pin the clear on
    // every platform.
    //
    // 日本語
    // 前回実行の成果物は、拒否された再実行を生き延びてはならない: .ans がもう存在しない png の段を主張する古い manifest は、
    // まさにこのコマンドが防ぐために存在する「誤った証拠」の失敗。POSIX では偽 tmux がバージョンプローブを通過し、
    // 本物のコマンドはすべて失敗する（キャプチャ途中の拒否）。win32 では shim に届かず、プローブは {status:'absent'} と答え、
    // 拒否は tmux 無しのもの — 「どちらも」最初の消去処理の後に来るので、アサーションはどのプラットフォームでも消去を固定する。
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-stale-'));
    try {
      writeFileSync(join(dir, 'cap.ans'), 'old run');
      writeFileSync(join(dir, 'cap.png'), 'old run');
      writeFileSync(join(dir, 'cap.json'), staleManifest(join(dir, 'cap')));
      writeFileSync(join(dir, 'cap.holder-ready'), '');
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        join(binDir, 'tmux'),
        '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\n[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }\nfor a in "$@"; do [ "$a" = "kill-server" ] && { echo "no server running on /tmp/x" >&2; exit 1; }; done\necho "fake tmux: refusing" >&2\nexit 1\n',
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      try {
        await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 1000,
          } as never),
        );
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
      }
      expect(process.exitCode).toBe(3);
      expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
      expect(existsSync(join(dir, 'cap.png'))).toBe(false);
      expect(existsSync(join(dir, 'cap.json'))).toBe(false);
      // A user file at this name is not ours: the sentinel lives under
      // the system temp dir now. It used to be unlinked unconditionally,
      // before any refusal the run was already headed for.
      //
      // 日本語
      // この名前のユーザーファイルは自分のものではない: sentinel は今やシステムの一時ディレクトリ配下にある。
      // 以前は、実行が既に向かっていた拒否の前に、無条件で unlink されていた。
      expect(existsSync(join(dir, 'cap.holder-ready'))).toBe(true);
      // The writability probe uses a unique sibling and removes it — it
      // must not outlive the run either.
      //
      // 日本語
      // 書き込み可否のプローブは一意の兄弟ファイルを使って削除する — これも実行より長く残ってはならない。
      expect(readdirSync(dir).filter((f) => f.includes('write-probe'))).toEqual(
        [],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】キャプチャ前の拒否（--until の正規表現エラー）でも古い成果物を消去することを検証。
  it('clears stale artifacts even when the refusal is PRE-capture', async () => {
    // The clear must precede every gate, not just the mid-capture ones: a
    // refactor moving it below the validation chain leaves the previous
    // run's png-claiming manifest next to a typo'd-flag refusal.
    // A REAL-looking probe so the run reaches the --until compile gate its
    // title claims (with the probe undefined, the no-tmux refusal fired
    // first and every later gate stayed unpinned for the clear).
    //
    // 日本語
    // 消去は、キャプチャ途中のゲートだけでなく、すべてのゲートより前でなければならない: 検証チェーンの下へそれを移すリファクタリングは、
    // フラグのタイプミスによる拒否の横に、前回実行の png を主張する manifest を残してしまう。
    // 本物らしいプローブにして、実行がタイトルどおり --until のコンパイル・ゲートに到達するようにする
    // （プローブが undefined だと tmux 無しの拒否が先に発火し、以降のゲートはどれも消去について固定されないままだった）。
    probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-staleearly-'));
    try {
      writeFileSync(join(dir, 'cap.ans'), 'old run');
      writeFileSync(join(dir, 'cap.png'), 'old run');
      writeFileSync(join(dir, 'cap.json'), staleManifest(join(dir, 'cap')));
      writeFileSync(join(dir, 'cap.holder-ready'), '');
      const { stderr } = await withStdio(() =>
        runCaptureTui({
          command: 'printf hi',
          cwd: undefined,
          cols: 80,
          rows: 24,
          settleMs: 0,
          until: '[',
          keys: undefined,
          out: join(dir, 'cap'),
          timeoutMs: 1000,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      // The REASON, so the gate this pins is the marker compile and not
      // whichever gate happens to refuse first: without it, deleting or
      // hoisting that gate leaves the run refusing elsewhere — still exit
      // 3, still cleared, still green.
      //
      // 日本語
      // 「理由」を見ることで、これが固定するゲートがマーカーのコンパイルであって、たまたま最初に拒否したゲートではないことを保証する:
      // それが無いと、そのゲートを削除したり上に移したりしても実行は別の場所で拒否する — やはり exit 3、やはり消去済み、やはり緑。
      expect(stderr).toContain('not a valid regex');
      expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
      expect(existsSync(join(dir, 'cap.png'))).toBe(false);
      expect(existsSync(join(dir, 'cap.json'))).toBe(false);
      // A user file at this name is not ours: the sentinel lives under
      // the system temp dir now. It used to be unlinked unconditionally,
      // before any refusal the run was already headed for.
      //
      // 日本語
      // この名前のユーザーファイルは自分のものではない: sentinel は今やシステムの一時ディレクトリ配下にある。
      // 以前は、実行が既に向かっていた拒否の前に、無条件で unlink されていた。
      expect(existsSync(join(dir, 'cap.holder-ready'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】プローブを差し替えず、PATH を空にして本物のプローブで tmux 無しを検出することを検証。
  it.skipIf(process.platform === 'win32')(
    'refuses through the REAL probe when tmux is absent from PATH',
    async () => {
      // Every other seam test overrides probes.tmux; this one leaves the
      // real probe in place and empties PATH — a probeOutput regression
      // that stops distinguishing status!=0 would otherwise ship green and
      // misdiagnose an absent tmux as "tmux failed mid-capture".
      //
      // 日本語
      // 他の差し替え口テストはすべて probes.tmux を上書きするが、これは本物のプローブをそのまま使い PATH を空にする —
      // status!=0 を区別しなくなる probeOutput の退行があっても、それが無ければ緑のまま出荷され、
      // tmux が無いことを "tmux failed mid-capture" と誤診してしまう。
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-realprobe-'));
      const emptyBin = join(dir, 'emptybin');
      mkdirSync(emptyBin, { recursive: true });
      const realPath = process.env['PATH'];
      process.env['PATH'] = emptyBin;
      let stderr = '';
      try {
        ({ stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: undefined,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 1000,
          } as never),
        ));
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        rmSync(dir, { recursive: true, force: true });
      }
      expect(process.exitCode).toBe(3);
      expect(stderr).toContain('tmux is not installed');
      expect(stderr).not.toContain('mid-capture');
    },
  );

  // 【補足】キャプチャの manifest ではない JSON があるとき、その兄弟ファイル（無関係なファイル）を消さないことを検証。
  it('leaves UNRELATED files at the artifact paths alone on refusal', async () => {
    // The artifact names are not reserved: a colliding --out must not
    // force-delete unrelated files on a run that refuses (measured shape:
    // --out package → the --cols 0 refusal deleted package.json). The
    // clear keys on the manifest's evidence rung — a JSON that is not a
    // capture manifest leaves its sibling files untouched too.
    //
    // 日本語
    // 成果物の名前は予約されていない: 衝突する --out は、拒否する実行で無関係のファイルを強制削除してはならない
    // （計測された形: --out package → --cols 0 の拒否が package.json を削除した）。消去は manifest の証拠の段をキーにする —
    // キャプチャの manifest ではない JSON は、その兄弟ファイルも手付かずにする。
    probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-unrelated-'));
    try {
      writeFileSync(
        join(dir, 'cap.json'),
        '{"name":"not-a-manifest","version":"1.0.0"}',
      );
      writeFileSync(join(dir, 'cap.ans'), 'user file');
      writeFileSync(join(dir, 'cap.png'), 'user file');
      const { stderr } = await withStdio(() =>
        runCaptureTui({
          command: 'printf hi',
          cwd: undefined,
          cols: 0,
          rows: 24,
          settleMs: 0,
          until: undefined,
          keys: undefined,
          out: join(dir, 'cap'),
          timeoutMs: 1000,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      // The refusal is now the COLLISION itself, taken before anything
      // starts: a file the clear phase verified is not a capture artifact
      // is not ours to replace, and a successful run used to rewrite it.
      //
      // 日本語
      // 拒否は今や、何かが始まる前に取られる「衝突」そのもの: 消去フェーズがキャプチャの成果物ではないと確認したファイルを
      // 置き換えるのはこの実行の仕事ではなく、以前は成功した実行がそれを書き換えていた。
      expect(stderr).toContain('collides with a file this capture did not');
      expect(readFileSync(join(dir, 'cap.json'), 'utf8')).toBe(
        '{"name":"not-a-manifest","version":"1.0.0"}',
      );
      expect(readFileSync(join(dir, 'cap.ans'), 'utf8')).toBe('user file');
      expect(readFileSync(join(dir, 'cap.png'), 'utf8')).toBe('user file');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Probe-reproduced harm: a foreign `<out>.json` carrying nothing but
  // `"evidence":"png"` authorized the clear phase to DELETE the user's
  // .json, .ans and .png — before the collision gate this run was already
  // headed for could refuse. `evidence` is a field any report-shaped JSON
  // can plausibly hold; ownership has to be proved by the full signature a
  // previous run of THIS command wrote, every rung of it.
  //
  // 日本語
  // プローブで再現された害: `"evidence":"png"` しか持たない他人の `<out>.json` が、この実行が既に向かっていた衝突ゲートが拒否する前に、
  // 消去フェーズにユーザーの .json・.ans・.png の「削除」を許可していた。`evidence` はレポート風の JSON ならどれでも持ちうる項目で、
  // 所有は「この」コマンドの前回実行が書いた完全な署名、そのすべての段で証明されなければならない。
  for (const [label, manifest] of [
    ['only the evidence rung', '{"evidence":"png"}'],
    [
      'a manifest naming a DIFFERENT capture',
      JSON.stringify({
        evidence: 'png',
        ansPath: '/somewhere/else/other.ans',
        settledBy: 'timeout',
      }),
    ],
    [
      // Everything valid EXCEPT the evidence rung: without this fixture no
      // case isolated it — the others are caught by ansPath first, so the
      // rung could be deleted and the suite stayed green.
      //
      // 日本語
      // 証拠の段「以外」はすべて正当: このフィクスチャが無いと段だけを切り出すケースが無かった — 他のケースは先に ansPath で捕まるので、
      // 段の検査を削除してもスイートは緑のままだった。
      'a manifest whose evidence is not a rung this tool writes',
      JSON.stringify({
        evidence: 'text',
        ansPath: 'PLACEHOLDER',
        settledBy: 'timeout',
      }),
    ],
    [
      'a manifest with no settledBy',
      JSON.stringify({
        evidence: 'png',
        ansPath: 'PLACEHOLDER',
      }),
    ],
  ] as const) {
    // 【補足】完全な署名を持たない他人の manifest は消去せず、衝突として拒否することを検証（ラベルごとのループ）。
    it(`refuses instead of clearing a foreign manifest — ${label}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-foreignjson-'));
      try {
        writeFileSync(join(dir, 'cap.ans'), 'user file');
        writeFileSync(join(dir, 'cap.png'), 'user file');
        const json = manifest.replace('PLACEHOLDER', join(dir, 'cap.ans'));
        writeFileSync(join(dir, 'cap.json'), json);
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: undefined,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 1000,
          } as never),
        );
        expect(process.exitCode).toBe(3);
        expect(stderr).toContain('collides with a file this capture did not');
        expect(readFileSync(join(dir, 'cap.json'), 'utf8')).toBe(json);
        expect(readFileSync(join(dir, 'cap.ans'), 'utf8')).toBe('user file');
        expect(readFileSync(join(dir, 'cap.png'), 'utf8')).toBe('user file');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  // 【補足】pngPath が別のファイルを指す manifest は <out>.png の消去を許可しないことを検証。
  it('a manifest whose pngPath names ANOTHER file cannot authorize clearing <out>.png', async () => {
    // The internally inconsistent png-rung shape: the signature passes
    // (evidence rung, exact ansPath, closed-set settledBy) but the
    // recorded pngPath points elsewhere — a manifest this writer never
    // produces, since every png rung it writes records THIS <out>.png.
    // The evidence rung alone licensed deleting the user's cap.png
    // (probe-reproduced); unverified is not permission to delete.
    //
    // 日本語
    // 内部的に矛盾した png 段の形: 署名は通る（証拠の段、正確な ansPath、閉じた集合の settledBy）が、記録された pngPath は別の場所を指す —
    // この書き手は決して生成しない manifest（書き手の png 段はすべて「この」<out>.png を記録する）。
    // 証拠の段だけでユーザーの cap.png の削除が許可されていた（プローブ再現済み）。検証できないことは削除の許可ではない。
    probes.tmux = () => ({ status: 'absent' }) as const;
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-foreignpng-'));
    try {
      writeFileSync(join(dir, 'cap.ans'), 'user file');
      writeFileSync(join(dir, 'cap.png'), 'user file');
      const json = JSON.stringify({
        evidence: 'png',
        ansPath: join(dir, 'cap.ans'),
        pngPath: '/elsewhere/foreign.png',
        settledBy: 'timeout',
      });
      writeFileSync(join(dir, 'cap.json'), json);
      const { stderr } = await withStdio(() =>
        runCaptureTui({
          command: 'printf hi',
          cwd: undefined,
          cols: 80,
          rows: 24,
          settleMs: 0,
          until: undefined,
          keys: undefined,
          out: join(dir, 'cap'),
          timeoutMs: 1000,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      // The refusal is the probe's (the ans and the manifest verified as
      // ours and were cleared, so no collision remains to name) — the
      // teeth are in the file assertions below.
      //
      // 日本語
      // 拒否はプローブによるもの（ans と manifest は自分のものと検証されて消去されたので、名指す衝突は残っていない）—
      // 本当の検証は下のファイルのアサーションにある。
      expect(stderr).toContain('tmux is not installed');
      // The png survives: the manifest's own pngPath never named it.
      // png は生き残る: manifest 自身の pngPath は一度もそれを名指していない。
      expect(readFileSync(join(dir, 'cap.png'), 'utf8')).toBe('user file');
      // The signature-passing halves were verified ours and cleared.
      // 署名を通過した半分は自分のものと検証され、消去された。
      expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
      expect(existsSync(join(dir, 'cap.json'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】<out>.holder-ready にあるユーザーのディレクトリには、拒否時もそうでない時も触れないことを検証。
  it('never touches a user DIRECTORY at <out>.holder-ready, refusal or not', async () => {
    // Was: the sentinel sat at this path and its unlink was the one clear
    // that could THROW (EISDIR, which `force` does not suppress), so it had
    // to be ordered last or it stranded the previous run's evidence:"png"
    // manifest beside the refusal. The sentinel moved under the system temp
    // dir, so the throw is gone at the source and nothing here is ours: the
    // stale artifacts still clear, and the directory — content and all —
    // outlives a run that refuses. A plain file at the same name is covered
    // by the SHAPE-guard test above; a DIRECTORY is what used to throw.
    //
    // 日本語
    // 以前: sentinel はこのパスにあり、その unlink は例外を「投げうる」唯一の消去だった（EISDIR。`force` は抑止しない）ので、
    // 最後に順序付けないと前回実行の evidence:"png" manifest を拒否の横に取り残していた。sentinel はシステムの一時ディレクトリ配下へ移ったので、
    // 例外は発生源で消え、ここに自分のものは何も無い: 古い成果物は引き続き消去され、ディレクトリ — 中身ごと — は拒否する実行を生き延びる。
    // 同じ名前の普通のファイルは上の SHAPE ガードのテストが扱う。以前例外を投げていたのは「ディレクトリ」の方。
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-sentinelorder-'));
    try {
      writeFileSync(join(dir, 'cap.ans'), 'old run');
      writeFileSync(join(dir, 'cap.png'), 'old run');
      writeFileSync(join(dir, 'cap.json'), staleManifest(join(dir, 'cap')));
      mkdirSync(join(dir, 'cap.holder-ready'));
      writeFileSync(join(dir, 'cap.holder-ready', 'user-file'), 'not ours');
      await withStdio(() =>
        runCaptureTui({
          // Refuses at the shape guard — deterministic, and no tmux of any
          // version is spawned, so this pins the clear phase alone.
          //
          // 日本語
          // 形のガードで拒否する — 決定的で、どの版の tmux も spawn されないので、消去フェーズだけを固定できる。
          command: ['a', 'b'],
          cwd: undefined,
          cols: 80,
          rows: 24,
          settleMs: 0,
          until: undefined,
          keys: undefined,
          out: join(dir, 'cap'),
          timeoutMs: 1000,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
      expect(existsSync(join(dir, 'cap.png'))).toBe(false);
      expect(existsSync(join(dir, 'cap.json'))).toBe(false);
      expect(statSync(join(dir, 'cap.holder-ready')).isDirectory()).toBe(true);
      expect(
        readFileSync(join(dir, 'cap.holder-ready', 'user-file'), 'utf8'),
      ).toBe('not ours');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】形のガード（配列型の --command など）で拒否する場合も古い成果物を消去することを検証。
  it('clears stale artifacts even when a SHAPE guard refuses', async () => {
    // The measured R4-1 regression: an array-shaped --command refused at
    // the shape guard BEFORE the clear, leaving a stale evidence:"png"
    // manifest next to the refusal. The clear must precede the shape
    // guards too — only an unnameable --out refuses without clearing.
    //
    // 日本語
    // 計測された R4-1 の退行: 配列型の --command が消去の「前」に形のガードで拒否され、古い evidence:"png" manifest を拒否の横に残していた。
    // 消去は形のガードよりも前でなければならない — 消去せずに拒否するのは、名前を付けられない --out だけ。
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-staleshape-'));
    try {
      writeFileSync(join(dir, 'cap.ans'), 'old run');
      writeFileSync(join(dir, 'cap.png'), 'old run');
      writeFileSync(join(dir, 'cap.json'), staleManifest(join(dir, 'cap')));
      writeFileSync(join(dir, 'cap.holder-ready'), '');
      await withStdio(() =>
        runCaptureTui({
          command: ['a', 'b'],
          cwd: undefined,
          cols: 80,
          rows: 24,
          settleMs: 0,
          until: undefined,
          keys: undefined,
          out: join(dir, 'cap'),
          timeoutMs: 1000,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
      expect(existsSync(join(dir, 'cap.png'))).toBe(false);
      expect(existsSync(join(dir, 'cap.json'))).toBe(false);
      // A user file at this name is not ours: the sentinel lives under
      // the system temp dir now. It used to be unlinked unconditionally,
      // before any refusal the run was already headed for.
      //
      // 日本語
      // この名前のユーザーファイルは自分のものではない: sentinel は今やシステムの一時ディレクトリ配下にある。
      // 以前は、実行が既に向かっていた拒否の前に、無条件で unlink されていた。
      expect(existsSync(join(dir, 'cap.holder-ready'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】シグナルで死んだ tmux プローブを「使えない」と断定しないことを検証（tmux 側の拒否）。
  it.skipIf(process.platform === 'win32')(
    'a probe that DIES BY SIGNAL asserts no usability — tmux refusal side',
    async () => {
      // spawnSync reports a signal-killed child as {status:null, signal}
      // and the probe used to map that to `spawned: true` + "the binary
      // ran and failed, so it is installed but not usable here — Fix the
      // installation": a group-directed signal (coreutils `timeout`, a
      // terminal Ctrl-C) can land on the probe child while its parent's
      // handler stays queued, so the run refused the whole capture with
      // a claim its host never answered. A self-signalling shim produces
      // the identical spawnSync result without racy group kills.
      //
      // 日本語
      // spawnSync はシグナルで殺された子を {status:null, signal} と報告するが、プローブは以前それを `spawned: true` +
      // "the binary ran and failed, so it is installed but not usable here — Fix the installation" に対応付けていた:
      // グループ宛てのシグナル（coreutils の `timeout`、端末の Ctrl-C）は、親のハンドラがキューに積まれたまま
      // プローブの子に届きうるので、ホストが一度も答えていない主張でキャプチャ全体を拒否していた。
      // 自分自身にシグナルを送る shim なら、競合しがちなグループ kill なしで同一の spawnSync 結果を作れる。
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-sigprobe-'));
      const binDir = join(dir, 'bin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        join(binDir, 'tmux'),
        '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\nkill -TERM $$\n',
        {
          mode: 0o755,
        },
      );
      const realPath = process.env['PATH'];
      const realTmp = process.env['TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMPDIR'] = dir; // the TMPDIR gate needs it writable （TMPDIR のゲートが書き込み可能であることを要求するため）
      try {
        const { stdout, stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 1000,
          } as never),
        );
        expect(process.exitCode).toBe(3);
        expect(stderr).toContain('killed by a signal');
        expect(stderr).toContain('nothing about its usability was established');
        expect(stderr).not.toContain('ran and failed');
        expect(stderr).not.toContain('Fix the installation');
        expect(JSON.parse(stdout.trim())).toEqual({
          captured: false,
          evidence: 'none',
          reason: expect.stringContaining('killed by a signal'),
        });
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmp === undefined) delete process.env['TMPDIR'];
        else process.env['TMPDIR'] = realTmp;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】シグナルで死んだ freeze プローブについて、manifest に「使えない」と書かないことを検証（freeze の劣化側）。
  it.skipIf(process.platform === 'win32')(
    'a probe that DIES BY SIGNAL asserts no usability in the manifest — freeze degrade side',
    async () => {
      // Same root, worse surface: the freeze consumer persisted
      // "installed but not usable here" into degradedBecause, an
      // environment claim the ladder exists to avoid. Self-signalling
      // shim for the freeze probe; the tmux side is faked OK.
      //
      // 日本語
      // 根は同じで、より悪い表面: freeze 側の利用者は "installed but not usable here" を degradedBecause に永続化していた —
      // 段の仕組みが避けるために存在する、環境についての主張。freeze プローブには自分にシグナルを送る shim を使い、tmux 側は OK に偽装する。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-sigfreeze-'));
      writeFakeTmux(dir, 'true');
      const freezeBin = join(dir, 'fakebin', 'freeze');
      writeFileSync(
        freezeBin,
        '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\nkill -TERM $$\n',
        {
          mode: 0o755,
        },
      );
      const realPath = process.env['PATH'];
      const realBin = freezeRender.bin;
      process.env['PATH'] = `${join(dir, 'fakebin')}:${realPath ?? ''}`;
      freezeRender.bin = freezeBin;
      try {
        const { stdout } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined(); // captured, not refused （拒否ではなくキャプチャ成功）
        expect(JSON.parse(stdout.trim()).captured).toBe(true);
        const manifest = JSON.parse(
          readFileSync(join(dir, 'cap.json'), 'utf8'),
        );
        expect(manifest.evidence).toBe('ans-only');
        expect(manifest.degradedBecause).toContain('killed by a signal');
        expect(manifest.degradedBecause).toContain(
          'nothing about its usability was established',
        );
        expect(manifest.degradedBecause).not.toContain(
          'installed but not usable here',
        );
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        freezeRender.bin = realBin;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】ハングする利用可否プローブをベルトで打ち切り、「無い」ではなく「固まった」と報告することを検証。
  it.skipIf(process.platform === 'win32')(
    'cuts a HANGING availability probe with the belt — wedged, not absent',
    async () => {
      // A tmux -V that hangs would otherwise block before the refusal
      // contract or any signal handler exists; through the seam the belt is
      // provable — the hardcoded-timeout mutant hangs past the wall bound.
      //
      // 日本語
      // ハングする tmux -V は、そうでなければ拒否の契約やシグナルハンドラが存在する前にブロックしてしまう。
      // 差し替え口を通せばベルトを証明できる — タイムアウトをハードコードした変異体は壁時計の上限を超えてハングする。
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-hangprobe-'));
      const binDir = join(dir, 'bin');
      mkdirSync(binDir, { recursive: true });
      // Hang on shell BUILTINS: PATH is binDir alone below, so a bare
      // `sleep` would ENOENT, and a hardcoded /bin/sleep does the same on
      // hosts that lack it (NixOS store paths, minimal rootfs) — either way
      // the shim EXITS instantly instead of hanging and the test never
      // exercised the belt at all.
      // TERM-immune, like the measured wedge: without killSignal SIGKILL
      // the belt only SENDS a TERM this shim ignores, and the spawn blocks
      // past any deadline — the SIGKILL half of the belt is what this pins.
      //
      // 日本語
      // シェルの「組み込みコマンド」でハングさせる: 下では PATH が binDir だけなので、素の `sleep` は ENOENT になり、
      // ハードコードした /bin/sleep も無いホスト（NixOS のストアパス、最小限の rootfs）では同じ — いずれにせよ shim は
      // ハングせず即座に終了し、テストはベルトを一度も試さない。
      // 本物の固まり方と同じく TERM を無視する: killSignal SIGKILL が無いとベルトはこの shim が無視する TERM を「送る」だけで、
      // spawn はどの期限も超えてブロックする — このテストが固定するのはベルトの SIGKILL の半分。
      writeFileSync(
        join(binDir, 'tmux'),
        "#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\ntrap '' TERM\nwhile :; do :; done\n",
        {
          mode: 0o755,
        },
      );
      const realPath = process.env['PATH'];
      const realBudget = probeBudget.timeoutMs;
      process.env['PATH'] = binDir;
      probeBudget.timeoutMs = 500;
      const started = performance.now();
      let stderr = '';
      try {
        ({ stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: undefined,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 1000,
          } as never),
        ));
      } finally {
        probeBudget.timeoutMs = realBudget;
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        rmSync(dir, { recursive: true, force: true });
      }
      expect(process.exitCode).toBe(3);
      // A belt-killed probe is WEDGED, not absent — the refusal must not
      // send an operator to reinstall a binary that exists.
      //
      // 日本語
      // ベルトで殺されたプローブは「固まった（WEDGED）」のであって「無い」のではない — 拒否は、存在するバイナリを再インストールしに
      // オペレーターを向かわせてはならない。
      expect(stderr).toContain('present but wedged');
      expect(stderr).not.toContain('not installed');
      const elapsed = performance.now() - started;
      // Floor proves the shim actually hung to the belt; the tight ceiling
      // kills a hardcoded 10s mutant.
      //
      // 日本語
      // 下限は shim が本当にベルトまでハングしたことを証明し、厳しい上限は 10 秒をハードコードした変異体を殺す。
      expect(elapsed).toBeGreaterThanOrEqual(450);
      expect(elapsed).toBeLessThan(2_500);
    },
  );

  // 【補足】環境による拒否（tmux 無し・ハング・古すぎる）の場合も古い成果物を消去することを検証。
  it('clears stale artifacts when the ENVIRONMENT refuses — absent, hung, too old', async () => {
    // The clear-first contract has ordering pins for the sentinel, the
    // shape guards, the marker gate and the directory-shaped --out — but
    // every one of them runs with an OK probe, so a regression that let the
    // probe-refusal family bypass the clear shipped green while a stale
    // manifest claiming "evidence":"png" sat beside the refusal JSON.
    //
    // 日本語
    // 「最初に消去」の契約には sentinel・形のガード・マーカー・ゲート・ディレクトリ型 --out についての順序の固定テストがあるが、
    // どれも OK のプローブで走る。そのため、プローブ拒否の系統が消去を迂回できるようになる退行は、"evidence":"png" を主張する古い manifest が
    // 拒否 JSON の横に残ったまま緑で出荷されていた。
    for (const [name, probe] of [
      ['absent', () => ({ status: 'absent' }) as const],
      ['hung', () => ({ status: 'hung' }) as const],
      ['too old', () => ({ status: 'ok', out: 'tmux 3.0a' }) as const],
    ] as const) {
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-probestale-'));
      try {
        writeFileSync(join(dir, 'cap.ans'), 'old run');
        writeFileSync(join(dir, 'cap.png'), 'old run');
        writeFileSync(join(dir, 'cap.json'), staleManifest(join(dir, 'cap')));
        probes.tmux = probe;
        await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: undefined,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 1000,
          } as never),
        );
        // The probe name rides IN the compared value, so a miss prints
        // WHICH of the three refusals regressed instead of `false`.
        //
        // 日本語
        // プローブ名を比較対象の値に「含める」ので、失敗時には `false` ではなく 3 つの拒否の「どれが」退行したかが表示される。
        expect({
          probe: name,
          exitCode: process.exitCode,
          ans: existsSync(join(dir, 'cap.ans')),
          png: existsSync(join(dir, 'cap.png')),
          manifest: existsSync(join(dir, 'cap.json')),
        }).toEqual({
          probe: name,
          exitCode: 3,
          ans: false,
          png: false,
          manifest: false,
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
        process.exitCode = undefined;
      }
    }
  });

  // 【補足】拒否するとき、占有しているファイルの内容をバイト単位で保つことを検証。
  it('leaves an occupant BYTE-FOR-BYTE intact when it refuses', async () => {
    // What pins this now is the collision gate, not a per-path write probe:
    // that probe is gone (an append-mode open passes on a `chattr +a` file
    // the truncating final write then fails on), and the gate refuses on
    // any occupant before anything opens it. Content, not existence — a
    // regression that truncates on the way to refusing stays green
    // otherwise.
    //
    // 日本語
    // 今これを固定しているのは、パスごとの書き込みプローブではなく衝突ゲート: そのプローブは無くなった（追記モードの open は
    // `chattr +a` のファイルでも通るが、切り詰める最終書き込みはそこで失敗する）。ゲートは何かが開く前に、占有物があれば拒否する。
    // 存在ではなく内容を見る — そうしないと、拒否に向かう途中で切り詰めてしまう退行が緑のままになる。
    probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-notrunc-'));
    try {
      writeFileSync(join(dir, 'cap.json'), '{"name":"not-a-manifest"}');
      writeFileSync(join(dir, 'cap.ans'), 'user bytes');
      await withStdio(() =>
        runCaptureTui({
          command: 'printf hi',
          cwd: undefined,
          cols: 0,
          rows: 24,
          settleMs: 0,
          until: undefined,
          keys: undefined,
          out: join(dir, 'cap'),
          timeoutMs: 1000,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      expect(readFileSync(join(dir, 'cap.json'), 'utf8')).toBe(
        '{"name":"not-a-manifest"}',
      );
      expect(readFileSync(join(dir, 'cap.ans'), 'utf8')).toBe('user bytes');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】.ans だけでなく、書き込めない manifest のパスも事前に拒否することを検証。
  it.skipIf(process.platform === 'win32')(
    'refuses an unwritable MANIFEST path too, not just the .ans',
    async () => {
      // The probe loop covers both paths; dropping manifestPath from it
      // passed the whole file. The brief template's `--out package` against
      // a stage that left package.json mode-0444 is exactly this shape:
      // every gate passes, the capture runs, and the manifest write fails
      // at the very end with the pane text already thrown away.
      //
      // 日本語
      // プローブのループは両方のパスを扱う。そこから manifestPath を外してもファイル全体が通っていた。
      // ブリーフのテンプレートの `--out package` を、package.json をモード 0444 で残したステージに対して使うのがまさにこの形:
      // すべてのゲートを通過し、キャプチャが走り、最後の最後に manifest 書き込みが失敗して、pane のテキストは既に捨てられている。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-romanifest-'));
      try {
        writeFileSync(join(dir, 'cap.json'), '{"name":"not-a-manifest"}', {
          mode: 0o444,
        });
        const started = performance.now();
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: undefined,
            cols: 80,
            rows: 24,
            settleMs: 5_000,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 30_000,
          } as never),
        );
        expect(process.exitCode).toBe(3);
        expect(stderr).toContain('collides with a file this capture did not');
        expect(stderr).toContain('cap.json');
        expect(performance.now() - started).toBeLessThan(3_000);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】相対パスの ansPath は所有の署名を通過しないことを検証。
  it('a RELATIVE ansPath does not pass the ownership signature', async () => {
    // Probe-reproduced: while ownership compared `resolve(m.ansPath)`, a
    // foreign JSON carrying a relative ansPath that happened to resolve to
    // this run's .ans passed the signature and took all three of the user's
    // files with it. This tool always records the already-resolved absolute
    // path, so the relative form can only come from somewhere else.
    // The relative path is built to resolve CORRECTLY from the test's cwd —
    // process.chdir is unavailable in a vitest worker thread, and would
    // prove less: this is the exact string the old comparison accepted.
    //
    // 日本語
    // プローブ再現済み: 所有判定が `resolve(m.ansPath)` を比較していた間、たまたまこの実行の .ans に解決される相対 ansPath を持つ
    // 他人の JSON が署名を通過し、ユーザーのファイル 3 つすべてを道連れにした。このツールは常に解決済みの絶対パスを記録するので、
    // 相対形は他のどこかからしか来ない。
    // 相対パスは、テストの cwd から「正しく」解決されるように組み立てる — vitest のワーカースレッドでは process.chdir が使えず、
    // 使えたとしても証明できることは少ない: これは古い比較が受け入れていた、まさにその文字列。
    probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-relansp-'));
    try {
      writeFileSync(join(dir, 'cap.ans'), 'user file');
      writeFileSync(join(dir, 'cap.png'), 'user file');
      const json = JSON.stringify({
        evidence: 'png',
        ansPath: relative(process.cwd(), join(dir, 'cap.ans')),
        settledBy: 'timeout',
      });
      writeFileSync(join(dir, 'cap.json'), json);
      const { stderr } = await withStdio(() =>
        runCaptureTui({
          command: 'printf hi',
          cwd: undefined,
          cols: 80,
          rows: 24,
          settleMs: 0,
          until: undefined,
          keys: undefined,
          out: join(dir, 'cap'),
          timeoutMs: 1000,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      expect(stderr).toContain('collides with a file this capture did not');
      expect(readFileSync(join(dir, 'cap.json'), 'utf8')).toBe(json);
      expect(readFileSync(join(dir, 'cap.ans'), 'utf8')).toBe('user file');
      expect(readFileSync(join(dir, 'cap.png'), 'utf8')).toBe('user file');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Both of these need NO tmux: the size cap and the bounded read run in
  // the clear phase, and the collision gate refuses before probes.tmux()
  // is ever called. Sitting in the real-tmux describe, they were skipped on
  // every tmux-less lane — which is every Windows lane by definition — so
  // the heap guard was unpinned exactly where an unattended runner would
  // meet it.
  //
  // 日本語
  // どちらも tmux を「必要としない」: サイズ上限と上限付き読み取りは消去フェーズで走り、衝突ゲートは probes.tmux() が呼ばれる前に拒否する。
  // 実 tmux の describe の中にあったため、tmux の無いレーン — 定義上すべての Windows レーン — で skip され、
  // ヒープ保護は無人のランナーがそれに出会うまさにその場所で固定されていなかった。
  for (const [label, makeJson] of [
    ['a bare oversize file', (): string => 'x'.repeat(1024 * 1024 + 10)],
    [
      // VALID JSON carrying the FULL ownership signature (evidence rung,
      // exact ansPath, closed-set settledBy), so the CAP is what decides:
      // without it the file parses, `shaped` is true, and the clear phase
      // deletes the sibling artifacts. A garbage payload would not
      // discriminate — JSON.parse rejects it either way — and neither
      // would a partial signature, which fails `shaped` with or without
      // the cap.
      //
      // 日本語
      // 完全な所有署名（証拠の段、正確な ansPath、閉じた集合の settledBy）を持つ「正当な」JSON にして、判断するのが上限（CAP）になるようにする:
      // 上限が無いとファイルはパースされ、`shaped` が true となり、消去フェーズが兄弟の成果物を削除する。ゴミのペイロードでは判別できない —
      // JSON.parse がどちらにせよ拒否する — し、部分的な署名でも、上限の有無に関係なく `shaped` で落ちるので判別できない。
      'valid manifest-shaped JSON past the cap',
      (base: string): string =>
        JSON.stringify({
          evidence: 'png',
          ansPath: `${base}.ans`,
          pngPath: `${base}.png`,
          settledBy: 'timeout',
          pad: 'x'.repeat(2 * 1024 * 1024),
        }),
    ],
  ] as const) {
    // 【補足】上限を超える <out>.json をヒープに読み込まず拒否することを検証（ラベルごとのループ）。
    it(`REFUSES an oversized <out>.json rather than read it into the heap — ${label}`, async () => {
      // Measured at ~479MB: the clear phase used to readFileSync +
      // JSON.parse whatever regular file sat there, and the process died on
      // the heap limit before any refusal could print. Past the cap the
      // file is simply not ours, which the collision gate refuses by name.
      //
      // 日本語
      // 約 479MB で計測: 消去フェーズは以前、そこにある通常ファイルを何でも readFileSync + JSON.parse しており、
      // 拒否を表示する前にプロセスがヒープ上限で死んでいた。上限を超えたファイルは単に自分のものではなく、衝突ゲートが名前を挙げて拒否する。
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-hugejson-'));
      try {
        const json = makeJson(join(dir, 'cap'));
        writeFileSync(join(dir, 'cap.json'), json);
        writeFileSync(join(dir, 'cap.ans'), 'previous run text');
        writeFileSync(join(dir, 'cap.png'), 'user file');
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: undefined,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 1000,
          } as never),
        );
        expect(process.exitCode).toBe(3);
        expect(stderr).toContain('collides with a file this capture did not');
        // Nothing touched: a manifest this run could not verify is not
        // authority to delete anything beside it.
        //
        // 日本語
        // 何も触れていない: この実行が検証できなかった manifest は、その横の何かを削除する権限にはならない。
        expect(statSync(join(dir, 'cap.json')).size).toBe(json.length);
        expect(readFileSync(join(dir, 'cap.ans'), 'utf8')).toBe(
          'previous run text',
        );
        expect(readFileSync(join(dir, 'cap.png'), 'utf8')).toBe('user file');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  // 【補足】ジオメトリ・期間などの範囲チェック系のゲートでも、拒否前に古い成果物を消去し理由を名指すことを検証。
  it('clears stale artifacts for the SHAPE-BOUNDS gate family too', async () => {
    // Seven refusal gates have seeded-artifact ordering pins; the family
    // between the probe gates and the marker gate — geometry bounds, an
    // empty --command, a non-enterable --cwd, the settle/timeout bounds —
    // had none, so hoisting any of them above the clear block shipped green
    // while a stale manifest claiming "evidence":"png" survived beside the
    // refusal.
    //
    // 日本語
    // 7 つの拒否ゲートには成果物を置いた順序の固定テストがある。プローブ・ゲートとマーカー・ゲートの間の系統 — ジオメトリの範囲、
    // 空の --command、入れない --cwd、settle/timeout の範囲 — には無かったので、そのどれかを消去ブロックより上へ持ち上げても、
    // "evidence":"png" を主張する古い manifest が拒否の横に生き残ったまま緑で出荷されていた。
    probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
    // The REASON, not just exit 3: without it, deleting a gate outright
    // ships green — the run sails on and refuses for some other reason
    // (a tmux-less lane refuses 'not installed'), which is still exit 3
    // with the artifacts cleared. The pin has to name the gate it pins.
    //
    // 日本語
    // exit 3 だけでなく「理由」を見る: それが無いとゲートを丸ごと削除しても緑で出荷される — 実行はそのまま進み別の理由で拒否し
    // （tmux の無いレーンでは 'not installed' で拒否）、それでも exit 3 で成果物は消去されている。固定テストは固定するゲートを名指さなければならない。
    for (const [name, over, reason] of [
      ['geometry', { rows: 9999 }, '--rows must'],
      ['empty command', { command: '   ' }, '--command must not be empty'],
      [
        'cwd',
        { cwd: join(tmpdir(), 'capture-tui-nope-does-not-exist') },
        '--cwd',
      ],
      ['settle bound', { settleMs: -1 }, '--settle-ms'],
      ['timeout bound', { timeoutMs: -1 }, '--timeout-ms'],
    ] as ReadonlyArray<readonly [string, Record<string, unknown>, string]>) {
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-boundstale-'));
      try {
        writeFileSync(join(dir, 'cap.ans'), 'old run');
        writeFileSync(join(dir, 'cap.png'), 'old run');
        writeFileSync(join(dir, 'cap.json'), staleManifest(join(dir, 'cap')));
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: undefined,
            cols: 80,
            settleMs: 0,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 1000,
            rows: 24,
            ...(over as Record<string, unknown>),
          } as never),
        );
        // The gate name rides IN the compared value, so a miss prints WHICH
        // gate stopped naming itself instead of a bare `false`.
        //
        // 日本語
        // ゲート名を比較対象の値に「含める」ので、失敗時には素の `false` ではなく、名乗らなくなったのが「どの」ゲートかが表示される。
        expect({ gate: name, named: stderr.includes(reason) }).toEqual({
          gate: name,
          named: true,
        });
        expect({
          gate: name,
          exitCode: process.exitCode,
          ans: existsSync(join(dir, 'cap.ans')),
          png: existsSync(join(dir, 'cap.png')),
          manifest: existsSync(join(dir, 'cap.json')),
        }).toEqual({
          gate: name,
          exitCode: 3,
          ans: false,
          png: false,
          manifest: false,
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
        process.exitCode = undefined;
      }
    }
  });

  // 【補足】成果物のパスにある FIFO で固まらず拒否することを、子プロセス + 外部 killer で検証。
  it.skipIf(process.platform === 'win32')(
    'refuses a FIFO at an artifact path instead of blocking on it',
    async () => {
      // Reading a FIFO blocks until a writer appears — a HANG, not a throw,
      // so no refusal is printed and no reap handler is installed yet. Run
      // from a CHILD with a kill deadline: the block is a synchronous read
      // on the main thread, so an in-process timeout cannot interrupt it
      // (measured — a regression wedged the whole vitest run past its own
      // 10s test timeout), and only an external killer turns it red.
      //
      // 日本語
      // FIFO の読み取りは書き手が現れるまでブロックする — 例外ではなく「ハング」なので、拒否は表示されず、reap ハンドラもまだ導入されていない。
      // kill の期限付きで「子プロセス」から実行する: ブロックはメインスレッド上の同期読み取りなので、プロセス内のタイムアウトでは中断できず
      // （計測済み — 退行が vitest 実行全体を自身の 10 秒のテストタイムアウトを超えて固まらせた）、赤にできるのは外部の killer だけ。
      // 【補足】子プロセスで capture-tui.ts を直接 import して実行させ、親側で setTimeout + SIGKILL により強制終了の期限を設ける構成。
      const captureTuiTs = captureTuiSource();
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-fifo-'));
      try {
        const mkfifo = spawnSync('mkfifo', [join(dir, 'cap.json')]);
        // A bare `return` here reported PASSED on a lane without mkfifo —
        // spawnSync does not throw for an absent binary, it hands back an
        // ENOENT error object — so the only pin against the blocking
        // manifest read went green while testing nothing. Fail loudly
        // instead: this suite's lanes all have it, and a lane that does not
        // should say so rather than quietly drop the coverage.
        //
        // 日本語
        // ここで素の `return` にすると、mkfifo の無いレーンで PASSED と報告していた — spawnSync は無いバイナリで例外を投げず ENOENT の
        // error オブジェクトを返すだけ — ので、ブロックする manifest 読み取りに対する唯一の固定テストが何もテストしないまま緑になっていた。
        // 代わりに大きな声で失敗させる: このスイートのレーンはすべて mkfifo を持っており、持たないレーンは黙ってカバレッジを落とすのではなくそう言うべき。
        expect(
          mkfifo.error ?? null,
          'mkfifo is unavailable — this pin cannot run here',
        ).toBeNull();
        expect(existsSync(join(dir, 'cap.json'))).toBe(true);
        const driver = join(dir, 'driver-fifo.mts');
        writeFileSync(
          driver,
          [
            `const mod = await import(${JSON.stringify(pathToFileURL(captureTuiTs).href)});`,
            `mod.probes.tmux = () => ({ status: 'absent' });`,
            `await mod.runCaptureTui({ command: 'printf hi', cwd: ${JSON.stringify(dir)}, cols: 80, rows: 24, settleMs: 0, until: undefined, keys: undefined, out: ${JSON.stringify(join(dir, 'cap'))}, timeoutMs: 1000 } as never);`,
          ].join('\n'),
        );
        const { spawn } = await import('node:child_process');
        const child = spawn(process.execPath, ['--import', 'tsx', driver], {
          cwd: process.cwd(),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        child.stdout.on('data', (b: Buffer) => (out += b.toString()));
        child.stderr.on('data', (b: Buffer) => (out += b.toString()));
        const killer = setTimeout(() => child.kill('SIGKILL'), 20_000);
        const code = await new Promise<number | null>((resolve) =>
          child.once('exit', (c) => resolve(c)),
        );
        clearTimeout(killer);
        // Exit 3 with the collision named — not a SIGKILL'd hang.
        // 衝突を名指して exit 3 — SIGKILL されたハングではなく。
        expect(code).toBe(3);
        expect(out).toContain('collides with a file this capture did not');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );

  // 【補足】空の --cwd / --until / --ready（空に展開されたテンプレート）を拒否することを検証。
  it('refuses an EMPTY --cwd, --until or --ready — a template that expanded to nothing', async () => {
    // `resolve('')` is the launcher's own cwd, so the enterability gate
    // always passed it: an empty --cwd captured somewhere the caller never
    // named and the manifest recorded that directory as if asked for
    // (probe-reproduced: exit 0, success, wrong cwd). An empty --until is a
    // pattern matching everything, settling on the first frame.
    //
    // 日本語
    // `resolve('')` はランチャー自身の cwd なので、入れるかどうかのゲートを常に通過していた: 空の --cwd は呼び出し側が名指していない場所を
    // キャプチャし、manifest はそのディレクトリを要求されたかのように記録した（プローブ再現: exit 0、成功、誤った cwd）。
    // 空の --until はすべてに一致するパターンで、最初のフレームで settle してしまう。
    probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
    for (const flag of ['cwd', 'until', 'ready', 'out'] as const) {
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-emptyarg-'));
      try {
        writeFileSync(join(dir, 'cap.ans'), 'old run');
        writeFileSync(join(dir, 'cap.json'), staleManifest(join(dir, 'cap')));
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: undefined,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 1000,
            // --out's own empty form was pinned only by an exit-3
            // assertion that holds with the gate deleted (resolve('') is
            // the cwd, and the artifacts then collide there).
            //
            // 日本語
            // --out 自身の空の形は、ゲートを削除しても成り立つ exit 3 のアサーションでしか固定されていなかった
            // （resolve('') は cwd で、成果物はそこで衝突する）。
            [flag]: '   ',
          } as never),
        );
        expect(`${flag}:${process.exitCode}`).toBe(`${flag}:3`);
        expect(stderr).toContain(`--${flag} must not be empty`);
        if (flag === 'out') {
          // The ONE gate that refuses without clearing, by design: an --out
          // this run cannot name gives it nowhere to clear. So the pin is
          // the opposite one — the seeded files are still there.
          //
          // 日本語
          // 設計上、消去せずに拒否する「唯一の」ゲート: この実行が名前を付けられない --out には、消去すべき場所が無い。
          // したがって固定するのは逆向き — 置いたファイルがまだ残っていること。
          expect(existsSync(join(dir, 'cap.ans'))).toBe(true);
          expect(existsSync(join(dir, 'cap.json'))).toBe(true);
        } else {
          // ...and the clear ran first, like every sibling gate.
          // …そして、兄弟のゲートすべてと同様に、消去処理が最初に走った。
          expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
          expect(existsSync(join(dir, 'cap.json'))).toBe(false);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  // 【補足】トークンの無い --keys を拒否することを検証。
  it('refuses a BARE --keys — no tokens is a template that drove nothing', async () => {
    // yargs `array: true` turns `--keys` (bare), `--keys=` and an unquoted
    // `--keys $EMPTY` into [], which was accepted silently: nothing typed,
    // success reported, while the QUOTED form of the same template failure
    // was refused.
    //
    // 日本語
    // yargs の `array: true` は `--keys`（素）、`--keys=`、引用符なしの `--keys $EMPTY` を [] にし、それが黙って受け入れられていた:
    // 何も入力されず成功が報告される一方、同じテンプレート失敗の「引用符付き」の形は拒否されていた。
    probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-barekeys-'));
    try {
      // Seeded, so the assertions below are not vacuous: against an empty
      // dir `existsSync(cap.json) === false` passes with or without the
      // clear, and every other refusal-gate family in this suite pins the
      // ordering with real artifacts in place.
      //
      // 日本語
      // 成果物を置いておくので、下のアサーションは空虚（vacuous）にならない: 空のディレクトリに対しては `existsSync(cap.json) === false` は
      // 消去の有無にかかわらず通るし、このスイートの他の拒否ゲート系統もすべて実際の成果物を置いた状態で順序を固定している。
      writeFileSync(join(dir, 'cap.ans'), 'old run');
      writeFileSync(join(dir, 'cap.png'), 'old run');
      writeFileSync(join(dir, 'cap.json'), staleManifest(join(dir, 'cap')));
      const { stderr } = await withStdio(() =>
        runCaptureTui({
          command: 'printf hi',
          cwd: undefined,
          cols: 80,
          rows: 24,
          settleMs: 0,
          until: undefined,
          keys: [],
          out: join(dir, 'cap'),
          timeoutMs: 1000,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      expect(stderr).toContain('no tokens');
      expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
      expect(existsSync(join(dir, 'cap.png'))).toBe(false);
      expect(existsSync(join(dir, 'cap.json'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】空の --keys トークン（実際には起きないキー入力）を拒否することを検証。
  it('refuses an EMPTY --keys token — a keypress that never happens', async () => {
    // `send-keys ''` types nothing, so the run reported success with the
    // token in manifest.keys and keysSent true — a keypress a verdict can
    // cite that never happened. A brief template expanding an empty
    // variable produces exactly this token.
    //
    // 日本語
    // `send-keys ''` は何も入力しないので、実行はトークンを manifest.keys に入れ keysSent を true にして成功を報告していた —
    // 判定が引用できる、実際には起きていないキー入力。空の変数を展開するブリーフのテンプレートがまさにこのトークンを作る。
    probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-emptykey-'));
    try {
      // Seeded, so the assertions below are not vacuous: against an empty
      // dir `existsSync(cap.json) === false` passes with or without the
      // clear, and every other refusal-gate family in this suite pins the
      // ordering with real artifacts in place.
      //
      // 日本語
      // 成果物を置いておくので、下のアサーションは空虚（vacuous）にならない: 空のディレクトリに対しては `existsSync(cap.json) === false` は
      // 消去の有無にかかわらず通るし、このスイートの他の拒否ゲート系統もすべて実際の成果物を置いた状態で順序を固定している。
      writeFileSync(join(dir, 'cap.ans'), 'old run');
      writeFileSync(join(dir, 'cap.png'), 'old run');
      writeFileSync(join(dir, 'cap.json'), staleManifest(join(dir, 'cap')));
      const { stderr } = await withStdio(() =>
        runCaptureTui({
          command: 'printf hi',
          cwd: undefined,
          cols: 80,
          rows: 24,
          settleMs: 0,
          until: undefined,
          keys: [''],
          out: join(dir, 'cap'),
          timeoutMs: 1000,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      expect(stderr).toContain('empty token');
      expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
      expect(existsSync(join(dir, 'cap.png'))).toBe(false);
      expect(existsSync(join(dir, 'cap.json'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】成果物パスの読み取り専用ファイルを、キャプチャの時間窓の前に拒否することを検証。
  it.skipIf(process.platform === 'win32')(
    'refuses a READ-ONLY file at an artifact path before the capture window',
    async () => {
      // The sibling write probe proves the DIRECTORY writable, not the
      // artifact paths. A mode-0444 (or foreign-owned, the shape a shared
      // CI stage leaves) .ans passed every gate and refused only at the
      // final write — after the whole settle/timeout window and a render,
      // with the pane text produced and thrown away. Not skipped as root: the gate
      // is occupancy, not permission — a pure lstat — so the mode bits
      // never enter it and a root lane must exercise it like any other.
      //
      // 日本語
      // 兄弟の書き込みプローブが証明するのは「ディレクトリ」が書き込み可能であることで、成果物のパスではない。モード 0444（あるいは
      // 共有 CI ステージが残す他人所有の形）の .ans はすべてのゲートを通過し、最終書き込みでやっと拒否していた — settle/timeout の窓全体と描画の後、
      // pane のテキストを作って捨てた後で。root では skip しない: ゲートが見るのはパーミッションではなく占有 — 純粋な lstat — なので、
      // モードビットは関係せず、root のレーンも他と同じく試さなければならない。
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-roartifact-'));
      try {
        writeFileSync(join(dir, 'cap.ans'), 'not writable by us', {
          mode: 0o444,
        });
        const started = performance.now();
        const { stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: undefined,
            cols: 80,
            rows: 24,
            settleMs: 5_000,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 30_000,
          } as never),
        );
        expect(process.exitCode).toBe(3);
        expect(stderr).toContain('collides with a file this capture did not');
        // BEFORE the window: the 5s settle never ran.
        // 時間窓の「前」: 5 秒の settle は一度も走っていない。
        expect(performance.now() - started).toBeLessThan(3_000);
        // And the file is still the user's, untouched.
        // そしてファイルはユーザーのもののまま、手付かず。
        expect(readFileSync(join(dir, 'cap.ans'), 'utf8')).toBe(
          'not writable by us',
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】成果物パスにあるディレクトリは削除せず残し、他のパスの消去は続けることを検証。
  it('SKIPS a directory squatting at an artifact path and clears the rest', async () => {
    // A capture writes files, so a DIRECTORY at an artifact path is someone
    // else's — the recursive EISDIR fallback deleted it and its contents on
    // every re-run against the same --out (a stale shaped manifest is the
    // normal state from the second run on). The directory survives; the
    // unlink's throw must not abort the clear of the OTHER paths either.
    //
    // 日本語
    // キャプチャはファイルを書くので、成果物のパスにある「ディレクトリ」は他人のもの — 再帰的な EISDIR フォールバックは、
    // 同じ --out に対する再実行のたびにそれを中身ごと削除していた（2 回目以降は、形の整った古い manifest があるのが通常の状態）。
    // ディレクトリは生き残る。unlink の例外は「他の」パスの消去も中断させてはならない。
    probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-eisdir-'));
    try {
      mkdirSync(join(dir, 'cap.ans'));
      writeFileSync(join(dir, 'cap.ans', 'user-file'), 'not ours');
      writeFileSync(join(dir, 'cap.png'), 'stale png');
      writeFileSync(join(dir, 'cap.json'), staleManifest(join(dir, 'cap')));
      const { stderr } = await withStdio(() =>
        runCaptureTui({
          command: 'printf hi',
          cwd: undefined,
          cols: 80,
          rows: 24,
          settleMs: 0,
          until: undefined,
          keys: undefined,
          out: join(dir, 'cap'),
          timeoutMs: 1000,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      // The undeletable path is also occupied, so the collision gate
      // refuses UP FRONT naming it — not after a full capture window at
      // the final write.
      //
      // 日本語
      // 削除できないパスは占有もされているので、衝突ゲートは最終書き込み時のキャプチャ窓の後ではなく、最初にそれを名指して拒否する。
      expect(stderr).toContain('collides with a file this capture did not');
      expect(stderr).toContain('cap.ans');
      expect(statSync(join(dir, 'cap.ans')).isDirectory()).toBe(true);
      expect(existsSync(join(dir, 'cap.ans', 'user-file'))).toBe(true);
      // The throw on the directory does not strand the other stale evidence.
      // ディレクトリでの例外は、他の古い証拠を取り残さない。
      expect(existsSync(join(dir, 'cap.png'))).toBe(false);
      expect(existsSync(join(dir, 'cap.json'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // skipIf(win32) like every shim-dependent sibling: an extensionless
  // shebang script is not spawnable via CreateProcess and PATH joins with
  // ';' there, so the real probe answers 'absent', the run refuses
  // 'tmux is not installed' before either gate, and the call-log
  // assertions pass VACUOUSLY — pinning nothing on the windows lane.
  //
  // 日本語
  // shim に依存する兄弟と同じく skipIf(win32): 拡張子なしの shebang スクリプトは CreateProcess で spawn できず、そこでは PATH が ';' で連結されるので、
  // 本物のプローブは 'absent' と答え、実行はどちらのゲートよりも前に 'tmux is not installed' で拒否し、呼び出しログのアサーションは
  // 空虚（VACUOUSLY）に通る — windows レーンでは何も固定しない。
  // 【補足】マーカーのゲートが拒否する前にプロセスを一切起動しないことを、呼び出しログで検証。
  it.skipIf(process.platform === 'win32')(
    'starts NO process before the marker gates refuse — pinned by call log',
    async () => {
      // Location-invariant assertions could not see a mutant that moved the
      // --until compile below plan.start: the refusal looked identical while
      // a real private server ran the user's command. The call log can.
      //
      // 日本語
      // 場所に依存しないアサーションでは、--until のコンパイルを plan.start の下へ移した変異体が見えなかった:
      // 本物の専用サーバーがユーザーのコマンドを実行している間も、拒否は同一に見えた。呼び出しログなら見える。
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-order-'));
      try {
        const binDir = join(dir, 'fakebin');
        mkdirSync(binDir, { recursive: true });
        const callLog = join(dir, 'tmux-calls');
        writeFileSync(
          join(binDir, 'tmux'),
          `#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\necho "$*" >> "${callLog}"\n[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }\necho ""\nexit 0\n`,
          { mode: 0o755 },
        );
        const realTmuxProbe = probes.tmux;
        const realPath = process.env['PATH'];
        process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
        try {
          await withStdio(() =>
            runCaptureTui({
              command: 'printf hi',
              cwd: undefined,
              cols: 80,
              rows: 24,
              settleMs: 0,
              until: '[',
              keys: undefined,
              out: join(dir, 'cap'),
              timeoutMs: 1000,
            } as never),
          );
        } finally {
          probes.tmux = realTmuxProbe;
          if (realPath === undefined) delete process.env['PATH'];
          else process.env['PATH'] = realPath;
        }
        expect(process.exitCode).toBe(3);
        const calls = existsSync(callLog) ? readFileSync(callLog, 'utf8') : '';
        expect(calls).not.toContain('new-session');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】文字列でない argv の形（配列・ブール値・undefined）を、他の何よりも先に拒否することを検証。
  it('refuses non-string argv shapes before anything else', async () => {
    // yargs parses duplicated options into arrays and --no-X into booleans;
    // both must refuse, not throw uncaught or silently corrupt the capture.
    // Undefined required options are the exported-function vector of the
    // same class: demandOption covers the CLI path only.
    //
    // 日本語
    // yargs は重複したオプションを配列に、--no-X をブール値にパースする。どちらも未捕捉の例外を投げたりキャプチャを黙って壊したりせず、
    // 拒否しなければならない。未定義の必須オプションは、同じ類型の「export された関数」経由の経路: demandOption が扱うのは CLI 経路だけ。
    probes.tmux = () => ({ status: 'absent' }) as const; // never reached — shapes refuse first （到達しない — 形の検査が先に拒否する）
    // A test-owned out, not '/tmp/never-written': the hardcoded path
    // routed most iterations through the mkdir+probe block before the
    // guards under test, and on Windows resolve() lands it at the drive
    // root (a stray <drive>:\tmp on admin lanes, EPERM on the others).
    //
    // 日本語
    // '/tmp/never-written' ではなくテストが所有する out を使う: ハードコードしたパスでは、ほとんどの反復がテスト対象のガードより前に
    // mkdir+プローブのブロックを通り、Windows では resolve() がそれをドライブのルートに置いてしまう
    // （管理者レーンでは迷子の <drive>:\tmp、それ以外では EPERM）。
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-shapes-'));
    try {
      const base = {
        cwd: undefined,
        cols: 80,
        rows: 24,
        settleMs: 0,
        until: undefined,
        keys: undefined,
        out: join(dir, 'never-written'),
        timeoutMs: 1000,
      };
      for (const [over, flag] of [
        [{ command: ['a', 'b'] }, '--command'], // --command A --command B （--command A --command B と同等）
        [{ command: false }, '--command'], // --no-command （--no-command と同等）
        [{ command: undefined }, '--command'],
        [{ command: 'x', until: ['A', 'B'] }, '--until'], // --until A --until B （--until A --until B と同等）
        [{ command: 'x', keys: [false] }, '--keys'], // --keys false （--keys false と同等）
        [{ command: 'x', keys: false }, '--keys'], // --no-keys (boolean) （--no-keys（ブール値）と同等）
        [{ command: 'x', keys: 'Enter' }, '--keys'], // bare string （素の文字列）
        [{ command: 'x', out: ['x', 'y'] }, '--out'],
        [{ command: 'x', out: undefined }, '--out'],
        [{ command: 'x', ready: ['A', 'B'] }, '--ready'], // --ready A --ready B （--ready A --ready B と同等）
        [{ command: 'x', cwd: ['a', 'b'] }, '--cwd'],
      ] as const) {
        process.exitCode = undefined;
        const { stderr } = await withStdio(() =>
          runCaptureTui({ ...base, ...over } as never),
        );
        expect(process.exitCode).toBe(3);
        // The FLAG NAME, not just the shared word 'must': a label↔value
        // swap in production's guard loop misnames the offending flag in
        // the machine-parsed refusal JSON, sending an agent consumer to
        // fix a flag it never duplicated (measured: with --until/--ready
        // labels swapped, a duplicated --until blamed --ready).
        //
        // 日本語
        // 共通の単語 'must' だけでなく「フラグ名」を見る: 本番のガード・ループでラベルと値が入れ替わると、機械がパースする拒否 JSON で
        // 違反したフラグ名を取り違え、エージェント利用者は重複させてもいないフラグを直しに行く（計測: --until/--ready のラベルを入れ替えると、
        // 重複した --until が --ready のせいにされた）。
        expect(stderr).toContain(`${flag} must`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】書き込みプローブ自体が失敗（fd 枯渇）したとき、検証できない成果物を残し、ホストの状態を名指して拒否することを検証。
  it.skipIf(process.platform === 'win32')(
    'keeps unverifiable artifacts when the WRITE PROBE itself fails',
    async () => {
      // Fd exhaustion means the manifest CANNOT be read, so the capture
      // signature cannot be verified — and unverified is not permission to
      // delete: the artifact names are not reserved, so what sits there may
      // be the user's. This run refuses; the files stay. (The sentinel is
      // this tool's alone and clears unconditionally.)
      //
      // Driven from a CHILD, and that is not incidental: vitest runs test
      // files in worker THREADS that share one process fd table, so
      // exhausting it in-process starves whatever else happens to be
      // running — measured, this test passed alone 3/3 while the full
      // review suite failed here and timed out an unrelated hadolint test
      // in the same run. A child contains the blast radius, and real
      // exhaustion is still what drives the EMFILE (vi.spyOn on node:fs
      // does not reach this module's named imports).
      //
      // 日本語
      // fd の枯渇は manifest を「読めない」ことを意味し、キャプチャの署名を検証できない — そして検証できないことは削除の許可ではない:
      // 成果物の名前は予約されていないので、そこにあるのはユーザーのものかもしれない。この実行は拒否し、ファイルは残る。
      // （sentinel はこのツール専用なので無条件で消去する。）
      //
      // 「子プロセス」から駆動するのは偶然ではない: vitest はテストファイルを 1 つのプロセスの fd テーブルを共有するワーカー「スレッド」で走らせるので、
      // プロセス内で枯渇させると、たまたま同時に走っている他のものを飢えさせる — 計測では、このテストは単独なら 3/3 で通ったが、
      // review スイート全体ではここで失敗し、同じ実行の無関係な hadolint テストをタイムアウトさせた。子プロセスなら被害範囲を閉じ込められ、
      // EMFILE を起こすのはやはり本物の枯渇（node:fs への vi.spyOn はこのモジュールの名前付き import には届かない）。
      // 【補足】ESM の名前付き import（import { openSync } from 'node:fs'）は束縛済みなので、後から fs オブジェクトをスパイしても差し替わらない。
      const captureTuiTs = captureTuiSource();
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-staleprobe-'));
      try {
        writeFileSync(join(dir, 'cap.ans'), 'old run');
        writeFileSync(join(dir, 'cap.png'), 'old run');
        writeFileSync(join(dir, 'cap.json'), staleManifest(join(dir, 'cap')));
        writeFileSync(join(dir, 'cap.holder-ready'), '');
        const driver = join(dir, 'driver-emfile.mts');
        writeFileSync(
          driver,
          [
            `const { openSync, writeFileSync } = await import('node:fs');`,
            `const mod = await import(${JSON.stringify(pathToFileURL(captureTuiTs).href)});`,
            `mod.probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' });`,
            `const fdSource = ${JSON.stringify(join(dir, 'fd-source'))};`,
            `writeFileSync(fdSource, 'x');`,
            `for (;;) { try { openSync(fdSource, 'r'); } catch { break; } }`,
            `await mod.runCaptureTui({ command: 'printf hi', cwd: undefined, cols: 80, rows: 24, settleMs: 0, until: undefined, keys: undefined, out: ${JSON.stringify(join(dir, 'cap'))}, timeoutMs: 1000 } as never);`,
          ].join('\n'),
        );
        const { spawn } = await import('node:child_process');
        const child = spawn(process.execPath, ['--import', 'tsx', driver], {
          cwd: process.cwd(),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        child.stdout.on('data', (b: Buffer) => (out += b.toString()));
        child.stderr.on('data', (b: Buffer) => (out += b.toString()));
        // An external killer, like the FIFO sibling: an in-process timeout
        // cannot interrupt a child that never exits, so without this a
        // regression hangs the run instead of reddening it.
        //
        // 日本語
        // FIFO の兄弟と同じく外部の killer: プロセス内のタイムアウトは終了しない子を中断できないので、これが無いと退行は実行を赤にせず固まらせる。
        const killer = setTimeout(() => child.kill('SIGKILL'), 20_000);
        const code = await new Promise<number | null>((resolve) =>
          child.once('exit', (c) => resolve(c)),
        );
        clearTimeout(killer);
        expect(code).toBe(3);
        // The reason names the HOST, not the argument: this refusal used to
        // read '--out is not writable' under fd exhaustion, sending an
        // agent consumer to fix a --out that was fine. It is machine-read,
        // so the misattribution propagated into whatever acted on it.
        //
        // 日本語
        // 理由は引数ではなく「ホスト」を名指す: この拒否は以前、fd 枯渇時に '--out is not writable' と読めてしまい、エージェント利用者に
        // 問題の無い --out を直させに行かせていた。機械が読むので、誤った帰属はそれを使って動くもの全体に伝播した。
        expect(out).toContain('out of file descriptors');
        expect(out).toContain('not a problem with the argument');
        expect(out).not.toContain('--out is not writable');
        // Unverifiable is not permission to delete.
        // 検証できないことは削除の許可ではない。
        expect(existsSync(join(dir, 'cap.ans'))).toBe(true);
        expect(existsSync(join(dir, 'cap.png'))).toBe(true);
        expect(existsSync(join(dir, 'cap.json'))).toBe(true);
        // A user file at this name is not ours: the sentinel lives under
        // the system temp dir now. It used to be unlinked unconditionally,
        // before any refusal the run was already headed for.
        //
        // 日本語
        // この名前のユーザーファイルは自分のものではない: sentinel は今やシステムの一時ディレクトリ配下にある。
        // 以前は、実行が既に向かっていた拒否の前に、無条件で unlink されていた。
        expect(existsSync(join(dir, 'cap.holder-ready'))).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
  // POSIX only, like every other child-spawning test here: on Windows a
  // broken pipe surfaces through libuv as UV_EOF/UV_EAGAIN
  // (ERROR_BROKEN_PIPE / ERROR_NO_DATA), never as EPIPE — and
  // guardBrokenPipes rethrows every non-EPIPE code while artifactsComplete
  // is false, so the refusal path this pins does not exist there.
  //
  // 日本語
  // ここでの他の子プロセス spawn テストと同様 POSIX のみ: Windows ではパイプ切断が libuv 経由で UV_EOF/UV_EAGAIN
  // （ERROR_BROKEN_PIPE / ERROR_NO_DATA）として現れ、EPIPE には決してならない — そして guardBrokenPipes は
  // artifactsComplete が false の間 EPIPE 以外のコードをすべて再送出するので、これが固定する拒否経路はそこには存在しない。
  // 【補足】stdout の読み手が消えても（EPIPE）、exit 3 の拒否の契約を保つことを検証。
  it.skipIf(process.platform === 'win32')(
    'holds the exit-3 contract when the stdout reader is GONE — EPIPE-proof',
    async () => {
      // withStdio mocks the streams, so no in-process test can raise a real
      // EPIPE; a child whose stdout pipe closes early can. Without the guard
      // the refusal crashed on the async 'error' event and exited 1.
      //
      // 日本語
      // withStdio はストリームをモックするので、プロセス内のテストでは本物の EPIPE を起こせない。stdout のパイプが早く閉じる子プロセスならできる。
      // ガードが無いと、拒否は非同期の 'error' イベントでクラッシュし exit 1 で終わっていた。
      const captureTuiTs = captureTuiSource();
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-epipe-'));
      try {
        const driver = join(dir, 'driver-epipe.mts');
        writeFileSync(
          driver,
          [
            `const mod = await import(${JSON.stringify(pathToFileURL(captureTuiTs).href)});`,
            `mod.probes.tmux = () => ({ status: 'absent' }) as never;`,
            `// Give the pipe a beat to be closed by the parent first.`,
            `await new Promise((r) => setTimeout(r, 300));`,
            `await mod.runCaptureTui({ command: 'printf hi', cwd: undefined, cols: 80, rows: 24, settleMs: 0, until: undefined, keys: undefined, out: ${JSON.stringify(join(dir, 'cap'))}, timeoutMs: 1000 } as never);`,
          ].join('\n'),
        );
        const { spawn } = await import('node:child_process');
        const child = spawn(process.execPath, ['--import', 'tsx', driver], {
          cwd: process.cwd(),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        // Kill the reader immediately: the child's refusal write hits EPIPE.
        // 読み手を即座に殺す: 子の拒否の書き込みは EPIPE に当たる。
        child.stdout.destroy();
        // Same external killer as the FIFO sibling — see there for why an
        // in-process timeout cannot stand in for it.
        //
        // 日本語
        // FIFO の兄弟と同じ外部 killer — プロセス内のタイムアウトが代わりにならない理由はそちらを参照。
        const killer = setTimeout(() => child.kill('SIGKILL'), 20_000);
        const code = await new Promise<number | null>((resolve) =>
          child.once('exit', (c) => resolve(c)),
        );
        clearTimeout(killer);
        expect(code).toBe(3);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  // 【補足】ディレクトリ型の --out による拒否の前にも古い成果物を消去することを検証。
  it('clears stale artifacts before the directory-shaped --out refusal too', async () => {
    // The last nameable gate without an ordering pin: a mutant hoisting the
    // isDirectory check above the clears left the previous run's manifest
    // beside the refusal.
    //
    // 日本語
    // 順序の固定テストが無かった、名前を付けられる最後のゲート: isDirectory の検査を消去より上へ持ち上げた変異体は、
    // 前回実行の manifest を拒否の横に残していた。
    probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-dirout-'));
    try {
      writeFileSync(join(dir, 'adir.ans'), 'old');
      writeFileSync(join(dir, 'adir.png'), 'old');
      writeFileSync(join(dir, 'adir.json'), staleManifest(join(dir, 'adir')));
      mkdirSync(join(dir, 'adir'));
      const { stderr } = await withStdio(() =>
        runCaptureTui({
          command: 'printf hi',
          cwd: undefined,
          cols: 80,
          rows: 24,
          settleMs: 0,
          until: undefined,
          keys: undefined,
          out: join(dir, 'adir'),
          timeoutMs: 1000,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      expect(stderr).toContain('existing directory');
      expect(existsSync(join(dir, 'adir.ans'))).toBe(false);
      expect(existsSync(join(dir, 'adir.json'))).toBe(false);
      expect(existsSync(join(dir, 'adir'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】reap 対象のシグナル集合 REAP_SIGNALS（SIGHUP/SIGINT/SIGQUIT/SIGTERM）を固定する。
  it('registers the full REAP set — a pure pin, gated on nothing', () => {
    // The set check needs neither tmux nor pgrep; buried in a skipIf test
    // it vanished on slim hosts — where dropping SIGHUP/SIGQUIT (a
    // regression that shipped green once before) would ship green again.
    //
    // 日本語
    // 集合の検査には tmux も pgrep も要らない。skipIf のテストに埋もれていたため軽量なホストでは消えていた —
    // そこでは SIGHUP/SIGQUIT を落とす退行（以前一度緑で出荷された）がまた緑で出荷されてしまう。
    expect([...REAP_SIGNALS].sort()).toEqual([
      'SIGHUP',
      'SIGINT',
      'SIGQUIT',
      'SIGTERM',
    ]);
  });

  // 【補足】reap 用のシグナルハンドラが既存のリスナーより「前」に登録され（prependListener）、終了後に取り除かれることを検証。
  it('prepends its reap signal handler ahead of pre-registered hooks and cleans it up', async () => {
    probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-prepend-'));
    const preRegistered = () => {};
    let captureHandler: ((...args: unknown[]) => void) | undefined;
    let captureHandlerPrecededHook = false;
    const origPath = process.env['PATH'];
    const origPrepend = process.prependListener.bind(process);
    const prependSpy = vi.spyOn(process, 'prependListener');
    process.on('SIGTERM', preRegistered);
    try {
      prependSpy.mockImplementation(((
        event: NodeJS.Signals,
        listener: (...args: unknown[]) => void,
      ) => {
        const result = origPrepend(event, listener);
        if (event === 'SIGTERM') {
          captureHandler = listener;
          const listeners = process.listeners('SIGTERM');
          captureHandlerPrecededHook =
            listeners.indexOf(listener) < listeners.indexOf(preRegistered);
        }
        return result;
      }) as typeof process.prependListener);
      // Provide sleep without tmux so resolveSleep passes and plan.start fails
      // immediately after installing the reap signal handlers.
      //
      // 日本語
      // tmux 無しで sleep だけを用意し、resolveSleep は通過させ、reap のシグナルハンドラを導入した直後に plan.start を失敗させる。
      const binDir = join(dir, 'bin');
      mkdirSync(binDir);
      writeFileSync(join(binDir, 'sleep'), '#!/bin/sh\nexit 0\n', {
        mode: 0o755,
      });
      process.env['PATH'] = binDir;
      await withStdio(() =>
        runCaptureTui({
          command: 'printf hi',
          cwd: dir,
          cols: 80,
          rows: 24,
          settleMs: 0,
          until: undefined,
          keys: undefined,
          out: join(dir, 'cap'),
          timeoutMs: 1000,
        } as never),
      );
      expect(captureHandler).toBeDefined();
      expect(captureHandlerPrecededHook).toBe(true);
      expect(process.listeners('SIGTERM')).not.toContain(captureHandler);
      expect(process.listeners('SIGTERM')).toContain(preRegistered);
    } finally {
      prependSpy.mockRestore();
      process.removeListener('SIGTERM', preRegistered);
      if (captureHandler) process.removeListener('SIGTERM', captureHandler);
      if (origPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = origPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The command boundary drives REAL tmux — a private-server capture the mocks
// cannot vouch for (the isolation property IS the exec shape). Skipped where
// tmux is absent; the pure plan shapes stay pinned in tui-capture.test.ts
// everywhere.
//
// 日本語
// コマンド境界は「本物の」tmux を駆動する — モックでは保証できない専用サーバーでのキャプチャ（分離という性質そのものが exec の形にある）。
// tmux が無い場所では skip する。純粋なプランの形は tui-capture.test.ts でどこでも固定されている。
// 【補足】ここからは本物の tmux を駆動するスイート。tmux が無いホストでは describe.skipIf で丸ごと skip される。
describe.skipIf(!hasTmux)('capture-tui (real tmux)', () => {
  let dir: string;
  // The probe seams are restored HERE, not per test: a test that fakes the
  // version and forgets to put it back leaves every later capture believing
  // it, and the plan then sends flags the real tmux may not have. That is
  // exactly what happened — a leaked 'tmux 3.9' made 20 captures send -T on
  // a runner whose tmux is 3.2a, and it was invisible on a dev machine
  // whose tmux accepts -T. A hook cannot be forgotten.
  //
  // 日本語
  // プローブの差し替え口はテストごとではなく「ここで」元に戻す: バージョンを偽装して戻し忘れたテストは、以降のキャプチャすべてにそれを信じさせ、
  // プランは本物の tmux が持っていないかもしれないフラグを送る。実際にそれが起きた — 漏れた 'tmux 3.9' のせいで、tmux が 3.2a のランナーで
  // 20 回のキャプチャが -T を送り、-T を受け付ける tmux の開発マシンでは見えなかった。フック（afterEach）なら忘れようがない。
  const realTmuxProbe = probes.tmux;
  const realFreezeProbe = probes.freeze;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'capture-tui-'));
    process.exitCode = undefined;
  });
  afterEach(() => {
    probes.tmux = realTmuxProbe;
    probes.freeze = realFreezeProbe;
    rmSync(dir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  // 【補足】run(): 既定の引数（赤い文字を含む行を表示して 30 秒待つコマンド、until: 'WORLD'）で runCaptureTui を呼ぶヘルパー。over で一部を上書きする。
  function run(over: Record<string, unknown> = {}): Promise<void> {
    return runCaptureTui({
      command: 'printf "HELLO-\\033[31mRED\\033[0m-WORLD\\n"; sleep 30',
      cwd: dir,
      cols: 80,
      rows: 24,
      settleMs: 0,
      // Settle on CONTENT, not a fixed delay: under CI load a fixed delay
      // races the shell's startup, captures a blank pane, and the ladder
      // assertions turn flaky (measured once: empty .ans → freeze bounds
      // error → 'png' expectation failed).
      //
      // 日本語
      // 固定遅延ではなく「内容」で settle する: CI の負荷下では固定遅延はシェルの起動と競合して空の pane をキャプチャし、
      // 段のアサーションが不安定になる（一度計測: 空の .ans → freeze の範囲エラー → 'png' の期待が失敗）。
      until: 'WORLD',
      keys: undefined,
      out: join(dir, 'cap'),
      timeoutMs: 10_000,
      ...over,
    } as never);
  }

  // 【補足】<out>.json にある FIFO でハングせず拒否することを検証。
  it('refuses a FIFO at <out>.json instead of hanging on it', async () => {
    // The manifest checks and the read used to resolve the path twice, so a
    // racer could swap a verified regular file for a FIFO and hang the
    // synchronous read forever — no refusal printed, no timeout able to
    // interrupt it. One descriptor decides both now, opened non-blocking.
    // A FIFO standing there from the start is the same shape without the
    // race, and it must not stall the run.
    // No wall-clock assertion here: it would only run once the call had
    // already returned, and under the regression it names — a blocking
    // synchronous FIFO read — the event loop never gets there. The bound
    // that actually bites is this test's own budget below, which fails the
    // test by name instead of letting a hang masquerade as a slow run.
    //
    // 日本語
    // manifest の検査と読み取りは以前パスを 2 回解決していたので、競合する者が検証済みの通常ファイルを FIFO にすり替え、
    // 同期読み取りを永遠に固まらせられた — 拒否は表示されず、どのタイムアウトも中断できない。今は 1 つの記述子が両方を決め、非ブロッキングで開く。
    // 最初からそこにある FIFO はレースなしの同じ形であり、実行を止めてはならない。
    // ここに壁時計のアサーションは置かない: それは呼び出しが既に戻った後でしか走らず、名指している退行 — ブロッキングの同期 FIFO 読み取り — の下では
    // イベントループがそこに到達しない。実際に効く上限は下のこのテスト自身の予算（タイムアウト）で、ハングが遅い実行に化けるのではなく、
    // 名前付きでテストを失敗させる。
    const { stderr } = await withStdio(() =>
      run({
        command: `mkfifo cap.json 2>/dev/null || mknod cap.json p; printf 'MARK\\n'; sleep 20`,
        until: 'MARK',
      }),
    );
    expect(process.exitCode).toBe(3);
    expect(stderr).toContain('claimed during the capture window');
    // Not ours, so still there.
    // 自分のものではないので、まだ残っている。
    expect(existsSync(join(dir, 'cap.json'))).toBe(true);
  }, 45_000);

  // 【補足】キャプチャ対象コマンドが時間窓の途中で成果物パスを占有した場合に拒否することを検証。
  it('refuses when the CAPTURED COMMAND claims an artifact path mid-window', async () => {
    // The collision gate runs before the window; the window then lasts up
    // to --timeout-ms. Probe-reproduced: a command writing its own
    // <out>.json had that file silently replaced and the run reported
    // success — the same ownership harm the pre-window gate exists to
    // prevent, arriving from inside the capture instead of before it. The
    // refusal must ALSO leave the occupant alone: this run's cleanup path
    // would otherwise delete the very file it refused to replace.
    //
    // 日本語
    // 衝突ゲートは時間窓の前に走り、窓はその後最大 --timeout-ms 続く。プローブ再現済み: 自身の <out>.json を書くコマンドは
    // そのファイルを黙って置き換えられ、実行は成功を報告していた — 窓の前のゲートが防ぐために存在する所有の害が、キャプチャの前ではなく
    // 内側からやって来た形。拒否は占有物にも手を出してはならない: そうしないと、この実行の後始末経路が、置き換えを拒否したまさにそのファイルを削除してしまう。
    const { stderr } = await withStdio(() =>
      run({
        command: `printf 'USER-FILE-CONTENT' > cap.json; printf 'MARK\\n'; sleep 20`,
        until: 'MARK',
      }),
    );
    expect(process.exitCode).toBe(3);
    expect(stderr).toContain('claimed during the capture window');
    expect(readFileSync(join(dir, 'cap.json'), 'utf8')).toBe(
      'USER-FILE-CONTENT',
    );
  });

  // 【補足】キャプチャ中に <out>.ans に置かれたシンボリックリンクを辿って書かないことを検証。
  it('does not follow a SYMLINK planted at <out>.ans mid-window', async () => {
    // The write followed links, and the occupancy check that guards it ran
    // before the window: a symlink planted at <out>.ans during the capture
    // redirected this run's bytes OUT of the --out base — exactly what the
    // lstat-based gate refuses at check time. The target must stay empty
    // and the run must refuse rather than write through the link.
    //
    // 日本語
    // 書き込みはリンクを辿り、それを守る占有検査は窓の前に走っていた: キャプチャ中に <out>.ans に置かれたシンボリックリンクは、
    // この実行のバイト列を --out のベースの「外へ」向けていた — lstat ベースのゲートが検査時に拒否するまさにそのもの。
    // リンク先は空のままでなければならず、実行はリンク越しに書くのではなく拒否しなければならない。
    const outside = join(dir, 'outside-the-base');
    writeFileSync(outside, 'untouched');
    const { stderr } = await withStdio(() =>
      run({
        command: `ln -s '${outside}' cap.ans; printf 'MARK\\n'; sleep 20`,
        until: 'MARK',
      }),
    );
    expect(process.exitCode).toBe(3);
    expect(stderr).toContain('claimed during the capture window');
    expect(readFileSync(outside, 'utf8')).toBe('untouched');
    // The link itself is not ours to remove either.
    // リンク自体も、削除するのはこの実行の仕事ではない。
    expect(lstatSync(join(dir, 'cap.ans')).isSymbolicLink()).toBe(true);
  });

  // 【補足】パディングする tmux について、劣化理由に "tmux" を二重に書かないことを検証。
  it.skipIf(tmuxPadsWithCaptureN(tmuxVersionProbe.stdout ?? '') !== true)(
    'names the padding tmux ONCE in the degradation, not twice',
    async () => {
      // tmuxVersion is already the `tmux -V` line, so the prefix produced
      // "tmux tmux 3.2a" in the manifest of every capture on a padding
      // host. Nothing pinned the string — the only `pads` reference in
      // this file was a skipIf guard.
      //
      // 日本語
      // tmuxVersion は既に `tmux -V` の行なので、接頭辞を付けるとパディングするホストでのすべてのキャプチャの manifest が
      // "tmux tmux 3.2a" になっていた。その文字列を固定するものは何も無かった — このファイルでの `pads` への唯一の参照は skipIf のガードだった。
      await run();
      const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
      expect(manifest.degradedBecause).toContain('pads capture-pane -N');
      expect(manifest.degradedBecause).not.toContain('tmux tmux');
    },
  );

  // 【補足】同じ socket 上に置かれた囮セッションにすり替えられないよう、-t が完全一致（=<name>:）であることを検証。
  it.skipIf(process.platform === 'win32')(
    'a decoy session planted on the SAME socket cannot replace the capture — exact -t match, never fuzzy',
    async () => {
      // The pane command inherits $TMUX, so it can reach this run's own
      // private server: plant `capdecoy`, kill `=cap`, and a bare
      // `-t cap` then prefix-matches the DECOY — every later capture
      // records foreign bytes as this run's evidence (measured: `kill
      // -t '=cap'`; `capture-pane -p -t cap` → DECOY-FROM-INSIDE, exit
      // 0). `=<name>:` forces exact match: the same call fails outright
      // with `can't find session: cap` — the mid-capture refusal, exit
      // 3, and no .ans — exactly what an honest capture must do when
      // the session it was told to trust is gone.
      // The pane shell carries $TMUX as <socket>,<pid>,<index>: the
      // server name is the socket path's basename, so the decoy reaches
      // the same private server with -L — a bare `tmux new-session`
      // would refuse to nest.
      //
      // 日本語
      // pane のコマンドは $TMUX を継承するので、この実行自身の専用サーバーに届く: `capdecoy` を作り、`=cap` を kill すると、
      // 素の `-t cap` は前方一致で「囮（DECOY）」に一致する — 以降のキャプチャはすべて他人のバイト列をこの実行の証拠として記録する
      // （計測: `kill -t '=cap'`; `capture-pane -p -t cap` → DECOY-FROM-INSIDE, exit 0）。`=<name>:` は完全一致を強制する:
      // 同じ呼び出しは `can't find session: cap` で即座に失敗する — キャプチャ途中の拒否、exit 3、.ans なし — これは、
      // 信頼するよう指示されたセッションが消えたときに正直なキャプチャがすべきことそのもの。
      // pane のシェルは $TMUX を <socket>,<pid>,<index> の形で持つ: サーバー名は socket パスのベース名なので、囮は -L で
      // 同じ専用サーバーに届く — 素の `tmux new-session` は入れ子を拒否する。
      const { stderr } = await withStdio(() =>
        run({
          command:
            `srv=$(basename "\${TMUX%%,*}"); ` +
            `tmux -L "$srv" new-session -d -s capdecoy 'printf "DECOY-FROM-INSIDE\\n"; sleep 40'; ` +
            `tmux -L "$srv" kill-session -t '=cap'; ` +
            `sleep 40`,
          until: 'NEVER-APPEARS',
          timeoutMs: 4_000,
        }),
      );
      expect(process.exitCode).toBe(3);
      expect(stderr).toContain('tmux failed mid-capture');
      expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
    },
    30_000,
  );

  // 【補足】tmux -V が解析できない（"tmux next"）場合に -N を外し、注意書きを記録することを検証。
  it.skipIf(process.platform === 'win32')(
    'drops -N and records the caveat when tmux -V does not parse ("tmux next")',
    async () => {
      // R24-1: a probe that SUCCEEDS with an unparseable banner answered
      // both version predicates undefined, and the capture then kept `-N`
      // with no `-T` and NO recorded degradation. Measured on this host's
      // tmux (3.4) under exactly this shim: `-N` alone padded a
      // three-byte line out to the grid allocation (`BBB` → 21 bytes), and
      // the manifest presented fabricated grid padding as clean rendering
      // evidence. The unnameable version now takes the padding host's
      // fails-closed treatment: no `-N`, and the manifest says so.
      //
      // 日本語
      // R24-1: 解析できないバナーで「成功する」プローブは、両方のバージョン述語に undefined と答え、キャプチャは `-T` 無しで `-N` を保ち、
      // 劣化は何も記録されなかった。このホストの tmux（3.4）でまさにこの shim の下で計測: `-N` 単独では 3 バイトの行がグリッドの割り当てまで
      // 埋められ（`BBB` → 21 バイト）、manifest はでっち上げのグリッドのパディングをきれいな描画の証拠として提示していた。
      // 名前を付けられない版は、今はパディングするホストと同じ安全側の扱いを受ける: `-N` なし、manifest もそう明記する。
      const realTmuxBin = spawnSync('sh', ['-c', 'command -v tmux'], {
        encoding: 'utf8',
      }).stdout?.trim();
      expect(realTmuxBin).toBeTruthy();
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      const callLog = join(dir, 'tmux-calls');
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\necho "$*" >> '${callLog}'\n` +
          `if [ "$1" = "-V" ]; then echo "tmux next"; exit 0; fi\n` +
          `exec '${realTmuxBin}' "$@"\n`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      try {
        await withStdio(() =>
          run({
            command: 'printf "BBB\\n"; sleep 30',
            until: 'BBB',
          }),
        );
        expect(process.exitCode).toBeUndefined(); // captured, not refused （拒否ではなくキャプチャ成功）
        const calls = readFileSync(callLog, 'utf8');
        // The EVIDENCE capture (`-p -e`), not the `-p -J` marker-poll
        // view: the poll never carries `-N`, so selecting the first
        // capture-pane line pins the wrong call.
        //
        // 日本語
        // マーカー監視用の `-p -J` ビューではなく、「証拠」のキャプチャ（`-p -e`）: 監視側は `-N` を持たないので、
        // 最初の capture-pane 行を選ぶと間違った呼び出しを固定してしまう。
        const captureCall = calls
          .split('\n')
          .find((l) => l.includes('capture-pane -p -e'));
        expect(captureCall).toBeDefined();
        expect(captureCall).not.toMatch(/ -N( |$)/);
        expect(captureCall).not.toMatch(/ -T( |$)/);
        const manifest = JSON.parse(
          readFileSync(join(dir, 'cap.json'), 'utf8'),
        );
        expect(manifest.degradedBecause).toContain('tmux next');
        expect(manifest.degradedBecause).toContain('could not be parsed');
        expect(manifest.degradedBecause).toContain('WITHOUT -N');
        // The evidence property itself, where the fabricating family is
        // observable (3.4 pads under -N without -T; 3.1–3.2.x pads with no
        // -T at all): dropping -N leaves `BBB` exactly, keeping it pads
        // the line out. 3.3 does not pad either way, so nothing pinned.
        //
        // 日本語
        // 証拠の性質そのものを、でっち上げを生む系統が観測できる場所で確認する（3.4 は -T 無しの -N でパディングし、3.1–3.2.x は -T が
        // そもそも無くパディングする）: -N を外せば `BBB` のまま、保てば行が埋められる。3.3 はどちらでもパディングしないので何も固定しない。
        const padsWithoutRemedy =
          tmuxPadsWithCaptureN(tmuxVersionProbe.stdout ?? '') === true ||
          tmuxSupportsCaptureT(tmuxVersionProbe.stdout ?? '') === true;
        if (padsWithoutRemedy) {
          const ans = readFileSync(join(dir, 'cap.ans'), 'utf8');
          expect(ans.split('\n')[0]).toBe('BBB');
        }
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
      }
    },
    60_000,
  );

  // 【補足】tmux -V が空を返した場合に、文の先頭を空白にせずそれを名指すことを検証。
  it.skipIf(process.platform === 'win32')(
    'names an EMPTY tmux -V probe answer without leading a sentence with it',
    async () => {
      // R24-1's second shape: the probe exits 0 and prints NOTHING — the
      // version string is empty, and a message built as `${tmuxVersion}
      // could not be parsed` would open the manifest sentence on a space.
      //
      // 日本語
      // R24-1 の 2 つ目の形: プローブは exit 0 で「何も」出力しない — バージョン文字列は空で、`${tmuxVersion} could not be parsed` と
      // 組み立てたメッセージは manifest の文を空白で始めてしまう。
      const realTmuxBin = spawnSync('sh', ['-c', 'command -v tmux'], {
        encoding: 'utf8',
      }).stdout?.trim();
      expect(realTmuxBin).toBeTruthy();
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      const callLog = join(dir, 'tmux-calls');
      writeFileSync(
        join(binDir, 'tmux'),
        `#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\necho "$*" >> '${callLog}'\n` +
          `if [ "$1" = "-V" ]; then printf ''; exit 0; fi\n` +
          `exec '${realTmuxBin}' "$@"\n`,
        { mode: 0o755 },
      );
      const realPath = process.env['PATH'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      try {
        await withStdio(() => run({ until: 'WORLD' }));
        expect(process.exitCode).toBeUndefined();
        const manifest = JSON.parse(
          readFileSync(join(dir, 'cap.json'), 'utf8'),
        );
        expect(manifest.degradedBecause).toContain(
          'tmux -V output could not be parsed',
        );
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
      }
    },
    60_000,
  );

  // 【補足】ans-only の manifest は <out>.png の消去を許可しないことを検証。
  it('an ans-only manifest does not authorize clearing <out>.png', async () => {
    // Mutation-probed: dropping the `manifestHadPng` condition shipped the
    // whole suite green while this exact shape deleted a user's file. A
    // previous run that degraded to ans-only names no png in its manifest,
    // so whatever sits at <out>.png is someone else's — and the re-run
    // against the same --out (the documented reuse shape) must degrade its
    // own png rung rather than clear the way for one. Real tmux, real
    // version: faking 3.9 here would send flags an older runner's tmux
    // rejects.
    //
    // 日本語
    // 変異プローブ済み: `manifestHadPng` の条件を外してもスイート全体が緑で出荷され、まさにこの形でユーザーのファイルが削除されていた。
    // ans-only に劣化した前回実行は manifest に png を何も記さないので、<out>.png にあるものは何であれ他人のもの —
    // 同じ --out に対する再実行（文書化された再利用の形）は、png のために道を空けるのではなく、自分の png の段を劣化させなければならない。
    // 本物の tmux、本物のバージョン: ここで 3.9 を偽装すると、古いランナーの tmux が拒否するフラグを送ってしまう。
    writeFileSync(join(dir, 'cap.ans'), 'old run');
    writeFileSync(join(dir, 'cap.png'), 'user file');
    writeFileSync(
      join(dir, 'cap.json'),
      staleManifest(join(dir, 'cap'), 'ans-only'),
    );
    const { stderr } = await withStdio(() => run());
    expect(process.exitCode).toBeUndefined();
    // Untouched, byte for byte — the whole point.
    // バイト単位で手付かず — これが要点のすべて。
    expect(readFileSync(join(dir, 'cap.png'), 'utf8')).toBe('user file');
    // ...and the run says so instead of quietly claiming a png rung.
    // …そして実行は、黙って png の段を主張せずにそう言う。
    expect(stderr).toContain('holds a file this capture did not write');
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.evidence).toBe('ans-only');
    expect(manifest.pngPath).toBeNull();
    // Its own .ans was cleared and rewritten by this run.
    // 自分の .ans はこの実行が消去して書き直した。
    expect(readFileSync(join(dir, 'cap.ans'), 'utf8')).toContain('WORLD');
  });

  // 【補足】ans-only なのに pngPath が文字列という矛盾した manifest でも <out>.png を残すことを検証。
  it('an ans-only manifest with a string pngPath still spares <out>.png', async () => {
    // The internally inconsistent shape: a signature-passing manifest whose
    // evidence says ans-only but whose pngPath is a string. The old
    // disjunct fired on it and cleared the user's file (probe-reproduced),
    // contradicting the guard's own invariant — an ans-only run wrote no
    // png, so nothing at that name is the next run's to remove.
    //
    // 日本語
    // 内部的に矛盾した形: 署名を通過する manifest で、evidence は ans-only なのに pngPath が文字列。古い選言（disjunct）はこれで発火し
    // ユーザーのファイルを消去していた（プローブ再現済み）— ガード自身の不変条件に矛盾する: ans-only の実行は png を書いていないので、
    // その名前にあるものは次回の実行が削除すべきものではない。
    writeFileSync(join(dir, 'cap.ans'), 'old run');
    writeFileSync(join(dir, 'cap.png'), 'user file');
    writeFileSync(
      join(dir, 'cap.json'),
      JSON.stringify({
        evidence: 'ans-only',
        ansPath: join(dir, 'cap.ans'),
        pngPath: join(dir, 'cap.png'),
        settledBy: 'fixed-delay',
      }),
    );
    const { stderr } = await withStdio(() => run());
    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(join(dir, 'cap.png'), 'utf8')).toBe('user file');
    expect(stderr).toContain('holds a file this capture did not write');
  });

  // 【補足】本物の描画を .ans に取得し、証拠の段（evidence ladder）を正直に記録することを検証する正常系。
  it('captures the real rendering into .ans and records the ladder honestly', async () => {
    await run();
    expect(process.exitCode).toBeUndefined();
    const ans = readFileSync(join(dir, 'cap.ans'), 'utf8');
    expect(ans).toContain('HELLO-');
    expect(ans).toContain('WORLD');
    // The escapes survived (-e): the red text carries its SGR bytes.
    // エスケープが残っている（-e）: 赤い文字は SGR（色指定）のバイト列を持っている。
    expect(ans).toContain('[31m');
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(['png', 'ans-only']).toContain(manifest.evidence);
    // Field-omission contract in the HAPPY shape: no keys were given, so
    // keysSent must be absent (a keysSent=false initialization mutant would
    // report "keys withheld" on a keys-less run); until was given, so
    // settleMs must be absent.
    //
    // 日本語
    // 正常系（HAPPY）の形での「項目の省略」の契約: キーは渡されていないので keysSent は存在してはならない（keysSent=false で初期化する変異体は
    // キー無しの実行で "keys withheld" と報告してしまう）。until は渡されたので settleMs は存在してはならない。
    expect(manifest.keysSent).toBeUndefined();
    expect(manifest.settleMs).toBeUndefined();
    if (hasFreeze) {
      // A present-but-broken freeze (--help exits 0, render dies) degrades
      // to ans-only BY CONTRACT — that is a designed rung, not a failure.
      //
      // 日本語
      // 存在するが壊れている freeze（--help は exit 0、描画は死ぬ）は「契約どおり」ans-only に劣化する — それは設計された段であって失敗ではない。
      expect(['png', 'ans-only']).toContain(manifest.evidence);
      if (manifest.evidence === 'png') {
        expect(manifest.pngPath).toBe(join(dir, 'cap.png'));
        expect(existsSync(join(dir, 'cap.png'))).toBe(true);
      } else {
        expect(manifest.degradedBecause).toContain('freeze');
      }
    } else {
      expect(manifest.degradedBecause).toContain('freeze');
    }
  });

  // 【補足】描画して即終了するコマンドでも、holder によって pane が残りキャプチャできることを検証。
  it('captures a command that renders and EXITS — the one-shot fixture case', async () => {
    // Without the pane holder, tmux destroys the session the moment the
    // command exits (remain-on-exit off) and the obtainable frame is lost
    // with a misleading "no server running" refusal (measured: 0/10).
    //
    // 日本語
    // pane の holder が無いと、tmux はコマンドが終了した瞬間にセッションを破棄し（remain-on-exit が off）、取得できたはずのフレームは
    // 誤解を招く "no server running" の拒否とともに失われる（計測: 0/10）。
    await run({ command: 'printf "FAST-DONE\\n"', until: 'FAST-DONE' });
    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(join(dir, 'cap.ans'), 'utf8')).toContain('FAST-DONE');
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.settledBy).toBe('until-match');
  });

  // 【補足】SGR（色指定）でマーカーが分断されても --until が一致することを検証。
  it('matches --until across an SGR attribute change', async () => {
    // On the physical (-e) frame the escape bytes sit inside the marker and
    // it can never match; the logical matching view has no escapes.
    //
    // 日本語
    // 物理的な（-e）フレームではエスケープのバイト列がマーカーの内側に入り、決して一致しない。論理的なマッチング用ビューにはエスケープが無い。
    await run({
      command: 'printf "AA\\033[31mBB\\033[0m-DONE\\n"; sleep 30',
      until: 'AABB-DONE',
    });
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.settledBy).toBe('until-match');
    // The saved frame is still the physical one, escapes and all.
    // 保存されるフレームは依然として物理的なもの、エスケープ込み。
    expect(readFileSync(join(dir, 'cap.ans'), 'utf8')).toContain('[31m');
  });

  // 【補足】折り返し境界をまたぐマーカーにも --until が一致することを検証。
  it('matches --until across a wrap boundary', async () => {
    // A 60-char marker in a 40-column pane wraps; only the joined (-J)
    // matching view can see it whole. The .ans stays physical: two lines.
    //
    // 日本語
    // 40 桁の pane では 60 文字のマーカーは折り返す。それを丸ごと見られるのは連結された（-J）マッチング用ビューだけ。.ans は物理的なまま: 2 行。
    await run({
      // The repeated marker is built in NODE, not `$(seq …)`: seq is GNU
      // coreutils, and a pane shell without it (stock macOS userland ships
      // jot) expanded the fixture to `MEND` — the until marker never
      // matched and the test failed red while Linux CI showed green
      // (probe-verified with an exit-127 PATH shim).
      //
      // 日本語
      // 繰り返しのマーカーは `$(seq …)` ではなく NODE で組み立てる: seq は GNU coreutils のもので、それを持たない pane シェル
      // （標準の macOS ユーザーランドは jot を同梱）ではフィクスチャが `MEND` に展開された — until マーカーは決して一致せず、
      // Linux の CI は緑なのにテストは赤で失敗した（exit 127 の PATH shim でプローブ確認済み）。
      command: `printf "%sEND\\n" "${'M'.repeat(60)}"; sleep 30`,
      cols: 40,
      until: 'M{60}END',
    });
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.settledBy).toBe('until-match');
    const ans = readFileSync(join(dir, 'cap.ans'), 'utf8');
    // Physical evidence: the marker is split across lines, as rendered.
    // 物理的な証拠: マーカーは描画どおり行をまたいで分割されている。
    expect(ans).not.toMatch(/M{60}END/);
    expect(ans).toContain('END');
  });

  // 【補足】破滅的バックトラッキングを起こす --until パターンでも、予算で打ち切って時間どおり終わることを検証。
  it('survives a catastrophic-backtracking --until pattern', async () => {
    // The deadline is only checked between test() calls; the vm budget
    // interrupts a superlinear match so the poll keeps expiring on time.
    // Monotonic clock for every wall bound in this suite: Date.now() can be
    // stepped by NTP mid-test and read a wrong elapsed value either way.
    //
    // 日本語
    // 期限は test() 呼び出しの合間にしか確認されない。vm の予算が超線形のマッチを中断するので、ポーリングは時間どおりに期限切れを迎え続ける。
    // このスイートの壁時計の上限はすべて単調時計（monotonic clock）を使う: Date.now() はテスト中に NTP でずらされることがあり、
    // どちらの方向にも誤った経過時間を読みうる。
    // 【補足】performance.now() は単調増加する時計（Java の System.nanoTime() に相当）。
    const started = performance.now();
    await run({
      // Node-built repetition — the `$(seq …)` fixture was GNU-only; see
      // the wrap-boundary sibling for the probe.
      //
      // 日本語
      // Node で組み立てた繰り返し — `$(seq …)` のフィクスチャは GNU 専用だった。プローブについては折り返し境界の兄弟を参照。
      command: `printf '%s\\n' "${'a'.repeat(79)}"; sleep 30`,
      until: '(a+)+b',
      timeoutMs: 1500,
    });
    expect(process.exitCode).toBeUndefined();
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.settledBy).toBe('timeout');
    // The budget cutoff is RECORDED, not swallowed: a backtracking-prone
    // marker may be present, and "never matched" alone would hide that the
    // match was cut off rather than the marker absent.
    //
    // 日本語
    // 予算による打ち切りは握りつぶされず「記録」される: バックトラックしやすいマーカーは存在しているかもしれず、"never matched" だけでは
    // マーカーが無かったのではなくマッチが打ち切られたことが隠れてしまう。
    expect(manifest.degradedBecause).toContain('exceeded its');
    // Bounded TIGHT: vitest's own testTimeout kills anything over 15s, so a
    // 30s bound would have zero bite. Healthy runs measure ~2s; the budget
    // VALUE itself is declaration-pinned in the defaults test.
    //
    // 日本語
    // 「厳しく」上限を設ける: vitest 自身の testTimeout は 15 秒を超えるものを殺すので、30 秒の上限では何の効き目も無い。
    // 正常な実行は約 2 秒。予算の「値」そのものは既定値テストで宣言レベルで固定されている。
    expect(performance.now() - started).toBeLessThan(8_000);
  });

  // 【補足】実行後に tmux サーバーが残っていないことを検証（分離 = 後始末）。
  it('leaves no tmux server behind — the isolation is also the cleanup', async () => {
    // TMUX_TMPDIR under the test dir, restored after: standard CI lanes
    // set no TMUX_TMPDIR, so without this the production TMUX_TMPDIR
    // branch of the socket-dir resolution never runs there — a
    // /tmp-hardcoding mutant ships green on those lanes, and on hosts that
    // DO set the variable it unlinks in /tmp while tmux created the socket
    // under $TMUX_TMPDIR/tmux-<uid>/ (measured: tmux honors the variable).
    // SHORT on purpose, and not under the mkdtemp base: a unix socket path
    // is capped at ~104 bytes, and the deep /var/folders path this suite's
    // dirs live under blew past it — the capture then refused mid-run and
    // the leftover-socket probe below found an empty directory and passed
    // over the branch it exists to watch (which is why the success
    // assertions were added).
    //
    // 日本語
    // TMUX_TMPDIR をテストディレクトリ配下にし、後で元に戻す: 標準の CI レーンは TMUX_TMPDIR を設定しないので、これが無いと
    // socket ディレクトリ解決の本番の TMUX_TMPDIR 分岐はそこで一度も走らない — /tmp をハードコードする変異体はそのレーンで緑で出荷され、
    // 変数を「設定している」ホストでは、tmux が $TMUX_TMPDIR/tmux-<uid>/ 配下に socket を作ったのに /tmp で unlink してしまう
    // （計測: tmux はこの変数を尊重する）。
    // 意図的に「短く」、mkdtemp のベース配下にも置かない: unix ソケットのパスは約 104 バイトが上限で、このスイートのディレクトリがある深い
    // /var/folders のパスはそれを超えていた — するとキャプチャは途中で拒否し、下の残存 socket プローブは空のディレクトリを見つけ、
    // 監視するために存在する分岐を素通りして通っていた（成功のアサーションを追加したのはそのため）。
    const tmuxTmp = join('/tmp', `qtt-${process.pid}`);
    rmSync(tmuxTmp, { recursive: true, force: true });
    mkdirSync(tmuxTmp, { mode: 0o700, recursive: true });
    const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
    process.env['TMUX_TMPDIR'] = tmuxTmp;
    try {
      await run();
    } finally {
      if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
      else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
    }
    // The capture SUCCEEDED — otherwise this pins nothing: a run that
    // refuses under a custom TMUX_TMPDIR creates no server at all, the
    // probe below finds an empty directory, and both assertions pass over
    // the broken branch they exist to watch.
    //
    // 日本語
    // キャプチャは「成功した」— そうでなければこれは何も固定しない: カスタム TMUX_TMPDIR の下で拒否する実行はサーバーを一切作らず、
    // 下のプローブは空のディレクトリを見つけ、両方のアサーションが監視対象の壊れた分岐を素通りして通ってしまう。
    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(join(dir, 'cap.ans'), 'utf8')).toContain('WORLD');
    // Any server this run created is named qwen-review-capture-<ourpid>-…;
    // asking it for sessions must fail because the server is gone. Probe
    // the SAME dir production resolved — the TMUX_TMPDIR this test set —
    // so a regression in that branch cannot pass this probe vacuously.
    //
    // 日本語
    // この実行が作ったサーバーはすべて qwen-review-capture-<ourpid>-… という名前。サーバーが消えているので、セッションを尋ねると失敗しなければならない。
    // 本番が解決したのと「同じ」ディレクトリ — このテストが設定した TMUX_TMPDIR — をプローブするので、その分岐の退行がこのプローブを空虚に通過することはない。
    const base = tmuxTmp;
    // Quote the dir and grep the names: interpolating ${base} unquoted into
    // a glob makes this assertion pass VACUOUSLY whenever TMUX_TMPDIR
    // carries whitespace (measured with a planted orphan in such a dir).
    //
    // 日本語
    // ディレクトリを引用符で囲み、名前を grep する: ${base} を引用符なしでグロブに埋め込むと、TMUX_TMPDIR が空白を含むたびに
    // このアサーションが空虚（VACUOUSLY）に通ってしまう（そうしたディレクトリに孤児を置いて計測）。
    const probe = spawnSync('bash', [
      '-c',
      `ls "${base}/tmux-$(id -u)" 2>/dev/null | grep "^qwen-review-capture-${process.pid}-" || true`,
    ]);
    // Binary absence must be loud: with no bash, stdout is undefined and the
    // empty-string assertion below would pass while checking nothing.
    //
    // 日本語
    // バイナリが無いことは大きな声で知らせなければならない: bash が無いと stdout は undefined になり、下の空文字列のアサーションは
    // 何も確認しないまま通ってしまう。
    expect(probe.error).toBeUndefined();
    expect((probe.stdout ?? Buffer.from('')).toString().trim()).toBe('');
    rmSync(tmuxTmp, { recursive: true, force: true });
  });

  // 【補足】キャプチャ中に取得した tmux サーバーの pid が、実行後に消えていることを検証（pgrep 必須）。
  it.skipIf(!hasPgrep)(
    'kills the tmux SERVER itself — pid probed while it was alive',
    async () => {
      // The socket probe above cannot distinguish "server reaped" from "we
      // unlinked a live server's socket" (the cleanup unlinks it either way).
      // This pins server DEATH: grab the server's pid mid-capture, then
      // assert the process is gone after the run.
      //
      // 日本語
      // 上の socket プローブでは「サーバーが reap された」と「生きているサーバーの socket を unlink した」を区別できない（後始末はどちらでも unlink する）。
      // こちらはサーバーの「死」を固定する: キャプチャ中にサーバーの pid を取得し、実行後にそのプロセスが消えていることを確認する。
      const inFlight = run({ until: 'NEVER-MATCHES', timeoutMs: 3000 });
      let serverPid = 0;
      for (let i = 0; i < 100 && !serverPid; i++) {
        const r = spawnSync(
          'pgrep',
          ['-f', `qwen-review-capture-${process.pid}-`],
          { encoding: 'utf8' },
        );
        const pid = Number((r.stdout ?? '').trim().split('\n')[0]);
        if (Number.isInteger(pid) && pid > 1) serverPid = pid;
        else await sleep(50);
      }
      await inFlight;
      expect(serverPid).toBeGreaterThan(1);
      let alive = true;
      for (let i = 0; i < 40 && alive; i++) {
        try {
          process.kill(serverPid, 0);
          await sleep(50);
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
    },
  );

  // 【補足】socket ファイルだけでなく、キャプチャが起動したプロセスが kill されることを検証。
  it('kills the processes the capture started — not just the socket file', async () => {
    const pidFile = join(dir, 'shell.pid');
    await run({
      command: `echo $$ > "${pidFile}"; printf "PIDDED\\n"; sleep 30`,
      until: 'PIDDED',
    });
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(pid) && pid > 1).toBe(true);
    // kill-server delivers the reap asynchronously; give it a beat.
    // kill-server は reap を非同期に届けるので、少し待つ。
    let alive = true;
    for (let i = 0; i < 40 && alive; i++) {
      try {
        process.kill(pid, 0);
        await sleep(50);
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
  });

  // 【補足】キャプチャ途中の tmux 失敗を、スタックトレースではなく拒否の契約で返すことを検証。
  it('refuses mid-capture tmux failure with the contract, not a stack trace', async () => {
    // A fake tmux that answers -V but fails every real command models the
    // "probe passes, session fails" host (ancient tmux, unwritable socket
    // dir). The catch must land on the refusal contract.
    //
    // 日本語
    // -V には答えるが実際のコマンドはすべて失敗する偽 tmux で、「プローブは通るがセッションは失敗する」ホスト
    // （とても古い tmux、書き込めない socket ディレクトリ）を模倣する。catch は拒否の契約に着地しなければならない。
    const binDir = join(dir, 'fakebin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(binDir, 'tmux'),
      '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\n[ "$1" = "-V" ] && exit 0\nfor a in "$@"; do [ "$a" = "kill-server" ] && { echo "no server running on /tmp/x" >&2; exit 1; }; done\necho "fake tmux: refusing" >&2\nexit 1\n',
      { mode: 0o755 },
    );
    const realPath = process.env['PATH'];
    process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
    let stderr = '';
    try {
      ({ stderr } = await withStdio(() => run()));
    } finally {
      if (realPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = realPath;
    }
    expect(process.exitCode).toBe(3);
    expect(stderr).toContain('tmux failed mid-capture');
    // The DIAGNOSTIC rides the reason (stderr tail first): with the ||
    // operands swapped the reason degrades to the failed argv line and the
    // real cause is lost to the consumer.
    //
    // 日本語
    // 「診断情報」が理由に乗る（stderr の末尾が先）: || の被演算子を入れ替えると、理由は失敗した argv の行に劣化し、
    // 本当の原因が利用者に届かなくなる。
    expect(stderr).toContain('fake tmux: refusing');
    // The start that threw created no server: reap() still attempts the
    // kill (the flag precedes the call), and the goal-state answer keeps it
    // silent — a warning here would send an operator hunting a socket that
    // was never created.
    //
    // 日本語
    // 例外を投げた start はサーバーを作っていない: reap() はそれでも kill を試み（フラグが呼び出しより前にある）、目標状態の答えが
    // それを静かに保つ — ここで警告すると、オペレーターは一度も作られていない socket を探しに行ってしまう。
    expect(stderr).not.toContain('may still be running');
    expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
    expect(existsSync(join(dir, 'cap.json'))).toBe(false);
    expect(leakedSentinels()).toEqual([]);
  });

  // 【補足】start がベルトで打ち切られても、reap が kill を試みる（フラグが呼び出しより前）ことを検証。
  it('reaps a server whose START died on the belt — the flag precedes the call', async () => {
    // plan.start forks the server in the SAME client call that creates the
    // session: a start cut by the control belt throws with the server
    // ALREADY UP. serverStarted must precede the call, or reap() skips
    // exactly that window and orphans the server (measured shape on loaded
    // runners). The fake's new-session hangs past the seam and its
    // kill-server answers the goal state: the call log proves the kill was
    // ATTEMPTED — with the flag after the call, reap() returns early and
    // no kill-server ever reaches the log.
    //
    // 日本語
    // plan.start はセッションを作るのと「同じ」クライアント呼び出しの中でサーバーを fork する: 制御ベルトで打ち切られた start は、
    // サーバーが「既に起動した」状態で例外を投げる。serverStarted は呼び出しより前に立てなければならず、そうしないと reap() は
    // まさにその窓を飛ばしてサーバーを孤児にする（高負荷のランナーで計測された形）。偽物の new-session は差し替え口の期限を超えてハングし、
    // kill-server は目標状態で答える: 呼び出しログが kill が「試みられた」ことを証明する — フラグが呼び出しの後だと reap() は早期に戻り、
    // kill-server はログに一度も届かない。
    const binDir = join(dir, 'fakebin');
    mkdirSync(binDir, { recursive: true });
    const callLog = join(dir, 'tmux-calls');
    writeFileSync(
      join(binDir, 'tmux'),
      `#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\necho "$*" >> "${callLog}"\n[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }\nfor a in "$@"; do [ "$a" = "new-session" ] && sleep 5; done\nfor a in "$@"; do [ "$a" = "kill-server" ] && { echo "no server running on /tmp/x" >&2; exit 1; }; done\necho ""\nexit 0\n`,
      { mode: 0o755 },
    );
    const realBelt = tmuxControl.timeoutMs;
    tmuxControl.timeoutMs = 500;
    const started = performance.now();
    const realPath = process.env['PATH'];
    process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
    let stderr = '';
    try {
      ({ stderr } = await withStdio(() =>
        run({ until: undefined, settleMs: 0 }),
      ));
    } finally {
      if (realPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = realPath;
      tmuxControl.timeoutMs = realBelt;
    }
    const elapsed = performance.now() - started;
    // The belt cut the hung start — the 5s sleep never ran out.
    // ベルトがハングした start を打ち切った — 5 秒の sleep は最後まで走らなかった。
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(elapsed).toBeLessThan(4_000);
    expect(process.exitCode).toBe(3);
    expect(stderr).toContain('tmux failed mid-capture');
    // The reap ATTEMPTED the kill despite the start never returning.
    // start が一度も戻らなかったにもかかわらず、reap は kill を「試みた」。
    expect(readFileSync(callLog, 'utf8')).toContain('kill-server');
    expect(stderr).not.toContain('may still be running');
  }, 15_000);

  // 【補足】キャプチャ後の .ans 書き込み失敗を、拒否の契約で返すことを検証。
  it.skipIf(!arePermissionBitsEnforced())(
    'refuses a FAILED .ans write after capture — contract, not stack trace',
    async () => {
      // The capture window legally runs up to an hour; the disk can fill
      // (or the target turn hostile) inside it. Reaching the WRITE failure
      // now takes a blocker the occupancy gate cannot see: a directory at
      // the .ans path is intercepted as a mid-window collision before
      // openSync is ever attempted (which is correct, and pinned
      // elsewhere), so this drops the write permission on the PARENT —
      // unstamped, unwatched, and exactly the "target turns hostile" shape.
      //
      // 日本語
      // キャプチャの時間窓は正当に最大 1 時間続き、その間にディスクが満杯になる（あるいは対象が敵対的になる）ことがある。
      // 書き込み失敗に到達させるには今や、占有ゲートに見えない妨害物が必要: .ans のパスにあるディレクトリは openSync を試みる前に
      // 窓の途中の衝突として捕まる（それは正しく、別の場所で固定されている）ので、ここでは「親」ディレクトリの書き込み権限を外す —
      // stamp されず監視もされない、まさに「対象が敵対的になる」形。
      const { stdout, stderr } = await withStdio(() =>
        run({
          command: 'chmod a-w .; printf "RO-DIR\\n"; sleep 30',
          until: 'RO-DIR',
        }),
      );
      // Restore first: the suite's own cleanup cannot empty a read-only dir.
      // まず元に戻す: スイート自身の後始末は読み取り専用ディレクトリを空にできない。
      chmodSync(dir, 0o700);
      expect(process.exitCode).toBe(3);
      expect(stderr).toContain('cannot write capture output');
      expect(stderr).toContain('EACCES');
      expect(JSON.parse(stdout.trim())).toEqual({
        captured: false,
        evidence: 'none',
        reason: expect.stringContaining('cannot write capture output'),
      });
      // Nothing of OURS remains — and nothing that was not ours was touched.
      // 「自分の」ものは何も残っていない — そして自分のものでないものには何も触れていない。
      expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
      expect(existsSync(join(dir, 'cap.png'))).toBe(false);
      expect(existsSync(join(dir, 'cap.json'))).toBe(false);
      expect(leakedSentinels()).toEqual([]);
    },
  );

  // 【補足】manifest パスが占有された場合に、既に書いた .ans を削除することを検証。
  it('removes what it already wrote when the MANIFEST path is claimed', async () => {
    // Was aimed at the manifest write failing EISDIR on a directory the
    // command creates. That now refuses one step earlier — the mid-window
    // occupancy gate sees the directory before openSync is attempted — so
    // what this pins is the half it still reaches, and the half that
    // matters: the .ans is already on disk when the refusal happens, and
    // the run must not leave it there undescribed ("THIS run's artifacts
    // or nothing"). The write-failure branch proper is pinned by the .ans
    // sibling above, through a read-only parent.
    //
    // 日本語
    // 以前は、コマンドが作ったディレクトリ上で manifest の書き込みが EISDIR で失敗することを狙っていた。今はそれが 1 段階早く拒否される —
    // 窓の途中の占有ゲートが openSync を試みる前にディレクトリを見る — ので、これが固定するのはまだ届く半分、かつ重要な半分:
    // 拒否が起きた時点で .ans は既にディスク上にあり、実行はそれを説明なしに残してはならない（「この実行の成果物か、何も無いか」）。
    // 書き込み失敗の分岐そのものは、読み取り専用の親を通じて上の .ans の兄弟が固定している。
    const { stdout, stderr } = await withStdio(() =>
      run({
        command: 'mkdir cap.json; printf "DIR-BLOCK2\\n"; sleep 30',
        until: 'DIR-BLOCK2',
      }),
    );
    expect(process.exitCode).toBe(3);
    expect(stderr).toContain('cannot write capture manifest');
    expect(stderr).toContain('claimed during the capture window');
    expect(JSON.parse(stdout.trim())).toEqual({
      captured: false,
      evidence: 'none',
      reason: expect.stringContaining('cannot write capture manifest'),
    });
    expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
    expect(existsSync(join(dir, 'cap.png'))).toBe(false);
    expect(statSync(join(dir, 'cap.json')).isDirectory()).toBe(true);
    expect(leakedSentinels()).toEqual([]);
  });

  // 【補足】<out>.holder-ready にユーザーのディレクトリがあっても実行が壊れないことを検証。
  it('a user DIRECTORY at <out>.holder-ready no longer breaks the run', async () => {
    // Was: the sentinel sat at this path, so a user's directory there made
    // the run refuse (`--out is not writable`) — a capture destroyed by a
    // name collision in the user's own namespace. The sentinel moved under
    // the system temp dir, so the directory is now simply none of our
    // business: it survives untouched and the capture still succeeds.
    //
    // 日本語
    // 以前: sentinel がこのパスにあったので、ユーザーのディレクトリがそこにあると実行は拒否していた（`--out is not writable`）—
    // ユーザー自身の名前空間での名前の衝突によってキャプチャが壊された。sentinel はシステムの一時ディレクトリ配下へ移ったので、
    // そのディレクトリは今や単に自分たちの関知するところではない: 手付かずで生き残り、キャプチャも成功する。
    mkdirSync(join(dir, 'cap.holder-ready'));
    writeFileSync(join(dir, 'cap.holder-ready', 'user-file'), 'content');
    await withStdio(() => run());
    expect(process.exitCode).toBeUndefined();
    expect(statSync(join(dir, 'cap.holder-ready')).isDirectory()).toBe(true);
    expect(
      readFileSync(join(dir, 'cap.holder-ready', 'user-file'), 'utf8'),
    ).toBe('content');
    expect(leakedSentinels()).toEqual([]);
  });

  // 【補足】png パスに既存のディレクトリがあっても、ans-only の実行で削除されないことを検証。
  it('a pre-existing DIRECTORY at the png path survives the ans-only run', async () => {
    // No manifest → shaped=false → the clear phase protects the directory;
    // the freeze torn-png cleanup is a plain rmSync, so the directory's
    // EISDIR is swallowed and the otherwise-successful run never deletes
    // what it did not write (recursive removal destroyed the tree and the
    // run still reported success — measured).
    //
    // 日本語
    // manifest なし → shaped=false → 消去フェーズはディレクトリを保護する。freeze の破損 png の後始末は素の rmSync なので、
    // ディレクトリの EISDIR は握りつぶされ、それ以外は成功する実行が書いていないものを削除することは無い
    // （再帰削除はツリーを破壊し、それでも実行は成功を報告していた — 計測済み）。
    mkdirSync(join(dir, 'cap.png'));
    writeFileSync(join(dir, 'cap.png', 'user-file'), 'content');
    await run();
    expect(process.exitCode).toBeUndefined();
    expect(statSync(join(dir, 'cap.png')).isDirectory()).toBe(true);
    expect(readFileSync(join(dir, 'cap.png', 'user-file'), 'utf8')).toBe(
      'content',
    );
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.evidence).toBe('ans-only');
    expect(existsSync(join(dir, 'cap.ans'))).toBe(true);
  });

  // 【補足】reap の WARNING を stderr に書けなくても、終了コードの契約を保つことを検証。
  it('keeps the exit contract when the reap WARNING cannot be written', async () => {
    // reap() runs from the finally and from onSignal; a throwing stderr
    // write there turned an exit-3 refusal into an exit-1 stack trace (and
    // an uncaughtException out of the signal handler, killing the re-raise).
    // The write is incidental — its reader going away must not decide the
    // command's disposition.
    //
    // 日本語
    // reap() は finally と onSignal から走る。そこで stderr への書き込みが例外を投げると、exit 3 の拒否が exit 1 のスタックトレースになっていた
    // （さらにシグナルハンドラから uncaughtException が出て、シグナルの再送出も殺された）。書き込みは付随的なもの —
    // その読み手がいなくなったことがコマンドの結末を決めてはならない。
    const binDir = join(dir, 'fakebin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(binDir, 'tmux'),
      `#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\n[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }\nfor a in "$@"; do [ "$a" = "kill-server" ] && { echo "wedged" >&2; exit 1; }; done\ns=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1); [ -n "$s" ] && : > "$s"\necho ""\nexit 0\n`,
      { mode: 0o755 },
    );
    // NOT withStdio: it installs its own stderr spy, which would replace a
    // throwing one — the sinks are wired by hand so the WARNING write is
    // the one that fails.
    //
    // 日本語
    // withStdio は使わない: それは自前の stderr スパイを導入するので、例外を投げるスパイを置き換えてしまう — WARNING の書き込みが
    // 失敗するように、出力先を手で配線する。
    const sinks = { stdout: '', stderr: '' };
    const realPath = process.env['PATH'];
    process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
      chunk: string | Uint8Array,
    ) => {
      sinks.stdout += String(chunk);
      return true;
    }) as never);
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((
      chunk: string | Uint8Array,
    ) => {
      const text = String(chunk);
      if (text.includes('WARNING')) {
        throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      }
      sinks.stderr += text;
      return true;
    }) as never);
    try {
      await run({ until: undefined, settleMs: 0 });
    } finally {
      outSpy.mockRestore();
      errSpy.mockRestore();
      if (realPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = realPath;
    }
    const stdout = sinks.stdout;
    // The capture still completed: no stack trace, no exit-1 disposition.
    // キャプチャは完了した: スタックトレースなし、exit 1 の結末なし。
    expect(process.exitCode).toBeUndefined();
    expect(existsSync(join(dir, 'cap.ans'))).toBe(true);
    expect(JSON.parse(stdout.trim().split('\n').at(-1) ?? '')).toMatchObject({
      captured: true,
    });
  });

  // 【補足】kill-server が 2 回失敗したら WARNING を出す（無条件の成功にしない）ことを検証。
  it('WARNS when kill-server fails twice — never an unqualified success', async () => {
    // A fake tmux that succeeds at everything except kill-server models the
    // wedged-server shape: the reap retries once, then must say so — a
    // presumed-alive private server holding a pane for up to three hours
    // is not a silent outcome.
    //
    // 日本語
    // kill-server 以外すべてに成功する偽 tmux で、固まったサーバーの形を模倣する: reap は 1 回再試行し、その後そう言わなければならない —
    // pane を最大 3 時間保持していると推定される専用サーバーは、黙って済ませてよい結果ではない。
    const binDir = join(dir, 'fakebin');
    mkdirSync(binDir, { recursive: true });
    const callLogPath = join(dir, 'tmux-calls');
    writeFileSync(
      join(binDir, 'tmux'),
      `#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\necho "$@" >> "${callLogPath}"\n[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }\nfor a in "$@"; do [ "$a" = "kill-server" ] && { sleep 5; echo "wedged" >&2; exit 1; }; done\ns=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1); [ -n "$s" ] && : > "$s"\necho ""\nexit 0\n`,
      { mode: 0o755 },
    );
    // TMUX_TMPDIR controlled like the sibling socket-dir tests: the reap
    // iterates one candidate base per distinct value, and a host exporting
    // one logged 4 kill calls against this test's 2-call cap — a false red
    // unrelated to the retry count (CI lanes export none, so the
    // fragility shipped invisibly).
    //
    // 日本語
    // 兄弟の socket ディレクトリのテストと同じく TMUX_TMPDIR を制御する: reap は異なる値ごとに候補ベースを 1 つずつ巡回し、
    // それを export しているホストでは、このテストの 2 回という上限に対して 4 回の kill 呼び出しがログに残った — 再試行回数とは無関係の
    // 誤った赤（CI レーンは何も export しないので、この脆さは見えないまま出荷された）。
    const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
    delete process.env['TMUX_TMPDIR'];
    // The control-call belt through its SEAM: the fake kill HANGS (sleep 5)
    // and the shortened belt must cut it — a hardcoded-timeout mutant waits
    // out both 5s hangs and blows the wall bound.
    //
    // 日本語
    // 制御呼び出しのベルトを「差し替え口」経由で: 偽の kill は「ハング」し（sleep 5）、短縮したベルトがそれを打ち切らなければならない —
    // タイムアウトをハードコードした変異体は 5 秒のハングを両方待ち切り、壁時計の上限を超える。
    const realBelt = tmuxControl.timeoutMs;
    tmuxControl.timeoutMs = 500;
    const started = performance.now();
    const realPath = process.env['PATH'];
    process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
    let stdout = '';
    let stderr = '';
    try {
      ({ stdout, stderr } = await withStdio(() =>
        run({ until: undefined, settleMs: 0 }),
      ));
    } finally {
      if (realPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = realPath;
      if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
      else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
      tmuxControl.timeoutMs = realBelt;
    }
    expect(performance.now() - started).toBeLessThan(8_000);
    expect(stderr).toContain('WARNING');
    expect(stderr).toContain('kill-server failed twice');
    // The cap is ONE retry, pinned from ABOVE too: the assertions here hold
    // for any cap up to ~13 under the shortened belt, and the "failed
    // twice" wording blesses whatever the cap happens to be. Against a
    // genuinely wedged server every extra attempt pays the full 15s belt
    // while the capture is already done.
    //
    // 日本語
    // 上限は再試行「1 回」で、上からも固定する: ここのアサーションは短縮ベルト下で約 13 回までのどの上限でも成り立ち、
    // "failed twice" の文言は上限が何であれ許してしまう。本当に固まったサーバーに対しては、キャプチャが既に終わっているのに
    // 余分な試行のたびに 15 秒のベルトを丸ごと払うことになる。
    const killCalls = readFileSync(callLogPath, 'utf8')
      .split('\n')
      .filter((l) => l.includes('kill-server'));
    expect(killCalls).toHaveLength(2);
    // The other half of "never an unqualified success": a wedged reap is a
    // WARNING next to a COMPLETE capture, not a failure — exit code clean,
    // artifacts written, success JSON emitted (a mutant setting exitCode
    // in the reap's !serverDead branch reports exit 3 next to a finished
    // capture, and shipped green before these assertions).
    //
    // 日本語
    // 「無条件の成功は決してない」のもう半分: 固まった reap は「完了した」キャプチャの横の WARNING であって失敗ではない —
    // 終了コードはクリーン、成果物は書かれ、成功 JSON が出る（reap の !serverDead 分岐で exitCode を立てる変異体は、完了したキャプチャの横で
    // exit 3 を報告し、これらのアサーションの前は緑で出荷されていた）。
    expect(process.exitCode).toBeUndefined();
    expect(existsSync(join(dir, 'cap.ans'))).toBe(true);
    expect(existsSync(join(dir, 'cap.json'))).toBe(true);
    expect(JSON.parse(stdout.trim().split('\n').at(-1) ?? '')).toMatchObject({
      captured: true,
    });
    // The sentinel is plumbing — removed on every exit path, including this
    // degraded one whose fixture is the only one that creates it.
    //
    // 日本語
    // sentinel は配管（内部の仕組み）— すべての終了経路で削除される。それを作る唯一のフィクスチャであるこの劣化した経路も含めて。
    expect(leakedSentinels()).toEqual([]);
  });

  // 【補足】holder が初期化されない場合に拒否し、キーを一切送らないことを検証。
  it('refuses when the holder never initializes — and sends NO key into the void', async () => {
    // A fake tmux that succeeds every command but whose new-session writes
    // no sentinel models a pane that died at startup: the 10s holder
    // deadline must refuse (not hang, not fire keys at an unknown screen).
    //
    // 日本語
    // すべてのコマンドに成功するが new-session が sentinel を書かない偽 tmux で、起動時に死んだ pane を模倣する:
    // 10 秒の holder の期限で拒否しなければならない（ハングせず、未知の画面にキーを送らない）。
    const binDir = join(dir, 'fakebin');
    mkdirSync(binDir, { recursive: true });
    const callLog = join(dir, 'tmux-calls');
    writeFileSync(
      join(binDir, 'tmux'),
      `#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\necho "$*" >> "${callLog}"\n[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }\necho ""\nexit 0\n`,
      { mode: 0o755 },
    );
    const realHolder = holderInit.timeoutMs;
    holderInit.timeoutMs = 600;
    const started = performance.now();
    const realPath = process.env['PATH'];
    process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
    let stderr = '';
    try {
      ({ stderr } = await withStdio(() =>
        run({ keys: ['C-c'], until: undefined, settleMs: 0 }),
      ));
    } finally {
      if (realPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = realPath;
      holderInit.timeoutMs = realHolder;
    }
    expect(process.exitCode).toBe(3);
    // The deadline actually elapsed (floor) and is seam-driven (ceiling —
    // the hardcoded-10s mutant blows it).
    //
    // 日本語
    // 期限は実際に経過し（下限）、差し替え口で駆動されている（上限 — 10 秒をハードコードした変異体はこれを超える）。
    const waited = performance.now() - started;
    expect(waited).toBeGreaterThanOrEqual(550);
    expect(waited).toBeLessThan(5_000);
    expect(stderr).toContain('never initialized');
    // No key was fired into the uninitialized pane.
    // 初期化されていない pane にはキーが一つも送られていない。
    expect(readFileSync(callLog, 'utf8')).not.toContain('send-keys');
  }, 20_000);

  // 【補足】kill が "no server running" と答えた場合は目標状態とみなし、WARNING を出さないことを検証。
  it('treats a kill answering "no server running" as the goal state — no WARNING', async () => {
    // A server dying between the last capture and the reap is success, not
    // a wedge: the always-false regex mutant printed a false WARNING that
    // sends an operator hunting a server that does not exist.
    //
    // 日本語
    // 最後のキャプチャと reap の間にサーバーが死ぬのは成功であって固まりではない: 常に false を返す正規表現の変異体は誤った WARNING を出し、
    // 存在しないサーバーをオペレーターに探させてしまう。
    const binDir = join(dir, 'fakebin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(binDir, 'tmux'),
      `#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\n[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }\nfor a in "$@"; do [ "$a" = "kill-server" ] && { echo "no server running on /tmp/x" >&2; exit 1; }; done\ns=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1); [ -n "$s" ] && : > "$s"\necho ""\nexit 0\n`,
      { mode: 0o755 },
    );
    const realPath = process.env['PATH'];
    process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
    let stderr = '';
    try {
      ({ stderr } = await withStdio(() =>
        run({ until: undefined, settleMs: 0 }),
      ));
    } finally {
      if (realPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = realPath;
    }
    expect(process.exitCode).toBeUndefined();
    expect(stderr).not.toContain('WARNING');
    expect(existsSync(join(dir, 'cap.json'))).toBe(true);
  });

  // 【補足】--cwd 省略時に、ランチャーの cwd が pane でも manifest でも使われることを検証。
  it('records the LAUNCHER cwd when --cwd is omitted', async () => {
    // Every other success capture passes an explicit cwd; the default
    // branch feeds both new-session -c and the manifest — a mutant default
    // would make the capture's only record name a directory the command
    // never ran in. And the default is observed AT THE PANE, not just
    // asserted on the field: the command reports its own working
    // directory, so a split-default mutant (manifest from process.cwd(),
    // new-session -c from somewhere else) shows up in the bytes.
    //
    // 日本語
    // 他の成功キャプチャはすべて明示的な cwd を渡す。既定の分岐は new-session -c と manifest の両方に値を与える — 変異した既定値は、
    // キャプチャの唯一の記録に、コマンドが一度も実行されていないディレクトリを書かせてしまう。そして既定値は項目へのアサーションだけでなく
    // 「pane で」観測する: コマンドは自身の作業ディレクトリを報告するので、既定値が分裂した変異体（manifest は process.cwd()、
    // new-session -c は別の場所）はバイト列に現れる。
    await runCaptureTui({
      command: 'pwd; sleep 30',
      cwd: undefined,
      cols: 80,
      rows: 24,
      settleMs: 0,
      until: '/',
      keys: undefined,
      out: join(dir, 'nocwd'),
      timeoutMs: 10_000,
    } as never);
    const manifest = JSON.parse(readFileSync(join(dir, 'nocwd.json'), 'utf8'));
    expect(manifest.cwd).toBe(process.cwd());
    const ans = readFileSync(join(dir, 'nocwd.ans'), 'utf8');
    // De-wrapped, not contiguous: tmux hard-wraps at the 80-column grid
    // edge with NO inserted character, so on a checkout whose packages/cli
    // prefix is 80+ characters (a nested worktree, a scratch checkout) the
    // contiguous form is red against healthy code. `-N` cannot pad the
    // full row the wrap came from, and widening the pane geometry only
    // moves the threshold.
    //
    // 日本語
    // 連続ではなく、折り返しを除去して比較する: tmux は 80 桁のグリッドの端で文字を挿入せずに強制折り返しするので、
    // packages/cli の接頭辞が 80 文字以上のチェックアウト（入れ子のワークツリー、作業用チェックアウト）では、連続した形は正常なコードに対して赤になる。
    // `-N` は折り返し元の行全体を埋められず、pane のジオメトリを広げても閾値が動くだけ。
    expect(ans.replace(/\r?\n/g, '')).toContain(process.cwd());
  });

  // 【補足】--keys で送った C-\（SIGQUIT）でも pane が生き残ることを検証。
  it('survives a C-\\ sent through --keys — QUIT is trapped at layer 0', async () => {
    // The wrapped holder trapped one layer deep: INT survived by shell
    // wait semantics, QUIT killed the untrapped session leader (measured:
    // exit 3, "no server running", zero artifacts). The unwrapped script
    // traps both at the pane's own shell.
    //
    // 日本語
    // ラップした holder は 1 階層下でしか trap していなかった: INT はシェルの wait の意味論で生き残ったが、QUIT は trap していないセッションリーダーを殺した
    // （計測: exit 3、"no server running"、成果物ゼロ）。ラップしないスクリプトは pane 自身のシェルで両方を trap する。
    await runCaptureTui({
      command: 'cat',
      cwd: dir,
      cols: 80,
      rows: 24,
      settleMs: 800,
      until: undefined,
      keys: ['C-\\'],
      out: join(dir, 'cq'),
      timeoutMs: 10_000,
    } as never);
    expect(process.exitCode).toBeUndefined();
    expect(existsSync(join(dir, 'cq.json'))).toBe(true);
  });

  // 【補足】幅 x 高さの順で描画される（フレームの行数 = rows）ことを検証。
  it('renders WIDTH x HEIGHT, not height x width — the frame has rows lines', async () => {
    // validGeometry accepts a transposed pair, so only a behavioral pin
    // catches a cols/rows swap: a 30x10 pane captures as 10 physical lines.
    //
    // 日本語
    // validGeometry は入れ替わった組も受け付けるので、cols/rows の入れ替えを捕まえられるのは振る舞いの固定テストだけ:
    // 30x10 の pane は物理的に 10 行としてキャプチャされる。
    await run({
      command: 'printf "GEOM\\n"; sleep 30',
      until: 'GEOM',
      cols: 30,
      rows: 10,
      out: join(dir, 'geom'),
    });
    const ans = readFileSync(join(dir, 'geom.ans'), 'utf8');
    const lines = ans.replace(/\n$/, '').split('\n').length;
    expect(lines).toBe(10);
  });

  // 【補足】2 回目の kill で reap できた場合は WARNING を出さないことを検証（再試行が実際に効く）。
  it('reaps on the SECOND kill attempt without a WARNING — the retry is real', async () => {
    // Every prior fixture failed both attempts or neither; the fail-once
    // shape is what the retry exists for, and a retry-less mutant WARNs.
    //
    // 日本語
    // 以前のフィクスチャはどれも 2 回とも失敗するか、どちらも失敗しないかだった。1 回だけ失敗する形こそ再試行が存在する理由で、
    // 再試行の無い変異体は WARNING を出す。
    const binDir = join(dir, 'fakebin');
    mkdirSync(binDir, { recursive: true });
    const marker = join(dir, 'kill-attempted');
    writeFileSync(
      join(binDir, 'tmux'),
      `#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\n[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }\nfor a in "$@"; do [ "$a" = "kill-server" ] && { if [ ! -e "${marker}" ]; then : > "${marker}"; echo "transient" >&2; exit 1; fi; exit 0; }; done\ns=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1); [ -n "$s" ] && : > "$s"\necho ""\nexit 0\n`,
      { mode: 0o755 },
    );
    const realPath = process.env['PATH'];
    process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
    let stderr = '';
    try {
      ({ stderr } = await withStdio(() =>
        run({ until: undefined, settleMs: 0 }),
      ));
    } finally {
      if (realPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = realPath;
    }
    expect(process.exitCode).toBeUndefined();
    expect(stderr).not.toContain('WARNING');
    expect(existsSync(marker)).toBe(true);
  });

  // 【補足】TMUX_TMPDIR が使えない場所を指すとき、/tmp 側の socket を unlink することを検証。
  it('unlinks the socket from /tmp when TMUX_TMPDIR points somewhere unusable', async () => {
    // tmux takes the first USABLE base, so the socket really lives under
    // /tmp; the env-base-only unlink mutant left dead sockets littering it.
    //
    // 日本語
    // tmux は最初に「使える」ベースを取るので、socket は本当に /tmp 配下にある。env ベースだけを unlink する変異体は、死んだ socket をそこに散らかしていた。
    const realEnv = process.env['TMUX_TMPDIR'];
    process.env['TMUX_TMPDIR'] = join(dir, 'no-such-base');
    let stderr = '';
    try {
      ({ stderr } = await withStdio(() =>
        run({ until: undefined, settleMs: 0, out: join(dir, 'tt') }),
      ));
    } finally {
      if (realEnv === undefined) delete process.env['TMUX_TMPDIR'];
      else process.env['TMUX_TMPDIR'] = realEnv;
    }
    // The fallback kill reaped this run's ONLY server through /tmp — the
    // very exit-0 the unlink assertion below proves — and warned about it
    // anyway: the second visit's goal-state read of the start base found
    // the stamped socket gone because tmux unlinks what its own
    // kill-server kills. A kill answer must be weighed against the stamp
    // sampled BEFORE it, not the socket state after it.
    //
    // 日本語
    // フォールバックの kill は /tmp を通じてこの実行の「唯一の」サーバーを reap した — 下の unlink のアサーションが証明する exit 0 そのもの —
    // にもかかわらず警告していた: 2 回目の訪問で start ベースを目標状態として読むと、tmux は自身の kill-server が殺したものを unlink するので、
    // stamp した socket が消えていた。kill の答えは、その後の socket 状態ではなく、その前に採取した stamp と照らして評価しなければならない。
    expect(stderr).not.toContain('WARNING');
    expect(process.exitCode).toBeUndefined();
    const probe = spawnSync('bash', [
      '-c',
      `ls "/tmp/tmux-$(id -u)" 2>/dev/null | grep "^qwen-review-capture-${process.pid}-" || true`,
    ]);
    expect(probe.error).toBeUndefined();
    expect((probe.stdout ?? Buffer.from('')).toString().trim()).toBe('');
  });

  // 【補足】--until が一致したら正規表現で settle し、manifest にそう記録することを検証。
  it('settles by regex when --until matches, and says so', async () => {
    await run({ until: 'WORLD', settleMs: 0 });
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.settledBy).toBe('until-match');
  });

  // 【補足】ホストの時計（Date.now）が跳んでも、単調時計で予算を使い切ることを検証。
  it('spends the budget against a stepped HOST CLOCK — deadlines are monotonic, not wall', async () => {
    // A deadline composed from Date.now() dies with the host clock: a
    // forward NTP step BETWEEN composition and comparison fires it
    // early, and the never-matching until settles in mid-budget while
    // the manifest promises the whole window. (A constant offset does
    // not discriminate — composition and comparison shift together —
    // so the wall STEPS 600s forward once the run is ~550ms in.)
    // performance.now() cannot be stepped: this run must still pay the
    // 1500ms it owes either way.
    //
    // 日本語
    // Date.now() から組み立てた期限はホストの時計とともに死ぬ: 組み立てと比較の「間」に NTP が前方にずれると早期に発火し、
    // 決して一致しない until が予算の途中で settle する一方、manifest は窓全体を約束してしまう。（一定のオフセットでは判別できない —
    // 組み立てと比較が一緒にずれる — ので、実行開始から約 550ms 後に壁時計を一度だけ 600 秒「前へ跳ばす」。）
    // performance.now() はずらせない: この実行はどちらにせよ負っている 1500ms を払わなければならない。
    // 【補足】Date.now をスタブで差し替えて時計の跳びを再現し、本番が performance.now() ベースの期限を使っていることを検証する。
    const realNow = Date.now;
    const t0 = realNow();
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => {
      const r = realNow();
      return r - t0 >= 550 ? r + 600_000 : r;
    });
    const started = performance.now();
    try {
      await run({ until: 'NEVER-APPEARS', timeoutMs: 1500 });
    } finally {
      spy.mockRestore();
    }
    expect(process.exitCode).toBeUndefined();
    expect(performance.now() - started).toBeGreaterThan(1500 * 0.8);
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.settledBy).toBe('timeout');
  });

  // 【補足】--until がタイムアウトしてもキャプチャし、劣化した settle を記録することを検証。
  it('captures anyway on --until timeout and records the degraded settle', async () => {
    const started = performance.now();
    await run({ until: 'NEVER-APPEARS', timeoutMs: 1500, settleMs: 0 });
    const elapsed = performance.now() - started;
    expect(process.exitCode).toBeUndefined();
    // The poll SPENT its budget. Everything else here is satisfied by a
    // mutant that bails on the first miss and records `settledBy:
    // 'timeout'` anyway — the marker would then be declared absent after
    // one look, and a UI that renders it 200ms later is reported as never
    // having rendered it. A floor at 80% of the deadline tolerates timer
    // coarseness without tolerating a curtailed poll.
    //
    // 日本語
    // ポーリングは予算を「使い切った」。ここの他のすべては、最初の不一致で諦めてそれでも `settledBy: 'timeout'` を記録する変異体でも満たされる —
    // その場合マーカーは 1 回見ただけで無いと宣言され、200ms 後にそれを描画する UI は一度も描画しなかったと報告される。
    // 期限の 80% の下限は、タイマーの粗さは許容するが、短縮されたポーリングは許容しない。
    expect(elapsed).toBeGreaterThan(1500 * 0.8);
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.settledBy).toBe('timeout');
    // timeoutMs recorded on an UNTIL-ONLY run too: every other timeoutMs
    // assertion in this suite rides a --ready run, so a spread mutated to
    // `args.ready !== undefined` alone shipped green while every until-only
    // capture silently lost the record of its governing budget.
    //
    // 日本語
    // UNTIL のみの実行でも timeoutMs が記録される: このスイートの他の timeoutMs のアサーションはすべて --ready の実行に乗っているので、
    // スプレッドを `args.ready !== undefined` だけに変異させても緑で出荷され、until のみのキャプチャはすべて、それを支配する予算の記録を黙って失っていた。
    expect(manifest.timeoutMs).toBe(1500);
    // The field whose contract is "why the ladder stopped" carries the late
    // frame too, not just the freeze rung.
    //
    // 日本語
    // 「段がなぜ止まったか」を契約とする項目は、freeze の段だけでなく遅いフレームについても記載する。
    expect(manifest.degradedBecause).toContain('--until never matched');
    const ans = readFileSync(join(dir, 'cap.ans'), 'utf8');
    expect(ans).toContain('HELLO-');
  });

  // 【補足】NaN の期間を拒否することを検証。
  it('refuses NaN durations instead of hanging on them', async () => {
    // A NaN deadline never expires — `--settle-ms abc` must refuse.
    // NaN の期限は決して期限切れにならない — `--settle-ms abc` は拒否しなければならない。
    // 【補足】NaN との比較（<, >）は常に false なので、`now >= deadline` が永遠に成立しない。
    await run({ until: undefined, settleMs: Number.NaN });
    expect(process.exitCode).toBe(3);
    process.exitCode = undefined;
    await run({ timeoutMs: Number.NaN });
    expect(process.exitCode).toBe(3);
    expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
  });

  // 【補足】負の値や上限超えの期間を拒否することを検証。
  it('refuses negative and over-bound durations', async () => {
    // The bounds are the guard's other half: without them a typo'd
    // --timeout-ms of a day is accepted and the poll loop runs for a day.
    //
    // 日本語
    // 範囲はガードのもう半分: それが無いとタイプミスで 1 日の --timeout-ms が受け入れられ、ポーリングのループが 1 日走る。
    await run({ until: undefined, settleMs: -1 });
    expect(process.exitCode).toBe(3);
    process.exitCode = undefined;
    // settle-ms's 600_000 ceiling was unpinned: only its negative side was
    // tested, and a raised-max mutant accepted a 1-hour fixed delay.
    //
    // 日本語
    // settle-ms の上限 600_000 は固定されていなかった: 負の側しかテストされておらず、上限を上げた変異体は 1 時間の固定遅延を受け入れた。
    await run({ until: undefined, settleMs: 600_001 });
    expect(process.exitCode).toBe(3);
    process.exitCode = undefined;
    await run({ timeoutMs: 3_600_001 });
    expect(process.exitCode).toBe(3);
    expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
  });

  // 【補足】書き込めない --out を、スタックトレースではなく拒否の契約で返すことを検証。
  it('refuses an unwritable --out on the contract, not a stack trace', async () => {
    writeFileSync(join(dir, 'blocker'), 'x');
    await run({ out: join(dir, 'blocker', 'cap') });
    expect(process.exitCode).toBe(3);
    expect(existsSync(join(dir, 'blocker', 'cap.ans'))).toBe(false);
  });

  // 【補足】--keys のトークンをそのまま 1 トークンずつ send-keys することを検証。
  it('sends --keys tokens verbatim, one per token', async () => {
    await runCaptureTui({
      command: 'cat',
      cwd: dir,
      cols: 80,
      rows: 24,
      settleMs: 800,
      until: 'typed-input',
      keys: ['typed-input', 'Enter'],
      out: join(dir, 'keys'),
      timeoutMs: 10_000,
    } as never);
    const ans = readFileSync(join(dir, 'keys.ans'), 'utf8');
    expect(ans).toContain('typed-input');
    // Per-token dispatch, not one joined call: joined, tmux types the
    // literal string "typed-input Enter" (Enter is only a key NAME as its
    // own token) and this line is what turns red.
    //
    // 日本語
    // 1 回の連結した呼び出しではなく、トークンごとの送信: 連結すると tmux は文字列 "typed-input Enter" をそのまま入力し
    // （Enter が「キー名」になるのは単独のトークンのときだけ）、赤になるのはこの行。
    expect(ans).not.toContain('typed-input Enter');
    // The manifest records the keys: a capture driven by keys shows a
    // different screen than the bare command, and a reproducer must know.
    //
    // 日本語
    // manifest はキーを記録する: キーで駆動したキャプチャは素のコマンドとは別の画面を示すので、再現する人はそれを知る必要がある。
    const manifest = JSON.parse(readFileSync(join(dir, 'keys.json'), 'utf8'));
    expect(manifest.keys).toEqual(['typed-input', 'Enter']);
    expect(manifest.until).toBe('typed-input');
    expect(manifest.cwd).toBe(dir);
  });

  // 【補足】--ready が一致した後でだけ --keys を送ることを検証（早すぎるキーは TUI に食べられる）。
  it('sends --keys only after --ready matches — early keys get eaten', async () => {
    // The fixture DRAINS its input before printing READY, the way a
    // slow-mounting TUI eats keystrokes fired at start (measured on this
    // repo's own onboarding dialog: a Down consumed, the Enter behind it
    // lost). The drain does NOT hide early keys from the pane — the kernel
    // echoes them before the fixture's read -s begins (measured) — so the
    // pin below is the ORDER (gated keys after READY): the one signal that
    // actually discriminates gated from ungated.
    //
    // 日本語
    // フィクスチャは READY を表示する前に入力を「読み捨てる」— 遅れてマウントされる TUI が起動直後に送られたキー入力を食べてしまうのと同じ
    // （このリポジトリ自身のオンボーディングダイアログで計測: Down が消費され、その後ろの Enter が失われた）。読み捨てても早期のキーは pane から隠れない —
    // フィクスチャの read -s が始まる前にカーネルがそれをエコーする（計測済み）— ので、下で固定するのは「順序」（ゲートされたキーは READY の後）:
    // ゲートの有無を実際に判別する唯一のシグナル。
    await runCaptureTui({
      command: `bash -c 'sleep 0.7; IFS= read -rs -t 0.3 -n 10000 junk || true; printf "READY\\n"; cat'`,
      cwd: dir,
      cols: 80,
      rows: 24,
      settleMs: 0,
      ready: 'READY',
      until: 'gated-input',
      keys: ['gated-input', 'Enter'],
      out: join(dir, 'ready'),
      timeoutMs: 10_000,
    } as never);
    expect(process.exitCode).toBeUndefined();
    const manifest = JSON.parse(readFileSync(join(dir, 'ready.json'), 'utf8'));
    expect(manifest.settledBy).toBe('until-match');
    expect(manifest.keysSent).toBe(true);
    expect(manifest.ready).toBe('READY');
    const ans = readFileSync(join(dir, 'ready.ans'), 'utf8');
    expect(ans).toContain('gated-input');
    // Order is the discriminating signal: ungated, the keys still echo
    // into the pane, `until` matches on the echo, and every assertion
    // above stays green against the exact regression this test was written
    // to catch (measured: the no-gate mutant passed in 35ms).
    //
    // 日本語
    // 順序が判別するシグナル: ゲートが無いとキーはやはり pane にエコーされ、`until` はそのエコーに一致し、このテストが捕まえるために書かれた
    // まさにその退行に対して上のアサーションはすべて緑のまま（計測: ゲートの無い変異体は 35ms で通った）。
    expect(ans.indexOf('gated-input')).toBeGreaterThan(ans.indexOf('READY'));
  });

  // 【補足】--ready が一致しなければ --keys を保留し、そう記録することを検証。
  it('withholds --keys when --ready never matches, and says so', async () => {
    // Typing into a screen that never reached the expected state would
    // drive an unknown UI; the keys are withheld and the manifest is honest
    // about both the miss and the withholding.
    //
    // 日本語
    // 期待した状態に達しなかった画面へ入力すると未知の UI を操作することになる。キーは保留され、manifest は不一致と保留の両方について正直に書く。
    await run({
      ready: 'NEVER-READY',
      keys: ['DANGER', 'Enter'],
      until: undefined,
      settleMs: 0,
      timeoutMs: 1500,
    });
    expect(process.exitCode).toBeUndefined();
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.keysSent).toBe(false);
    expect(manifest.degradedBecause).toContain('--ready never matched');
    expect(manifest.degradedBecause).toContain('NOT sent');
    // The manifest tells the truth about HOW the run ended: it waited out
    // --timeout-ms (a timeout settle, not a fixed delay), and the active
    // duration recorded is the one that governed it.
    //
    // 日本語
    // manifest は実行が「どう」終わったかについて真実を言う: --timeout-ms を待ち切った（固定遅延ではなく timeout による settle）こと、
    // そして記録された有効な期間がそれを支配したものであること。
    expect(manifest.settledBy).toBe('timeout');
    expect(manifest.timeoutMs).toBe(1500);
    expect(manifest.settleMs).toBeUndefined();
    const ans = readFileSync(join(dir, 'cap.ans'), 'utf8');
    // The pty would echo even unread keystrokes — absence proves withheld.
    // pty は読まれていないキー入力でもエコーする — 無いことが保留の証明。
    expect(ans).not.toContain('DANGER');
    // And the late frame is a real frame: dropping the readyFailed-branch
    // capture shipped a 0-byte .ans whose degradation claimed "late frame
    // captured" while a second entry said "pane captured empty".
    //
    // 日本語
    // そして遅いフレームは本物のフレーム: readyFailed 分岐のキャプチャを落とすと 0 バイトの .ans が出荷され、その劣化理由は "late frame captured" と
    // 主張する一方、別の項目は "pane captured empty" と言っていた。
    expect(ans).toContain('HELLO-');
  });

  // 【補足】--ready の判定は論理ビュー（エスケープなし）で行い、SGR で分断されたマーカーでもゲートが開くことを検証。
  it('gates --ready on the LOGICAL view — an SGR-split marker still opens it', async () => {
    // Both prior ready tests used plain markers; on the physical (-e) view
    // an escape lands inside the marker and the gate never opens — keys
    // withheld on a healthy UI.
    //
    // 日本語
    // 以前の 2 つの ready テストは素のマーカーを使っていた。物理的な（-e）ビューではエスケープがマーカーの内側に入り、ゲートは決して開かない —
    // 正常な UI でキーが保留される。
    await runCaptureTui({
      command: `bash -c 'sleep 0.5; printf "GA\\033[31mTE\\033[0m\\n"; cat'`,
      cwd: dir,
      cols: 80,
      rows: 24,
      settleMs: 0,
      ready: 'GATE',
      until: 'sgr-gated',
      keys: ['sgr-gated', 'Enter'],
      out: join(dir, 'sgr-ready'),
      timeoutMs: 10_000,
    } as never);
    const manifest = JSON.parse(
      readFileSync(join(dir, 'sgr-ready.json'), 'utf8'),
    );
    expect(manifest.settledBy).toBe('until-match');
    expect(manifest.keysSent).toBe(true);
  });

  // 【補足】空または不正な --ready を、--until と同様に拒否することを検証。
  it('refuses an empty or invalid --ready like it refuses --until', async () => {
    await run({ ready: '   ' });
    expect(process.exitCode).toBe(3);
    process.exitCode = undefined;
    await run({ ready: '[' });
    expect(process.exitCode).toBe(3);
    expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
  });

  // 【補足】固定遅延モード（--until なし）でも --keys が送られることを検証。
  it('sends --keys in fixed-delay mode too — keys are not an --until feature', async () => {
    await runCaptureTui({
      command: 'cat',
      cwd: dir,
      cols: 80,
      rows: 24,
      settleMs: 800,
      until: undefined,
      keys: ['typed-input', 'Enter'],
      out: join(dir, 'keys-fixed'),
      timeoutMs: 10_000,
    } as never);
    expect(readFileSync(join(dir, 'keys-fixed.ans'), 'utf8')).toContain(
      'typed-input',
    );
  });

  // 【補足】すべてのキートークンが送られることを、2 番目のトークンでしか出ないマーカーで検証。
  it('dispatches EVERY key token — a marker only a second token can produce', async () => {
    // All prior keys fixtures settle on the FIRST token's echo, so a
    // first-token-only mutant shipped green. This fixture's marker appears
    // only after Enter completes the read.
    //
    // 日本語
    // 以前のキーのフィクスチャはすべて「最初の」トークンのエコーで settle するので、最初のトークンだけを送る変異体は緑で出荷されていた。
    // このフィクスチャのマーカーは、Enter が read を完了させた後にだけ現れる。
    await runCaptureTui({
      command: `bash -c 'IFS= read -r line; printf "GOT:%s\\n" "$line"; cat'`,
      cwd: dir,
      cols: 80,
      rows: 24,
      settleMs: 0,
      until: 'GOT:hello',
      keys: ['hello', 'Enter'],
      out: join(dir, 'twotok'),
      timeoutMs: 10_000,
    } as never);
    const manifest = JSON.parse(readFileSync(join(dir, 'twotok.json'), 'utf8'));
    expect(manifest.settledBy).toBe('until-match');
  });

  // 【補足】キーが順番どおりに送られることを検証。
  it('dispatches keys IN ORDER — reversal drives a different key sequence', async () => {
    await runCaptureTui({
      command: 'cat',
      cwd: dir,
      cols: 80,
      rows: 24,
      settleMs: 0,
      until: 'LINE2',
      keys: ['LINE1', 'Enter', 'LINE2'],
      out: join(dir, 'order'),
      timeoutMs: 10_000,
    } as never);
    const ans = readFileSync(join(dir, 'order.ans'), 'utf8');
    expect(ans.indexOf('LINE1')).toBeGreaterThan(-1);
    expect(ans.indexOf('LINE2')).toBeGreaterThan(ans.indexOf('LINE1'));
  });

  // 【補足】不正なジオメトリ（cols/rows）を拒否の契約で返すことを検証。
  it('refuses degenerate geometry with the refusal contract', async () => {
    await run({ cols: 3 });
    expect(process.exitCode).toBe(3);
    expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
  });

  // 【補足】空のコマンドを拒否することを検証。
  it('refuses an empty command', async () => {
    await run({ command: '   ' });
    expect(process.exitCode).toBe(3);
  });

  // 【補足】不正な --until の正規表現を、何かを起動する前に拒否することを検証。
  it('refuses an invalid --until regex BEFORE anything starts', async () => {
    const { stderr } = await withStdio(() => run({ until: '[' }));
    expect(process.exitCode).toBe(3);
    expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
    expect(existsSync(join(dir, 'cap.json'))).toBe(false);
    expect(leakedSentinels()).toEqual([]);
    // The reason pins the path: validated up front, this reads "not a valid
    // regex"; thrown after tmux started, it would read "tmux failed
    // mid-capture: Invalid regular expression…" — a caller mistake blamed
    // on tmux, from a server that was started for nothing.
    //
    // 日本語
    // 理由が経路を固定する: 最初に検証すればこれは "not a valid regex" と読める。tmux 起動後に例外が出れば "tmux failed mid-capture: Invalid regular expression…"
    // と読める — 呼び出し側のミスを tmux のせいにし、しかも無駄に起動したサーバーから。
    expect(stderr).toContain('not a valid regex');
    expect(stderr).not.toContain('mid-capture');
  });

  // 【補足】--until なしの固定遅延 settle を正直に記録し、実際に待つことを検証。
  it('records a fixed-delay settle honestly when no --until is given', async () => {
    // The wait itself is pinned by wall clock: sleep(0) captures before the
    // TUI renders, sleep(timeoutMs) waits up to 20x longer than requested —
    // both shipped green when only the manifest field was asserted.
    //
    // 日本語
    // 待機そのものを壁時計で固定する: sleep(0) は TUI が描画する前にキャプチャし、sleep(timeoutMs) は要求の最大 20 倍待つ —
    // manifest の項目だけを確認していたときはどちらも緑で出荷されていた。
    const started = performance.now();
    await run({ until: undefined, settleMs: 600 });
    const elapsed = performance.now() - started;
    // The 50ms of slack absorbs libuv starting the settle timer off a cached
    // loop tick under load; the bound still catches the sleep(0) and
    // sleep(timeoutMs) mutants it exists for.
    //
    // 日本語
    // 50ms の余裕は、負荷下で libuv がキャッシュされたループの tick から settle タイマーを開始する分を吸収する。この上限は、
    // それが存在する理由である sleep(0) と sleep(timeoutMs) の変異体を依然として捕まえる。
    expect(elapsed).toBeGreaterThanOrEqual(550);
    expect(elapsed).toBeLessThan(5_000);
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.settledBy).toBe('fixed-delay');
    expect(manifest.settleMs).toBe(600);
    // The capture happens AFTER the wait: a sleep↔capture swap published a
    // pre-render frame as the settled rung.
    //
    // 日本語
    // キャプチャは待機の「後」に起きる: sleep とキャプチャを入れ替えると、描画前のフレームが settle 済みの段として公開されていた。
    expect(readFileSync(join(dir, 'cap.ans'), 'utf8')).toContain('HELLO-');
  });

  // 【補足】--ready 一致後、--until なしなら固定遅延で settle することを検証。
  it('settles by FIXED DELAY after a matched --ready without --until', async () => {
    // Every ready-matched test also passed --until, leaving this branch —
    // fixed delay AFTER the gate opens, and its dual-duration manifest —
    // unpinned: two mutants shipped green (skipping the settle sleep;
    // dropping settleMs from this shape's manifest).
    //
    // 日本語
    // ready が一致するテストはすべて --until も渡していたので、この分岐 — ゲートが開いた「後」の固定遅延と、その 2 つの期間を持つ manifest —
    // は固定されていなかった: 2 つの変異体が緑で出荷された（settle の sleep を飛ばす、この形の manifest から settleMs を落とす）。
    const started = performance.now();
    await runCaptureTui({
      command: `bash -c 'printf "READY-NO-UNTIL\\n"; sleep 0.3; printf "SETTLED-LATE\\n"; cat'`,
      cwd: dir,
      cols: 80,
      rows: 24,
      settleMs: 600,
      until: undefined,
      ready: 'READY-NO-UNTIL',
      keys: undefined,
      out: join(dir, 'readyfixed'),
      timeoutMs: 10_000,
    } as never);
    const elapsed = performance.now() - started;
    expect(process.exitCode).toBeUndefined();
    // Wall bound on the settle; the content check below is the real
    // discriminator, and this bound catches a sleep(timeoutMs) mutant.
    //
    // 日本語
    // settle の壁時計の上限。本当の判別は下の内容チェックで、この上限は sleep(timeoutMs) の変異体を捕まえる。
    expect(elapsed).toBeGreaterThanOrEqual(550);
    expect(elapsed).toBeLessThan(8_000);
    const manifest = JSON.parse(
      readFileSync(join(dir, 'readyfixed.json'), 'utf8'),
    );
    expect(manifest.settledBy).toBe('fixed-delay');
    expect(manifest.settleMs).toBe(600);
    // BOTH durations are active in this shape: ready spent the timeout
    // budget AND settle governed the wait — omitting either misdescribes
    // the run (the ACTIVE-durations contract).
    //
    // 日本語
    // この形では「両方の」期間が有効: ready は timeout の予算を使い、かつ settle が待機を支配した — どちらかを省くと実行を誤って記述する
    // （「有効な期間（ACTIVE-durations）」の契約）。
    expect(manifest.timeoutMs).toBe(10_000);
    // The settle really waited: the frame carries the line that renders
    // 300ms AFTER the ready marker matched — a skipped sleep captures
    // before it exists.
    //
    // 日本語
    // settle は本当に待った: フレームには ready マーカーの一致から 300ms「後」に描画される行が含まれる — sleep を飛ばすと、それが存在する前にキャプチャする。
    const ans = readFileSync(join(dir, 'readyfixed.ans'), 'utf8');
    expect(ans).toContain('READY-NO-UNTIL');
    expect(ans).toContain('SETTLED-LATE');
  });

  // 【補足】空の pane のキャプチャを正直に記録し、freeze には渡さないことを検証。
  it('records an empty-pane capture honestly and never hands it to freeze', async () => {
    // A pane that rendered nothing (sleep, settle 0) is the blank-capture
    // branch: freeze on empty input fails with a misleading bounds error,
    // so the ladder must stop at ans-only with the blank named as the why.
    //
    // 日本語
    // 何も描画しなかった pane（sleep、settle 0）は空キャプチャの分岐: 空の入力での freeze は誤解を招く範囲エラーで失敗するので、
    // 段は ans-only で止まり、理由として空であることを名指さなければならない。
    await run({ command: 'sleep 30', until: undefined, settleMs: 0 });
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.evidence).toBe('ans-only');
    expect(manifest.pngPath).toBeNull();
    expect(manifest.degradedBecause).toContain('pane captured empty');
    expect(existsSync(join(dir, 'cap.png'))).toBe(false);
  });

  /** Point the freeze render at a fake binary by ABSOLUTE path (a PATH shim
   * is skipped by execvp when non-executable) with the probe seam forced
   * open, so the real spawn runs and the degradation composition is pinned
   * by real exec, not by reading. */
  //
  // 日本語
  // freeze の描画を「絶対」パスで偽バイナリに向け（実行可能でない PATH の shim は execvp に飛ばされる）、プローブの差し替え口を強制的に開いて、
  // 本物の spawn を走らせ、劣化理由の組み立てを読むことではなく本物の exec で固定する。
  // 【補足】withFakeFreeze(script, fn) は一時的に freeze の実体をシェルスクリプトへ差し替えて fn を実行し、終了後に元へ戻すヘルパー。
  async function withFakeFreeze(
    script: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    const binDir = join(dir, 'fakebin');
    mkdirSync(binDir, { recursive: true });
    const bin = join(binDir, 'freeze');
    writeFileSync(bin, script, {
      mode: script.startsWith('#!') ? 0o755 : 0o644,
    });
    const realFreeze = probes.freeze;
    const realBin = freezeRender.bin;
    probes.freeze = () => ({ status: 'ok', out: '' }) as const;
    freezeRender.bin = bin;
    try {
      await fn();
    } finally {
      probes.freeze = realFreeze;
      freezeRender.bin = realBin;
    }
  }

  // 【補足】.ans がディスクに書かれた後でだけ描画することを検証（ハングしてもテキストの証拠は残る）。
  it('renders only AFTER the .ans is on disk — text evidence survives a hang', async () => {
    // The fake refuses to render unless the .ans already exists and is
    // non-empty: a write-after-render mutant fails it.
    //
    // 日本語
    // 偽物は .ans が既に存在して空でない場合にしか描画しない: 描画後に書く変異体はここで失敗する。
    await withFakeFreeze(
      '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\n[ -s "$mid3" ] || { echo "ans missing at render time" >&2; exit 9; }\nprintf x > "$last"\nexit 0\n',
      () => run(),
    );
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.evidence).toBe('png');
  });

  // 【補足】描画された png を stat できなくても、クラッシュせず劣化することを検証。
  it('degrades when the rendered png cannot be statted, never crashes', async () => {
    // Honest about what this covers: the hazard the guard closes is a
    // TOCTOU — the png vanishing BETWEEN the existsSync and the statSync,
    // reachable only with a concurrent deleter or fs fault injection, and
    // this test does not reproduce it (a dangling symlink short-circuits
    // at existsSync, so the pre-guard code degrades here too). What it
    // does pin is the branch the guard creates: a path freeze left that
    // cannot be statted produces a clean ans-only contract rather than an
    // uncaught ENOENT — exit 1, no contract JSON, a stack trace, and both
    // artifacts orphaned with no manifest (fault-injected upstream).
    //
    // 日本語
    // これが何をカバーするかについて正直に: ガードが塞ぐ危険は TOCTOU（検査時と使用時の競合）— existsSync と statSync の「間」に png が消えること —
    // で、並行して削除する者か fs の障害注入でしか到達できず、このテストはそれを再現しない（ぶら下がったシンボリックリンクは existsSync で
    // 短絡するので、ガード導入前のコードもここでは劣化する）。固定しているのはガードが作る分岐: freeze が残した stat できないパスが、
    // 未捕捉の ENOENT — exit 1、契約 JSON なし、スタックトレース、manifest なしで両方の成果物が孤児になる — ではなく、
    // クリーンな ans-only の契約を生むこと（上流で障害注入済み）。
    await withFakeFreeze(
      '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\nln -s /no-such-target-for-stat "$last"\nexit 0\n',
      () => run(),
    );
    expect(process.exitCode).toBeUndefined();
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.evidence).toBe('ans-only');
    expect(manifest.pngPath).toBeNull();
    expect(manifest.degradedBecause).toContain('exited 0 but wrote no image');
    expect(existsSync(join(dir, 'cap.ans'))).toBe(true);
  });

  // 【補足】maxBuffer 超過を描画ベルト（タイムアウト）のせいにしないことを検証。
  it('does not blame the render belt for a maxBuffer overrun', async () => {
    // Both shapes kill with SIGKILL and set r.error, so presence alone
    // could not tell them apart and the overrun was recorded as 'signal
    // SIGKILL after the 30000ms render belt' — a hang that never happened.
    // The fake spews past the cap instead of hanging: same disposition,
    // different cause.
    //
    // 日本語
    // どちらの形も SIGKILL で殺し r.error を立てるので、存在だけでは区別できず、超過は 'signal SIGKILL after the 30000ms render belt' と
    // 記録されていた — 起きていないハング。偽物はハングせず上限を超えて吐き出す: 同じ結末、異なる原因。
    await withFakeFreeze(
      '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\nexec yes "spew" \n',
      () => run(),
    );
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.evidence).toBe('ans-only');
    expect(manifest.degradedBecause).toContain('signal SIGKILL');
    expect(manifest.degradedBecause).not.toContain('render belt');
    expect(manifest.degradedBecause).toContain('bytes this spawn captures');
  }, 60_000);

  // 【補足】freeze のクラッシュを、不在ではなく診断情報付きで記録することを検証。
  it('records a freeze CRASH with its diagnostics, not just its absence', async () => {
    await withFakeFreeze(
      '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\necho "boom: render exploded" >&2\nexit 9\n',
      () => run(),
    );
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.evidence).toBe('ans-only');
    expect(manifest.degradedBecause).toContain('freeze failed (exit 9');
    expect(manifest.degradedBecause).toContain('boom: render exploded');
    // A freeze failure never costs the text evidence: .ans was written first.
    // freeze の失敗がテキストの証拠を失わせることは決してない: .ans が先に書かれている。
    expect(existsSync(join(dir, 'cap.ans'))).toBe(true);
  });

  // 【補足】描画失敗時、破損した png を削除せずその場に残すことを検証。
  it('leaves a TORN png in place when the render fails — deletion cannot attribute it', async () => {
    // A freeze that writes bytes to the png path and THEN fails leaves an
    // occupant an empty pre-window stamp cannot attribute: the identical
    // shape is a foreign file claimed during the probe/render window (the
    // captured command is the named planter), and deleting on presence
    // alone destroyed such a file on a run that reported success
    // (probe-reproduced). The sibling manifest-write cleanup already
    // spares the png whenever the render produced nothing; the
    // failed-render arm keeps its hands off too. The leftover is loud,
    // not lost: the manifest denies the png rung and names it, and the
    // next run's ladder degrades on the occupant.
    //
    // 日本語
    // png のパスにバイト列を書いた「後で」失敗する freeze は、窓の前の空の stamp では帰属を判定できない占有物を残す: まったく同じ形は
    // プローブ/描画の窓の間に他人が置いたファイルであり（名指されている設置者はキャプチャ対象コマンド）、存在だけを根拠に削除すると、
    // 成功を報告した実行でそうしたファイルを破壊していた（プローブ再現済み）。兄弟の manifest 書き込み時の後始末は、描画が何も生まなかったときは
    // 既に png に手を出さない。描画失敗の分岐も同じく手を出さない。残ったものは失われるのではなく声高に示される: manifest は png の段を否認して
    // それを名指し、次回の実行の段は占有物を見て劣化する。
    await withFakeFreeze(
      '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\nprintf torn > "$last"\nexit 9\n',
      () => run(),
    );
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.evidence).toBe('ans-only');
    expect(manifest.pngPath).toBeNull();
    expect(readFileSync(join(dir, 'cap.png'), 'utf8')).toBe('torn');
    expect(manifest.degradedBecause).toContain('left in place');
  });

  // 【補足】ハングする freeze をタイムアウトのベルトで打ち切り、.ans は保つことを検証。
  it('cuts a HANGING freeze with the timeout belt and keeps the .ans', async () => {
    const realBelt = freezeRender.timeoutMs;
    freezeRender.timeoutMs = 1000;
    try {
      await withFakeFreeze(
        '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\nsleep 40\n',
        () => run(),
      );
    } finally {
      freezeRender.timeoutMs = realBelt;
    }
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.evidence).toBe('ans-only');
    expect(manifest.degradedBecause).toContain('signal');
    expect(existsSync(join(dir, 'cap.ans'))).toBe(true);
  });

  // 【補足】証拠がディスクに書かれた後に stdio が失敗しても exit 0 のままであることを検証。
  it('stays exit 0 when STDIO fails after the evidence is on disk', async () => {
    // The success tail's writes were the only contract writes with no stdio
    // protection, and the broken-pipe guard rethrows every non-EPIPE
    // 'error' — so a full disk on a file-backed stdout flipped a COMPLETED
    // capture to exit 1, .ans and manifest both written.
    //
    // The error is queued on the reap WARNING, which is written during the
    // synchronous stretch BEFORE the tail: it therefore dispatches inside
    // the drain that follows, which is exactly where the completion flag
    // has to be armed already. Arming it after the drain — as it was —
    // leaves the guard rethrowing at that moment, so this test measures the
    // arming POINT and not merely the guard's existence.
    //
    // 日本語
    // 成功時の末尾処理の書き込みは、stdio の保護が無い唯一の契約上の書き込みで、パイプ切断のガードは EPIPE 以外の 'error' をすべて再送出する —
    // そのため、ファイルにつながった stdout でディスクが満杯になると、.ans と manifest が両方書かれた「完了した」キャプチャが exit 1 に反転していた。
    //
    // エラーは reap の WARNING にキューイングされ、それは末尾処理の「前」の同期区間で書かれる: したがってエラーは続く drain の中で配送され、
    // それはまさに完了フラグが既に立っていなければならない場所。drain の後でフラグを立てると — 以前そうだったように — ガードはその瞬間に再送出するので、
    // このテストは単にガードがあるかではなく、フラグを立てる「位置」を測っている。
    const captureTuiTs = captureTuiSource();
    const binDir = join(dir, 'fakebin-stdio');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(binDir, 'tmux'),
      `#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\n[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }\nfor a in "$@"; do [ "$a" = "kill-server" ] && { echo "wedged" >&2; exit 1; }; done\ns=$(printf '%s\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1); [ -n "$s" ] && : > "$s"\necho ""\nexit 0\n`,
      { mode: 0o755 },
    );
    const patch = join(dir, 'stdio-enospc.cjs');
    writeFileSync(
      patch,
      [
        'const real = process.stderr.write.bind(process.stderr);',
        'let armed = false;',
        'process.stderr.write = function (chunk, ...rest) {',
        "  if (!armed && String(chunk).includes('WARNING')) {",
        '    armed = true;',
        '    process.nextTick(() =>',
        "      process.stderr.emit('error', Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })),",
        '    );',
        '    return true;',
        '  }',
        '  return real(chunk, ...rest);',
        '};',
      ].join('\n'),
    );
    const driver = join(dir, 'driver-stdio.mts');
    writeFileSync(
      driver,
      [
        `const mod = await import(${JSON.stringify(pathToFileURL(captureTuiTs).href)});`,
        `mod.probes.freeze = () => ({ status: 'absent' });`,
        `await mod.runCaptureTui({ command: 'printf hi', cwd: ${JSON.stringify(dir)}, cols: 80, rows: 24, settleMs: 0, until: undefined, keys: undefined, out: ${JSON.stringify(join(dir, 'stdio'))}, timeoutMs: 5_000 } as never);`,
      ].join('\n'),
    );
    const { spawn } = await import('node:child_process');
    const child = spawn(
      process.execPath,
      ['--require', patch, '--import', 'tsx', driver],
      {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PATH: `${binDir}:${process.env['PATH'] ?? ''}` },
      },
    );
    // Drained, not just piped: nobody read these, so a spewing regression
    // fills the ~64KB pipe buffer and blocks the child forever — the same
    // hang the killer below exists for, reached a different way.
    //
    // 日本語
    // パイプにつなぐだけでなく読み捨てる: 誰も読まないと、大量に出力する退行は約 64KB のパイプバッファを満たし子を永遠にブロックする —
    // 下の killer が存在する理由と同じハングに、別の道筋で至る。
    child.stdout?.on('data', () => {});
    child.stderr?.on('data', () => {});
    const killer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    const code = await new Promise<number | null>((resolve) =>
      child.once('exit', (c) => resolve(c)),
    );
    clearTimeout(killer);
    // A completed capture is a success, whatever happened to stdio after.
    // 完了したキャプチャは、その後 stdio に何が起きても成功。
    expect(code).toBe(0);
    expect(existsSync(join(dir, 'stdio.ans'))).toBe(true);
    expect(existsSync(join(dir, 'stdio.json'))).toBe(true);
  }, 60_000);

  // 【補足】前回の実行の拒否による exitCode を引き継がないことを検証。
  it('does not inherit a previous run REFUSAL exit code', async () => {
    // runCaptureTui is exported and driven repeatedly in-process, so a
    // refusal that left exitCode 3 standing made the NEXT successful
    // capture report failure with its artifacts on disk (probe-observed).
    // The disposition is per run, like the completion flag beside it.
    //
    // 日本語
    // runCaptureTui は export されプロセス内で繰り返し駆動されるので、exitCode 3 を残したままにする拒否は、「次の」成功したキャプチャに
    // 成果物がディスク上にあるのに失敗を報告させていた（プローブで観測）。結末は実行ごとのもので、隣の完了フラグと同じ。
    probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
    await withStdio(() =>
      runCaptureTui({
        command: 'printf hi',
        cwd: undefined,
        cols: 0,
        rows: 24,
        settleMs: 0,
        until: undefined,
        keys: undefined,
        out: join(dir, 'inherit-refusal'),
        timeoutMs: 1000,
      } as never),
    );
    expect(process.exitCode).toBe(3);
    probes.tmux = realTmuxProbe;
    probes.freeze = () => ({ status: 'absent' }) as const;
    await withStdio(() => run({ settleMs: 0 }));
    expect(process.exitCode).toBeUndefined();
  });

  // 【補足】--ready がタイムアウトしたとき、until マーカーを「一度も検索していない」と記録することを検証。
  it('names the until marker as NEVER SEARCHED when --ready times out', async () => {
    // The manifest records `until` and settledBy 'timeout', which reads as
    // "searched and not found" — but the poll never ran. Measured with the
    // marker present in the pane for the whole run: a reader deciding the
    // marker never appears would decide from a search that never happened.
    //
    // 日本語
    // manifest は `until` と settledBy 'timeout' を記録し、それは「探したが見つからなかった」と読める — だがポーリングは一度も走っていない。
    // マーカーが実行中ずっと pane にある状態で計測: マーカーは決して現れないと判断する読み手は、一度も行われていない検索から判断することになる。
    probes.freeze = () => ({ status: 'absent' }) as const;
    await run({
      command: 'printf "PRESENT\n"; sleep 30',
      ready: 'NEVER-MATCHES-THIS',
      until: 'PRESENT',
      settleMs: 0,
      timeoutMs: 1200,
    });
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.degradedBecause).toContain('--ready never matched');
    expect(manifest.degradedBecause).toContain('never searched for');
  });

  // 【補足】必須パスにあるぶら下がったシンボリックリンクを拒否し、ベースの外へ書かないことを検証。
  it('refuses a DANGLING SYMLINK at a mandatory path — writes must not escape', async () => {
    // existsSync and statSync follow links, so a dangling one read as
    // "nothing here": the collision gate never fired and writeFileSync's
    // O_CREAT then created the pane text and the manifest at the links'
    // TARGETS, outside the --out base, while the run reported success and
    // the manifest named <out>.json (probe-verified end to end). Occupancy
    // is an lstat question — the link itself is the occupant.
    //
    // 日本語
    // existsSync と statSync はリンクを辿るので、ぶら下がったリンクは「ここには何も無い」と読まれた: 衝突ゲートは発火せず、writeFileSync の O_CREAT が
    // pane のテキストと manifest をリンクの「先」、--out のベースの外に作り、実行は成功を報告し manifest は <out>.json を名指していた
    // （端から端までプローブ確認済み）。占有は lstat で問うべきもの — リンク自体が占有物。
    const elsewhere = join(dir, 'elsewhere');
    mkdirSync(elsewhere, { recursive: true });
    symlinkSync(join(elsewhere, 'ans-victim.txt'), join(dir, 'cap.ans'));
    const { stderr } = await withStdio(() => run({ settleMs: 0 }));
    expect(process.exitCode).toBe(3);
    expect(stderr).toContain('collides with a file this capture did not');
    // Nothing escaped the base, and the link is still the user's.
    // ベースの外には何も漏れておらず、リンクはまだユーザーのもの。
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(lstatSync(join(dir, 'cap.ans')).isSymbolicLink()).toBe(true);
  });

  // 【補足】必須パスにある他人のファイルを書き換えず拒否することを検証。
  it('REFUSES rather than rewrite a foreign file at a mandatory path', async () => {
    // The collision the clear phase's own comment names: `--out package` in
    // a Node project. package.json parses but carries no evidence rung, so
    // the clear spares it — and a fully SUCCESSFUL run then rewrote it as a
    // capture manifest at exit 0 with nothing recorded. Both files must
    // come back byte-for-byte.
    //
    // 日本語
    // 消去フェーズ自身のコメントが名指す衝突: Node プロジェクトでの `--out package`。package.json はパースできるが証拠の段を持たないので消去は見逃す —
    // そして完全に「成功した」実行が、何も記録せずに exit 0 でそれをキャプチャの manifest として書き換えていた。両方のファイルがバイト単位で元どおりでなければならない。
    const pkg = '{"name":"my-pkg","version":"1.0.0"}';
    const notes = 'hand-written notes';
    writeFileSync(join(dir, 'cap.json'), pkg);
    writeFileSync(join(dir, 'cap.ans'), notes);
    const { stderr } = await withStdio(() => run({ settleMs: 0 }));
    expect(process.exitCode).toBe(3);
    expect(stderr).toContain('collides with a file this capture did not');
    expect(readFileSync(join(dir, 'cap.json'), 'utf8')).toBe(pkg);
    expect(readFileSync(join(dir, 'cap.ans'), 'utf8')).toBe(notes);
  });

  // 【補足】PNG パスにある他人のファイルは書き換えず、劣化して続行することを検証。
  it('degrades rather than rewrite a foreign file at the PNG path', async () => {
    // The png is a rung, not a requirement: an occupied png path stops the
    // ladder at the text rung and says why, instead of failing a capture
    // that can still produce evidence — or replacing the file.
    //
    // 日本語
    // png は段であって必須ではない: 占有された png パスは段をテキストの段で止めて理由を述べる。まだ証拠を作れるキャプチャを失敗させたり、
    // ファイルを置き換えたりはしない。
    const foreign = 'a foreign image';
    writeFileSync(join(dir, 'cap.png'), foreign);
    await withFakeFreeze(
      '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\nprintf x > "$last"\n',
      () => run(),
    );
    expect(process.exitCode).toBeUndefined();
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.evidence).toBe('ans-only');
    expect(manifest.pngPath).toBeNull();
    expect(manifest.degradedBecause).toContain('did not write');
    expect(readFileSync(join(dir, 'cap.png'), 'utf8')).toBe(foreign);
  });

  // Both of these were written against the post-render arms — a freeze
  // exiting 0 without writing (credit), and one exiting 9 (torn-png
  // cleanup) — but with an occupant at <out>.png the ladder stops BEFORE
  // freeze is spawned at all, so neither fixture ever ran. The outcomes
  // they assert are right and worth keeping; what they pin is that the
  // protection happens earlier than they claimed, which is stronger. The
  // marker makes that explicit instead of leaving a fixture that looks
  // load-bearing and is not.
  //
  // 日本語
  // どちらも描画後の分岐 — 書かずに exit 0 する freeze（成果として認める）と、exit 9 する freeze（破損 png の後始末）— に対して書かれたが、
  // <out>.png に占有物があると段は freeze を spawn する「前」に止まるので、どちらのフィクスチャも一度も実行されなかった。
  // アサーションする結果は正しく残す価値がある。固定しているのは、保護が主張より早い段階で起きることで、それはより強い。
  // マーカー（テスト名の補足）は、重要そうに見えて実はそうでないフィクスチャを残す代わりに、それを明示する。
  for (const [label, script] of [
    ['exits 0 without writing', 'exit 0'],
    ['exits 9 after a torn write', 'printf torn > "$last"; exit 9'],
  ] as const) {
    // 【補足】<out>.png が占有されていれば freeze を一切 spawn しないことを検証（ラベルごとのループ）。
    it(`never spawns freeze at all when <out>.png is occupied — ${label}`, async () => {
      writeFileSync(join(dir, 'cap.png'), 'the user file');
      const ran = join(dir, 'freeze-ran');
      await withFakeFreeze(
        `#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\n: > "${ran}"\n${script}\n`,
        () => run(),
      );
      expect(existsSync(ran)).toBe(false);
      const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
      expect(manifest.evidence).toBe('ans-only');
      expect(manifest.pngPath).toBeNull();
      expect(manifest.degradedBecause).toContain('did not write');
      // Neither credited nor deleted: the two harms those arms guard
      // against, prevented one step sooner.
      //
      // 日本語
      // 認めもせず削除もしない: それらの分岐が防ぐ 2 つの害を、1 段階早く防いでいる。
      expect(readFileSync(join(dir, 'cap.png'), 'utf8')).toBe('the user file');
    });
  }

  // 【補足】終了コードだけで png の段を記録しない（ファイルが存在しなければならない）ことを検証。
  it('never manifests a png rung on exit code alone — the file must exist', async () => {
    // A freeze that exits 0 without writing anything would otherwise ship
    // "evidence": "png" pointing at nothing.
    //
    // 日本語
    // 何も書かずに exit 0 する freeze は、そうでなければ何も指さない "evidence": "png" を出荷してしまう。
    await withFakeFreeze(
      '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\nexit 0\n',
      () => run(),
    );
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.evidence).toBe('ans-only');
    expect(manifest.pngPath).toBeNull();
    expect(manifest.degradedBecause).toContain('wrote no image');
  });

  // 【補足】0 バイトの画像でも png の段を記録しない（サイズを確認する）ことを検証。
  it('never manifests a png rung on a 0-BYTE image either — size is checked', async () => {
    // A freeze that exits 0 but leaves an empty/truncated png (ENOSPC
    // mid-write — the shape the .ans write guard's comment names) would
    // otherwise sail past an existence-only guard and publish zero pixels
    // as "evidence": "png" (probe-verified end-to-end).
    //
    // 日本語
    // exit 0 だが空/切り詰められた png を残す freeze（書き込み途中の ENOSPC — .ans 書き込みガードのコメントが名指す形）は、
    // そうでなければ存在だけのガードを素通りし、ゼロピクセルを "evidence": "png" として公開してしまう（端から端までプローブ確認済み）。
    await withFakeFreeze(
      '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\n: > "$last"\nexit 0\n',
      () => run(),
    );
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.evidence).toBe('ans-only');
    expect(manifest.pngPath).toBeNull();
    // The empty shell stays for the same reason a torn png does: with an
    // empty pre-window stamp, presence alone cannot attribute it.
    //
    // 日本語
    // 空の抜け殻は破損 png と同じ理由で残る: 窓の前の stamp が空なので、存在だけでは帰属を判定できない。
    expect(existsSync(join(dir, 'cap.png'))).toBe(true);
    expect(manifest.degradedBecause).toContain('left in place');
  });

  // 【補足】spawn できなかった freeze を "exit null" ではなく理由付きで記録することを検証。
  it('names a freeze that could not SPAWN, not "exit null"', async () => {
    // A non-executable freeze produces neither status nor signal; the
    // reason lives in r.error and the manifest must carry it.
    //
    // 日本語
    // 実行可能でない freeze は status も signal も生まない。理由は r.error にあり、manifest はそれを載せなければならない。
    await withFakeFreeze('not executable', () => run());
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.evidence).toBe('ans-only');
    expect(manifest.degradedBecause).toContain('spawn failed');
    expect(manifest.degradedBecause).not.toContain('exit null');
  });

  // 【補足】freeze のプローブが --help を使うことを検証（freeze 0.1.6 以下に --version は無い）。
  it('probes freeze with --help — the flag freeze <=0.1.6 actually has', async () => {
    // Both real-freeze tests override the seam, so the FLAG the real probe
    // sends was unpinned: a --version mutant stays green wherever freeze
    // >=0.2.2 or no freeze at all is installed, and only fails on a 2024
    // freeze — where it misdiagnoses it as absent. This fake accepts ONLY
    // --help, so the mutant fails everywhere.
    //
    // 日本語
    // 本物の freeze を使うテストはどちらも差し替え口を上書きするので、本物のプローブが送る「フラグ」は固定されていなかった: --version の変異体は
    // freeze 0.2.2 以上か freeze が無い環境ではどこでも緑のままで、2024 年版の freeze でしか失敗しない — しかもそこでは「無い」と誤診する。
    // この偽物は --help「だけ」を受け付けるので、変異体はどこでも失敗する。
    const binDir = join(dir, 'probebin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(binDir, 'freeze'),
      '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\n[ "$1" = "--help" ] && exit 0\nexit 1\n',
      { mode: 0o755 },
    );
    const realPath = process.env['PATH'];
    process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
    try {
      expect(probes.freeze().status).toBe('ok');
    } finally {
      if (realPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = realPath;
    }
  });

  // 【補足】freeze が固まっているとき ans-only に劣化し、「無い」ではなく「固まった」と言うことを検証。
  it('degrades to ans-only when freeze is WEDGED — and says wedged, not absent', async () => {
    // The hung branch's message had no pin: a collapse to "not installed"
    // sends an operator to reinstall a binary that exists but hangs.
    //
    // 日本語
    // ハング分岐のメッセージは固定されていなかった: "not installed" に潰れると、存在するがハングするバイナリをオペレーターに再インストールさせてしまう。
    const realFreeze = probes.freeze;
    probes.freeze = () => ({ status: 'hung' }) as const;
    try {
      await run();
    } finally {
      probes.freeze = realFreeze;
    }
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.evidence).toBe('ans-only');
    expect(manifest.degradedBecause).toContain('wedged');
    expect(manifest.degradedBecause).not.toContain('not installed');
  });

  // 【補足】freeze が使えないとき ans-only に劣化し、理由を記録することを検証。
  it('degrades to ans-only when freeze is unavailable, and says why', async () => {
    // Through the probe seam, so the freeze-less rung is pinned even on
    // hosts that have freeze installed.
    //
    // 日本語
    // プローブの差し替え口を通すので、freeze 無しの段は freeze がインストールされたホストでも固定される。
    const realFreeze = probes.freeze;
    probes.freeze = () => ({ status: 'absent' }) as const;
    try {
      await run();
    } finally {
      probes.freeze = realFreeze;
    }
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.evidence).toBe('ans-only');
    expect(manifest.pngPath).toBeNull();
    expect(manifest.degradedBecause).toContain('freeze is not installed');
    expect(existsSync(join(dir, 'cap.png'))).toBe(false);
  });

  // 【補足】末尾にセミコロンやコメントがあるコマンドでも holder が壊れないことを検証。
  it('survives a command with a trailing semicolon or comment — the holder is tail-proof', async () => {
    // Appended with `;`, the hold would become `;;` (syntax error, pane
    // dies instantly) after a trailing semicolon, and a trailing `#`
    // comment would swallow it entirely — both re-creating the one-shot
    // failure on commands that are themselves valid shell.
    //
    // 日本語
    // `;` で連結すると、末尾にセミコロンがあるコマンドの後では保持処理が `;;`（構文エラー、pane は即死）になり、末尾の `#` コメントは
    // それを丸ごと飲み込む — どちらも、それ自体は正しいシェルであるコマンドで「一度きり実行」の失敗を再現してしまう。
    await run({ command: 'printf "TAIL-SEMI\\n";', until: 'TAIL-SEMI' });
    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(join(dir, 'cap.ans'), 'utf8')).toContain('TAIL-SEMI');
    await run({
      command: 'printf "TAIL-HASH\\n" # keep-alive note',
      until: 'TAIL-HASH',
      out: join(dir, 'hash'),
    });
    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(join(dir, 'hash.ans'), 'utf8')).toContain('TAIL-HASH');
  });

  // 【補足】自ら exit 0 するコマンドでも、内側のシェルが吸収してキャプチャできることを検証。
  it('captures a command that ENDS ITSELF with exit 0 — the inner shell absorbs it', async () => {
    // Single-shell holder measured: `printf ...; exit 0` took pane, session
    // and server down before capture — "no server running" on a valid
    // command. The nested holder absorbs the exit.
    //
    // 日本語
    // 単一シェルの holder で計測: `printf ...; exit 0` はキャプチャ前に pane・セッション・サーバーを道連れにした — 正しいコマンドで "no server running"。
    // 入れ子の holder が exit を吸収する。
    await run({ command: 'printf "EXITY\\n"; exit 0', until: 'EXITY' });
    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(join(dir, 'cap.ans'), 'utf8')).toContain('EXITY');
  });

  // 【補足】--keys で送った C-c で holder が死なない（SIGINT を trap する）ことを検証。
  it('survives a C-c sent through --keys — the holder traps SIGINT', async () => {
    // Non-interactive shells stay in the pane's foreground process group,
    // so a C-c delivered by this feature's own --keys path reaches the
    // holder shell too; untrapped, it dies and takes pane → session →
    // server down before the capture (measured: exit 3, zero artifacts,
    // misattributed "no server running"). The holder's `trap : INT` is
    // what this pins — and a trapped (not ignored) signal resets to
    // default in the children, so ^C still lands in the pane.
    //
    // 日本語
    // 非対話シェルは pane のフォアグラウンド・プロセスグループに留まるので、この機能自身の --keys 経路で送られた C-c は holder のシェルにも届く。
    // trap していないと holder は死に、キャプチャ前に pane → セッション → サーバーを道連れにする（計測: exit 3、成果物ゼロ、
    // "no server running" という誤った帰属）。これが固定するのは holder の `trap : INT` — そして trap された（無視ではない）シグナルは
    // 子プロセスでは既定に戻るので、^C はやはり pane に届く。
    await runCaptureTui({
      command: 'cat',
      cwd: dir,
      cols: 80,
      rows: 24,
      settleMs: 800,
      until: undefined,
      keys: ['C-c'],
      out: join(dir, 'cc'),
      timeoutMs: 10_000,
    } as never);
    expect(process.exitCode).toBeUndefined();
    expect(existsSync(join(dir, 'cc.ans'))).toBe(true);
    const manifest = JSON.parse(readFileSync(join(dir, 'cc.json'), 'utf8'));
    expect(manifest.keysSent).toBe(true);
    // The ^C landed in the pane: delivered, not swallowed.
    // ^C は pane に届いた: 飲み込まれずに配送された。
    expect(readFileSync(join(dir, 'cc.ans'), 'utf8')).toContain('^C');
  });

  // 【補足】一度きりのコマンド終了後に送った C-c でも pane が残る（保持がループ）ことを検証。
  it('survives a C-c AFTER a one-shot command exits — the hold is a loop', async () => {
    // The trap protects only while the command is in the foreground: once
    // a render-and-exit command is done, a --keys C-c landing in the hold
    // killed a single sleep and ended the script — pane, session, server
    // gone (measured 5/5 with the single-sleep hold). The loop re-enters
    // sleep and the pane survives; a single-sleep mutant dies here.
    //
    // 日本語
    // trap が守るのはコマンドがフォアグラウンドにある間だけ: 描画して終了するコマンドが終わった後、保持処理に届いた --keys の C-c は
    // 単一の sleep を殺してスクリプトを終わらせていた — pane・セッション・サーバーが消える（単一 sleep の保持で 5/5 計測）。
    // ループなら sleep に再び入り pane は生き残る。単一 sleep の変異体はここで死ぬ。
    await run({
      command: 'printf "CCLOOP\\n"; exit 0',
      until: undefined,
      settleMs: 800,
      keys: ['C-c'],
      out: join(dir, 'ccloop'),
    });
    expect(process.exitCode).toBeUndefined();
    expect(existsSync(join(dir, 'ccloop.ans'))).toBe(true);
    const manifest = JSON.parse(readFileSync(join(dir, 'ccloop.json'), 'utf8'));
    expect(manifest.keysSent).toBe(true);
  });

  // 【補足】空の pane に一致してしまう --until/--ready のパターンを拒否することを検証。
  it('refuses --until/--ready patterns that would MATCH a blank pane', async () => {
    // The blank pane's logical capture is rows of newlines, not the empty
    // string — `.?`, `x*`, `\s` and `\n` all pass an empty-string-only
    // oracle yet settle (or fire keys) before the UI rendered anything.
    //
    // 日本語
    // 空の pane の論理キャプチャは空文字列ではなく改行の並び — `.?`、`x*`、`\s`、`\n` は空文字列だけを見る判定を通過するが、
    // UI が何も描画する前に settle する（あるいはキーを送る）。
    for (const until of ['.?', '(MARKER)?', 'x*', '\\s', '\\n']) {
      process.exitCode = undefined;
      const { stderr } = await withStdio(() => run({ until }));
      expect(process.exitCode).toBe(3);
      expect(stderr).toContain('matches a blank pane');
    }
    process.exitCode = undefined;
    const { stderr } = await withStdio(() =>
      run({ until: 'REAL', ready: '\\s', keys: ['x'] }),
    );
    expect(process.exitCode).toBe(3);
    expect(stderr).toContain('--ready');
    expect(stderr).toContain('matches a blank pane');
  });

  // 【補足】成功時の JSON（captured, evidence, manifest のパス）が stdout に出ることを検証。
  it('reports the success JSON on stdout — captured, evidence, manifest path', async () => {
    // The consumer is an agent: the success line is machine-read, and only
    // the refusal side was pinned before.
    //
    // 日本語
    // 利用者はエージェント: 成功行は機械が読む。以前は拒否側しか固定されていなかった。
    const { stdout } = await withStdio(() => run());
    const line = stdout.trim().split('\n').at(-1) ?? '';
    // hasFreeze only proves --help answers; a broken render degrades to
    // ans-only by contract, so the evidence field is shape-checked.
    //
    // 日本語
    // hasFreeze が証明するのは --help が応答することだけ。壊れた描画は契約どおり ans-only に劣化するので、evidence 項目は形でチェックする。
    expect(JSON.parse(line)).toEqual({
      captured: true,
      evidence: hasFreeze
        ? expect.stringMatching(/^(png|ans-only)$/)
        : 'ans-only',
      manifest: join(dir, 'cap.json'),
    });
  });

  // 【補足】ready のゲートと until のポーリングが 1 つの期限を共有することを検証。
  it('shares ONE deadline between the ready gate and the until poll', async () => {
    // Two separate clocks would let a ready+until capture run to
    // 2× --timeout-ms: ready matches late (~1.5s), until never matches, and
    // the whole run must still end near the single 2s deadline, not 3.5s.
    // The freeze render is NOT what this test measures: leaving it in the
    // timed window spends up to a second of the bound on the render, and
    // hosts with freeze would test a different window than hosts without.
    //
    // 日本語
    // 時計が 2 つあると ready+until のキャプチャは --timeout-ms の 2 倍まで走りうる: ready は遅れて（約 1.5 秒）一致し、until は決して一致せず、
    // それでも実行全体は 3.5 秒ではなく単一の 2 秒の期限付近で終わらなければならない。
    // freeze の描画はこのテストが測るものでは「ない」: 計時の窓に残すと上限のうち最大 1 秒を描画に使い、freeze のあるホストと無いホストで
    // 別の窓をテストすることになる。
    const realFreeze = probes.freeze;
    probes.freeze = () => ({ status: 'absent' }) as const;
    const started = performance.now();
    try {
      await run({
        command: 'sleep 1.5; printf "GATE-OPEN\\n"; sleep 30',
        ready: 'GATE-OPEN',
        until: 'NEVER-MATCHES',
        timeoutMs: 2500,
      });
    } finally {
      probes.freeze = realFreeze;
    }
    expect(process.exitCode).toBeUndefined();
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.settledBy).toBe('timeout');
    // What this pins is the SINGLE deadline, not that the gate ran: with
    // --ready matching and no keys, no observable here separates a gate
    // that polled from one that skipped (a keys-gated skip mutant passes —
    // the sibling test below pins the gate's own residue through the
    // overrun accounting instead). The degradation names the until miss and
    // timeoutMs was the active knob.
    //
    // 日本語
    // これが固定するのは「単一の」期限であって、ゲートが走ったことではない: --ready が一致しキーが無いとき、ここではポーリングしたゲートと
    // 飛ばしたゲートを分ける観測手段が無い（キーでゲートする skip 変異体は通る — 下の兄弟テストが代わりに超過の計上を通じてゲート自身の痕跡を固定する）。
    // 劣化理由は until の不一致を名指し、timeoutMs が有効なつまみだった。
    expect(manifest.degradedBecause).toContain('--until never matched');
    expect(manifest.timeoutMs).toBe(2500);
    // Pristine ends near the single 2.5s deadline; the two-clock mutant
    // needs ready(~1.6s) + until(2.5s) ≈ 4.1s and lands past the bound.
    //
    // 日本語
    // 正常なら単一の 2.5 秒の期限付近で終わる。2 つの時計を持つ変異体は ready（約 1.6 秒）+ until（2.5 秒）≈ 4.1 秒を要し、上限を超える。
    expect(performance.now() - started).toBeLessThan(3600);
  });

  // 【補足】READY ループでも予算超過を計上することを検証。
  it('accounts budget overruns in the READY loop too', async () => {
    // Deleting matchOverruns++ from the ready loop shipped green — only the
    // until loop's accounting was pinned.
    //
    // 日本語
    // ready ループから matchOverruns++ を削除しても緑で出荷されていた — until ループの計上しか固定されていなかった。
    await run({
      // Node-built repetition — the `$(seq …)` fixture was GNU-only; see
      // the wrap-boundary sibling for the probe.
      //
      // 日本語
      // Node で組み立てた繰り返し — `$(seq …)` のフィクスチャは GNU 専用だった。プローブについては折り返し境界の兄弟を参照。
      command: `printf '%s\\n' "${'a'.repeat(79)}"; sleep 30`,
      ready: '(a+)+b',
      until: undefined,
      settleMs: 0,
      timeoutMs: 1500,
    });
    expect(process.exitCode).toBeUndefined();
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.degradedBecause).toContain('budget');
  });

  // 【補足】キーも --until も無くても --ready をポーリングし、どう settle したかを記録することを検証。
  it('polls --ready even with no keys and no --until — and says how it settled', async () => {
    // Production deliberately spends the timeout budget on a ready-only
    // run; a mutant gating the poll on keys-present settles instantly on a
    // pre-render frame with settledBy 'fixed-delay' and no degradation —
    // the false-settle shape --ready exists to prevent.
    //
    // 日本語
    // 本番は ready のみの実行で意図的に timeout の予算を使う。キーの有無でポーリングをゲートする変異体は、描画前のフレームで即座に
    // settledBy 'fixed-delay' かつ劣化なしで settle する — --ready が防ぐために存在する、誤った settle の形。
    await run({
      ready: 'NEVER-READY',
      until: undefined,
      keys: undefined,
      settleMs: 0,
      timeoutMs: 1500,
    });
    expect(process.exitCode).toBeUndefined();
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.settledBy).toBe('timeout');
    expect(manifest.degradedBecause).toContain('--ready never matched');
    expect(manifest.timeoutMs).toBe(1500);
    expect(manifest.settleMs).toBeUndefined();
  });

  // 【補足】空の --until を拒否することを検証（空のフレームで settle しない）。
  it('refuses an empty --until instead of settling on a blank frame', async () => {
    // new RegExp('') matches ANY pane text: the first poll would settle
    // "until-match" before anything rendered — a false settle claim.
    //
    // 日本語
    // new RegExp('') はどんな pane のテキストにも一致する: 最初のポーリングで何かが描画される前に "until-match" で settle してしまう — 誤った settle の主張。
    await run({ until: '   ' });
    expect(process.exitCode).toBe(3);
    expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
  });

  // 【補足】空の --out を拒否することを検証（<cwd>.ans を書かない）。
  it('refuses an empty --out instead of writing <cwd>.ans', async () => {
    await run({ out: '' });
    expect(process.exitCode).toBe(3);
  });

  // 【補足】既存ディレクトリを指す --out を拒否することを検証（成果物はその「隣」に置かれてしまうため）。
  it('refuses a --out naming an existing directory — artifacts land NEXT TO it', async () => {
    // resolve('.') and resolve('./') are the cwd itself — the same shape
    // the empty guard refuses — and any existing directory sails through
    // an empty-string-only guard; artifacts would land as <dir>.ans next
    // to it, silently clobbering whatever holds those names (measured:
    // out '.' overwrote a pre-seeded <cwd>.ans with the pane text).
    //
    // 日本語
    // resolve('.') と resolve('./') は cwd そのもの — 空のガードが拒否するのと同じ形 — で、既存のディレクトリはどれも空文字列だけを見るガードを素通りする。
    // 成果物はその横に <dir>.ans として置かれ、その名前を持つものを黙って上書きしてしまう（計測: out '.' が事前に置いた <cwd>.ans を pane のテキストで上書きした）。
    const adir = join(dir, 'adir');
    mkdirSync(adir);
    const { stderr } = await withStdio(() => run({ out: adir }));
    expect(process.exitCode).toBe(3);
    expect(stderr).toContain('must not name an existing directory');
    process.exitCode = undefined;
    await run({ out: '.' });
    expect(process.exitCode).toBe(3);
  });

  // 【補足】書き込めない既存の --out ディレクトリを、キャプチャ実行前に拒否することを検証。
  it.skipIf(!arePermissionBitsEnforced())(
    'refuses an unwritable existing --out dir BEFORE the capture runs',
    async () => {
      // mkdirSync({recursive}) does no permission check on an existing dir:
      // without the write probe the capture would run to completion and
      // lose the pane text at the very last write.
      //
      // 日本語
      // mkdirSync({recursive}) は既存のディレクトリに対してパーミッションを確認しない: 書き込みプローブが無いとキャプチャは最後まで走り、
      // 最後の書き込みで pane のテキストを失う。
      const ro = join(dir, 'ro');
      mkdirSync(ro, { mode: 0o555 });
      const { stderr } = await withStdio(() => run({ out: join(ro, 'cap') }));
      expect(process.exitCode).toBe(3);
      expect(existsSync(join(ro, 'cap.ans'))).toBe(false);
      // The reason pins WHERE the refusal landed: without the up-front
      // probe, the capture runs to completion (a 1h --timeout-ms burns the
      // whole window first) and refuses at the final write instead.
      //
      // 日本語
      // 理由が拒否の着地「場所」を固定する: 最初のプローブが無いとキャプチャは最後まで走り（1 時間の --timeout-ms ならまず窓全体を使い切る）、
      // 代わりに最後の書き込みで拒否する。
      expect(stderr).toContain('not writable');
      expect(stderr).not.toContain('cannot write capture output');
    },
  );

  // 【補足】入れない（+x の無い）--cwd を拒否することを検証。
  it.skipIf(!arePermissionBitsEnforced())(
    'refuses a --cwd the process cannot ENTER, not just a missing one',
    async () => {
      // statSync alone passes a mode-644 directory; entering it needs +x —
      // tmux would exit 0 and silently run the pane in the launcher's cwd
      // while the manifest records the requested one.
      //
      // 日本語
      // statSync だけではモード 644 のディレクトリを通してしまう。中に入るには +x が必要 — tmux は exit 0 で、黙って pane をランチャーの cwd で走らせ、
      // manifest は要求されたものを記録する。
      const blocked = join(dir, 'blocked');
      mkdirSync(blocked, { mode: 0o644 });
      await run({ cwd: blocked });
      expect(process.exitCode).toBe(3);
      expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
    },
  );

  // 【補足】ディレクトリでない --cwd を拒否することを検証。
  it('refuses a --cwd that is not a directory', async () => {
    // tmux new-session -c with a nonexistent dir exits 0 and silently runs
    // the pane somewhere else — evidence from the wrong directory.
    //
    // 日本語
    // 存在しないディレクトリで tmux new-session -c を実行すると exit 0 で、黙って pane を別の場所で走らせる — 間違ったディレクトリからの証拠。
    await run({ cwd: join(dir, 'no-such-dir') });
    expect(process.exitCode).toBe(3);
    expect(existsSync(join(dir, 'cap.ans'))).toBe(false);
  });

  // 【補足】文書化された期間の最大値ちょうどを受け付けることを検証（境界値）。
  it('accepts the exact documented duration maxima', async () => {
    // The refusal message promises inclusive [0, max]: a `>=` off-by-one
    // would refuse a legal exactly-one-hour timeout with a
    // self-contradictory message. `until` settles these in ~1s.
    //
    // 日本語
    // 拒否メッセージは [0, max] の閉区間を約束する: `>=` の off-by-one は、ちょうど 1 時間という正当なタイムアウトを自己矛盾したメッセージで拒否してしまう。
    // `until` によりこれらは約 1 秒で settle する。
    await run({ timeoutMs: 3_600_000 });
    expect(process.exitCode).toBeUndefined();
    await run({ settleMs: 600_000, out: join(dir, 'max2') });
    expect(process.exitCode).toBeUndefined();
  });

  // Skipped where production deliberately omits -N: on tmux 3.1-3.2.x its
  // -N FABRICATES trailing spaces (it pads to the grid allocation) with no
  // -T to undo it, so the ladder trims there by design and this assertion
  // would red on every run — Ubuntu 22.04 ships 3.2a, and the local tmux is
  // what decides.
  //
  // 日本語
  // 本番が意図的に -N を省く場所では skip する: tmux 3.1-3.2.x の -N は末尾の空白を「でっち上げ」（グリッドの割り当てまで埋める）、それを戻す -T も無いので、
  // 段は設計上そこで切り詰め、このアサーションは毎回赤になる — Ubuntu 22.04 は 3.2a を同梱しており、決めるのはローカルの tmux。
  // 【補足】物理フレームで末尾の空白が保たれる（-N）ことを検証。
  it.skipIf(tmuxPadsWithCaptureN(tmuxVersionProbe.stdout ?? '') === true)(
    'preserves trailing spaces in the physical frame (-N)',
    async () => {
      // "A clipped right edge is trailing-space significant": without -N,
      // capture-pane trims the trailing run and a padding/clipping claim
      // reads trimmed output as evidence.
      //
      // 日本語
      // 「右端の切れは末尾の空白に意味がある」: -N が無いと capture-pane は末尾の連なりを切り詰め、パディング/切れの主張は切り詰められた出力を証拠として読んでしまう。
      await run({
        command: 'printf "AB   \\n"; sleep 30',
        until: 'AB',
      });
      const ans = readFileSync(join(dir, 'cap.ans'), 'utf8');
      // At least the three printed spaces survive (tmux may pad further);
      // without -N the whole trailing run is trimmed to "AB\n".
      //
      // 日本語
      // 少なくとも表示した 3 つの空白は残る（tmux はさらに埋めるかもしれない）。-N が無いと末尾の連なり全体が切り詰められ "AB\n" になる。
      expect(ans).toMatch(/AB {3,}(\r?\n|$)/);
    },
  );

  // 【補足】yargs のハンドラが、ハイフン区切りのキーを正しい項目に対応付けることを検証。
  it('maps the yargs surface — hyphenated keys reach the right fields', async () => {
    // Every other test hand-builds the args object; this drives the real
    // handler mapping. A wrong key (e.g. argv['settleMs']) leaves the field
    // undefined, the duration guard refuses, and this test turns red — the
    // option-contract bug class test-plan.test.ts documents.
    //
    // 日本語
    // 他のテストはすべて引数オブジェクトを手で組み立てる。これは本物のハンドラの対応付けを駆動する。間違ったキー（例: argv['settleMs']）だと項目が
    // undefined のままになり、期間のガードが拒否し、このテストが赤になる — test-plan.test.ts が文書化している「オプション契約」バグの類型。
    // 【補足】captureTuiCommand は yargs の CommandModule。handler に yargs がパースした後の argv 相当（ハイフン区切りキー）を直接渡して検証している。
    await (captureTuiCommand.handler as (argv: unknown) => Promise<void>)({
      command: `bash -c 'sleep 0.3; printf "MAPPED\\n"; cat'`,
      cwd: dir,
      // NON-default geometry, deliberately: both handler call sites used to
      // pass 80x24 — byte-equal to the yargs defaults — so a handler
      // hardcoding DEFAULT_COLS/DEFAULT_ROWS shipped green while
      // `--cols 120` silently captured at 80 and the manifest recorded 80.
      //
      // 日本語
      // 意図的に「既定値でない」ジオメトリ: ハンドラの呼び出し箇所は 2 つとも以前 80x24 — yargs の既定値とバイト単位で同じ — を渡していたので、
      // DEFAULT_COLS/DEFAULT_ROWS をハードコードするハンドラは緑で出荷され、`--cols 120` は黙って 80 でキャプチャし manifest も 80 を記録していた。
      cols: 120,
      rows: 30,
      'settle-ms': 0,
      ready: 'MAPPED',
      until: 'typed-by-map',
      keys: ['typed-by-map', 'Enter'],
      out: join(dir, 'mapped'),
      'timeout-ms': 10_000,
    });
    expect(process.exitCode).toBeUndefined();
    const manifest = JSON.parse(readFileSync(join(dir, 'mapped.json'), 'utf8'));
    expect(manifest.settledBy).toBe('until-match');
    // Every mapped field observable in the manifest is pinned BY VALUE — a
    // settle-ms/timeout-ms swap or a wrong ready/keys argv key ships green
    // otherwise (keys/ready only shape-check when !== undefined).
    //
    // 日本語
    // manifest で観測できる対応付けられた項目はすべて「値で」固定する — そうしないと settle-ms/timeout-ms の入れ替えや ready/keys の argv キーの誤りが
    // 緑で出荷される（keys/ready は !== undefined のときに形だけチェックされる）。
    expect(manifest.keysSent).toBe(true);
    expect(manifest.keys).toEqual(['typed-by-map', 'Enter']);
    expect(manifest.ready).toBe('MAPPED');
    expect(manifest.until).toBe('typed-by-map');
    expect(manifest.timeoutMs).toBe(10_000);
    expect(manifest.cwd).toBe(dir);
    // Identity fields too: a command/ansPath/cols/rows mutant self-
    // consistently records the lie (measured: a transposed cols/rows pair
    // passes validGeometry and every prior assertion).
    //
    // 日本語
    // 同一性の項目も: command/ansPath/cols/rows の変異体は自己矛盾なく嘘を記録する（計測: 入れ替わった cols/rows の組は validGeometry と以前のすべてのアサーションを通過する）。
    expect(manifest.command).toBe(
      `bash -c 'sleep 0.3; printf "MAPPED\\n"; cat'`,
    );
    expect(manifest.ansPath).toBe(join(dir, 'mapped.ans'));
    expect(manifest.cols).toBe(120);
    expect(manifest.rows).toBe(30);
  });

  // 【補足】settle-ms の対応付けを、観測可能な固定遅延の形で検証。
  it('maps settle-ms where it is OBSERVABLE — the fixed-delay shape', async () => {
    // With --until set, settleMs is structurally unobservable (omitted from
    // the manifest); a settle-ms→timeout-ms swap mutant shipped green until
    // this invocation, where the mapping is the active duration.
    //
    // 日本語
    // --until があると settleMs は構造的に観測できない（manifest から省かれる）。settle-ms→timeout-ms を入れ替える変異体は、対応付けが有効な期間となる
    // この呼び出しまで緑で出荷されていた。
    await (captureTuiCommand.handler as (argv: unknown) => Promise<void>)({
      command: 'printf "FIXED\\n"; sleep 30',
      cwd: dir,
      cols: 80,
      rows: 24,
      'settle-ms': 123,
      until: undefined,
      keys: undefined,
      out: join(dir, 'mapped-fixed'),
      'timeout-ms': 10_000,
    });
    expect(process.exitCode).toBeUndefined();
    const manifest = JSON.parse(
      readFileSync(join(dir, 'mapped-fixed.json'), 'utf8'),
    );
    expect(manifest.settledBy).toBe('fixed-delay');
    expect(manifest.settleMs).toBe(123);
    // Symmetric omission pin: no marker was given, so the marker budget
    // must be absent (an always-spread mutant recorded timeoutMs:10000 in a
    // fixed-delay manifest).
    //
    // 日本語
    // 対称的な省略の固定: マーカーは渡されていないので、マーカーの予算は存在してはならない（常にスプレッドする変異体は、固定遅延の manifest に timeoutMs:10000 を記録していた）。
    expect(manifest.timeoutMs).toBeUndefined();
  });

  // 【補足】yargs のオプション定義（配列の keys、必須の command/out、既定値）を検証。
  it('declares the yargs surface — array keys, required command/out, defaults', () => {
    // The mapping test drives the handler; this pins the BUILDER: dropping
    // array:true from keys refuses the documented `--keys "/review" Enter`
    // usage while every handler-level test stays green.
    //
    // 日本語
    // 対応付けのテストはハンドラを駆動する。こちらは BUILDER（オプション定義）を固定する: keys から array:true を落とすと、
    // ハンドラレベルのテストはすべて緑のまま、文書化された `--keys "/review" Enter` の使い方が拒否される。
    // 【補足】builder に偽の yargs オブジェクトを渡し、.option(name, def) で登録された定義を options に記録して中身を検証している。
    const options: Record<string, Record<string, unknown>> = {};
    const fake = {
      option(name: string, cfg: Record<string, unknown>) {
        options[name] = cfg;
        return this;
      },
    };
    (captureTuiCommand.builder as (y: unknown) => unknown)(fake);
    expect(options['keys']?.['array']).toBe(true);
    // type:'string' is load-bearing for keys: yargs coerces UNTYPED array
    // values to numbers (measured: `--keys 3 Enter` → [3, 'Enter']), and a
    // numeric token is a legitimate send-keys shape — untyped, it hits the
    // shape guard's misleading "--keys must be strings." refusal.
    //
    // 日本語
    // keys にとって type:'string' は重要: yargs は型指定の無い配列値を数値に変換する（計測: `--keys 3 Enter` → [3, 'Enter']）。
    // 数値のトークンは正当な send-keys の形だが、型指定が無いと形のガードの誤解を招く "--keys must be strings." の拒否に当たる。
    expect(options['keys']?.['type']).toBe('string');
    expect(options['command']?.['type']).toBe('string');
    expect(options['out']?.['type']).toBe('string');
    expect(options['command']?.['demandOption']).toBe(true);
    expect(options['out']?.['demandOption']).toBe(true);
    expect(options['cols']?.['default']).toBe(80);
    expect(options['rows']?.['default']).toBe(24);
    expect(options['settle-ms']?.['default']).toBe(3000);
    expect(options['timeout-ms']?.['default']).toBe(60_000);
    expect(options['ready']?.['type']).toBe('string');
    // until/cwd must be DECLARED at all: reviewCommand registers under
    // .strict(), so a dropped .option('until') rejects the flagship
    // documented usage with "Unknown argument" while every handler-level
    // test stays green. And the numeric options must be type:'number' —
    // as strings, '--settle-ms 600' parses to '600' and the duration
    // guard refuses a legal value.
    //
    // 日本語
    // until/cwd はそもそも「宣言」されていなければならない: reviewCommand は .strict() の下で登録するので、.option('until') を落とすと
    // 看板となる文書化された使い方が "Unknown argument" で拒否され、ハンドラレベルのテストはすべて緑のまま。そして数値オプションは type:'number' でなければならない —
    // 文字列だと '--settle-ms 600' は '600' とパースされ、期間のガードが正当な値を拒否する。
    expect(options['until']?.['type']).toBe('string');
    expect(options['cwd']?.['type']).toBe('string');
    for (const numeric of ['cols', 'rows', 'settle-ms', 'timeout-ms']) {
      expect(options[numeric]?.['type']).toBe('number');
    }
  });

  // 【補足】本番の freeze 描画の既定値（ベルト 30 秒、バイナリ名 freeze）とマッチ予算を固定する。
  it('pins the production freeze render defaults — the belt is 30s, the bin is freeze', () => {
    // The belt test overrides-and-restores; without this pin a mutant
    // shipping timeoutMs: 5_000 (or a renamed bin) is invisible.
    //
    // 日本語
    // ベルトのテストは上書きして元に戻す。この固定が無いと、timeoutMs: 5_000 を出荷する変異体（あるいはバイナリ名の変更）は見えない。
    expect(freezeRender.timeoutMs).toBe(30_000);
    expect(freezeRender.bin).toBe('freeze');
    // Same declaration-pin for the match budget: the wall-clock gate alone
    // tolerates any value up to ~7s, silently inflating every poll
    // iteration past the shared deadline.
    //
    // 日本語
    // マッチ予算についても同じ宣言レベルの固定: 壁時計のゲートだけでは約 7 秒までのどんな値も許容し、ポーリングの各反復を黙って共有期限より膨らませてしまう。
    expect(MATCH_BUDGET_MS).toBe(500);
    expect(tmuxControl.timeoutMs).toBe(15_000);
    expect(probeBudget.timeoutMs).toBe(10_000);
    expect(holderInit.timeoutMs).toBe(10_000);
  });

  // 【補足】pane に付いた子は reap されるが、デーモン化した子は reap されない — 文書化された境界を両方向で検証（pgrep 必須）。
  it.skipIf(!hasPgrep)(
    'reaps an ATTACHED child but not a DAEMONIZED one — the documented boundary',
    async () => {
      // The reap is kill-server, not a process-tree reaper, and the header,
      // the plan's kill comment and the agent brief now say so. This pins
      // the line they draw, in both directions — a claim about a limit is
      // worth no more than a claim about a guarantee if nothing measures
      // it. The attached arm is the guarantee: a child in the pane's
      // session dies with the server. The detached arm is the limit: it
      // setsids into its own session, its parent is init before the reap
      // even runs, and nothing portable reaches it.
      // The tag has to ride on the LONG-LIVED process itself, as an ordinary
      // argument rather than argv[0]. Earlier shapes did not survive contact:
      // a bare `sleep 41` matched any concurrent run of this suite on a
      // shared host (and its pkill reached into them); `sh -c 'sleep N; :
      // <tag>'` tagged only the WRAPPER — sh forks an untagged sleep and
      // waits, so pgrep found the wrapper, pkill killed it, and the sleep
      // survived reparented to init: an orphan per run, from the test that
      // exists to pin orphans; a per-run symlink to `sleep` assumes the
      // resolved binary ignores argv[0], which uutils coreutils' multicall
      // build does NOT — it reads argv[0] as the applet name, finds the tag
      // there instead of `sleep`, and exits before pgrep can ever see it
      // (measured on the ARM64 runners, where PATH resolves sleep to
      // /usr/lib/cargo/bin/coreutils/sleep, which is that multicall build).
      // A Node waiter keeps the tag in a plain argument of the process that
      // actually lives, and Node is guaranteed present wherever this suite
      // runs.
      //
      // 日本語
      // reap は kill-server であってプロセスツリーの reaper ではなく、ヘッダー、プランの kill コメント、エージェントのブリーフは今そう述べている。
      // これは、それらが引く線を両方向で固定する — 限界についての主張も、何も測らなければ保証についての主張と同じく価値が無い。
      // attached 側は保証: pane のセッション内の子はサーバーと一緒に死ぬ。detached 側は限界: setsid で自身のセッションに入り、
      // reap が走る前に親は既に init で、移植性のある方法では何も届かない。
      // タグは長寿命のプロセスそのものに、argv[0] ではなく普通の引数として乗せなければならない。以前の形は実地で通用しなかった:
      // 素の `sleep 41` は共有ホストでこのスイートの並行実行すべてに一致した（その pkill はそれらにまで届いた）。`sh -c 'sleep N; : <tag>'` は
      // ラッパーにしかタグを付けなかった — sh はタグの無い sleep を fork して待つので、pgrep はラッパーを見つけ、pkill はそれを殺し、sleep は init に
      // 引き取られて生き残った: 孤児を固定するためのテストから、実行ごとに孤児が 1 つ。実行ごとの `sleep` へのシンボリックリンクは、解決されたバイナリが
      // argv[0] を無視すると仮定しているが、uutils coreutils のマルチコールビルドは無視しない — argv[0] をアプレット名として読み、`sleep` ではなくタグを見つけ、
      // pgrep が見る前に終了する（ARM64 ランナーで計測。そこでは PATH が sleep を /usr/lib/cargo/bin/coreutils/sleep、つまりそのマルチコールビルドに解決する）。
      // Node の待機プロセスなら、実際に生き続けるプロセスの普通の引数にタグを保てるし、このスイートが走る場所には Node が必ずある。
      const tag = (arm: string): string =>
        `capture-tui-orphan-${process.pid}-${arm}`;
      const waiter = join(dir, 'capture-tui-waiter.cjs');
      writeFileSync(waiter, 'setTimeout(() => {}, 60_000);\n');
      const detach = join(dir, 'capture-tui-detach.cjs');
      writeFileSync(
        detach,
        [
          "const { spawn } = require('node:child_process');",
          'spawn(process.execPath, [process.argv[2], process.argv[3]], {',
          '  detached: true,',
          "  stdio: 'ignore',",
          '}).unref();',
          '',
        ].join('\n'),
      );
      const node = JSON.stringify(process.execPath);
      const arms: Array<[string, string, boolean]> = [
        // A child in the pane's session: dies with the server. The guarantee.
        // pane のセッション内の子: サーバーと一緒に死ぬ。これが保証。
        [
          'attached',
          `${node} ${JSON.stringify(waiter)} ${tag('attached')} & printf 'MARK\\n'; sleep 20`,
          false,
        ],
        // setsid'd into its own session, parent already init before the reap
        // runs: nothing portable reaches it. The documented limit.
        //
        // 日本語
        // setsid で自身のセッションに入り、reap が走る前に親は既に init: 移植性のある方法では何も届かない。これが文書化された限界。
        [
          'detached',
          `${node} ${JSON.stringify(detach)} ${JSON.stringify(waiter)} ${tag('detached')}; printf 'MARK\\n'; sleep 20`,
          true,
        ],
      ];
      for (const [arm, command, expectedAlive] of arms) {
        const alive = (): boolean =>
          (
            spawnSync('pgrep', ['-f', tag(arm)], {
              encoding: 'utf8',
            }).stdout ?? ''
          ).trim() !== '';
        try {
          await withStdio(() =>
            run({ command, until: 'MARK', timeoutMs: 20_000 }),
          );
          // The reap is asynchronous at the OS level: kill-server returns
          // before the pane's descendants have finished dying. BOTH arms
          // get the same window — the attached one leaves it early, the
          // detached one sits through all of it.
          //
          // 日本語
          // reap は OS レベルでは非同期: kill-server は pane の子孫が死に終わる前に戻る。「両方の」側に同じ窓を与える — attached 側は早く抜け、
          // detached 側は窓の最後まで居座る。
          for (let i = 0; i < 40 && alive(); i++) await sleep(50);
          expect(`${arm}:${alive()}`).toBe(`${arm}:${expectedAlive}`);
        } finally {
          spawnSync('pkill', ['-f', tag(arm)]);
        }
      }
    },
    90_000,
  );

  // 【補足】ポーリング中にシグナル（SIGTERM/SIGINT 等）を受けても、専用サーバーを reap してからそのシグナルで死ぬことを、子プロセスで検証。
  it.skipIf(!hasPgrep)(
    'reaps the private server when the capture is signalled mid-poll — SIGTERM and SIGINT',
    async () => {
      // The no-orphan guarantee cannot rest on finally alone — a signal
      // skips it. Spawn the capture as a child, kill it mid --until poll,
      // and assert nothing named for the CHILD's pid survives. BOTH
      // signals: deleting only the SIGINT registration shipped green while
      // an operator's Ctrl+C left server, socket and holder alive.
      // vitest's transform does not guarantee a usable file: import.meta.url;
      // resolve from the working directory (package root or repo root).
      //
      // 日本語
      // 「孤児を残さない」保証を finally だけに頼ることはできない — シグナルはそれを飛ばす。キャプチャを子プロセスとして spawn し、--until のポーリング中に kill して、
      // 「子」の pid の名前を持つものが何も生き残らないことを確認する。シグナルは「両方」: SIGINT の登録だけを削除しても緑で出荷され、
      // オペレーターの Ctrl+C はサーバー、socket、holder を生かしたまま残していた。
      // vitest の変換は使える file: import.meta.url を保証しない。作業ディレクトリ（パッケージのルートかリポジトリのルート）から解決する。
      const captureTuiTs = captureTuiSource();
      expect(existsSync(captureTuiTs)).toBe(true);
      const { spawn } = await import('node:child_process');
      // The FULL registration set, behaviorally: a registration mutant
      // dropping SIGHUP/SIGQUIT shipped green while the membership pin
      // still saw all four members.
      //
      // 日本語
      // 登録集合「全体」を振る舞いで: SIGHUP/SIGQUIT を落とす登録の変異体は、所属の固定テストが 4 つ全部を見ている間も緑で出荷されていた。
      for (const signal of REAP_SIGNALS) {
        const outBase = join(dir, `sig-${signal}`);
        const driver = join(dir, `driver-${signal}.mts`);
        writeFileSync(
          driver,
          [
            `const { runCaptureTui } = await import(${JSON.stringify(pathToFileURL(captureTuiTs).href)});`,
            `await runCaptureTui({ command: 'sleep 300', cwd: ${JSON.stringify(dir)}, cols: 80, rows: 24, settleMs: 0, until: 'NEVER-MATCHES', keys: undefined, out: ${JSON.stringify(outBase)}, timeoutMs: 60_000 } as never);`,
          ].join('\n'),
        );
        const child = spawn(process.execPath, ['--import', 'tsx', driver], {
          cwd: process.cwd(),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const childPid = child.pid as number;
        // Attached BEFORE the discovery loop, not after the kill: if the
        // child dies on its own during discovery — precisely the crash
        // regression this test polices — the sole `exit` event fires
        // unobserved, the disposition promise never settles, and the test
        // fails as a bare 15s timeout naming neither exit code nor signal
        // (probe-verified 10/10 in the attach-after-kill shape: the
        // surviving server still satisfies the loop and child.kill()
        // returns false silently).
        //
        // 日本語
        // kill の後ではなく、探索ループの「前」に登録する: 探索中に子が自ら死ぬと — まさにこのテストが取り締まるクラッシュの退行 — 唯一の `exit` イベントが
        // 観測されないまま発火し、結末の Promise は決して確定せず、テストは終了コードもシグナルも示さない素の 15 秒タイムアウトとして失敗する
        // （kill 後に登録する形でプローブ確認 10/10: 生き残ったサーバーがループを満たし続け、child.kill() は黙って false を返す）。
        // 【補足】EventEmitter のイベントは発火時にリスナーがいなければ失われる（Java の Future のように後から結果を取り出せない）ため、先に Promise で包んでおく。
        const disposition = new Promise<[number | null, NodeJS.Signals | null]>(
          (resolve) => child.once('exit', (c, sig) => resolve([c, sig])),
        );
        let seen = false;
        for (let i = 0; i < 200 && !seen; i++) {
          const r = spawnSync(
            'pgrep',
            ['-f', `qwen-review-capture-${childPid}-`],
            { encoding: 'utf8' },
          );
          if ((r.stdout ?? '').trim() !== '') seen = true;
          else await sleep(50);
        }
        // Kill on ANY exit from here, including a thrown assertion: the
        // regression this test polices is exactly "the child did not do
        // what it should", and leaving it inside a 60s capture orphaned a
        // node process (and its tmux server) on every such failure.
        // BELOW this test's own budget, and held across every wait that
        // follows: cleared before `await disposition`, the guard covered
        // none of the window it exists for. Against the dropped-re-raise
        // mutant this test polices, `child.kill(signal)` does not end the
        // child, the disposition never settles, and vitest fails the test —
        // with the guard already cleared, the child then ran out its
        // 60s capture with its private tmux server alive on every red run.
        // SIGTERM, not SIGKILL: the child's own handler is what reaps its
        // private server, and a SIGKILL'd child leaves it standing
        // (measured) — a guard meant to prevent an orphan would create one.
        // And the rescue is RECORDED: SIGTERM is also this loop's expected
        // cause of death, so a child the guard had to kill would otherwise
        // produce the expected disposition and pass green with nothing
        // saying the guard fired.
        //
        // 日本語
        // ここからはどんな終了でも — 失敗したアサーションの例外も含めて — kill する: このテストが取り締まる退行はまさに「子がすべきことをしなかった」であり、
        // 60 秒のキャプチャの中に子を放置すると、そうした失敗のたびに node プロセス（とその tmux サーバー）が孤児になっていた。
        // このテスト自身の予算より「下」で、以降のすべての待機にわたって保持する: `await disposition` の前にクリアすると、ガードは存在理由である窓を
        // まったくカバーしなかった。このテストが取り締まる「再送出を落とした」変異体に対しては、`child.kill(signal)` は子を終わらせず、結末は確定せず、
        // vitest がテストを失敗させる — ガードが既にクリアされていると、子は赤になるたびに専用 tmux サーバーを生かしたまま 60 秒のキャプチャを最後まで走った。
        // SIGKILL ではなく SIGTERM: 専用サーバーを reap するのは子自身のハンドラであり、SIGKILL された子はそれを残す（計測済み）— 孤児を防ぐためのガードが孤児を作ってしまう。
        // そして救出は「記録」する: SIGTERM はこのループで想定される死因でもあるので、ガードが殺さざるを得なかった子は、そうしないと想定どおりの結末を生み、
        // ガードが発火したことを何も示さずに緑で通ってしまう。
        let guardFired = false;
        const orphanGuard = setTimeout(() => {
          guardFired = true;
          child.kill('SIGTERM');
        }, 20_000);
        try {
          expect(seen).toBe(true);
          child.kill(signal);
          // Capture the disposition: the re-raise half of the contract — the
          // handler reaps FIRST and then re-raises, so the child must die OF
          // the signal (the conventional exit disposition). A dropped
          // re-raise reads normal completion to a harness killing a wedged
          // capture (probe-verified: the exact mutant passed the
          // exit-event-only version of this wait).
          //
          // 日本語
          // 結末を取得する: 契約の「再送出」の半分 — ハンドラは「先に」reap してから再送出するので、子はそのシグナル「によって」死ななければならない
          // （慣例的な終了の結末）。再送出を落とすと、固まったキャプチャを kill するハーネスには正常終了と読める
          // （プローブ確認: まさにその変異体が、exit イベントだけを見るこの待機の旧版を通過した）。
          const [code, exitSignal] = await disposition;
          expect(exitSignal).toBe(signal);
          expect(code).toBeNull();
          // The reap ran before the re-raise: no server named for the child.
          // reap は再送出の前に走った: 子の名前を持つサーバーは無い。
          let gone = false;
          for (let i = 0; i < 40 && !gone; i++) {
            const r = spawnSync(
              'pgrep',
              ['-f', `qwen-review-capture-${childPid}-`],
              { encoding: 'utf8' },
            );
            if ((r.stdout ?? '').trim() === '') gone = true;
            else await sleep(50);
          }
          expect(gone).toBe(true);
          expect(guardFired).toBe(false);
          // The sentinel cleanup on the signal path runs in the CHILD, so
          // the child's pid is the only one that can prove it ran —
          // leakedSentinels() defaulted to this worker's pid, which no
          // child sentinel ever carries, so the sole cleanup for the
          // signal-death path (the finally never runs: the re-raise
          // terminates without unwinding) was pinned by nothing.
          //
          // 日本語
          // シグナル経路の sentinel の後始末は「子」の中で走るので、それが走ったことを証明できるのは子の pid だけ — leakedSentinels() の既定値はこの
          // ワーカーの pid で、子の sentinel はそれを決して持たないので、シグナル死の経路の唯一の後始末（finally は走らない: 再送出は巻き戻しなしで終了する）は
          // 何にも固定されていなかった。
          expect(leakedSentinels(childPid)).toEqual([]);
        } catch (e) {
          // SIGTERM for the same reason as the guard above: the child's own
          // handler is the only thing that reaps its private server.
          //
          // 日本語
          // 上のガードと同じ理由で SIGTERM: 専用サーバーを reap するのは子自身のハンドラだけ。
          child.kill('SIGTERM');
          throw e;
        } finally {
          clearTimeout(orphanGuard);
        }
      }
    },
    // Four sequential cold `node --import tsx` lifecycles, each starting a
    // real tmux server: measured at 18.4s under load, so the default 15s
    // fails this test against healthy production code on a busy runner.
    // Every other child-spawning test in this file already carries a budget.
    //
    // 日本語
    // 4 回連続のコールドな `node --import tsx` のライフサイクルで、それぞれ本物の tmux サーバーを起動する: 負荷下で 18.4 秒と計測されたので、
    // 既定の 15 秒では、忙しいランナー上で正常な本番コードに対してこのテストが失敗する。このファイルの他の子プロセス spawn テストはすべて既に予算を持っている。
    60_000,
  );

  // 【補足】描画の時間窓の間にシグナルが届いても、そのシグナルで死ぬ（成功 JSON で exit 0 しない）ことを検証。
  it(// No pgrep needed: sentinel + child disposition only. （pgrep 不要: sentinel と子プロセスの結末だけを見る）
  'dies OF the signal even when it lands during the render window', async () => {
    // The tail after reap is synchronous (freeze render up to its belt);
    // a queued signal must drain to the handler before the listeners go
    // away — without the drain the process exited 0 with the success JSON
    // as if the harness's kill never landed.
    //
    // 日本語
    // reap 後の末尾処理は同期的（ベルトまでの freeze 描画）。キューに積まれたシグナルはリスナーが外れる前にハンドラへ配送されなければならない —
    // drain が無いと、プロセスはハーネスの kill が届かなかったかのように成功 JSON とともに exit 0 で終了していた。
    const captureTuiTs = captureTuiSource();
    const slowFreeze = join(dir, 'slow-freeze');
    // The sentinel line is what the wait below keys on — one write, so the
    // fixture a maintainer edits is the one the child runs.
    //
    // 日本語
    // 下の待機がキーにするのは sentinel の行 — 書き込みは 1 回なので、メンテナーが編集するフィクスチャが子の実行するものになる。
    const renderStarted = join(dir, 'render-started');
    writeFileSync(
      slowFreeze,
      // `sleep` from PATH, and FAIL LOUD if it is not there: hardcoding
      // /bin/sleep collapsed the 4s render window to ~0ms on hosts that do
      // not have it (NixOS store paths, minimal rootfs) — sh has no set -e,
      // so the shim went on to write the png and the test silently stopped
      // testing the render window.
      //
      // 日本語
      // `sleep` は PATH から取り、無ければ大きな声で失敗する: /bin/sleep をハードコードすると、それが無いホスト（NixOS のストアパス、最小限の rootfs）で
      // 4 秒の描画の窓が約 0ms に潰れた — sh には set -e が無いので shim はそのまま png を書き、テストは黙って描画の窓をテストしなくなった。
      `#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\n: > "${renderStarted}"\nsleep 4 || exit 97\nprintf x > "$last"\n`,
      { mode: 0o755 },
    );
    const driver = join(dir, 'driver-render.mts');
    writeFileSync(
      driver,
      [
        `const mod = await import(${JSON.stringify(pathToFileURL(captureTuiTs).href)});`,
        `mod.probes.freeze = () => ({ status: 'ok', out: '' });`,
        `mod.freezeRender.bin = ${JSON.stringify(slowFreeze)};`,
        `await mod.runCaptureTui({ command: 'printf "RSIG\\n"; sleep 30', cwd: ${JSON.stringify(dir)}, cols: 80, rows: 24, settleMs: 0, until: 'RSIG', keys: undefined, out: ${JSON.stringify(join(dir, 'rsig'))}, timeoutMs: 30_000 } as never);`,
      ].join('\n'),
    );
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, ['--import', 'tsx', driver], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Attached BEFORE the wait, like its mid-poll sibling: if the child
    // dies during the render window the sole exit event fires unobserved
    // and the await below never settles.
    //
    // 日本語
    // 待機の「前」に登録する（ポーリング中の兄弟と同じ）: 描画の窓の間に子が死ぬと、唯一の exit イベントが観測されないまま発火し、下の await は決して確定しない。
    const disposition = new Promise<{
      code: number | null;
      signal: string | null;
    }>((resolve) =>
      child.once('exit', (code, signal) => resolve({ code, signal })),
    );
    // ...and the child is killed on ANY exit from here, including a thrown
    // assertion. Without this, a sentinel that never appears (a cold tsx
    // start on a loaded runner, a fixture regression) threw before the
    // kill below and left the node process AND its private tmux server
    // alive together — measured through a 16s window. SIGTERM, never
    // SIGKILL: the child's own handler is what reaps the server, and a
    // SIGKILL'd child leaves it standing (measured).
    // Recorded, not just sent: SIGTERM is also the disposition this test
    // asserts, so a child the guard had to kill produces exactly the
    // expected death and would pass green with nothing saying so.
    //
    // 日本語
    // …そして子はここからのどんな終了でも — 失敗したアサーションの例外も含めて — kill される。これが無いと、決して現れない sentinel
    // （高負荷ランナーでのコールドな tsx 起動、フィクスチャの退行）が下の kill の前に例外を投げ、node プロセスと専用 tmux サーバーを一緒に生かしたまま残した —
    // 16 秒の窓で計測。SIGKILL ではなく常に SIGTERM: サーバーを reap するのは子自身のハンドラであり、SIGKILL された子はそれを残す（計測済み）。
    // 送るだけでなく記録する: SIGTERM はこのテストがアサーションする結末でもあるので、ガードが殺さざるを得なかった子はまさに想定どおりの死を生み、
    // そう示すものが何も無いまま緑で通ってしまう。
    let guardFired = false;
    const orphanGuard = setTimeout(() => {
      guardFired = true;
      child.kill('SIGTERM');
    }, 20_000);
    try {
      let waited = 0;
      while (!existsSync(renderStarted) && waited < 200) {
        await sleep(50);
        waited++;
      }
      expect(existsSync(renderStarted)).toBe(true);
      child.kill('SIGTERM');
      const { code, signal } = await disposition;
      // Death BY the signal — not a swallowed exit 0 with success JSON.
      // シグナル「による」死 — 成功 JSON 付きで握りつぶされた exit 0 ではなく。
      expect(signal ?? `code:${code}`).toBe('SIGTERM');
      expect(guardFired).toBe(false);
      // Same as the mid-poll sibling: the child's own pid is what proves
      // the signal path cleaned up after itself.
      //
      // 日本語
      // ポーリング中の兄弟と同じ: シグナル経路が自分の後始末をしたことを証明するのは子自身の pid。
      expect(leakedSentinels(child.pid as number)).toEqual([]);
    } catch (e) {
      child.kill('SIGTERM');
      throw e;
    } finally {
      clearTimeout(orphanGuard);
    }
  }, 60_000);

  // 【補足】freeze を stdin 無視（/dev/null）で spawn することを検証（パイプの stdin だと freeze が壊れる）。
  it('renders through a stdin-IGNORING spawn — a pipe stdin breaks freeze', async () => {
    // The production spawn sets stdio ignore because freeze treats a
    // non-/dev/null stdin as "the input is stdin" (measured: EOF'd pipe →
    // "ERROR No input", exit 1). spawnSync's pipe stdin EOFs at spawn — it
    // never blocks — so this fake discriminates by SHAPE: fd 0 must be the
    // /dev/null character device, or it fails the way real freeze does.
    //
    // 日本語
    // 本番の spawn は stdio を ignore にする。freeze は /dev/null 以外の stdin を「入力は stdin」と扱うから（計測: EOF したパイプ → "ERROR No input", exit 1）。
    // spawnSync のパイプ stdin は spawn 時点で EOF する — 決してブロックしない — ので、この偽物は「形」で判別する: fd 0 は /dev/null のキャラクタデバイスでなければならず、
    // そうでなければ本物の freeze と同じように失敗する。
    await withFakeFreeze(
      // The property is stdin being /dev/null SPECIFICALLY, not "some
      // character device": measured against freeze v0.2.2, a pty is a
      // character device and hangs it indefinitely, while a regular file
      // sends it into file mode — both would have satisfied a `-c` test
      // while breaking the render. Compare the device itself.
      //
      // 日本語
      // 性質は「何らかのキャラクタデバイス」ではなく、まさに stdin が /dev/null であること: freeze v0.2.2 で計測すると、pty はキャラクタデバイスだが
      // freeze を無期限にハングさせ、通常ファイルはファイルモードに入らせる — どちらも `-c` のテストは満たすが描画を壊す。デバイスそのものを比較する。
      '#!/bin/sh\nlast=;mid2=;mid3=;for a do mid3=$mid2; mid2=$last; last=$a; done\nif [ ! -c /dev/stdin ] || [ -t 0 ]; then echo "ERROR No input" >&2; exit 1; fi\nprintf x > "$last"\nexit 0\n',
      () => run(),
    );
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    expect(manifest.evidence).toBe('png');
  });
});
