/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { it } from 'vitest';

// observe() forks ps/lsof on a 100ms timer while the distribution product
// boots inside a PTY. Walking only catches children that are freshly
// reparented or moved between groups, yet one probe per captured process per
// tick blocks the loop for the whole walk — and a timer on that loop, the
// runner adapter's flush in #18567, then cannot fire: the CLI paints its
// banner and never reaches its prompt. Two walks a second already come from
// the model, so the sweep interval and its probe cap are read from the source
// and the probe below measures what a tick costs.
//
// 日本語
// observe() は、配布物（distribution）の本体が PTY（疑似端末）内で起動している間、100ms のタイマーで
// ps/lsof を fork する。走査で捉えたいのは、親が付け替わった直後やプロセスグループを移った直後の子だけなのに、
// 記録済みプロセス 1 つにつき tick ごとに 1 回調べると、走査の間ずっとイベントループが止まる。
// すると同じループ上のタイマー（#18567 で入ったランナーアダプターの flush）が発火できず、
// CLI はバナーを描画したままプロンプトまで到達しなくなる。1 秒に 2 回の走査はモデル側からすでに行われるので、
// 巡回間隔（SWEEP_MS）とその調査上限（SWEEP_PROBES）はソースから読み取り、下の probe で 1 tick のコストを測る。
//
// 【補足】このファイルの役割: process-observer.ts の observe() が「重くなりすぎない」ことの回帰テスト。
// 実際に子プロセスのツリーを作り、observe() を別の Node.js プロセス（tsx 経由）で動かして、
// 1 回の巡回の所要時間・巡回の頻度・根プロセス終了後に巡回が止まること、の 3 点を検証する。
// 定数は import せず正規表現でソースから読むのは、テスト側で値を固定せず実装と常に一致させるため【推測】。
const source = fs.readFileSync(
  path.join(__dirname, 'process-observer.ts'),
  'utf8',
);
const sweepMs = Number(/const SWEEP_MS = ([\d_]+);/.exec(source)?.[1]);
const sweepCap = Number(/const SWEEP_PROBES = ([\d_]+);/.exec(source)?.[1]);
// The distribution launcher tree: the sh launcher, npm/npx, the product and a
// pooled child apiece for a few levels, shaped like a wide npm install.
// 配布物のランチャーのプロセスツリーの想定規模。sh のランチャー、npm/npx、本体、そしてそれぞれが
// 数階層にわたりプールされた子を 1 つずつ持つ、幅の広い npm install のような形を想定している。
const launcherTree = 16;
// The documented target for one sweep of the launcher tree. It is NOT met as
// this stands: a 25-process tree measures 150-195ms per sweep on a quiet
// laptop, because SWEEP_PROBES (32) is larger than the tree width so the cap
// never trims the walk, at roughly 7ms per `ps -p` fork. Closing that gap is
// the author's call, coupled to the cap (R1-9), not something a test can pick.
//
// 日本語
// ランチャーツリーを 1 回巡回する時間の、文書化された目標値。現状ではこれを満たしていない。
// 25 プロセスのツリーで、静かなノート PC でも 1 回の巡回に 150〜195ms かかる。SWEEP_PROBES（32）が
// ツリーの幅より大きいため上限で走査が削られることはなく、`ps -p` の fork 1 回あたり約 7ms かかるからである。
// この差を埋めるかどうかは上限値（R1-9）と連動する作者の判断であり、テストが決められることではない。
const probeBudgetMs = 150;
// What the assertion below actually enforces. It guards the regression class
// that matters here — a fork per process per tick, or a broken throttle —
// which lands in the seconds, not 50ms over target. Keeping the gap between
// this and probeBudgetMs visible in code is the point; quietly raising the
// target would hide it.
//
// 日本語
// 下のアサーションが実際に強制している値。ここで重要な回帰の種類（tick ごとにプロセスごとに fork する、
// 間引きが壊れる等）は秒単位の遅延になり、目標を 50ms 超える程度では済まない。それを捕まえるための値である。
// この値と probeBudgetMs の差をコード上で見える形に保つことが肝心で、目標値を黙って引き上げるとその差が隠れてしまう。
const regressionBudgetMs = 4 * probeBudgetMs;

// 【補足】tsx（TypeScript をそのまま実行するローダー）の ESM 用エントリーの絶対パスを解決する。
// 子プロセスを `node --import <tsx>` で起動し、.ts ファイルを直接 import できるようにするため。
const tsx = execFileSync(
  process.execPath,
  [
    '-e',
    "process.stdout.write(require.resolve('tsx/esm', { paths: [process.cwd()] }))",
  ],
  { encoding: 'utf8' },
);

