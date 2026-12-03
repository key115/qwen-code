#!/usr/bin/env node

/**
 * Gate wrapper for `/verify-pr <n> --watch`.
 *
 * The scheduled-task gate runs this in a fresh shell. It does the jobs the bare
 * probe cannot:
 *
 * 1. **Filter.** The probe prints JSON for any transition — a new comment or a
 *    failed check yields `action: "fix"` while the head is unchanged. The
 *    scheduler hands every non-empty gate output to the model, so a watch that
 *    forwards those spends turns on events a verification round does not act
 *    on. Only a moved head (`resync`) and `stop` (merged/closed) pass.
 * 2. **Ownership.** `autofix-pr snapshot --gate` keeps one cursor per PR, so a
 *    second watcher on the same PR consumes the events this one needs — the
 *    first consumer wins and the loser never wakes, including for `stop`. Setup
 *    refuses an existing cursor or prepared state, and reserves the PR in an
 *    ownership file with an atomic create, so two sessions racing a read-only
 *    check cannot both install before either probe has run.
 *
 * Usage:
 *   node verify-pr-watch-gate.mjs <pr> --repo <owner>/<repo> [--cli <qwen>]
 *   node verify-pr-watch-gate.mjs <pr> --check [--claim] [--state-root <dir>]
 *   node verify-pr-watch-gate.mjs <pr> --release [--state-root <dir>]
 *
 * `--check` exits 3 when another consumer owns the PR; `--claim` reserves it.
 *
 * 日本語
 * `/verify-pr <n> --watch`（PR 監視モード）用のゲート（gate）ラッパー。
 *
 * スケジュール実行タスクのゲートは、このスクリプトを毎回新しいシェルで実行する。
 * 素のプローブ（probe = `qwen autofix-pr snapshot --gate`）だけではできない次の仕事を担う:
 *
 * 1. **フィルタ.** プローブはあらゆる状態遷移で JSON を出力する。新しいコメントや
 *    失敗したチェックでも、head（PR の先頭コミット）が変わらないまま `action: "fix"` を返す。
 *    スケジューラは空でないゲート出力をすべてモデル（LLM）に渡すので、それを素通しすると、
 *    検証ラウンドが何もしないイベントのためにターンを消費してしまう。
 *    そこで head が動いた（`resync`）場合と `stop`（マージ／クローズ）だけを通す。
 * 2. **所有権（ownership）.** `autofix-pr snapshot --gate` は PR ごとにカーソルを 1 つしか持たないため、
 *    同じ PR に 2 つ目の監視者がいると、こちらが必要とするイベントを先に消費してしまう。
 *    先に読んだ側が勝ち、負けた側は `stop` を含め二度と起こされない。
 *    そのためセットアップ時には既存のカーソルや準備済みの状態があれば拒否し、さらに
 *    所有権ファイルをアトミックな作成（atomic create）で作って PR を予約する。これにより、
 *    読み取り専用チェックを同時に通過した 2 つのセッションが、どちらのプローブも動く前に
 *    両方インストールしてしまう競合を防ぐ。
 *
 * 使い方（Usage）: 上記英語のとおり。
 *   - `--repo` 付き: プローブを実行し、出力をフィルタして標準出力へ（通常のゲート実行）。
 *   - `--check`: 他の監視者がいないか確認だけする。`--claim` を付けると予約も行う。
 *   - `--release`: 予約を解除する。
 *
 * `--check` は別の消費者がその PR を所有していれば終了コード 3 で終わる。`--claim` は PR を予約する。
 */

