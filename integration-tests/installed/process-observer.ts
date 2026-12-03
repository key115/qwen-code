/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';

// 【補足】このファイルの役割: インストール済み配布物（npm パッケージ）の統合テスト用に、
// 起動した CLI プロセスとその子孫プロセスを OS の `ps` / `/proc` / `lsof` から観測するヘルパー。
// - inspect(): 1 プロセスの情報（pid/ppid/状態/起動時刻/コマンド）を取得する
// - descendants(): あるプロセスを根とする子孫プロセス一覧を作る
// - descriptors(): プロセスが実際に読み込んでいる実行ファイル・ライブラリのパスを列挙する
// - observe(): pid ファイルを監視し、子孫プロセスを定期的に記録し続け、最後に後始末（kill）する
// 主な利用元: npm-distribution.test.ts / npm-opentui.test.ts / npm-distribution-fixture.ts。
// テストの目的は「配布物が想定どおりのバイナリで動き、終了後にプロセスを取り残さない」ことの確認。

// 【補足】pid のプロセス情報を `ps` で取得する。プロセスが既に存在しなければ undefined を返す。
// LC_ALL=C は ps の日付書式（lstart）をロケールに依存させないため。
// 出力は空白区切りで、lstart（例: "Thu Dec  3 10:00:00 2026"）が 5 語を占めるので
// output[6..10] が起動時刻、output[11] 以降がコマンド（comm と args）になる。
// birth は「同じ pid が別プロセスに再利用されていないか」を見分けるための値で、
// Linux では /proc/<pid>/stat の 22 番目のフィールド（starttime: 起動時刻をブート後の clock tick で表したもの）。
// `) ` で分割しているのは、2 番目のフィールド（comm）が括弧付きで空白を含みうるため。
// それ以外の OS（macOS）では秒精度の lstart で代用している。
export function inspect(pid: number) {
  try {
    const output = execFileSync(
      'ps',
      [
        '-p',
        String(pid),
        '-o',
        'pid=,ppid=,pgid=,tpgid=,state=,tty=,lstart=,comm=,args=',
      ],
      {
        encoding: 'utf8',
        timeout: 5_000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, LC_ALL: 'C' },
      },
    )
      .trim()
      .split(/\s+/);
    return {
      pid: Number(output[0]),
      ppid: Number(output[1]),
      pgid: Number(output[2]),
      state: output[4],
      started: output.slice(6, 11).join(' '),
      command: output.slice(11).join(' '),
      birth:
        process.platform === 'linux'
          ? fs
              .readFileSync(`/proc/${pid}/stat`, 'utf8')
              .split(') ')
              .at(-1)!
              .split(' ')[19]
          : output.slice(6, 11).join(' '),
    };
  } catch (error) {
    // 【補足】ps が失敗した理由が「プロセスが既に存在しない」ことなのかを確認する。
    // process.kill(pid, 0) はシグナルを送らず存在確認だけを行う慣用句で、存在しなければ ESRCH を投げる。
    // 消えていたなら undefined（正常な結果）を返し、それ以外の失敗は元のエラーを再送出する。
    try {
      process.kill(pid, 0);
    } catch (probe) {
      if ((probe as NodeJS.ErrnoException).code === 'ESRCH') return undefined;
    }
    throw error;
  }
}
// 【補足】inspect() の戻り値型から undefined を除いた型。ReturnType<typeof f> は関数の戻り値型を
// 取り出す TypeScript のユーティリティ型で、Java のように別途クラスを宣言せず推論結果を型として再利用している。
type Captured = NonNullable<ReturnType<typeof inspect>>;
// 【補足】記録済みの行（row）と同じプロセスがまだ生きているかを判定する。
// 同じ pid でも birth（起動時刻）が違えば pid が再利用された別プロセスとみなす。
// 状態が 'Z'（ゾンビ: 終了済みだが親にまだ回収されていない）のものも「終了済み」として扱う。
export function sameProcess(row: Captured) {
  const current = inspect(row.pid);
  return current?.birth === row.birth && !current.state.startsWith('Z');
}
// 【補足】root とその子孫（子・孫…）のプロセス情報を返す。
// 手順: (1) `ps -axo pid=,ppid=` で全プロセスの親子関係を一度に取得
// (2) 「親が集合に含まれるプロセス」を集合に追加する処理を、追加が無くなるまで繰り返す（推移的閉包）
// (3) 集めた pid それぞれを inspect() で詳しく調べる（途中で消えたものは除外）。
// window を渡すと、(3) で調べる数を cap 件に制限し、offset から順に巡回する（observe() の定期監視用）。
export function descendants(
  root: number,
  window?: { cap: number; offset: number },
) {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid='], {
    encoding: 'utf8',
    timeout: 5_000,
  })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number));
  const ids = new Set([root]);
  for (let changed = true; changed; ) {
    changed = false;
    for (const [pid, ppid] of rows)
      if (ids.has(ppid) && !ids.has(pid)) {
        ids.add(pid);
        changed = true;
      }
  }
  const targets = [...ids];
  const collect = (pids: number[]) =>
    pids.map(inspect).filter((entry): entry is Captured => entry !== undefined);
  // Without a window every member is inspected, which is what the standalone
  // callers want. With one, the cap is applied BEFORE `inspect`: the cost this
  // bounds is one `ps -p` fork per probed process, so slicing after the forks
  // would bound nothing. The window rotates so later sweeps cover the tail
  // rather than re-reading the same head forever.
  //
  // 日本語
  // window が無ければ全メンバーを調べる。単発で呼び出す側（テスト本体）はそれを望んでいる。
  // window があるときは、上限（cap）を inspect の「前に」適用する。ここで抑えたいコストは
  // 調べるプロセス 1 つごとの `ps -p` の fork なので、fork した後で結果を切り詰めても何も抑えられない。
  // window は回転させるので、後続の巡回では同じ先頭を読み続けるのではなく末尾側もカバーされる。
  // 【補足】例: 対象 40 件・cap 32 なら、1 回目は 0〜31 番目、2 回目（offset=32）は 32〜39 番目と 0〜23 番目を調べる。
  if (!window) return collect(targets);
  const count = Math.min(window.cap, targets.length);
  const start = targets.length === 0 ? 0 : window.offset % targets.length;
  const picked: number[] = [];
  for (let index = 0; index < count; index++)
    picked.push(targets[(start + index) % targets.length]);
  return collect(picked);
}
// 【補足】プロセスが実行している実行ファイルと、メモリにマップしているファイル（共有ライブラリ等）の
// パスを、lsof の `-F` 出力形式に揃えた文字列（各行 `n<パス>`）で返す。
// テストはこれを見て「想定したネイティブバイナリ（例: OpenTUI のプラットフォーム別パッケージ）が
// 実際にロードされているか」を確認する。対象が既に終了していれば空文字を返す。
// - Linux: /proc/<pid>/exe（実行ファイルへのシンボリックリンク）と /proc/<pid>/maps を読む。
//   maps の 6 列目がパスで、空白等は `\040` のような 8 進エスケープになっているので元の文字に戻す。
// - macOS 等: `lsof -a -p <pid> -d txt,0 -Ffn`（txt=実行コード、0=標準入力）を使う。
export function descriptors(row: Captured) {
  if (!sameProcess(row)) return '';
  try {
    if (process.platform === 'linux') {
      const executable = fs.readlinkSync(`/proc/${row.pid}/exe`);
      const maps = fs.readFileSync(`/proc/${row.pid}/maps`, 'utf8');
      const paths = maps.split('\n').flatMap((line) => {
        const match = line.match(/^(?:\S+\s+){5}(\/.*)$/);
        return match
          ? [
              match[1].replace(/\\([0-7]{3})/g, (_, octal: string) =>
                String.fromCharCode(parseInt(octal, 8)),
              ),
            ]
          : [];
      });
      return [
        `n${executable}`,
        ...new Set(paths.map((file) => `n${file}`)),
      ].join('\n');
    }
    return execFileSync(
      'lsof',
      ['-a', '-p', String(row.pid), '-d', 'txt,0', '-Ffn'],
      { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
  } catch (error) {
    // 【補足】読み取り中にプロセスが終了した（競合）だけなら失敗扱いにしない。
    if (!sameProcess(row)) return '';
    throw error;
  }
}
// Freshness bound for discovery. A child is found by walking the table only
// while it is still parented to a captured process (the launcher's product
// outlives its sh parent, npm exec wraps the product under a new process
// group), so an unbounded sweep would have to catch that instant. Both models
// re-walk every second or two anyway, so a 500ms stale snapshot never decides
// what a test sees.
//
// 日本語
// 探索の鮮度の上限。子プロセスをプロセス表の走査で見つけられるのは、それがまだ記録済みプロセスの
// 子としてぶら下がっている間だけである（ランチャーが起動した本体は親の sh より長生きするし、
// npm exec は本体を新しいプロセスグループの下に包む）。そのため、間隔に上限が無い巡回では
// その一瞬を捉え損ねる。どちらのモデルもいずれにせよ 1〜2 秒ごとに走査し直すので、
// 500ms 古いスナップショットがテストの見る結果を左右することはない。
const SWEEP_MS = 500;
// Each probed process costs one fork, and every fork blocks the loop that
// serves the PTY (and the runner adapter's flush) for its duration. The
// launcher tree is 21 processes at its widest; the cap keeps the first sweep
// over a wide npm install short and re-walks the rest on the next interval.
//
// 日本語
// 調べるプロセス 1 つごとに fork が 1 回発生し、各 fork はその間ずっと、PTY（疑似端末）を処理する
// イベントループ（とランナーのアダプターの flush）を止めてしまう。ランチャーのプロセスツリーは最大でも
// 21 プロセスなので、上限 32 により大きな npm install 中の最初の巡回を短く保ち、残りは次の間隔で走査し直す。
// 【補足】execFileSync は同期 API なので、実行中は Node.js のイベントループ全体がブロックされる点に注意。
const SWEEP_PROBES = 32;

// 【補足】pidFile（テスト対象のランチャーが自分の pid を書き込むファイル）を監視し、
// そのプロセスの子孫を 100ms ごとのタイマーで記録し続けるオブザーバーを作る。
// 戻り値のメソッド:
// - poll(): 1 回分の巡回を即座に行う（間引き判定は通る）
// - timing(): 巡回回数・所要時間の統計（テストで fork コストを検証するため）
// - snapshot(): 巡回してから、これまでに記録した全プロセスを返す
// - stop(): タイマーを止め、最後に 1 回巡回し、巡回中に起きたエラー（あれば）を返す
// - cleanup(): 記録したプロセスを子→親の逆順に SIGTERM、5 秒待って残れば SIGKILL、
//   それでも残れば例外を投げる（テストがプロセスを取り残さないことの保証）
export function observe(pidFile: string) {
  const captured = new Map<number, Captured>();
  let error: string | undefined;
  // `polls` counts every walk, a throttled tick included; `sweeps` counts the
  // walks that actually read the process table. The interval bounds sweeps, so
  // a test that asserts on `polls` is measuring the tick, not the sweep.
  //
  // 日本語
  // `polls` は間引かれた tick も含めてすべての walk を数え、`sweeps` は実際にプロセス表を読んだ walk を数える。
  // 間隔の制限がかかるのは sweep の方なので、`polls` に対してアサートするテストは sweep ではなく tick を測っていることになる。
  const timing = { polls: 0, sweeps: 0, totalMs: 0, maxMs: 0 };
  // The timer skips a tick whose predecessor has not returned, so a slow
  // read never stacks forks behind itself.
  // タイマーは、前回の tick がまだ戻っていなければ今回の tick を飛ばす。これにより、遅い読み取りの後ろに fork が積み重なることはない。
  let polling = false;
  let lastSweep = -Infinity;
  let sweepOffset = 0;
  const tick = (): boolean => {
    // The gate runs before anything that forks — the liveness probe included:
    // it costs a `ps -p`, and paying it on every 100ms tick is exactly the
    // cost the throttle exists to avoid on a runner where a fork is slow.
    // この間引き判定（ゲート）は、fork を伴うあらゆる処理（生存確認も含む）より前に行う。
    // 生存確認も `ps -p` 1 回分のコストがかかり、それを 100ms の tick ごとに払うことこそ、
    // fork が遅いランナー（CI マシン）でこの間引きが避けようとしているコストだからである。
    // 【補足】戻り値 true は「実際にプロセス表を走査した（sweep した）」ことを表す。
    if (performance.now() - lastSweep < SWEEP_MS) return false;
    if (!fs.existsSync(pidFile)) return false;
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (!Number.isInteger(pid) || pid < 2) return false;
    const root = captured.get(pid);
    // A dead root cannot gain descendants; walking the table for it only
    // costs forks on the sweep that discovers the exit.
    // 終了した根プロセスに新たな子孫は増えない。それを根にプロセス表を走査しても、終了を見つけた巡回で fork のコストがかかるだけである。
    if (root && !sameProcess(root)) return false;
    try {
      const rows = descendants(pid, { cap: SWEEP_PROBES, offset: sweepOffset });
      for (const row of rows) captured.set(row.pid, row);
      sweepOffset += SWEEP_PROBES;
      return true;
    } finally {
      // Stamp on completion, never on entry: the throttle must bound the gap
      // between sweeps, not start counting while the previous sweep is still
      // forking its way through the table.
      // 時刻の記録は開始時ではなく完了時に行う。間引きは巡回と巡回の「間隔」を制限すべきもので、
      // 前回の巡回がまだ fork しながら表を走査している最中から数え始めてはならない。
      lastSweep = performance.now();
    }
  };
  // 【補足】tick() を 1 回実行し、統計を更新する。例外は投げずに error に保存し、stop() で返す
  // （タイマーのコールバックで例外が出るとプロセス全体が落ちるため、ここで吸収している）。
  const walk = (): void => {
    const started = performance.now();
    try {
      if (tick()) timing.sweeps++;
    } catch (caught) {
      error = String(caught);
    } finally {
      const elapsed = performance.now() - started;
      timing.polls++;
      timing.totalMs += elapsed;
      timing.maxMs = Math.max(timing.maxMs, elapsed);
    }
  };
  const poll = () => {
    // A tick still forking would otherwise stack another walk behind itself.
    // そうしないと、まだ fork 中の tick の後ろに別の walk が積み重なってしまう。
    if (polling) return;
    polling = true;
    try {
      walk();
    } finally {
      polling = false;
    }
  };
  // 【補足】unref() により、このタイマーだけが残っていても Node.js プロセスの終了を妨げない。
  const timer = setInterval(poll, 100);
  timer.unref();
  return {
    poll: walk,
    timing: () => ({ ...timing }),
    snapshot: () => {
      walk();
      return [...captured.values()];
    },
    stop: () => {
      clearInterval(timer);
      walk();
      return error;
    },
    // 【補足】reverse() で「後から見つかったもの（多くは子孫）」から先にシグナルを送る。
    // sameProcess() で確認してから kill するので、pid が別プロセスに再利用されていても誤って殺さない。
    cleanup: async () => {
      clearInterval(timer);
      for (const row of [...captured.values()].reverse())
        if (sameProcess(row)) process.kill(row.pid, 'SIGTERM');
      const end = Date.now() + 5000;
      while (Date.now() < end && [...captured.values()].some(sameProcess))
        await new Promise((resolve) => setTimeout(resolve, 100));
      for (const row of [...captured.values()].reverse())
        if (sameProcess(row)) process.kill(row.pid, 'SIGKILL');
      const killEnd = Date.now() + 5000;
      while (Date.now() < killEnd && [...captured.values()].some(sameProcess))
        await new Promise((resolve) => setTimeout(resolve, 100));
      if ([...captured.values()].some(sameProcess))
        throw new Error('owned process survived TERM5/KILL5');
    },
  };
}