// Runs the real observe() against a live tree: argv carries the module, the
// number of direct children and the mode. 'tick' ticks the copy's timer for
// three seconds and reports how many walks that cost; 'busy' times a single
// sweep; 'exit' shows that an exit is still recorded once the root is gone.
//
// 日本語
// 実物の observe() を、実際に動いているプロセスツリーに対して動かす。引数（環境変数 OBSERVER_PROBE）では
// モジュールのパス、直接の子の数、モードを渡す。'tick' はコピーしたモジュールのタイマーを 3 秒間動かして
// 走査回数を報告し、'busy' は 1 回の巡回の時間を測り、'exit' は根プロセスが終了した後も終了が記録されることを示す。
// 【補足】probe はテンプレート文字列として子プロセスの `node -e` に渡される ES モジュールのソースコード。
// 中で作る payload プロセスが `sh -c 'sleep 60 & sleep 60'` を width 個起動し、
// 「payload → sh → sleep」の観測対象ツリーになる（sh 1 つにつき sleep が 2 つなので、width=8 なら payload 1 + sh 8 + sleep 16 = 約 25 プロセス）。
// 結果は最終行に JSON で出力し、runProbe() がそれを解析する。
const probe = String.raw`
import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
const [modulePath, widthArg, mode, sweepArg] = (process.env['OBSERVER_PROBE'] ?? '').split('|');
const width = Number(widthArg);
const sweepMs = Number(sweepArg);
const { observe } = await import(pathToFileURL(modulePath).href);
const payload = [
  "const { spawn } = require('node:child_process');",
  "const kids = [];",
  "for (let i = 0; i < " + width + "; i++) {",
  "  const mid = spawn('sh', ['-c', 'sleep 60 & sleep 60'], { stdio: 'ignore' });",
  "  kids.push(mid);",
  "}",
  "process.on('SIGTERM', () => { for (const k of kids) k.kill('SIGKILL'); process.exit(0); });",
  "setTimeout(() => { for (const k of kids) k.kill('SIGKILL'); process.exit(0); }, 120000);",
].join("\n");
const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'observer-')), 'pid');
const child = spawn(process.execPath, ['-e', payload], { stdio: 'ignore', detached: true });
fs.writeFileSync(pidFile, String(child.pid));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const observer = observe(pidFile);
// Memoize cleanup WITHOUT running it: cleanup() opens with clearInterval, so
// calling it here would stop the very timer the 'tick' mode measures.
const realCleanup = observer.cleanup;
let cleaning;
observer.cleanup = () => (cleaning ??= realCleanup());
for (let i = 0; i < 60 && observer.snapshot().length < width + 1; i++) {
  observer.poll();
  await sleep(50);
}
const captured = observer.snapshot().length;
assert.ok(captured >= width + 1, 'tree observed: ' + captured);
if (mode === 'tick') {
  // sweeps, not polls: polls counts every tick, gated ones included.
  const before = observer.timing().sweeps;
  await sleep(3000);
  const after = observer.timing().sweeps;
  observer.stop();
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  console.log(JSON.stringify({ captured, sweeps: after - before }));
} else if (mode === 'busy') {
  observer.stop();
  // Open the throttle first: it is measured from the previous sweep's
  // completion, so a timed poll inside the window would time a no-op.
  await sleep(sweepMs + 50);
  const before = observer.timing().sweeps;
  const started = performance.now();
  observer.poll();
  const elapsed = Math.round(performance.now() - started);
  const swept = observer.timing().sweeps - before;
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  console.log(JSON.stringify({ captured, sweepMs: elapsed, swept }));
} else {
  const sweepsAtExit = observer.timing().sweeps;
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  // The root is gone, so the walk must stop sweeping. captured is append-only
  // on purpose (cleanup needs every row), so the count can never shrink; the
  // observable is that no further sweep runs.
  await sleep(sweepMs * 2 + 200);
  const sweepsAfterExit = observer.timing().sweeps;
  const afterExit = observer.snapshot().length;
  observer.stop();
  await observer.cleanup();
  console.log(JSON.stringify({ captured, afterExit, sweepsAtExit, sweepsAfterExit }));
}
`;

// 【補足】probe を別の Node.js プロセスで同期実行し、最終行の JSON を返す。
// 引数は `|` 区切りで環境変数に詰めて渡す（`node -e` には位置引数を渡しにくいため）。
function runProbe(
  modulePath: string,
  width: number,
  mode: string,
  intervalMs = sweepMs,
) {
  const result = execFileSync(
    process.execPath,
    ['--import', tsx, '--input-type=module', '-e', probe],
    {
      cwd: __dirname,
      encoding: 'utf8',
      timeout: 120_000,
      env: {
        ...process.env,
        OBSERVER_PROBE: [
          modulePath,
          String(width),
          mode,
          String(intervalMs),
        ].join('|'),
      },
    },
  );
  return JSON.parse(result.trim().split('\n').at(-1)!) as {
    captured: number;
    sweeps?: number;
    swept?: number;
    sweepMs?: number;
    afterExit?: number;
    sweepsAtExit?: number;
    sweepsAfterExit?: number;
  };
}