// 【補足】このファイルの役割:
// verify-pr スキル（.qwen/skills/verify-pr/SKILL.md）の「--watch」モードで、定期実行される
// ゲートコマンドとして登録されるスクリプト。CLI 側では
// packages/cli/src/serve/routes/session-pr-watches.ts がこのスクリプト名（SCRIPT 定数）と
// 引数形式を前提に PR 監視を組み立てている。
// 処理の流れ:
//   1. 引数解析（parseArgs）
//   2. --release なら所有権ファイルを削除して終了
//   3. --check なら競合ファイルを調べ（--claim なら予約も作り）、競合があれば exit 3
//   4. それ以外は `qwen autofix-pr snapshot --gate` を子プロセスで実行し、
//      resync/stop の JSON だけを標準出力へ流す（空出力 = 「何も起きていない」扱い）
// テストは scripts/tests/verify-pr-watch-gate.test.js。

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { isEntryPoint } from './lib/entry-point.js';

// 【補足】re-export（再エクスポート）。テストなどがこのファイル経由で isEntryPoint を使えるようにしている。
export { isEntryPoint } from './lib/entry-point.js';

/** The probe's action values that justify a model turn. （モデルのターンを使う価値があるプローブの action 値） */
export const PASSING_ACTIONS = new Set(['resync', 'stop']);

/**
 * Keeps the probe's line only when the head moved or the watch must stop.
 * Empty input stays empty; output that is not the probe's JSON is returned
 * unchanged, because swallowing it would hide a probe that changed its shape.
 *
 * 日本語
 * head が動いたか、監視を止めるべき場合だけプローブの出力行を残す。
 * 空の入力は空のまま。プローブの JSON として解釈できない出力はそのまま返す。
 * それを握りつぶすと、プローブの出力形式が変わったことに誰も気づけなくなるため。
 *
 * 【補足】戻り値が空文字列なら main() は何も出力しない。スケジューラは
 * 「出力なし = 今回は何も起きなかった」と解釈し、モデルを起こさない。
 */
export function filterGateOutput(text) {
  const trimmed = text.trim();
  if (trimmed === '') return '';
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
  if (
    parsed &&
    typeof parsed === 'object' &&
    PASSING_ACTIONS.has(parsed.action)
  ) {
    return trimmed;
  }
  return '';
}

/** File names `autofix-pr` uses under `.qwen/tmp` for one PR. （`autofix-pr` が 1 つの PR について `.qwen/tmp` 配下に作るファイル名） */
// 【補足】gate.json はプローブのカーソル、state.json は autofix-pr の準備済み状態。
// どちらかが存在すれば、既に別の監視者（または autofix-pr）がこの PR を扱っているとみなす。
export function ownedStateFiles(prNumber) {
  return [
    `autofix-pr-${prNumber}-gate.json`,
    `autofix-pr-${prNumber}-state.json`,
  ];
}

/**
 * Returns the files that show another consumer already watches this PR, under
 * `<stateRoot>/.qwen/tmp`. An empty array means the watch may install.
 *
 * 日本語
 * `<stateRoot>/.qwen/tmp` 配下で、別の消費者が既にこの PR を監視していることを示す
 * ファイルの一覧を返す。空配列なら監視をインストールしてよい。
 */
export function conflictingStateFiles(stateRoot, prNumber) {
  const tmp = join(stateRoot, '.qwen', 'tmp');
  return ownedStateFiles(prNumber)
    .map((name) => join(tmp, name))
    .filter((path) => existsSync(path));
}

/** This watch's own reservation, distinct from the probe cursor it protects. （この監視自身の予約ファイルのパス。守る対象のプローブカーソルとは別ファイル） */
export function ownershipPath(stateRoot, prNumber) {
  return join(
    stateRoot,
    '.qwen',
    'tmp',
    `verify-pr-watch-${prNumber}.owner.json`,
  );
}