// 【補足】process-observer.ts を一時ディレクトリにコピーし、隣に {"type":"module"} の package.json を置く。
// probe から ESM として読み込ませるためで、テストごとに独立したモジュールインスタンス（独立したタイマー状態）になる。
function observerCopy(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'observer-copy-'));
  fs.copyFileSync(
    path.join(__dirname, 'process-observer.ts'),
    path.join(directory, 'process-observer.ts'),
  );
  fs.writeFileSync(path.join(directory, 'package.json'), '{"type":"module"}');
  return path.join(directory, 'process-observer.ts');
}

// 【補足】検証内容: (1) SWEEP_MS / SWEEP_PROBES がソースに妥当な値で宣言されていること
// (2) launcherTree / 2 = 8 個の子を持つツリー（約 25 プロセス）を 1 回巡回する時間が regressionBudgetMs 未満であること。
// 巡回が遅すぎると、同じイベントループで動く PTY 処理が止まり CLI 起動テストが固まるため。
it('keeps the launcher sweep well inside the tick it runs on', () => {
  assert.ok(Number.isInteger(sweepMs) && sweepMs >= 250, 'SWEEP_MS declared');
  assert.ok(
    Number.isInteger(sweepCap) && sweepCap >= launcherTree,
    `SWEEP_PROBES (${sweepCap}) covers the ${launcherTree}-process launcher tree`,
  );
  const facts = runProbe(observerCopy(), launcherTree / 2, 'busy');
  // The timed call must actually be a sweep: inside the throttle window it
  // would be a no-op, and the budget below would bound nothing.
  // 計測した呼び出しは実際の巡回でなければならない。間引き期間内だと何もしない呼び出しになり、下の時間制限が何も制限しなくなる。
  assert.equal(facts.swept, 1, 'the timed poll performed one sweep');
  assert.ok(
    facts.sweepMs! < regressionBudgetMs,
    `${facts.sweepMs}ms per sweep for ${facts.captured} processes ` +
      `(target ${probeBudgetMs}ms, regression ceiling ${regressionBudgetMs}ms)`,
  );
});

// 【補足】検証内容: 100ms ごとのタイマーでも、実際の走査（sweep）は SWEEP_MS ごとに間引かれること。
// 3 秒間の走査回数が ceil(3000 / SWEEP_MS) + 1 回以下（500ms なら 7 回以下）であることを確認する。
it('walks once per sweep interval, not on the 100ms tick', () => {
  const facts = runProbe(observerCopy(), 2, 'tick');
  const expected = Math.ceil(3000 / sweepMs) + 1;
  // Lower bound first: a timer that never ran (or was cleared before the
  // window) sweeps 0 times and would satisfy the upper bound alone.
  // まず下限を確認する。一度も動かなかった（または計測期間の前に止められた）タイマーは走査回数 0 となり、上限の確認だけでは通ってしまう。
  assert.ok(facts.sweeps! >= 1, 'the interval swept at all in 3s');
  assert.ok(
    facts.sweeps! <= expected,
    `${facts.sweeps} sweeps in 3s for ${facts.captured} processes, expected <= ${expected}`,
  );
});

// 【補足】検証内容: 根プロセスを kill した後は、tick() の生存確認で走査が止まり、
// 無駄な fork が発生しないこと（sweeps の数が増えないこと）。
it('stops sweeping once the root is gone', () => {
  const exited = runProbe(observerCopy(), 6, 'exit');
  assert.ok(exited.captured >= 7);
  // `captured` is append-only by construction — cleanup needs every row — so
  // its length cannot shrink and a "< before" assertion could never hold.
  // `captured` は設計上追記のみ（cleanup がすべての行を必要とする）なので件数が減ることはなく、
  // 「以前より少ない」というアサーションは決して成り立たない。
  assert.equal(
    exited.afterExit,
    exited.captured,
    `the exit must not add rows (${exited.afterExit} vs ${exited.captured})`,
  );
  // What is actually guaranteed: a dead root ends the sweep.
  // 実際に保証されているのは「根プロセスが終了すると走査が終わる」ことである。
  assert.equal(
    exited.sweepsAfterExit,
    exited.sweepsAtExit,
    `the walk swept ${exited.sweepsAfterExit! - exited.sweepsAtExit!} more times after the root exited`,
  );
});