// 【補足】予約ファイルの中身（JSON）を読む。存在しない・壊れている場合は null（例外を投げない）。
export function readOwnership(stateRoot, prNumber) {
  try {
    return JSON.parse(readFileSync(ownershipPath(stateRoot, prNumber), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Reserves the PR for this install. `wx` makes the create atomic, so of two
 * sessions racing here exactly one wins. An existing claim is never taken over:
 * deciding from a timestamp that a claim is stale is itself a race — two
 * sessions can both judge it stale and both write — and a claim left by a dead
 * setup is released explicitly with `--release` instead.
 *
 * 日本語
 * このインストールのために PR を予約する。`wx` フラグ（排他的作成: 既に存在すれば失敗）
 * によりファイル作成がアトミックになるため、ここで競合した 2 つのセッションのうち
 * 必ずちょうど 1 つだけが勝つ。既存の予約は決して奪わない。タイムスタンプから
 * 「この予約は古い（stale）」と判断すること自体が競合を生む — 2 つのセッションが両方とも
 * 古いと判断して両方書き込みうる — ため、途中で死んだセットアップが残した予約は
 * `--release` で明示的に解除する方針にしている。
 *
 * 【補足】戻り値: 成功時 `{ ok: true, path }`、既に予約済みなら
 * `{ ok: false, path, existing }`（existing は既存予約の中身）。EEXIST 以外のエラーは再スローする。
 * `now` は引数にしてあるのでテストで時刻を固定できる。
 */
export function claimOwnership(stateRoot, prNumber, now = Date.now()) {
  const path = ownershipPath(stateRoot, prNumber);
  mkdirSync(join(stateRoot, '.qwen', 'tmp'), { recursive: true });
  const payload = `${JSON.stringify(
    {
      version: 1,
      pr: prNumber,
      claimedAt: new Date(now).toISOString(),
      pid: process.pid,
    },
    null,
    2,
  )}\n`;
  try {
    writeFileSync(path, payload, { flag: 'wx' });
    return { ok: true, path };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return { ok: false, path, existing: readOwnership(stateRoot, prNumber) };
  }
}

/** Drops the reservation; setup failures and task deletion both call this. （予約を解除する。セットアップ失敗時と監視タスク削除時の両方から呼ばれる） */
// 【補足】削除できたら true、元々無ければ（ENOENT）false。それ以外のエラーは再スロー。
export function releaseOwnership(stateRoot, prNumber) {
  try {
    unlinkSync(ownershipPath(stateRoot, prNumber));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

/** Every file that blocks installation: probe state plus a live claim. （インストールを妨げる全ファイル: プローブの状態ファイル＋有効な予約ファイル） */
export function checkConflicts(stateRoot, prNumber) {
  const conflicts = conflictingStateFiles(stateRoot, prNumber);
  const owner = ownershipPath(stateRoot, prNumber);
  if (existsSync(owner)) conflicts.push(owner);
  return conflicts;
}

/** The clone's main worktree, which is where the probe keeps its cursor. （クローンのメイン worktree。プローブはここにカーソルを保存する） */
// 【補足】`git worktree list --porcelain` の最初の `worktree <path>` 行がメイン worktree。
// 追加 worktree から実行されても状態ファイルの置き場所を 1 箇所に揃えるために使う。
// git が失敗した場合（リポジトリ外など）は cwd をそのまま使う。
export function mainWorktree(cwd = process.cwd()) {
  const result = spawnSync('git', ['worktree', 'list', '--porcelain'], {
    cwd,
    encoding: 'utf8',
  });
  if (result.status !== 0) return cwd;
  const first = result.stdout
    .split('\n')
    .find((line) => line.startsWith('worktree '));
  return first ? first.slice('worktree '.length).trim() : cwd;
}

// 【補足】コマンドライン引数を解析する。最初の「-」で始まらない引数を PR 番号とみなす。
// PR 番号が正の整数でなければ usage 付きで例外を投げる。
function parseArgs(argv) {
  const out = {
    pr: null,
    repo: null,
    cli: 'qwen',
    check: false,
    claim: false,
    release: false,
    stateRoot: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') out.check = true;
    else if (arg === '--claim') out.claim = true;
    else if (arg === '--release') out.release = true;
    else if (arg === '--repo') out.repo = argv[++i];
    else if (arg === '--cli') out.cli = argv[++i];
    else if (arg === '--state-root') out.stateRoot = argv[++i];
    else if (!arg.startsWith('-') && out.pr === null) out.pr = Number(arg);
  }
  if (!Number.isInteger(out.pr) || out.pr <= 0) {
    throw new Error(
      'usage: verify-pr-watch-gate.mjs <pr> [--repo <owner>/<repo>] [--cli <qwen>] [--check [--claim]] [--release]',
    );
  }
  // Claiming is a check that also reserves; accepting `--claim` alone would
  // otherwise fall through to the probe path and demand `--repo`.
  // 予約（claim）は「予約もするチェック」である。`--claim` 単独を受け付けると、
  // そのままでは probe 実行の経路に落ちて `--repo` を要求されてしまうため、check を立てる。
  if (out.claim) out.check = true;
  return out;
}

// 【補足】競合を標準エラーに書いて終了コード 3 で終了する。呼び出し側（SKILL.md の手順や
// session-pr-watches.ts）は exit 3 を「既に別の監視者がいる」として扱う。
function refuse(prNumber, conflicts) {
  process.stderr.write(
    `verify-pr watch: PR ${prNumber} already has probe ownership (${conflicts.join(', ')}). ` +
      'One cursor serves one watcher, so installing a second watch here would ' +
      'starve this one of head-moves. Remove the other watch first.\n',
  );
  process.exit(3);
}

// 【補足】エントリーポイント。--release / --check(--claim) / 通常のゲート実行 の 3 経路に分岐する。
function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = args.stateRoot ? resolve(args.stateRoot) : mainWorktree();

  if (args.release) {
    const released = releaseOwnership(root, args.pr);
    process.stderr.write(
      released
        ? `verify-pr watch: released PR ${args.pr}\n`
        : `verify-pr watch: no claim for PR ${args.pr}\n`,
    );
    return;
  }

  if (args.check) {
    // 【補足】--claim 時は、まずプローブ状態ファイルで競合を確認し、次に wx で予約を作る。
    // 予約作成自体がアトミックなので、既存予約の有無はここで改めて判定される。
    if (args.claim) {
      const conflicts = conflictingStateFiles(root, args.pr);
      if (conflicts.length > 0) refuse(args.pr, conflicts);
      const claim = claimOwnership(root, args.pr);
      if (!claim.ok) refuse(args.pr, [claim.path]);
      process.stderr.write(
        `verify-pr watch: claimed PR ${args.pr} at ${claim.path}\n`,
      );
    } else {
      // A read-only check reports an existing claim too; it runs before any
      // install, so it must not look installable just because no probe has
      // written its cursor yet.
      // 読み取り専用チェックでも既存の予約を報告する。このチェックはインストール前に走るので、
      // プローブがまだカーソルを書いていないというだけで「インストール可能」に見えてはならない。
      const conflicts = checkConflicts(root, args.pr);
      if (conflicts.length > 0) refuse(args.pr, conflicts);
    }
    return;
  }

  if (!args.repo) {
    throw new Error(
      '--repo <owner>/<repo> is required unless --check/--release is used',
    );
  }
  // 【補足】プローブ本体（`qwen autofix-pr snapshot <pr> --gate --repo ...`）を同期的に
  // 子プロセスとして実行する。spawnSync は Java の ProcessBuilder + waitFor に近い。
  const probe = spawnSync(
    args.cli,
    ['autofix-pr', 'snapshot', String(args.pr), '--gate', '--repo', args.repo],
    { encoding: 'utf8' },
  );
  if (probe.status !== 0) {
    if (probe.stderr) process.stderr.write(probe.stderr);
    // A failing probe is reported by the scheduler once per streak; its
    // failure must not look like a quiet tick.
    // プローブの失敗は、スケジューラが連続失敗ごとに 1 回報告する。
    // 失敗が「何も起きなかった回（quiet tick）」に見えてはならないので、非 0 で終了する。
    process.exit(probe.status ?? 1);
  }
  const kept = filterGateOutput(probe.stdout ?? '');
  if (kept !== '') process.stdout.write(`${kept}\n`);
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main();
}
