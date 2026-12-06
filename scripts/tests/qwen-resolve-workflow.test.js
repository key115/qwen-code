/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// 【補足】このファイルの役割: .github/workflows/qwen-code-pr-review.yml（PR レビュー/コマンド用ワークフロー）のうち、
// 主に `@qwen-code /resolve` コメントで起動する「マージ競合の自動解決」ジョブ（resolve-pr → publish-resolution）と、
// AI レビュージョブ（review-pr）の安全装置を検証するメタテスト。
// 検証方法は 2 種類:
//   1. YAML テキストを job()/step() で切り出し、重要な文字列（ガード条件、タイムアウト、プロンプト文言等）が
//      正しいジョブ/分岐に「正しい順序で」あることを確認する静的検証。
//   2. run: ブロックのシェルを extractBlock() で抜き出し、gh/git/timeout 等をスタブに差し替えて
//      実際に bash で実行する振る舞い検証（例: review-pr が使う gh ラッパーが閉じた PR や古い head への
//      書き込みを拒否するか）。
// 関連: qwen-autofix.yml（同じ PR への push と競合しないよう並行制御を共有）、qwen-pr-review-workflow.test.js。
// テスト名や本文中の (R11-7) (#10110) 等は過去のレビュー指摘/issue 番号。
//
// 【補足】repoRoot: このテストファイル（scripts/tests/）から 2 階層上＝リポジトリルート。
// ESM には __dirname がないので import.meta.url → fileURLToPath で求める。
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

// Capability probe, not a platform check: the FIFO wedge tests need
// mkfifo(1). vitest.config excludes win32 only, so the merge_group/schedule
// gated test_macos lane runs this suite too, and on a host without mkfifo
// spawnSync('mkfifo', ...) returns ENOENT without throwing, no FIFO is
// ever created, and the wedge assertions would pass for the wrong reason
// (R11-7). Probe PRESENCE, not GNU-ness: BSD mkfifo rejects `--help`, so
// an exit-code probe skipped the coverage on every macOS host although
// macOS ships /usr/bin/mkfifo. With no operand both implementations print
// usage and exit non-zero; only ENOENT means "absent".
// 日本語: プラットフォーム判定ではなく「機能の有無」の確認: FIFO による固まり（wedge）テストには mkfifo(1) が必要。
// vitest.config は win32 だけを除外するので、merge_group/schedule で動く test_macos レーンでもこのスイートが動く。
// mkfifo のないホストでは spawnSync('mkfifo', ...) が例外を投げずに ENOENT を返し、FIFO が作られないまま
// wedge の検証が間違った理由で通ってしまう（R11-7）。GNU かどうかではなく「存在」を調べる: BSD の mkfifo は
// `--help` を拒否するので、終了コードで判定すると /usr/bin/mkfifo がある macOS でも全ホストでスキップされていた。
// オペランドなしならどちらの実装も使い方を表示して非ゼロ終了する。ENOENT だけが「存在しない」を意味する。
// 【補足】FIFO（名前付きパイプ）は書き手がいないと open が永久にブロックする特殊ファイル。これを使って
// 「読み込みにタイムアウトがないとハングする」退行を検出する。
const hasMkfifo = (() => {
  const probe = spawnSync('mkfifo', [], { stdio: 'ignore' });
  return probe.error?.code !== 'ENOENT';
})();

// The review lane exports the production QWEN_CI_REAL_* captures into the
// reviewed agent's environment, and every replay harness below spreads
// process.env: inherited, a capture resolves a replayed
// `"${QWEN_CI_REAL_X:-x}"` read to the REAL utility instead of the
// bin-planted stub — the FIFO wedge tests then pass without a FIFO ever
// being swapped in, and a bound-removing regression ships green on exactly
// the lane the suite is documented to run on (R28-1). Neutralize EVERY
// inherited capture up front (empty reads as unset to the :- fallbacks,
// restoring PATH-stub resolution); the per-harness pins after the spread
// still override. A sweep, not a name list: the next capture production
// adds must not reopen the door.
// 日本語: レビューレーンは本番の QWEN_CI_REAL_*（本物のコマンドのパスを捕捉した変数）をレビュー対象エージェントの
// 環境に export しており、下の再生ハーネスはどれも process.env を展開している。それを継承すると、再生した
// `"${QWEN_CI_REAL_X:-x}"` の読み取りが bin に置いたスタブではなく「本物の」コマンドに解決されてしまう —
// FIFO wedge テストは FIFO が差し込まれないまま通り、上限（bound）を外す退行が、まさにこのスイートが動くと
// 文書化されたレーンで緑のまま出荷される（R28-1）。そこで継承した捕捉変数を「すべて」最初に無効化する
// （空文字は :- フォールバックでは未設定扱いになり、PATH 上のスタブ解決に戻る）。展開後のハーネスごとの指定は
// 引き続き上書きできる。名前の列挙ではなく一括処理（sweep）にしているのは、本番が次に追加する捕捉変数でも
// 穴が再び開かないようにするため。
function neutralizedRealPins() {
  return Object.fromEntries(
    Object.keys(process.env)
      .filter((k) => k.startsWith('QWEN_CI_REAL_'))
      .map((k) => [k, '']),
  );
}

// 【補足】文字列を正規表現内でリテラルとして扱えるよう特殊文字をエスケープする（Java の Pattern.quote 相当）。
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 【補足】ワークフロー YAML テキストから、インデント 2（jobs 直下）の `<name>:` から次の同レベルキーまでを切り出す。
// 見つからなければ空文字（呼び出し側の toContain が失敗して気づける）。
function job(workflow, name) {
  const start = workflow.indexOf(`\n  ${name}:`);
  if (start === -1) {
    return '';
  }
  const nextJob = workflow.slice(start + 1).search(/\n {2}\S/);
  return nextJob === -1
    ? workflow.slice(start)
    : workflow.slice(start, start + 1 + nextJob);
}

// 【補足】section（ジョブのテキスト等）から `- name: '<name>'` のステップを、次の `- name:` か次のジョブまで切り出す。
function step(section, name) {
  const escaped = escapeRegExp(name);
  const match = section.match(
    new RegExp(
      `\\n\\s+- name:\\s*(['"])${escaped}\\1[\\s\\S]*?(?=\\n\\s+- name:\\s*['"]|\\n\\s{2}[a-zA-Z0-9_-]+:|$)`,
    ),
  );
  return match?.[0] ?? '';
}

// The behavioural tests below execute shell sliced out of the workflow's
// `run: |-` blocks; the index guards and the 10-space dedent live in one
// place so a drifted helper cannot silently extract a wrong range.
// 日本語: 下の振る舞いテストは、ワークフローの `run: |-` ブロックから切り出したシェルを実行する。
// インデックスの検証と 10 スペースの字下げ除去を 1 箇所にまとめ、ずれたヘルパーが黙って間違った範囲を
// 抜き出さないようにする。
// 【補足】startMarker〜endMarker の範囲を返す。includeStart/includeEnd でマーカー自体を含めるか選べる。
// マーカーが見つからなければ expect で即失敗する。
function extractBlock(source, startMarker, endMarker, options = {}) {
  const { includeStart = true, includeEnd = true } = options;
  const start = source.indexOf(startMarker);
  const end = source.indexOf(
    endMarker,
    start === -1 ? 0 : start + startMarker.length,
  );
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const sliceStart = includeStart ? start : start + startMarker.length;
  return source
    .slice(sliceStart, includeEnd ? end + endMarker.length : end)
    .replace(/^ {10}/gm, '');
}

// 【補足】review-pr の 'Run review' ステップ内でヒアドキュメント（<<'QWEN_GH_WRAPPER'）として生成される
// gh ラッパースクリプトの本文を取り出す。このラッパーはエージェントが gh で PR に書き込む前に
// 「PR が OPEN か」「head SHA がレビュー対象から動いていないか」を検査する（guard_pr_write）。
function reviewGhWrapper(runStep) {
  return extractBlock(
    runStep,
    'cat > "$proxy_bin/gh" <<\'QWEN_GH_WRAPPER\'\n',
    '\n          QWEN_GH_WRAPPER',
    { includeStart: false, includeEnd: false },
  );
}

// A timeout(1) stub that ENFORCES the bound: the wrapper's salvage marker
// read is a `timeout 5 head -c 128` open, and a lane without GNU coreutils
// (macOS) ships no timeout(1). A bare pass-through is not sufficient: a
// rename-swapped FIFO then blocks the open forever (R8-10).
// 日本語: 上限を「実際に強制する」timeout(1) のスタブ: ラッパーの救済（salvage）マーカーの読み取りは
// `timeout 5 head -c 128` による open であり、GNU coreutils のないレーン（macOS）には timeout(1) がない。
// 単に素通しするだけでは不十分: rename で差し替えられた FIFO が open を永久にブロックしてしまう（R8-10）。
// 【補足】Node で子プロセスを起動し、指定秒数後に SIGKILL して終了コード 124（GNU timeout と同じ）を返す。
function boundedTimeoutStub() {
  const js =
    'const [dur, ...cmd] = process.argv.slice(1);' +
    'const ms = Math.max(0, Number.parseFloat(dur) || 0) * 1000;' +
    'const child = require("child_process").spawn(cmd[0], cmd.slice(1), { stdio: "inherit" });' +
    'let killed = false;' +
    'const timer = setTimeout(() => { killed = true; try { child.kill("SIGKILL"); } catch (e) {} }, ms);' +
    'child.on("exit", (code, signal) => { clearTimeout(timer); process.exit(killed ? 124 : code === null ? (signal ? 137 : 1) : code); });';
  return `#!/bin/bash\nexec "${process.execPath}" -e '${js}' "$@"\n`;
}

// A reader stub (installed as head AND cat) that rename-swaps a FIFO onto
// its target at open time — the window [ -f ] cannot refuse — then blocks
// like a real open (no writer). Only a timeout bound resolves the read;
// shimming both readers keeps the wedge red for a regression back to a
// bare `cat`.
// 日本語: head と cat の両方として置く読み取りスタブで、open の瞬間に対象ファイルを FIFO に rename で差し替える
// （[ -f ] による事前チェックでは防げない時間窓）。その後は本物の open と同様にブロックする（書き手なし）。
// 読み取りを終わらせられるのはタイムアウトの上限だけ。両方の読み取りコマンドを差し替えておくことで、
// 素の `cat` に戻す退行でも wedge テストが赤のままになる。
function swapAtOpenStub() {
  return (
    [
      '#!/bin/bash',
      'for last in "$@"; do :; done',
      'if [ -n "$last" ] && [ -f "$last" ]; then',
      '  rm -f "$last"',
      '  mkfifo "$last"',
      'fi',
      'exec cat "$last"',
    ].join('\n') + '\n'
  );
}

function runReviewGhWrapper(
  runStep,
  args,
  prState,
  currentHead,
  expectedHead = 'head-a',
  // salvageContent: when set, a salvage marker file with that content is
  // created and exported as QWEN_CI_REVIEW_SALVAGE_OK_FILE — the supersede
  // watcher's past-threshold pin (#10110). salvageFifo plants a static
  // FIFO at the marker; swapSalvageOnRead rename-swaps one in at the
  // read's open — the window [ -f ] cannot refuse (R8-10).
  // 日本語: salvageContent: 指定すると、その内容の救済マーカーファイルを作り QWEN_CI_REVIEW_SALVAGE_OK_FILE として
  // export する — supersede（後続 push による置き換え）監視が閾値超えで固定するマーカー（#10110）。
  // salvageFifo はマーカー位置に静的な FIFO を置き、swapSalvageOnRead は読み取りの open 時に FIFO を
  // rename で差し込む — [ -f ] では拒否できない時間窓（R8-10）。
  // 【補足】runReviewGhWrapper の流れ:
  //   1. 一時ディレクトリにラッパー（gh）と偽の本物 gh（real-gh）を書く。real-gh は `pr view` には
  //      FAKE_PR_STATE と FAKE_HEAD_SHA を返し、それ以外の呼び出しは引数を gh.log に記録する。
  //   2. bin/ に timeout スタブ（必要なら head/cat の差し替えスタブ）を置き PATH の先頭にする。
  //   3. ラッパーを args で実行し、終了コード・stderr・gh.log（実際に書き込みが通ったか）を返す。
  //   ラッパーが書き込みを拒否すると終了コード 90 で、gh.log は空のまま。
  { salvageContent, salvageFifo = false, swapSalvageOnRead = false } = {},
) {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'qwen-review-gh-'));
  try {
    const wrapperPath = path.join(tempDir, 'gh');
    const realGhPath = path.join(tempDir, 'real-gh');
    const ghLogPath = path.join(tempDir, 'gh.log');
    let salvagePath = '';
    if (salvageFifo) {
      salvagePath = path.join(tempDir, 'salvage-ok');
      spawnSync('mkfifo', [salvagePath]);
      // A plant that silently failed would let the wedge case pass for
      // the wrong reason (the read of a missing file returns at once).
      // 日本語: FIFO の設置が黙って失敗していると、wedge ケースが間違った理由で通ってしまう
      // （存在しないファイルの読み取りは即座に返るため）。
      expect(statSync(salvagePath).isFIFO()).toBe(true);
    } else if (salvageContent !== undefined) {
      salvagePath = path.join(tempDir, 'salvage-ok');
      writeFileSync(salvagePath, salvageContent);
    }
    writeFileSync(wrapperPath, reviewGhWrapper(runStep));
    writeFileSync(
      realGhPath,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'if [ "${1:-}" = "pr" ] && [ "${2:-}" = "view" ]; then',
        '  printf "%s\\t%s\\n" "${FAKE_PR_STATE:-OPEN}" "${FAKE_HEAD_SHA:-head-a}"',
        '  exit 0',
        'fi',
        'printf "%s\\n" "$*" >> "${FAKE_GH_LOG:?}"',
      ].join('\n'),
    );
    writeFileSync(ghLogPath, '');
    chmodSync(wrapperPath, 0o755);
    chmodSync(realGhPath, 0o755);
    // The marker read is a bounded `timeout 5 head -c 128` open: give the
    // wrapper a bound-enforcing timeout(1) on every lane (macOS ships
    // none) — and the swap head stub when the wedge arm is requested.
    // 日本語: マーカーの読み取りは上限付きの `timeout 5 head -c 128` による open: どのレーンでも上限を強制する
    // timeout(1) をラッパーに与える（macOS には無い）— wedge 分岐を要求されたときは差し替え用の head スタブも。
    const binDir = path.join(tempDir, 'bin');
    mkdirSync(binDir);
    writeFileSync(path.join(binDir, 'timeout'), boundedTimeoutStub());
    chmodSync(path.join(binDir, 'timeout'), 0o755);
    if (swapSalvageOnRead) {
      for (const name of ['head', 'cat']) {
        writeFileSync(path.join(binDir, name), swapAtOpenStub());
        chmodSync(path.join(binDir, name), 0o755);
      }
    }

    const result = spawnSync(wrapperPath, args, {
      encoding: 'utf8',
      // A regression that unbounds the marker read must turn the suite
      // RED on the harness bound, not hang it: spawnSync kills the child
      // at 30s and the status assertions fail on the missing exit.
      // 日本語: マーカー読み取りの上限を外す退行は、スイートをハングさせるのではなくハーネスの上限で「赤」にしなければ
      // ならない: spawnSync は 30 秒で子プロセスを kill し、終了コードがないため status の検証が失敗する。
      timeout: 30_000,
      env: {
        ...process.env,
        // Inherited review-lane captures would route the guard's bounded
        // marker read past the bin timeout/head stubs (R28-1).
        // 日本語: 継承したレビューレーンの捕捉変数があると、ガードの上限付きマーカー読み取りが bin の timeout/head スタブを
        // 迂回してしまう（R28-1）。
        ...neutralizedRealPins(),
        PATH: `${binDir}:${process.env.PATH}`,
        FAKE_GH_LOG: ghLogPath,
        FAKE_HEAD_SHA: currentHead,
        FAKE_PR_STATE: prState,
        QWEN_CI_REAL_GH: realGhPath,
        QWEN_CI_REVIEW_EXPECTED_HEAD_SHA: expectedHead,
        QWEN_CI_REVIEW_PR_NUMBER: '123',
        QWEN_CI_REVIEW_REPO: 'owner/repo',
        ...(salvagePath ? { QWEN_CI_REVIEW_SALVAGE_OK_FILE: salvagePath } : {}),
      },
    });

    return {
      ...result,
      ghLog: readFileSync(ghLogPath, 'utf8'),
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

describe('qwen resolve workflow', () => {
  // 【補足】qwen-code-pr-review.yml の resolve-pr / publish-resolution / review-pr / authorize などの各ジョブを検証する
  // メインのテスト群。resolveJob/reviewJob 等はこの describe の途中（下方）で定義される const だが、
  // it のコールバックは describe 本体の評価後に実行されるので参照できる。
  const workflow = readFileSync(
    path.join(repoRoot, '.github/workflows/qwen-code-pr-review.yml'),
    'utf8',
  );

  it('serialises /resolve against the autofix conflict path on the same PR head', () => {
    // Both jobs merge the base branch and push to the PR's head. They live in
    // different workflows, so a per-workflow concurrency name guards each only
    // against itself. Observed on #7355: /resolve pushed at 03:51, the autofix
    // leg pushed at 04:05 and was rejected `fetch first`, throwing away a full
    // agent run. GitHub concurrency groups are repository-scoped, so an
    // IDENTICAL prefix in both files is what makes them mutually exclusive.
    // 日本語: 両ジョブともベースブランチをマージして PR の head に push する。別々のワークフローにあるので、
    // ワークフローごとの concurrency 名ではそれぞれ自分自身としか排他されない。#7355 で観測: /resolve が 03:51 に push し、
    // autofix 側が 04:05 に push して `fetch first` で拒否され、エージェント実行 1 回分が丸ごと無駄になった。
    // GitHub の concurrency グループはリポジトリ単位なので、両ファイルで「同一の」接頭辞を使うことが相互排他の鍵。
    // 【補足】groupOf() は job の `concurrency: group: '<接頭辞>-${{ ... }}'` から接頭辞部分を正規表現で取り出す。
    const autofix = readFileSync(
      path.join(repoRoot, '.github/workflows/qwen-autofix.yml'),
      'utf8',
    );
    const groupOf = (text, jobName) =>
      job(text, jobName).match(
        /\n {4}concurrency:\n {6}group: '([a-z-]+?)-\$\{\{/,
      )?.[1];

    const resolveLock = groupOf(workflow, 'resolve-pr');
    const autofixLock = groupOf(autofix, 'review-address');
    expect(resolveLock).toBeTruthy();
    // The invariant: renaming one side alone silently re-opens the race, and
    // nothing else in the suite would notice.
    // 日本語: 不変条件: 片方だけ名前を変えると競合が黙って復活し、スイートの他の部分では誰も気づかない。
    expect(autofixLock).toBe(resolveLock);

    // Each side must still key the group on the PR number — a shared prefix
    // with a per-run suffix would serialise nothing.
    // 日本語: どちらもグループのキーに PR 番号を使わなければならない — 共有の接頭辞でも実行ごとの接尾辞だと何も直列化されない。
    expect(job(workflow, 'resolve-pr')).toContain(
      `group: '${resolveLock}-\${{ github.event.issue.number || github.event.inputs.pr_number }}'`,
    );
    expect(job(autofix, 'review-address')).toContain(
      `group: '${autofixLock}-\${{ matrix.target.pr }}'`,
    );
    // Queue, never cancel: the loser of the race must run after the winner and
    // re-check, not be discarded (or discard the winner's in-flight work).
    // 日本語: キャンセルせず順番待ちにする: 競合に負けた側は勝った側の後に実行して再確認すべきで、捨てられたり
    // （勝った側の実行中の作業を捨てたり）してはならない。
    for (const [text, name] of [
      [workflow, 'resolve-pr'],
      [autofix, 'review-address'],
    ]) {
      expect(job(text, name)).toContain('cancel-in-progress: false');
    }
  });

  it('uses the existing PR command workflow', () => {
    // 【補足】/resolve は独立ワークフロー（旧 qwen-fix-conflicts.yml）ではなく、既存の PR コマンド用ワークフローに
    // 統合されていること、およびコメント本文・PR が open であること・authorize ジョブの判定を起動条件にしていることを確認。
    expect(
      existsSync(
        path.join(repoRoot, '.github/workflows/qwen-fix-conflicts.yml'),
      ),
    ).toBe(false);
    expect(workflow).toContain('issue_comment:');
    expect(workflow).toContain("github.event.inputs.command == 'resolve'");
    expect(workflow).toContain('github.event.issue.pull_request');
    expect(workflow).toContain("github.event.issue.state == 'open'");
    expect(workflow).toContain(
      "startsWith(github.event.comment.body, '@qwen-code /resolve')",
    );
    expect(workflow).toContain('needs.authorize.outputs.should_review');
    expect(workflow).not.toContain('authorize-resolve:');
    expect(workflow).toContain(
      "github.event.comment.body == '@qwen-code /resolve'",
    );
  });

  it('cancels in-flight lifecycle reviews when the PR closes', () => {
    // 【補足】PR が閉じられたら実行中のレビューをキャンセルする（トップレベルの concurrency 設定）ことを確認。
    const concurrencyStart = workflow.indexOf('\nconcurrency:');
    const concurrency = workflow.slice(
      concurrencyStart,
      workflow.indexOf('\njobs:', concurrencyStart),
    );

    expect(workflow).toContain("- 'closed'");
    expect(concurrency).toContain("github.event.action == 'closed'");
    expect(concurrency).toContain(
      "format('qwen-pr-review-pr-{0}', github.event.pull_request.number)",
    );
  });

  it('cancels in progress on closed only — synchronize supersede is decided in-run (#10110)', () => {
    const concurrencyStart = workflow.indexOf('\nconcurrency:');
    const concurrency = workflow.slice(
      concurrencyStart,
      workflow.indexOf('\njobs:', concurrencyStart),
    );

    // Verbatim: re-adding `synchronize` here silently reinstates the
    // declarative cancel that discarded a 4h06m review minutes from posting
    // (PR #9729, run 32726618419). A push now queues PENDING in the PR group
    // while the in-flight run's supersede watcher decides KEEP (salvage past
    // the threshold, post against the reviewed head) vs CEDE (end early);
    // `closed` still cancels — a closed PR's review is pointless and its
    // posting is blocked by the OPEN guard anyway.
    // 日本語: 一字一句で固定する: ここに `synchronize` を再追加すると、投稿の数分前だった 4 時間 6 分のレビューを捨てた
    // 宣言的キャンセルが黙って復活する（PR #9729、run 32726618419）。現在は push すると PR グループに PENDING として
    // 並び、実行中の run の supersede 監視が KEEP（閾値を超えていれば救済し、レビューした head に対して投稿）か
    // CEDE（早期終了して譲る）かを決める。`closed` は引き続きキャンセルする — 閉じた PR のレビューは無意味で、
    // どのみち OPEN ガードが投稿を止める。
    expect(concurrency).toContain(
      "cancel-in-progress: \"${{ github.event_name == 'pull_request_target' && github.event.action == 'closed' }}\"",
    );
    // The other half of the model: every CEDE branch relies on a push
    // QUEUING a replacement lifecycle run, which only happens while
    // `synchronize` stays a pull_request_target trigger.
    // 日本語: このモデルのもう半分: CEDE の各分岐は、push によって代わりのライフサイクル run が「キューに入る」ことに
    // 依存しており、それは `synchronize` が pull_request_target のトリガーである間しか起きない。
    // 【補足】ここだけは yaml で parse して on.pull_request_target.types を見ている。
    const types = parse(workflow).on?.pull_request_target?.types ?? [];
    expect(types).toContain('synchronize');
    expect(types).toContain('closed');
  });

  it('listens for /resolve comments', () => {
    // 【補足】`@qwen-code /resolve` ちょうど、または後ろに引数が続く形を受け付け、旧コマンド /fix_conflicts は残っていないこと。
    expect(workflow).toContain(
      "github.event.comment.body == '@qwen-code /resolve'",
    );
    expect(workflow).toContain(
      "startsWith(github.event.comment.body, '@qwen-code /resolve ')",
    );
    expect(workflow).toContain("format('@qwen-code /resolve{0}',");
    expect(workflow).not.toContain('/fix_conflicts');
  });

  it('reports failure paths instead of falling through silently', () => {
    expect(workflow).toContain("- name: 'Report result'");
    expect(workflow).toContain(
      'Qwen Code attempted to resolve merge conflicts but the run did not complete successfully.',
    );
    expect(workflow).toContain('push_failed=false');
    expect(workflow).toContain('push_failed=true');
    expect(workflow).toContain('Check the [workflow run]');
    // Report-skipped-request must run even when the prepare step crashes — its
    // always() gate is what lets the EXIT-trap decision=failed actually report.
    // 日本語: Report skipped request は prepare ステップがクラッシュしても動かなければならない — always() 条件があるからこそ、
    // EXIT トラップが設定した decision=failed が実際に報告される。
    expect(resolveJob).toContain('Report skipped request');
    expect(resolveJob).toContain(
      "always() && (steps.prepare.outputs.decision == 'skip'",
    );
  });

  it('fails unknown conflict detection explicitly', () => {
    // 【補足】競合の有無が判定できない（unknown）ときは黙って進めず、明示的に失敗させることを確認。
    expect(workflow).toContain('if [ "$conflict" = "unknown" ]; then');
    expect(workflow).toContain('Could not determine conflict status');
  });

  it('only resolves conflicts — runs no build, typecheck, lint, test, or install', () => {
    // 【補足】資格情報を持つ resolve-pr ジョブでは PR のコード（npm スクリプトや依存インストール）を実行しない
    // （悪意ある PR のコード実行で資格情報が漏れるのを防ぐ）ことを確認。
    expect(resolveJob).not.toContain('npm run build');
    expect(resolveJob).not.toContain('npm run typecheck');
    expect(resolveJob).not.toContain('npm run lint');
    expect(resolveJob).not.toContain('npm run test');
    expect(resolveJob).not.toContain("- name: 'Install dependencies'");
    expect(resolveJob).not.toContain("- name: 'Refresh dependencies'");
  });

  it('asks the resolution report for what the diff cannot show', () => {
    // Measured before this contract existed: every substantive /resolve
    // summary was a file-by-file inventory that hit the byte cap exactly and
    // stopped mid-word (#2993, #4256, #6206 all ended at 2100 bytes total).
    // The inventory duplicates the diff; what only the resolver knows is the
    // root cause, whether the merge was semantic, and what it could not check.
    // 日本語: この契約ができる前に測定した結果: 実質的な /resolve の要約はどれもファイルごとの一覧で、バイト上限に
    // ちょうど達して単語の途中で途切れていた（#2993、#4256、#6206 はすべて合計 2100 バイトで終わっていた）。
    // 一覧は diff の重複にすぎない。解決者だけが知っているのは、根本原因、マージが意味的（semantic）だったか、
    // 何を確認できなかったか。
    // 【補足】そのため 'Resolve conflicts' ステップのプロンプトに、4000 バイト未満・一覧は最初に削る・
    // 4 つの見出しを書く、という指示が含まれることを確認する。
    const prompt = step(resolveJob, 'Resolve conflicts');
    expect(prompt).toContain('Keep the summary under 4000 bytes');
    expect(prompt).toContain(
      'A file-by-file inventory is the first thing to cut',
    );
    expect(prompt).toContain('**Root cause.**');
    expect(prompt).toContain('**Textual or semantic.**');
    expect(prompt).toContain('**What is load-bearing.**');
    expect(prompt).toContain('**What you could not verify.**');
    // /resolve runs no tests AND may not edit non-conflicted files, so a merge
    // that breaks an untouched test can only be reported, never fixed here.
    // 日本語: /resolve はテストを実行せず、競合していないファイルも編集できないので、手を付けていないテストを壊す
    // マージはここでは報告しかできず、修正はできない。
    expect(prompt).toContain('NON-conflicted test');
    // Project convention for anything posted as a PR comment.
    // 日本語: PR コメントとして投稿するものに対するプロジェクトの慣例（中国語の説明を折りたたみで付ける）。
    expect(prompt).toContain('<summary>中文说明</summary>');
  });

  it('truncates an over-long report visibly, on a character boundary', () => {
    // The report is composed in the publish job.
    // 日本語: レポートは publish ジョブで組み立てられる。
    // 【補足】publish-resolution ジョブから SUMMARY_MAX_BYTES 定義〜append_safe_file() 関数までを正規表現で切り出し、
    // bash で実際に実行して、長すぎるレポートの切り詰め方を検証する。
    const helper = job(workflow, 'publish-resolution').match(
      /(SUMMARY_MAX_BYTES=\d+\n[\s\S]*?append_safe_file\(\) \{[\s\S]*?\n {10}\})/,
    )?.[1];
    expect(helper).toBeTruthy();
    // The instructed limit must sit BELOW the enforced one, or a report that
    // obeys the prompt still gets cut.
    // 日本語: プロンプトで指示する上限（4000）は、強制する上限より「下」でなければならない。
    // そうでないとプロンプトに従ったレポートでも切られてしまう。
    const cap = Number(helper.match(/SUMMARY_MAX_BYTES=(\d+)/)[1]);
    expect(cap).toBeGreaterThan(4000);

    const run = (body) => {
      const dir = mkdtempSync(path.join(tmpdir(), 'resolve-summary-'));
      writeFileSync(path.join(dir, 'address-summary.md'), body);
      const out = spawnSync(
        'bash',
        [
          '-c',
          `${helper.replace(/^ {10}/gm, '')}\nappend_safe_file "$WORKDIR/address-summary.md"`,
        ],
        {
          env: {
            ...process.env,
            WORKDIR: dir,
            RUN_URL: 'https://github.com/test/repo/actions/runs/1',
          },
        },
      );
      rmSync(dir, { recursive: true, force: true });
      expect(out.status).toBe(0);
      return out.stdout;
    };

    // A report inside the budget is passed through whole and unannotated.
    // 日本語: 予算内のレポートはそのまま、注記なしで通す。
    const short = new TextDecoder().decode(
      run('# Merge report\n\nRoot cause: #7351 touched the same chain.\n'),
    );
    expect(short).toContain('Root cause: #7351 touched the same chain.');
    expect(short).not.toContain('truncated at');

    // An over-long one is cut AND says so — the silent stop is the bug.
    // 日本語: 長すぎるものは切った上で「切った」と明記する — 黙って途切れることこそがバグ。
    const long = new TextDecoder().decode(run(`${'x'.repeat(cap + 500)}\n`));
    expect(long).toContain(`truncated at ${cap} bytes`);
    expect(long).toContain('attached to this [workflow run](');

    // The cut lands on a byte boundary, so a multi-byte character straddling
    // it must be dropped rather than emitted as a broken tail. One leading
    // ASCII byte offsets the 3-byte characters so the cap falls INSIDE one —
    // without the offset the cut would land cleanly and prove nothing.
    // 日本語: 切断はバイト境界で行われるので、境界をまたぐマルチバイト文字は壊れた末尾として出力せず捨てなければならない。
    // 先頭に ASCII 1 バイトを置いて 3 バイト文字（'中'）の位置をずらし、上限がちょうど文字の「途中」に来るようにする —
    // ずらさないと切断がきれいに収まり、何も証明できない。
    const wideBuf = run(`x${'中'.repeat(Math.ceil(cap / 3) + 2)}`);
    // Fatal-decode the raw bytes bash emitted: a split multi-byte character
    // would throw here. Re-encoding a JS string first (TextEncoder) can never
    // produce invalid UTF-8, so that round-trip would make this assertion inert.
    // 日本語: bash が出力した生のバイト列を fatal モードでデコードする: マルチバイト文字が分断されていればここで例外になる。
    // 先に JS 文字列を再エンコード（TextEncoder）すると不正な UTF-8 は決して生じないので、その往復ではこの検証が無意味になる。
    expect(() =>
      new TextDecoder('utf-8', { fatal: true }).decode(wideBuf),
    ).not.toThrow();
    const wide = new TextDecoder().decode(wideBuf);
    expect(wide).not.toContain('�');
    expect(wide).toContain(`truncated at ${cap} bytes`);
  });

  it('uses resolve naming for run artifacts', () => {
    // 【補足】成果物名・作業ディレクトリ・結果コメントのマーカーが resolve の命名で統一されている（旧名が残っていない）こと。
    expect(workflow).toContain('qwen-resolve-');
    expect(workflow).toContain('/tmp/qwen-resolve');
    expect(workflow).toContain('<!-- qwen-resolve-result -->');
    expect(workflow).not.toContain('qwen-fix-conflicts');
  });

  it('isolates review agent state per run', () => {
    // 【補足】セルフホストランナーではディレクトリが再利用されるため、エージェントの状態（QWEN_HOME、/tmp/stage-*.md）を
    // 実行ごとに消して作り直し、前回のレビューの残骸が混ざらないようにしていることを確認。
    const cleanStep = step(reviewJob, 'Clean stale agent state');
    const agentStep = step(reviewJob, 'Run review');

    expect(cleanStep).toContain('QWEN_HOME="${RUNNER_TEMP:?}/qwen-home"');
    expect(cleanStep).toContain('rm -rf "$QWEN_HOME"');
    expect(cleanStep).toContain('mkdir -p "$QWEN_HOME"');
    expect(cleanStep).toContain('rm -f /tmp/stage-*.md');
    expect(cleanStep).toContain('echo "stale agent state cleaned"');
    expect(agentStep).toContain("QWEN_HOME: '${{ runner.temp }}/qwen-home'");
  });

  it('allows maintainers to extend review timeout from /review comments', () => {
    // 【補足】`/review --timeout=<分>` や `timeout=<分>` でタイムアウトを延長でき、桁数（3 桁超は拒否）と
    // 上限（リポジトリ変数 QWEN_REVIEW_MAX_TIMEOUT_MINUTES）で検証されることを確認。
    const contextStep = step(reviewJob, 'Resolve PR context');
    const runStep = step(reviewJob, 'Run review');

    expect(reviewJob).toContain(
      "timeout-minutes: '${{ fromJSON(vars.QWEN_REVIEW_JOB_TIMEOUT_MINUTES) }}'",
    );
    expect(contextStep).toContain('DEFAULT_TIMEOUT_MINUTES=180');
    expect(contextStep).toContain('case "$token" in');
    expect(contextStep).toContain('--timeout=*)');
    expect(contextStep).toContain('TIMEOUT_MINUTES="${token#--timeout=}"');
    expect(contextStep).toContain('timeout=*)');
    expect(contextStep).toContain('TIMEOUT_MINUTES="${token#timeout=}"');
    expect(runStep).toContain('if [ "${#TIMEOUT_MINUTES}" -gt 3 ]; then');
    // The cap still comes from the repository variable, but reaches the script
    // through the step's env: the run body must stay free of `${{ }}` or the
    // whole workflow exceeds the 21000-character expression limit and becomes
    // invalid. Both halves are asserted so neither can drift alone.
    // 日本語: 上限値は引き続きリポジトリ変数から来るが、ステップの env 経由でスクリプトに渡す: run 本文に `${{ }}` を
    // 含めてはならない。さもないとワークフロー全体が式の 21000 文字制限を超えて無効になる。
    // 両側（env 定義と run 内の参照）を検証して、片方だけがずれることを防ぐ。
    expect(runStep).toContain('MAX_TIMEOUT_MINUTES="$MAX_TIMEOUT_MINUTES_VAR"');
    expect(runStep).toContain(
      "MAX_TIMEOUT_MINUTES_VAR: '${{ vars.QWEN_REVIEW_MAX_TIMEOUT_MINUTES }}'",
    );
    expect(runStep).toContain(
      'if [ "$TIMEOUT_MINUTES" -gt "$MAX_TIMEOUT_MINUTES" ]; then',
    );
    expect(runStep).toContain(
      'fail "timeout_minutes must not exceed ${MAX_TIMEOUT_MINUTES} minutes"',
    );
    expect(runStep).toContain('QWEN_TIMEOUT="$EFFECTIVE_TIMEOUT_MINUTES"');
    expect(runStep).not.toContain('QWEN_TIMEOUT=$((TIMEOUT_MINUTES - 5))');
  });

  it('tiers the default review timeout by PR size unless overridden', () => {
    const contextStep = step(reviewJob, 'Resolve PR context');
    const runStep = step(reviewJob, 'Run review');

    // The context step records whether the caller chose a timeout explicitly.
    // 日本語: context ステップは、呼び出し側が明示的にタイムアウトを指定したかを記録する。
    expect(contextStep).toContain('TIMEOUT_EXPLICIT=false');
    expect(contextStep).toContain('TIMEOUT_EXPLICIT=true');
    expect(contextStep).toContain('echo "timeout_explicit=$TIMEOUT_EXPLICIT"');
    expect(runStep).toContain(
      "TIMEOUT_EXPLICIT: '${{ steps.context.outputs.timeout_explicit }}'",
    );

    // Auto-tiering only applies without an explicit --timeout, keys off
    // additions + deletions, and never exceeds the QWEN_REVIEW_MAX_TIMEOUT_MINUTES
    // cap: small PRs keep 180, anything larger gets the full cap.
    // 日本語: 自動の段階分け（tiering）は明示的な --timeout がないときだけ適用され、追加行＋削除行で判定し、
    // QWEN_REVIEW_MAX_TIMEOUT_MINUTES の上限は決して超えない: 小さい PR（300 行以下）は 180 分、それ以外は上限いっぱい。
    expect(runStep).toContain('EFFECTIVE_TIMEOUT_MINUTES="$TIMEOUT_MINUTES"');
    expect(runStep).toContain(
      'if [ "${TIMEOUT_EXPLICIT:-false}" != "true" ]; then',
    );
    expect(runStep).toContain('--json additions,deletions');
    expect(runStep).toContain('if [ -n "$PR_SIZE_LINES" ]; then');
    expect(runStep).toContain('if [ "$PR_SIZE_LINES" -le 300 ]; then');
    // The size guard must WRAP the comparison it protects: swapping the two
    // ifs keeps both texts present while an empty PR_SIZE_LINES (a failed
    // size lookup) hits the bare integer test and silently gets the cap.
    // 日本語: サイズのガードは、それが守る比較を「包んで」いなければならない: 2 つの if を入れ替えても両方の文字列は
    // 存在したままだが、空の PR_SIZE_LINES（サイズ取得の失敗）が素の整数比較に当たって黙って上限値になってしまう。
    // 【補足】そのため if [ -n ...] から次の else までを切り出し、その中に -le 300 の比較があることを確認する。
    const sizeGuardStart = runStep.indexOf('if [ -n "$PR_SIZE_LINES" ]; then');
    expect(sizeGuardStart).toBeGreaterThan(-1);
    const sizeGuardArm = runStep.slice(
      sizeGuardStart,
      runStep.indexOf('else', sizeGuardStart),
    );
    expect(sizeGuardArm).toContain('if [ "$PR_SIZE_LINES" -le 300 ]; then');
    expect(runStep).toContain('EFFECTIVE_TIMEOUT_MINUTES=180');
    expect(runStep).toContain(
      'EFFECTIVE_TIMEOUT_MINUTES="$MAX_TIMEOUT_MINUTES_VAR"',
    );
    expect(runStep).toContain(
      "MAX_TIMEOUT_MINUTES_VAR: '${{ vars.QWEN_REVIEW_MAX_TIMEOUT_MINUTES }}'",
    );
    // Slice the small-PR arm so a swap of the two assignments between the
    // branches fails: unordered containment keeps both texts present.
    // 日本語: 小さい PR 側の分岐を切り出し、2 つの代入が分岐間で入れ替わったら失敗するようにする:
    // 順序を問わない包含チェックだけでは両方の文字列が存在したままになる。
    const smallPrStart = runStep.indexOf(
      'if [ "$PR_SIZE_LINES" -le 300 ]; then',
    );
    expect(smallPrStart).toBeGreaterThan(-1);
    const smallPrArm = runStep.slice(
      smallPrStart,
      runStep.indexOf('else', smallPrStart),
    );
    expect(smallPrArm).toContain('EFFECTIVE_TIMEOUT_MINUTES=180');
    expect(smallPrArm).not.toContain('MAX_TIMEOUT_MINUTES_VAR');
    expect(runStep).not.toContain('EFFECTIVE_TIMEOUT_MINUTES=210');
    expect(runStep).toContain(
      'echo "effective_timeout_minutes=$EFFECTIVE_TIMEOUT_MINUTES"',
    );
    // Every check above is order-independent containment: pin that both
    // tiering writes precede both consumers, or a block moved below its
    // consumer keeps the suite green while non-small PRs run on the
    // pre-tier budget (the exact incident this feature exists for).
    // 日本語: ここまでの検証はすべて順序を問わない包含チェック: 段階分けの両方の書き込みが、両方の利用箇所より前にあることを
    // 固定する。さもないと、ブロックが利用箇所の下に移動してもスイートは緑のまま、小さくない PR が段階分け前の予算で
    // 動いてしまう（まさにこの機能が生まれるきっかけになった障害）。
    const tierInit = runStep.indexOf(
      'EFFECTIVE_TIMEOUT_MINUTES="$TIMEOUT_MINUTES"',
    );
    const tierStart = runStep.indexOf(
      'if [ "${TIMEOUT_EXPLICIT:-false}" != "true" ]; then',
    );
    for (const consumer of [
      runStep.indexOf('QWEN_TIMEOUT="$EFFECTIVE_TIMEOUT_MINUTES"'),
      runStep.indexOf(
        'echo "effective_timeout_minutes=$EFFECTIVE_TIMEOUT_MINUTES"',
      ),
    ]) {
      expect(tierInit).toBeLessThan(consumer);
      expect(tierStart).toBeLessThan(consumer);
    }
  });

  it('tells maintainers how to retry timed-out reviews with more time', () => {
    // 【補足】レビューがタイムアウト（終了コード 137 = SIGKILL 等）したとき、失敗種別 failure_kind を出力し、
    // フォールバックコメントで「上限未満なら --timeout=上限で再実行を」「上限なら既に最大を使った」と
    // 適切な復旧方法を案内することを、分岐ごとに切り出して検証する。
    const runStep = step(reviewJob, 'Run review');
    const fallbackStep = step(reviewJob, 'Post fallback comment on failure');

    expect(runStep).toContain('failure_kind=$kind');
    expect(runStep).toContain("OUTCOME='timeout'");
    expect(runStep).toContain(
      'REASON="Qwen review timed out after ${attempt_timeout} seconds (of the ${QWEN_TIMEOUT}-minute budget)."',
    );
    expect(runStep).toContain('[ "$qwen_status" -eq 137 ]');
    expect(fallbackStep).toContain('failure() &&');
    expect(fallbackStep).toContain(
      'FAILURE_KIND: "${{ steps.review.outputs.failure_kind || \'\' }}"',
    );
    expect(fallbackStep).toContain('TIMEOUT_MINUTES:');
    expect(fallbackStep).toContain(
      "TIMEOUT_MINUTES: '${{ steps.review.outputs.effective_timeout_minutes || steps.context.outputs.timeout_minutes }}'",
    );
    expect(fallbackStep).toContain(
      'MAX_TIMEOUT_MINUTES="${{ vars.QWEN_REVIEW_MAX_TIMEOUT_MINUTES }}"',
    );
    expect(fallbackStep).toContain('if [ "$FAILURE_KIND" = "timeout" ]; then');
    // Slice the below-max arm so a transposition of the two bodies fails:
    // unordered containment keeps both texts present in the wrong arms.
    // Search for the else from the arm start so an unrelated earlier if/else
    // in this step cannot invert the slice.
    // 日本語: 上限未満の分岐を切り出し、2 つの本文が入れ替わったら失敗するようにする: 順序を問わない包含チェックでは
    // 両方の文字列が間違った分岐にあっても存在したままになる。else は分岐の開始位置から探すので、このステップ内の
    // 無関係な前方の if/else によって切り出しが逆転することはない。
    const belowMaxStart = fallbackStep.indexOf(
      'if [ "$TIMEOUT_MINUTES" -lt "$MAX_TIMEOUT_MINUTES" ]; then',
    );
    expect(belowMaxStart).toBeGreaterThan(-1);
    const belowMaxArm = fallbackStep.slice(
      belowMaxStart,
      fallbackStep.indexOf('else', belowMaxStart),
    );
    expect(belowMaxArm).toContain(
      '@qwen-code /review --timeout=${MAX_TIMEOUT_MINUTES}',
    );
    expect(belowMaxArm).not.toContain('This run already used the maximum');
    // Symmetric slice for the at-max arm: it is an adjacent body= assignment
    // in the same if-chain as the quota branch, the exact transposition class
    // the belowMaxArm slice catches.
    // 日本語: 上限到達側の分岐も対称的に切り出す: これは quota 分岐と同じ if 連鎖内で隣り合う body= 代入であり、
    // まさに belowMaxArm の切り出しが検出する「入れ替わり」の類型。
    const atMaxStart = fallbackStep.indexOf('else', belowMaxStart);
    expect(atMaxStart).toBeGreaterThan(-1);
    // Line-anchored end: a bare indexOf('fi') stops at the first word
    // CONTAINING "fi" ("specified", "notification"), silently truncating the
    // arm and giving the not-toContain below a vacuous pass.
    // 日本語: 行頭に固定した終端: 素の indexOf('fi') だと "fi" を「含む」最初の単語（"specified"、"notification"）で止まり、
    // 分岐を黙って短く切り、下の not.toContain を中身のない合格にしてしまう。
    const atMaxEnd = fallbackStep.slice(atMaxStart).search(/\n\s*fi\b/);
    expect(atMaxEnd).toBeGreaterThan(-1);
    const atMaxArm = fallbackStep.slice(atMaxStart, atMaxStart + atMaxEnd);
    expect(atMaxArm).toContain(
      'This run already used the maximum ${MAX_TIMEOUT_MINUTES} minute timeout.',
    );
    expect(atMaxArm).not.toContain('/review --timeout=');
    // The quota branch carries its own recovery advice; pin it to its arm.
    // 日本語: quota（モデル利用枠の枯渇）分岐には独自の復旧案内がある。それをその分岐に固定する。
    const quotaStart = fallbackStep.indexOf(
      'elif [ "$FAILURE_KIND" = "quota" ]; then',
    );
    expect(quotaStart).toBeGreaterThan(-1);
    const quotaArm = fallbackStep.slice(
      quotaStart,
      fallbackStep.indexOf('else', quotaStart),
    );
    expect(quotaArm).toContain(
      '**Qwen Code review paused — model quota exhausted.**',
    );
    // The branch CONDITION, not just both branch bodies: with both bodies
    // pinned as substrings, any comparison flip (-ge/-gt/-le) keeps both
    // strings present and ships the wrong recovery advice on every timeout.
    // 日本語: 両分岐の本文だけでなく分岐の「条件」も固定する: 両本文を部分文字列として固定しても、比較演算子の反転
    // （-ge/-gt/-le）では両方の文字列が残ったまま、毎回のタイムアウトで間違った復旧案内を出してしまう。
    expect(fallbackStep).toContain(
      'if [ "$TIMEOUT_MINUTES" -lt "$MAX_TIMEOUT_MINUTES" ]; then',
    );
    expect(fallbackStep).toContain('**Qwen Code review timed out.**');
    // The comment must come AFTER all three arms: containment holds wherever
    // the line sits, so a move into one arm would silently drop the others.
    // 日本語: コメント投稿は 3 つの分岐「すべての後」になければならない: 包含チェックはその行がどこにあっても成り立つので、
    // ある分岐の中に移動すると他の分岐では黙って投稿されなくなる。
    const genericBodyStart = fallbackStep.indexOf(
      '**Qwen Code review did not complete successfully.**',
    );
    expect(genericBodyStart).toBeGreaterThan(-1);
    const commentStart = fallbackStep.indexOf('gh pr comment "$PR_NUMBER"');
    expect(commentStart).toBeGreaterThan(genericBodyStart);
    // The wiring that delivers every body pinned above: pointing the command
    // at a different variable posts text none of these assertions protect.
    // 日本語: 上で固定した各本文を届ける配線: コマンドが別の変数を指すと、どの検証も守っていない文章が投稿されてしまう。
    expect(fallbackStep).toContain('--body "$body"');
    expect(fallbackStep).not.toContain(
      '_Qwen Code review did not complete successfully:',
    );
  });

  it('skips stale automatic review runs before invoking qwen', () => {
    // 【補足】自動レビュー（pull_request_target）では、qwen を起動する前に PR の現在の head とイベントの head を比較し、
    // 既に新しい push があれば古いレビューを実行せず exit 0 でスキップすることを確認（無駄な実行と古い指摘の投稿を防ぐ）。
    const runStep = step(reviewJob, 'Run review');
    const staleHeadStart = runStep.indexOf(
      'if [ "$EVENT_NAME" = "pull_request_target" ]; then',
    );
    // Without this, a reworded guard makes `indexOf` return -1 and the slice
    // below silently degrades instead of failing.
    // 日本語: これがないと、ガードの文言が変わったときに `indexOf` が -1 を返し、下の切り出しが失敗せず黙って劣化する。
    expect(staleHeadStart).toBeGreaterThan(-1);
    const staleHeadCheck = runStep.slice(
      staleHeadStart,
      runStep.indexOf('PROMPT="/review ${REVIEW_URL}"'),
    );

    // Both context values arrive as step env so the run body carries no
    // `${{ }}` — see the expression-length test in
    // qwen-pr-review-workflow.test.js for why that is load-bearing.
    // 日本語: どちらのコンテキスト値もステップの env として渡すので、run 本文に `${{ }}` は含まれない —
    // それが重要な理由は qwen-pr-review-workflow.test.js の式長テストを参照。
    expect(runStep).toContain("EVENT_NAME: '${{ github.event_name }}'");
    expect(runStep).toContain(
      "EVENT_HEAD_SHA: '${{ github.event.pull_request.head.sha }}'",
    );
    expect(staleHeadCheck).toContain(
      'if [ "$CURRENT_HEAD_SHA" != "$EVENT_HEAD_SHA" ]; then',
    );
    expect(runStep).toContain(
      'PR_DATA="$(gh pr view "$PR_NUMBER" --repo "$REPO" --json state,headRefOid --jq \'[.state, .headRefOid] | @tsv\')"',
    );
    expect(runStep).toContain(
      'IFS=$\'\\t\' read -r PR_STATE CURRENT_HEAD_SHA <<< "$PR_DATA"',
    );
    expect(staleHeadCheck).toContain(
      'Skipping stale review run: event head ${EVENT_HEAD_SHA} is no longer current',
    );
    expect(staleHeadCheck).toContain('exit 0');
  });

  it('guards PR review publication against closed or stale PRs', () => {
    // 【補足】gh ラッパー内の guard_pr_write() が、レビュー/コメント系の API パス（reviews、comments）への書き込み時に
    // PR の状態と head を検査すること、フォールバックコメント側も同じ検査をすることを文字列で確認する。
    const runStep = step(reviewJob, 'Run review');
    const fallbackStep = step(reviewJob, 'Post fallback comment on failure');

    expect(runStep).toContain('guard_pr_write()');
    expect(runStep).toContain(
      'Blocked PR write: PR #${pr_number} is ${state}.',
    );
    expect(runStep).toContain(
      'Blocked PR write: PR #${pr_number} moved from ${expected_head} to ${current_head}.',
    );
    expect(runStep).toContain('repos/*/pulls/*/reviews');
    expect(runStep).toContain('repos/*/pulls/*/comments');
    expect(runStep).toContain('repos/*/issues/*/comments');
    expect(runStep).toContain('repos/*/issues/comments/*');
    expect(runStep).toContain('QWEN_CI_REVIEW_REPO="$REPO"');
    expect(runStep).toContain('QWEN_CI_REVIEW_PR_NUMBER="$PR_NUMBER"');
    expect(runStep).toContain(
      'QWEN_CI_REVIEW_EXPECTED_HEAD_SHA="$EXPECTED_HEAD_SHA"',
    );
    expect(runStep).toContain('echo "expected_head_sha=$EXPECTED_HEAD_SHA"');
    expect(fallbackStep).toContain('EXPECTED_HEAD_SHA:');
    expect(fallbackStep).toContain(
      'Skipping fallback comment: PR #${PR_NUMBER} is ${pr_state}.',
    );
    expect(fallbackStep).toContain(
      'Skipping fallback comment: PR #${PR_NUMBER} moved from ${EXPECTED_HEAD_SHA} to ${current_head}.',
    );
  });

  it('blocks wrapped gh review writes when the PR is closed or stale', () => {
    // 【補足】ラッパーを実際に動かす振る舞いテスト: PR が CLOSED、または head が head-a → head-b に動いた場合、
    // 終了コード 90 で拒否し、本物の gh（gh.log）には何も届かないことを確認。
    const runStep = step(reviewJob, 'Run review');
    const closedReview = runReviewGhWrapper(
      runStep,
      ['api', 'repos/owner/repo/pulls/123/reviews', '--input', 'review.json'],
      'CLOSED',
      'head-a',
    );
    expect(closedReview.status).toBe(90);
    expect(closedReview.stderr).toContain(
      'Blocked PR write: PR #123 is CLOSED',
    );
    expect(closedReview.ghLog).toBe('');

    const staleSummary = runReviewGhWrapper(
      runStep,
      [
        'api',
        'repos/owner/repo/issues/comments/456',
        '--method',
        'PATCH',
        '--input',
        'summary.json',
      ],
      'OPEN',
      'head-b',
    );
    expect(staleSummary.status).toBe(90);
    expect(staleSummary.stderr).toContain(
      'Blocked PR write: PR #123 moved from head-a to head-b',
    );
    expect(staleSummary.ghLog).toBe('');
  });

  it('lets a salvage-armed run post against its reviewed head after a move (#10110)', () => {
    const runStep = step(reviewJob, 'Run review');
    // The marker content must equal the head this run reviewed
    // (EXPECTED_HEAD_SHA): the supersede watcher pins it there, so a stale
    // marker left by another run on the reused runner can never match.
    // 日本語: マーカーの内容は、この run がレビューした head（EXPECTED_HEAD_SHA）と一致しなければならない:
    // supersede 監視がそこに固定するので、再利用されたランナー上で別の run が残した古いマーカーは決して一致しない。
    // 【補足】救済（salvage）: レビュー中に push があっても、閾値を超えて進んだレビューは捨てずに「レビューした head」に
    // 対して投稿を許可する仕組み（#10110）。
    const salvaged = runReviewGhWrapper(
      runStep,
      ['api', 'repos/owner/repo/pulls/123/reviews', '--input', 'review.json'],
      'OPEN',
      'head-b',
      'head-a',
      { salvageContent: 'head-a' },
    );
    expect(salvaged.status).toBe(0);
    expect(salvaged.stderr).toContain('PR write allowed (salvage)');
    expect(salvaged.ghLog).toContain(
      'api repos/owner/repo/pulls/123/reviews --input review.json',
    );

    // Wrong pin — a marker for some other head blocks exactly as before.
    // 日本語: 固定先が違う — 別の head 向けのマーカーでは、従来どおりブロックされる。
    const wrongPin = runReviewGhWrapper(
      runStep,
      ['api', 'repos/owner/repo/pulls/123/reviews', '--input', 'review.json'],
      'OPEN',
      'head-b',
      'head-a',
      { salvageContent: 'head-z' },
    );
    expect(wrongPin.status).toBe(90);
    expect(wrongPin.stderr).toContain(
      'Blocked PR write: PR #123 moved from head-a to head-b',
    );
    expect(wrongPin.ghLog).toBe('');

    // Salvage never overrides the OPEN check: a closed PR stays blocked.
    // 日本語: 救済が OPEN チェックを上書きすることはない: 閉じた PR はブロックされたまま。
    const closedSalvage = runReviewGhWrapper(
      runStep,
      ['api', 'repos/owner/repo/pulls/123/reviews', '--input', 'review.json'],
      'CLOSED',
      'head-b',
      'head-a',
      { salvageContent: 'head-a' },
    );
    expect(closedSalvage.status).toBe(90);
    expect(closedSalvage.stderr).toContain(
      'Blocked PR write: PR #123 is CLOSED',
    );
    expect(closedSalvage.ghLog).toBe('');
  });

  it.skipIf(!hasMkfifo)(
    'bounds the salvage marker read on the posting path (#10110)',
    () => {
      const runStep = step(reviewJob, 'Run review');
      // R8-10: the escape's marker read is one timeout-bounded, size-capped
      // open. A FIFO rename-swapped in at open time — or planted statically —
      // must fail CLOSED to the block inside the bound: an unbounded open
      // wedges the posting path forever, the attempt budget bleeds out, and
      // the salvage-armed cede then discards a finished review with no
      // failure signal at all.
      // 日本語: R8-10: 例外経路でのマーカー読み取りは、タイムアウトで上限を設けサイズも制限した 1 回の open。
      // open の瞬間に rename で差し込まれた FIFO — あるいは静的に置かれた FIFO — は、上限内で「ブロック側」に
      // 倒れ（fail closed）なければならない: 上限のない open は投稿経路を永久に固まらせ、試行の予算を使い果たし、
      // その後の救済付き CEDE が完成済みのレビューを失敗の兆候もなく捨ててしまう。
      const wedged = runReviewGhWrapper(
        runStep,
        ['api', 'repos/owner/repo/pulls/123/reviews', '--input', 'review.json'],
        'OPEN',
        'head-b',
        'head-a',
        { salvageContent: 'head-a', swapSalvageOnRead: true },
      );
      expect(wedged.status).toBe(90);
      expect(wedged.stderr).toContain(
        'Blocked PR write: PR #123 moved from head-a to head-b',
      );
      expect(wedged.ghLog).toBe('');

      const fifo = runReviewGhWrapper(
        runStep,
        ['api', 'repos/owner/repo/pulls/123/reviews', '--input', 'review.json'],
        'OPEN',
        'head-b',
        'head-a',
        { salvageFifo: true },
      );
      expect(fifo.status).toBe(90);
      expect(fifo.stderr).toContain(
        'Blocked PR write: PR #123 moved from head-a to head-b',
      );
      expect(fifo.ghLog).toBe('');
    },
  );

  it('allows wrapped gh review writes when the PR is still current', () => {
    // 【補足】正常系: PR が OPEN で head も変わっていなければ書き込みが本物の gh に届くことを確認（ガードが過剰に拒否しないこと）。
    const runStep = step(reviewJob, 'Run review');
    const currentSummary = runReviewGhWrapper(
      runStep,
      [
        'api',
        'repos/owner/repo/issues/123/comments',
        '--method',
        'POST',
        '--input',
        'summary.json',
      ],
      'OPEN',
      'head-a',
    );

    expect(currentSummary.status).toBe(0);
    expect(currentSummary.ghLog).toContain(
      'api repos/owner/repo/issues/123/comments --method POST --input summary.json',
    );
  });

  // Whole-file `toContain` cannot tell which job a guard lives on. Slice the
  // resolve-pr job so these assertions fail if a future edit drops a guard
  // specifically from the credentialed conflict-resolution path. Bound the slice
  // at the next top-level job so a job added after resolve-pr can't leak its
  // strings in and mask a guard removed from resolve-pr itself. Match a line
  // indented exactly two spaces; `indexOf('\n  ')` would wrongly stop at the
  // first 4-space-indented line inside the job.
  //
  // 日本語
  // ファイル全体に対する `toContain` では、ガードがどのジョブにあるかを区別できない。resolve-pr ジョブだけを
  // 切り出すことで、将来の編集が認証情報付き（credentialed）の競合解決経路からガードを落とした場合に
  // これらの検証が失敗するようにする。切り出しは次のトップレベルジョブで止め、resolve-pr の後に追加された
  // ジョブの文字列が混入して、resolve-pr 自体から消えたガードを覆い隠すことがないようにする。
  // インデントがちょうど 2 スペースの行にマッチさせること。`indexOf('\n  ')` だとジョブ内で最初に現れる
  // 4 スペース字下げ行で誤って止まってしまう。
  // 【補足】ここは describe 本体の途中で const を定義しているため、上方の it でもこれらを参照できる
  // （it のコールバックは describe 本体の評価がすべて終わってから実行される）。
  const resolveJobStart = workflow.indexOf('\n  resolve-pr:');
  const nextJob = workflow.slice(resolveJobStart + 1).search(/\n {2}\S/);
  const resolveJob =
    nextJob === -1
      ? workflow.slice(resolveJobStart)
      : workflow.slice(resolveJobStart, resolveJobStart + 1 + nextJob);
  // The credentialed half of /resolve — verification, push, result comment —
  // lives in its own job on a runner that never executed the agent.
  // 日本語: /resolve のうち認証情報を使う後半（検証・push・結果コメント）は、エージェントを一度も実行していない
  // ランナー上の独立したジョブ（publish-resolution）にある。
  // 【補足】エージェントは --yolo（全ツール自動承認）で動くため、そのランナーは汚染されている前提で扱う設計。
  const publishJob = job(workflow, 'publish-resolution');
  const reviewJob = job(workflow, 'review-pr');
  const delayAutomaticReviewJob = job(workflow, 'delay-automatic-review');
  const authorizeJob = job(workflow, 'authorize');
  const precheckJob = job(workflow, 'precheck-pr');

  it('keeps closed PR events from running precheck or authorize jobs', () => {
    // 【補足】PR が close されたイベントで事前チェック/認可ジョブが走らない（無駄な実行やレビュー開始を防ぐ）ことを検証。
    expect(precheckJob).toContain("github.event.action != 'closed'");
    expect(authorizeJob).toContain("github.event.action != 'closed'");
  });

  it('keeps automatic review jobs cancellable by concurrency', () => {
    // 【補足】GitHub Actions の if: で `always()` を使うとジョブはキャンセルされても実行され続ける。
    // 新しい push で古い自動レビューを concurrency によって取り消せるよう、`!cancelled()` を使い
    // `always()` を使っていないことを各ジョブで確認する。
    for (const lifecycleJob of [
      authorizeJob,
      delayAutomaticReviewJob,
      reviewJob,
    ]) {
      expect(lifecycleJob).toContain('!cancelled() &&');
      expect(lifecycleJob).not.toContain('\n      always() &&');
    }
  });

  it('does not require fork PR authors to have write permission for automatic review', () => {
    const authorizeStep = step(
      authorizeJob,
      'Check principal write permission',
    );
    // 【補足】フォーク PR の作者は通常リポジトリへの write 権限を持たない。自動レビューで PR 作者の権限を要求すると
    // 外部コントリビューターの PR がレビューされなくなるため、検証内容は:
    //   1. precheck-pr が allow_triage を出したときに authorize が動く
    //   2. review_requested（レビュー依頼）ではレビューを依頼した人（SENDER）を権限確認の主体にし、
    //      その分岐内で即 should_review=true にしたり exit 0 したりしない
    //   3. pull_request_target（自動レビュー）は同一リポジトリ/precheck ゲートを通過したら許可する
    //   4. PR_AUTHOR を権限確認の主体にしない

    expect(authorizeJob).toContain(
      "needs.precheck-pr.outputs.decision == 'allow_triage'",
    );
    expect(authorizeStep).toMatch(
      /if \[ "\$PR_ACTION" = "review_requested" \]; then\s+principal="\$SENDER"/,
    );
    const reviewRequestedStart = authorizeStep.indexOf(
      'if [ "$PR_ACTION" = "review_requested" ]; then',
    );
    expect(reviewRequestedStart).toBeGreaterThan(-1);
    const reviewRequestedBranch = authorizeStep.slice(
      reviewRequestedStart,
      authorizeStep.indexOf('else', reviewRequestedStart),
    );
    expect(reviewRequestedBranch).toContain('principal="$SENDER"');
    expect(reviewRequestedBranch).not.toContain(
      'echo "should_review=true" >> "$GITHUB_OUTPUT"',
    );
    expect(reviewRequestedBranch).not.toContain('exit 0');
    expect(authorizeStep).toContain('pull_request_target)');
    expect(authorizeStep).toContain(
      'Automatic PR review allowed for PR #${PR_NUMBER} after same-repo/precheck gate.',
    );
    expect(authorizeStep).toContain(
      'echo "should_review=true" >> "$GITHUB_OUTPUT"',
    );
    expect(authorizeStep).not.toContain('principal="$PR_AUTHOR"');
  });

  it('keeps the authorization and scope guards on the /resolve lane', () => {
    // /resolve must require write+ permission before any credentialed push;
    // the publish job inherits that gate through `needs`.
    // 日本語: /resolve は認証情報付きの push より前に write 以上の権限を要求しなければならない。
    // publish ジョブは `needs` を通じてそのゲートを引き継ぐ。
    expect(resolveJob).toContain(
      "needs.authorize.outputs.should_review == 'true'",
    );
    expect(publishJob).toContain("needs: ['resolve-pr']");
    // Fork PRs are supported: the head is fetched through refs/pull/N/head and
    // the resolved branch is pushed back to the PR's head repository.
    // 日本語: フォーク PR にも対応する: head は refs/pull/N/head 経由で取得し、解決済みブランチは PR の head リポジトリに push し返す。
    expect(resolveJob).toContain('refs/pull/${PR_NUMBER}/head');
    expect(publishJob).toContain('refs/pull/${PR_NUMBER}/head');
    expect(publishJob).toContain('github.com/${HEAD_REPO}.git');
    // Out-of-scope edits (prompt-injection symptom) fail closed.
    // 日本語: 範囲外のファイル編集（プロンプトインジェクションの兆候）は安全側に失敗（fail closed）させる。
    expect(publishJob).toContain(
      'Agent modified files outside the conflict set',
    );
    // The push only happens through the credentialed publish job, SHA-pinned:
    // the bare flag would allow any force-push regardless of the remote's current
    // state, defeating the concurrent-update guard.
    // 日本語: push は認証情報付きの publish ジョブからだけ、SHA を固定して行う: 素の --force-with-lease フラグだと
    // リモートの現状に関係なく強制 push を許してしまい、同時更新ガードが無意味になる。
    // 【補足】`--force-with-lease=<ref>:<期待SHA>` はリモートの ref が期待 SHA のときだけ上書きする（楽観ロックに近い）。
    expect(publishJob).toContain('--force-with-lease="refs/heads/');
    expect(publishJob).toContain(':${HEAD_SHA}"');
    expect(resolveJob).not.toContain('--force-with-lease');
  });

  it('fetches the PR head into a collision-free local ref', () => {
    // 【補足】PR の head を refs/remotes/origin/<head_ref> に取得すると、ベースと同名のブランチ（例: フォークの main）
    // で既存の追跡 ref と衝突しうる。PR 番号入りの専用 ref（qwen-resolve/pr-N/head）に取得していることを確認する。
    expect(resolveJob).toContain(
      'head_fetch_ref="refs/remotes/origin/qwen-resolve/pr-${PR_NUMBER}/head"',
    );
    expect(resolveJob).toContain(
      '"+refs/pull/${PR_NUMBER}/head:${head_fetch_ref}"',
    );
    expect(resolveJob).not.toContain(
      '+refs/pull/${PR_NUMBER}/head:refs/remotes/origin/${head_ref}',
    );
    // The publish job fetches the same ref from GitHub for itself and then
    // points it at the head the agent resolved FROM, so the guards compare
    // against that commit rather than a head that moved meanwhile.
    // 日本語: publish ジョブは同じ ref を自分で GitHub から取得し、それをエージェントが解決の起点にした head に
    // 向け直す。こうしてガードは、その間に動いたかもしれない head ではなく起点のコミットと比較する。
    expect(publishJob).toContain('HEAD_FETCH_REF:');
    expect(publishJob).toContain(
      'git fetch origin "+refs/pull/${PR_NUMBER}/head:${HEAD_FETCH_REF}"',
    );
    expect(publishJob).toContain(
      'git update-ref "$HEAD_FETCH_REF" "$HEAD_SHA"',
    );
    expect(publishJob).toContain(
      'git diff --name-only -z --diff-filter=ACMRT "$HEAD_FETCH_REF" HEAD',
    );
  });

  it('keeps the verification-gate failure checks on the publish job', () => {
    // These guard against prompt-injection symptoms; a future edit that drops
    // any of them from the credentialed conflict-resolution path must fail here.
    // 日本語: これらはプロンプトインジェクションの兆候に対するガード。認証情報付きの競合解決経路から
    // どれかを落とす将来の編集は、ここで失敗しなければならない。
    // 【補足】各文字列は publish ジョブの検証ステップが出すエラーメッセージ（競合マーカー残存、未解決の競合、
    // 既定のマージコミットのまま、変更なしで no-action.md もない、エージェント失敗、要約ファイル欠落 など）。
    expect(publishJob).toContain(
      'Leftover conflict markers found after resolution',
    );
    expect(publishJob).toContain('Branch still has merge conflicts with');
    expect(publishJob).toContain('The top commit is a default merge commit');
    expect(publishJob).toContain(
      'Branch unchanged and no no-action.md was written',
    );
    expect(publishJob).toContain(
      'The conflict-resolution agent step did not succeed',
    );
    expect(publishJob).toContain('address-summary.md is missing');
    expect(publishJob).toContain('Unresolved index conflicts remain');
  });

  it('pins the core security controls on the /resolve lane', () => {
    // Checkout must not persist GITHUB_TOKEN into .git/config, in either job.
    // 日本語: どちらのジョブでも、checkout は GITHUB_TOKEN を .git/config に残してはならない。
    expect(resolveJob).toContain('persist-credentials: false');
    expect(publishJob).toContain('persist-credentials: false');
    expect(publishJob).not.toContain('persist-credentials: true');
    // The resolution check carries no writable GitHub token (defense in depth).
    // 日本語: 解決結果の検証ステップは書き込み可能な GitHub トークンを持たない（多層防御 defense in depth）。
    expect(publishJob).toContain("GITHUB_TOKEN: ''");
    // The agent runs WITHOUT the container sandbox — measured, not assumed:
    // the first day `sandbox: true` took effect (#9252, 2026-08-16) /resolve
    // went from 84% pushed to 0 of 81, dying on a missing versioned image or
    // hanging to the job timeout. Containment is the no-token agent, the scope
    // guard and the ephemeral runner. Flipping this back needs a dry-run that
    // shows the agent finishing inside the container.
    // 日本語: エージェントはコンテナサンドボックス「なし」で動く — 推測ではなく実測に基づく判断:
    // `sandbox: true` が有効になった初日（#9252, 2026-08-16）、/resolve の push 成功率は 84% から 81 件中 0 件に落ちた。
    // バージョン付きイメージが見つからず死ぬか、ジョブのタイムアウトまでハングしていた。封じ込めは
    // トークンを持たないエージェント・範囲ガード・使い捨てランナーで担保する。これを戻すには、エージェントが
    // コンテナ内で完走することを示すドライランが必要。
    expect(resolveJob).toContain('"sandbox": false');
    expect(resolveJob).not.toContain('"sandbox": true');
    // Concurrent /resolve runs must not interleave on the credentialed push.
    // 日本語: 同時に走る /resolve が、認証情報付きの push で入り混じってはならない（実行中のものを取り消さない）。
    expect(resolveJob).toContain('cancel-in-progress: false');
    expect(publishJob).toContain('cancel-in-progress: false');
  });

  it('cannot drop a completed resolution while it waits to publish', () => {
    // GitHub keeps only one PENDING job per concurrency group and replaces it
    // when another same-group job is queued; cancel-in-progress:false guards
    // only a RUNNING job. If the publisher shared the head-write group it
    // would sit pending after resolve-pr finished, where a second /resolve or
    // an autofix writer could silently cancel it — dropping a resolution that
    // already succeeded, before it is pushed or reported. So:
    // 日本語: GitHub は concurrency グループごとに PENDING（待機中）のジョブを 1 つしか保持せず、同じグループの
    // 別ジョブがキューに入るとそれと置き換える。cancel-in-progress:false が守るのは RUNNING（実行中）のジョブだけ。
    // もし publisher が head 書き込み用のグループを共有していたら、resolve-pr 完了後に待機状態となり、
    // 2 回目の /resolve や autofix の書き込みジョブによって黙って取り消されうる — すでに成功した解決が、
    // push も報告もされないまま捨てられてしまう。そこで:
    const groupOf = (jobText) =>
      jobText.match(/\n {4}concurrency:\n {6}group: '([^']*)'/)?.[1];
    const resolveGroup = groupOf(resolveJob);
    const publishGroup = groupOf(publishJob);
    // The agent phase keeps the shared head-write group (serialised with
    // autofix — the expensive work that must not race).
    // 日本語: エージェント実行フェーズは共有の head 書き込みグループを維持する（autofix と直列化 — 競合させてはならない高コストな処理）。
    expect(resolveGroup).toMatch(/^qwen-pr-head-write-/);
    // The publisher uses a PER-RUN group: one member for its whole life, so
    // it can never be the replaced pending job.
    // 日本語: publisher は実行ごと（PER-RUN）のグループを使う: 生涯ずっとメンバーが 1 つだけなので、置き換えられる待機ジョブには決してならない。
    expect(publishGroup).toContain('${{ github.run_id }}');
    expect(publishGroup).not.toContain('qwen-pr-head-write-');
    expect(publishGroup).not.toBe(resolveGroup);
    // Correctness for two publishers that DO run at once rests on the push,
    // not the group: force-with-lease pinned to the head the agent resolved
    // from means exactly one wins and the other reports "moved" — never a
    // clobber, never a silent drop.
    // 日本語: 実際に同時に動く 2 つの publisher の正しさは、グループではなく push で担保する: エージェントが起点とした
    // head に固定した force-with-lease により、ちょうど 1 つだけが勝ち、もう片方は「moved（head が動いた）」と報告する —
    // 上書き破壊も黙った取りこぼしも起きない。
    const reportStep = step(publishJob, 'Report result');
    expect(reportStep).toContain(
      '--force-with-lease="refs/heads/${HEAD_REF}:${HEAD_SHA}"',
    );
    // And the publisher is not itself cancel-on-supersede.
    // 日本語: また、publisher 自身も後続によって取り消される設定（cancel-in-progress）にはしない。
    expect(publishJob).toContain('cancel-in-progress: false');
  });

  it('runs the agent without any GitHub credentials, and nothing credentialed after it', () => {
    const agentStart = resolveJob.indexOf("- name: 'Resolve conflicts'");
    const agentStep = resolveJob.slice(
      agentStart,
      resolveJob.indexOf("- name: 'Package resolution'"),
    );
    expect(agentStep.length).toBeGreaterThan(0);
    expect(agentStep).not.toContain('GH_TOKEN');
    expect(agentStep).not.toContain('GITHUB_TOKEN');
    expect(agentStep).not.toContain('CI_BOT_PAT');
    expect(agentStep).not.toContain('CI_DEV_BOT_PAT');
    // Once the agent has run, no step of its job may carry a secret: the
    // runner is agent-written (config, hooks, refs, PATH, the real
    // $GITHUB_ENV, live processes), and an in-job scrub cannot enumerate
    // every entrance. 'Report skipped request' is the one exception, and it
    // runs only when the agent did not (decision != run).
    // 日本語: エージェントが一度動いたら、そのジョブの以降のステップはシークレットを持ってはならない: ランナーは
    // エージェントに書き換えられうる（git 設定、フック、ref、PATH、本物の $GITHUB_ENV、常駐プロセス）うえ、
    // ジョブ内の掃除ではすべての侵入口を列挙しきれない。唯一の例外は 'Report skipped request' で、これは
    // エージェントが動かなかったとき（decision != run）にだけ実行される。
    // 【補足】前半はエージェント実行ステップ（'Resolve conflicts'〜'Package resolution' の手前）にトークン類の
    // 名前が一切出てこないこと、後半は 'Package resolution' 以降に `secrets.` 参照がないことを確認している。
    const afterAgent = resolveJob.slice(
      resolveJob.indexOf("- name: 'Package resolution'"),
    );
    const skipStart = afterAgent.indexOf("- name: 'Report skipped request'");
    expect(skipStart).toBeGreaterThan(-1);
    expect(afterAgent.slice(0, skipStart)).not.toContain('secrets.');
    const skipStep = step(resolveJob, 'Report skipped request');
    expect(skipStep).toContain("steps.prepare.outputs.decision == 'skip'");
    expect(skipStep).not.toContain("decision == 'run'");
  });

  it('publishes from a job whose runner never executed the agent', () => {
    // The structural containment: the agent runs --yolo without a sandbox and
    // can leave anything behind on its runner — config scopes, hooks, moved
    // refs, PATH shims, appends to the real $GITHUB_ENV, a detached process
    // reading /proc. An in-job denylist could not be closed (review rounds
    // 2–5 on #10428 each demonstrated the next entrance), so the credentialed
    // half runs on a fresh runner and takes from the agent job only a verified
    // git bundle and the report files.
    // 日本語: 構造的な封じ込め: エージェントはサンドボックスなしの --yolo で動き、ランナーに何でも残しうる —
    // 設定スコープ、フック、動かした ref、PATH 上の偽コマンド（shim）、本物の $GITHUB_ENV への追記、/proc を読む
    // 切り離されたプロセスなど。ジョブ内の拒否リストでは塞ぎきれなかった（#10428 のレビュー 2〜5 回目で毎回
    // 次の侵入口が示された）ため、認証情報を使う後半は新しいランナーで動かし、エージェントジョブからは
    // 検証済みの git bundle とレポートファイルだけを受け取る。
    // 【補足】git bundle は複数のコミット/ref を 1 ファイルにまとめたもの。ジョブ間はアーティファクトとして受け渡す。
    expect(publishJob.length).toBeGreaterThan(0);
    expect(publishJob).toContain("needs: ['resolve-pr']");
    expect(publishJob).toContain(
      'if: "${{ always() && needs.resolve-pr.outputs.decision == \'run\' }}"',
    );
    // The token-bearing step lives in the publish job, and that job runs no
    // agent: no `id: 'resolve_conflicts'`, no qwen invocation.
    // 日本語: トークンを持つステップは publish ジョブにあり、そのジョブはエージェントを動かさない:
    // `id: 'resolve_conflicts'` も qwen の呼び出しもない。
    expect(publishJob).toContain('x-access-token:${PUSH_TOKEN}');
    expect(resolveJob).not.toContain('x-access-token:');
    expect(resolveJob).not.toContain('PUSH_TOKEN');
    expect(publishJob).not.toContain("id: 'resolve_conflicts'");
    expect(publishJob).not.toContain('qwen \\');
    expect(publishJob).not.toContain('Install Qwen CLI');
    // Its checkout is fresh and its refs come from GitHub, not from the
    // agent's checkout: base and head are fetched again, and the guards
    // compare against the head the agent resolved from.
    // 日本語: checkout は新規で、ref はエージェントの checkout ではなく GitHub から取得する: base と head を取り直し、
    // ガードはエージェントが起点とした head と比較する。
    expect(step(publishJob, 'Checkout base branch')).toContain(
      'persist-credentials: false',
    );
    const verifyStep = step(publishJob, 'Resolution check');
    expect(verifyStep).toContain(
      'git fetch origin "+refs/pull/${PR_NUMBER}/head:${HEAD_FETCH_REF}" "+refs/heads/${BASE_REF}:refs/remotes/origin/${BASE_REF}"',
    );
    expect(verifyStep).toContain(
      "HEAD_SHA: '${{ needs.resolve-pr.outputs.head_sha }}'",
    );
    expect(verifyStep).toContain(
      'git update-ref "$HEAD_FETCH_REF" "$HEAD_SHA"',
    );
    // The resolution is admitted as objects only: a bundle that must verify
    // against the head fetched from GitHub and descend from the head the
    // agent resolved from; absence means the agent changed nothing.
    // 日本語: 解決結果は「オブジェクトとしてのみ」受け入れる: bundle は GitHub から取得した head に対して verify が通り、
    // かつエージェントが起点とした head の子孫でなければならない。bundle が無いのはエージェントが何も変更しなかったことを意味する。
    // 【補足】後半の indexOf 比較は「verify してから fetch」「祖先チェックしてから未解決競合の確認」という順序を固定する。
    expect(verifyStep).toContain('git bundle verify "$bundle"');
    expect(verifyStep).toContain(
      'git fetch "$bundle" "+${resolution_ref}:${resolution_ref}"',
    );
    expect(verifyStep).toContain(
      'git merge-base --is-ancestor "$HEAD_SHA" HEAD',
    );
    expect(verifyStep.indexOf('git bundle verify')).toBeLessThan(
      verifyStep.indexOf('git fetch "$bundle"'),
    );
    expect(verifyStep.indexOf('git merge-base --is-ancestor')).toBeLessThan(
      verifyStep.indexOf('git ls-files -u'),
    );
    // A missing artifact is classified, never silent. This branch is only
    // reachable with a SUCCESSFUL agent step (any other outcome exits in the
    // never-ran block), so it classifies the LOST ARTIFACT — upload failed
    // or expired — never the agent run itself.
    // 日本語: アーティファクトの欠落は必ず分類し、黙って流さない。この分岐に到達するのはエージェントのステップが
    // 「成功」した場合だけ（それ以外の結果は never-ran ブロックで終了する）なので、分類対象は失われたアーティファクト
    // （アップロード失敗や期限切れ）であって、エージェントの実行そのものではない。
    expect(verifyStep).toContain('its run artifact is missing');
    expect(verifyStep).toContain('failure_kind=artifact_missing');
    expect(step(publishJob, 'Download run artifacts')).toContain(
      'continue-on-error: true',
    );
    // The two halves agree on the artifact name and the bundle's shape. The
    // name carries run_attempt on BOTH sides: a re-run keeps the run_id, and
    // without the suffix the second attempt 409s on the first attempt's upload
    // while the by-name download republishes the stale first-attempt bundle.
    // The DOWNLOAD side spells the attempt that RAN THE AGENT, not the
    // publish job's own github.run_attempt: a partial "Re-run failed jobs"
    // re-runs only the publish job, whose attempt number has no artifact —
    // the upload's does. The attempt crosses the job boundary as an output
    // the agent never writes (the runner provides GITHUB_RUN_ATTEMPT).
    // 日本語: 2 つのジョブはアーティファクト名と bundle の形について一致していなければならない。名前には「両側で」
    // run_attempt を含める: 再実行（re-run）でも run_id は変わらないので、接尾辞がないと 2 回目の試行が 1 回目の
    // アップロードと衝突して 409 になり、一方で名前によるダウンロードは古い 1 回目の bundle を再公開してしまう。
    // ダウンロード側が使うのは publish ジョブ自身の github.run_attempt ではなく「エージェントを実行した」試行番号:
    // 部分的な「Re-run failed jobs」は publish ジョブだけを再実行し、その試行番号のアーティファクトは存在しない —
    // 存在するのはアップロードした側の番号。試行番号はエージェントが書き込まないジョブ出力としてジョブ境界を越える
    // （GITHUB_RUN_ATTEMPT はランナーが提供する）。
    const packageStep = step(resolveJob, 'Package resolution');
    expect(packageStep).toContain(
      'git bundle create "${WORKDIR}/resolution.bundle" "${HEAD_SHA}..refs/heads/qwen-resolve/pr-${PR_NUMBER}"',
    );
    // A gitfile-replaced .git packages nothing: the guard fails closed
    // before any bundle exists for the publish job to verify.
    // 日本語: .git が gitfile（別ディレクトリを指すファイル）に置き換えられていたら何もパッケージしない:
    // publish ジョブが検証する bundle ができる前に、ガードが安全側に失敗する。
    expect(packageStep).toContain('if [ ! -d .git ]; then');
    expect(step(resolveJob, 'Resolve pull request')).toContain(
      'echo "run_attempt=${GITHUB_RUN_ATTEMPT}" >> "$GITHUB_OUTPUT"',
    );
    expect(resolveJob).toContain(
      "agent_run_attempt: '${{ steps.resolve.outputs.run_attempt }}'",
    );
    expect(step(resolveJob, 'Upload run artifacts')).toContain(
      "name: 'qwen-resolve-pr-${{ steps.resolve.outputs.pr_number }}-attempt-${{ github.run_attempt }}'",
    );
    expect(step(publishJob, 'Download run artifacts')).toContain(
      "name: 'qwen-resolve-pr-${{ needs.resolve-pr.outputs.pr_number }}-attempt-${{ needs.resolve-pr.outputs.agent_run_attempt }}'",
    );
    expect(step(publishJob, 'Download run artifacts')).toContain(
      "path: '/tmp/qwen-resolve'",
    );
    expect(publishJob).toContain("WORKDIR: '/tmp/qwen-resolve'");
    // The verdict on the agent step crosses the job boundary as a job output.
    // 日本語: エージェントのステップの結果（outcome）はジョブ出力としてジョブ境界を越える。
    expect(resolveJob).toContain(
      "agent_outcome: '${{ steps.resolve_conflicts.outcome }}'",
    );
    expect(verifyStep).toContain(
      "RESOLVE_OUTCOME: '${{ needs.resolve-pr.outputs.agent_outcome }}'",
    );
    // The agent phase holds the shared head-write lock (serialised with
    // autofix); the publisher does NOT — it uses a per-run group so a
    // completed resolution waiting to publish can never be replaced. See
    // 'cannot drop a completed resolution while it waits to publish'.
    // 日本語: エージェントフェーズは共有の head 書き込みロックを持つ（autofix と直列化）。publisher は持たない —
    // 実行ごとのグループを使うので、公開待ちの完了済み解決が置き換えられることはない。
    // 'cannot drop a completed resolution while it waits to publish' のテストを参照。
    expect(resolveJob).toContain(
      "group: 'qwen-pr-head-write-${{ github.event.issue.number || github.event.inputs.pr_number }}'",
    );
    expect(publishJob).toContain(
      "group: 'qwen-pr-publish-${{ github.run_id }}'",
    );
    const publishGroupLine = publishJob.match(/\n {6}group: '([^']*)'/)[1];
    expect(publishGroupLine).not.toContain('qwen-pr-head-write-');
    // The push itself is verify-less, so a hook could never receive the URL,
    // and it never answers a credential prompt against a rewritten one.
    // 日本語: push 自体は verify なし（--no-verify）なので、フックが URL（トークン入り）を受け取ることはなく、
    // 書き換えられた URL に対する認証プロンプトに答えることもない（GIT_TERMINAL_PROMPT=0）。
    const reportStep = step(publishJob, 'Report result');
    expect(reportStep).toContain('git push --no-verify');
    expect(reportStep).toContain('export GIT_TERMINAL_PROMPT=0');
    expect(reportStep).toContain(
      "AGENT_RUN_ATTEMPT: '${{ needs.resolve-pr.outputs.agent_run_attempt }}'",
    );
    // The push-failure comments cite the artifact that actually exists —
    // the agent's attempt, not this job's.
    // 日本語: push 失敗時のコメントは実在するアーティファクト — このジョブではなくエージェントの試行番号のもの — を示す。
    expect(reportStep).toContain('attempt-${AGENT_RUN_ATTEMPT}');
    expect(reportStep).not.toContain('attempt-${{ github.run_attempt }}');
  });

  it('pins the CLI version and bounds the agent step', () => {
    const agentStep = resolveJob.slice(
      resolveJob.indexOf("- name: 'Resolve conflicts'"),
      resolveJob.indexOf("- name: 'Package resolution'"),
    );
    // `latest` ties every run to the npm release pipeline of the moment: the
    // 2026-08-15 dist-tag pointed at an unresolvable 0.21.12 and 14 runs died
    // on `npm error notarget` before the agent started.
    // 日本語: `latest` を使うと、毎回の実行がその時点の npm リリースパイプラインに左右される: 2026-08-15 には
    // dist-tag が解決不能な 0.21.12 を指し、14 回の実行がエージェント開始前に `npm error notarget` で死んだ。
    const installStep = step(resolveJob, 'Install Qwen CLI');
    expect(installStep).toMatch(/QWEN_CLI_VERSION: '\d+\.\d+\.\d+'/);
    expect(installStep).not.toContain("QWEN_CLI_VERSION: 'latest'");
    expect(installStep).toContain('@qwen-code/qwen-code@${QWEN_CLI_VERSION}');
    // Direct invocation, not the action: the action runs the CLI with the
    // runner's real $GITHUB_ENV/$GITHUB_PATH; the direct call decoys them
    // per invocation instead. Containment of everything else the agent
    // plants lives in the publish split — see 'publishes from a job whose
    // runner never executed the agent'.
    // 日本語: action（qwen-code-action）ではなく直接呼び出す: action はランナーの本物の $GITHUB_ENV/$GITHUB_PATH を
    // 渡して CLI を動かすが、直接呼び出しなら呼び出しごとにおとり（decoy）のファイルに差し替えられる。
    // エージェントが仕込むそれ以外のものの封じ込めは publish 分離側が担う — 'publishes from a job whose
    // runner never executed the agent' を参照。
    // 【補足】$GITHUB_ENV に書き込むと後続ステップの環境変数を変えられるため、エージェントに本物を触らせない。
    // `::stop-commands::<token>` はワークフローコマンド（::set-output:: 等）の解釈を一時停止する GitHub の仕組みで、
    // エージェントの出力に紛れた偽コマンドを無効化する。
    expect(agentStep).not.toContain('qwen-code-action');
    expect(agentStep).toContain('GITHUB_ENV="$decoy_dir/github-env"');
    expect(agentStep).toContain('GITHUB_PATH="$decoy_dir/github-path"');
    expect(agentStep).toContain('::stop-commands::');
    // The invocation wiring itself: dropping --prompt would start a yolo
    // agent with no task, and the auth type selects the OpenAI-compatible
    // endpoint the secrets are for.
    // 日本語: 呼び出しの配線そのもの: --prompt を落とすとタスクのない yolo エージェントが起動してしまい、
    // auth type はシークレットが対象とする OpenAI 互換エンドポイントを選ぶ。
    expect(agentStep).toContain('--prompt "$PROMPT" \\');
    expect(agentStep).toContain('--auth-type openai \\');
    // errexit is off around the invocation only: the parsing-off window
    // must be closed and the command files truncated on every exit path,
    // so `set +e` sits between the stop token and the invocation and
    // `set -e` resumes after the truncation block.
    // 日本語: errexit（set -e）を切るのは呼び出しの前後だけ: コマンド解釈停止の時間窓はどの終了経路でも閉じ、
    // コマンドファイルも切り詰めなければならないので、`set +e` は停止トークンと呼び出しの間に置き、
    // `set -e` は切り詰めブロックの後で再開する。
    // 【補足】以下の indexOf の大小比較で、この並び順（stop → set +e → status=$? → 切り詰め → set -e）を固定している。
    const stopIdx = agentStep.indexOf('::stop-commands::');
    const offIdx = agentStep.indexOf('\n          set +e\n');
    const statusIdx = agentStep.indexOf('status=$?');
    const onIdx = agentStep.indexOf('\n          set -e\n');
    expect(stopIdx).toBeGreaterThan(-1);
    expect(offIdx).toBeGreaterThan(stopIdx);
    expect(statusIdx).toBeGreaterThan(offIdx);
    expect(onIdx).toBeGreaterThan(
      agentStep.indexOf(': > "${GITHUB_STEP_SUMMARY:?}"'),
    );
    // A hung agent must end inside the script (GNU timeout), not by the
    // runner's timeout-minutes killing the process tree — only the
    // script-internal timeout reaches the ::stop-commands:: resume and the
    // command-file truncation (mirrors 'Run review'). The budget stays under
    // the step timeout, which remains the outer backstop.
    // 日本語: ハングしたエージェントは、ランナーの timeout-minutes がプロセスツリーごと kill するのではなく、
    // スクリプト内（GNU timeout）で終わらせなければならない — ::stop-commands:: の再開とコマンドファイルの
    // 切り詰めに到達できるのはスクリプト内タイムアウトだけ（'Run review' と同じ方針）。予算はステップの
    // タイムアウトより短くし、ステップのタイムアウトは外側の最終防衛線として残す。
    const timeoutCmd = agentStep.match(/timeout --kill-after=10s (\d+)s qwen/);
    expect(timeoutCmd).not.toBeNull();
    // The failure_kind contract depends on the exit code surviving:
    // swallowing it (`exit 0`, a trailing `|| true`) would let a crashed or
    // turn-capped agent report success and misroute the comment.
    // 日本語: failure_kind の取り決めは終了コードが保たれることに依存する: それを握りつぶす（`exit 0` や末尾の `|| true`）と、
    // クラッシュしたりターン上限に達したりしたエージェントが成功を報告し、コメントの振り分けを誤らせる。
    expect(agentStep).toContain('status=$?');
    // `exit "$status"` must be the last command of the run block: only
    // comments and blank lines may follow it (the next step's YAML comment).
    // 日本語: `exit "$status"` は run ブロックの最後のコマンドでなければならない: その後に続いてよいのは
    // コメントと空行だけ（次のステップの YAML コメント）。
    const exitAt = agentStep.lastIndexOf('exit "$status"');
    expect(exitAt).toBeGreaterThan(-1);
    const tail = agentStep.slice(exitAt + 'exit "$status"'.length).split('\n');
    expect(tail.every((l) => l.trim() === '' || l.trim().startsWith('#'))).toBe(
      true,
    );
    // The decoys only mask the invocation's env; the real runner command
    // files stay agent-discoverable and are truncated on every exit path.
    // 日本語: おとりは呼び出しの環境変数を隠すだけで、ランナーの本物のコマンドファイルはエージェントから
    // 見つけられうるので、どの終了経路でも切り詰める（`: > file` は中身を空にするシェルの慣用句）。
    for (const file of [
      'GITHUB_ENV',
      'GITHUB_PATH',
      'GITHUB_OUTPUT',
      'GITHUB_STEP_SUMMARY',
    ]) {
      expect(agentStep).toContain(`: > "\${${file}:?}" || true`);
    }
    expect(agentStep.indexOf('status=$?')).toBeLessThan(
      agentStep.indexOf(': > "${GITHUB_ENV:?}"'),
    );
    // A hung agent must not bill the whole 120-minute job; the step timeout
    // and the number quoted in the failure comment must agree.
    // 日本語: ハングしたエージェントにジョブの 120 分を丸ごと消費させてはならない。ステップのタイムアウトと、
    // 失敗コメントに記載する分数は一致していなければならない。
    const stepTimeout = agentStep.match(/^\s+timeout-minutes: (\d+)$/m);
    expect(stepTimeout).not.toBeNull();
    const reportStep = step(publishJob, 'Report result');
    expect(reportStep).toContain(`AGENT_TIMEOUT_MINUTES: '${stepTimeout[1]}'`);
    expect(Number(timeoutCmd[1])).toBeLessThan(Number(stepTimeout[1]) * 60);
    // Read the ceiling instead of duplicating it as a literal: if the job's
    // timeout-minutes drops to or below the step's, the job-level timeout
    // cancels the whole job on a hung agent — the always()-gated 'Resolution
    // check' and 'Report result' never start, so the failure posts neither
    // failure_kind=infra nor a "not a verdict" comment.
    // 日本語: 上限値はリテラルで重複させず YAML から読む: ジョブの timeout-minutes がステップ以下になると、
    // エージェントがハングしたときジョブレベルのタイムアウトがジョブ全体を取り消す — always() 付きの
    // 'Resolution check' と 'Report result' が始まらず、failure_kind=infra も「判定ではない」コメントも投稿されない。
    const jobTimeout = resolveJob.match(/^ {4}timeout-minutes: (\d+)$/m);
    expect(jobTimeout).not.toBeNull();
    expect(Number(stepTimeout[1])).toBeLessThan(Number(jobTimeout[1]));
  });

  it('reports an agent that never ran as an infrastructure failure, not a verdict', () => {
    // outcome != success on the agent step means no resolution was attempted
    // (install/model/infra error, step timeout, cancellation). The comment
    // must say so and must not invite a re-run, which repeats the failure.
    // 日本語: エージェントのステップが success でない場合は、解決が試みられていない（インストール/モデル/インフラの
    // エラー、ステップのタイムアウト、キャンセル）ことを意味する。コメントはそう伝え、同じ失敗を繰り返すだけの
    // 再実行を促してはならない。
    const verifyStep = step(publishJob, 'Resolution check');
    const reportStep = step(publishJob, 'Report result');
    expect(reportStep).toContain(
      "FAILURE_KIND: '${{ steps.verify.outputs.failure_kind }}'",
    );
    expect(reportStep).toContain(
      "RESOLVE_OUTCOME: '${{ needs.resolve-pr.outputs.agent_outcome }}'",
    );

    // The failure_kind=infra write is pinned to the never-ran block of
    // 'Resolution check' — moving it into the failure.md branch is the exact
    // regression this branch exists to stop (an infrastructure failure would
    // then post the generic verdict wording and invite re-runs).
    // 日本語: failure_kind=infra の書き込みは 'Resolution check' の never-ran（未実行）ブロックに固定する —
    // それを failure.md の分岐に移すことこそ、この分岐が防ぐべき退行（インフラ障害なのに汎用の判定文言が
    // 投稿され、再実行を促してしまう）。
    const neverRanStart = verifyStep.indexOf(
      'if [ "$RESOLVE_OUTCOME" != "success" ]; then',
    );
    expect(neverRanStart).toBeGreaterThan(-1);
    const neverRanArm = verifyStep.slice(
      neverRanStart,
      verifyStep.indexOf('exit 1', neverRanStart),
    );
    expect(neverRanArm).toContain(
      'echo "failure_kind=infra" >> "$GITHUB_OUTPUT"',
    );
    const failureMdStart = verifyStep.indexOf(
      'if [ -s "${WORKDIR}/failure.md" ]; then',
    );
    expect(failureMdStart).toBeGreaterThan(-1);
    const failureMdArm = verifyStep.slice(
      failureMdStart,
      verifyStep.indexOf('exit 1', failureMdStart),
    );
    expect(failureMdArm).not.toContain('failure_kind=infra');

    // Pin the branch CONDITION literal, then slice the two arms of the `*)`
    // case so a transposition of the bodies fails — unordered toContain kept
    // both texts present in either arm.
    // The lost-artifact arm comes FIRST: the agent SUCCEEDED, so neither
    // the infra wording (it blames a run that did not fail, and forbids the
    // one re-run shape that re-produces the artifact) nor the verdict
    // wording may post for it.
    // 日本語: 分岐の「条件」リテラルを固定し、`*)` ケースの 2 つの分岐を切り出して本体の入れ替えを検出する —
    // 順序を見ない toContain ではどちらの分岐にも両方の文言が残っていれば通ってしまう。
    // アーティファクト欠落の分岐が「最初」に来る: エージェントは成功しているので、インフラ文言（失敗していない実行を
    // 責め、アーティファクトを作り直せる唯一の再実行方法を禁じてしまう）も判定文言も投稿してはならない。
    // 【補足】分岐は artifact_missing → infra → else（汎用）の 3 つ。それぞれの文言が自分の分岐にだけあることを確認する。
    const missingCond = 'if [ "$FAILURE_KIND" = "artifact_missing" ]; then';
    const missingStart = reportStep.indexOf(missingCond);
    expect(missingStart).toBeGreaterThan(-1);
    const missingArm = reportStep.slice(
      missingStart,
      reportStep.indexOf('elif', missingStart),
    );
    expect(missingArm).toContain('finished successfully');
    expect(missingArm).toContain('**Re-run all jobs**');
    expect(missingArm).toContain(
      're-running only the failed jobs cannot recover the missing artifact',
    );
    expect(missingArm).not.toContain('will fail the same way');
    expect(missingArm).not.toContain('Requesting /resolve again');
    const infraCond = 'elif [ "$FAILURE_KIND" = "infra" ]; then';
    const infraStart = reportStep.indexOf(infraCond);
    expect(infraStart).toBeGreaterThan(missingStart);
    const infraArm = reportStep.slice(
      infraStart,
      reportStep.indexOf('else', infraStart),
    );
    expect(infraArm).toContain(
      'Qwen Code could not run conflict resolution on this PR',
    );
    expect(infraArm).toContain('This is not a verdict on the conflict');
    // The timeout rides as the env interpolation: hardcoding the number in
    // the message lets the pair drift when the step timeout changes.
    // 日本語: タイムアウト値は環境変数の展開で埋め込む: メッセージに数値を直書きすると、ステップのタイムアウト変更時に食い違う。
    expect(infraArm).toContain('${AGENT_TIMEOUT_MINUTES}-minute timeout');
    expect(infraArm).not.toContain('Re-run /resolve');
    expect(infraArm).not.toContain(
      'Qwen Code attempted to resolve merge conflicts',
    );
    const elseStart = reportStep.indexOf('else', infraStart);
    expect(elseStart).toBeGreaterThan(-1);
    // Line-anchored end on the `*)` case terminator: the else arm nests its
    // own if/fi (the file-append loop), so a bare fi search truncates early.
    // 日本語: 終端は `*)` ケースの終端子 `;;` の行に合わせる: else 分岐は自前の if/fi（ファイル追記ループ）を
    // 入れ子に持つので、単純に fi を探すと早く切れてしまう。
    const elseEnd = reportStep.slice(elseStart).search(/\n\s*;;/);
    expect(elseEnd).toBeGreaterThan(-1);
    const elseArm = reportStep.slice(elseStart, elseStart + elseEnd);
    // Symmetric pin: the generic wording lives in the else arm only.
    // 日本語: 対称の固定: 汎用の文言は else 分岐にだけある。
    expect(elseArm).toContain(
      'Qwen Code attempted to resolve merge conflicts but the run did not complete successfully.',
    );
    expect(elseArm).toContain('Check the [workflow run](');
    expect(elseArm).not.toContain('could not run conflict resolution');
    expect(elseArm).not.toContain('This is not a verdict');
  });

  it('packages the resolution in the agent job and verifies it on a fresh runner', () => {
    // Drives the real run blocks — 'Package resolution' from resolve-pr and
    // 'Resolution check' from publish-resolution — against a bare origin, an
    // agent-side clone and a fresh publish-side clone, the way the two
    // runners see them. The publish side never reads the agent's checkout.
    // 日本語: 本物の run ブロック — resolve-pr の 'Package resolution' と publish-resolution の 'Resolution check' — を、
    // bare の origin・エージェント側のクローン・新規の publish 側クローンに対して、2 台のランナーから見える形で動かす。
    // publish 側はエージェントの checkout を決して読まない。
    // 【補足】runBlock は `run: |-` 以降のシェル本文を字下げ除去して返す。`${{` が残っていない（＝式展開に
    // 依存せず env 経由で値を受け取る）ことも確認し、そのまま bash で実行できるようにしている。
    const runBlock = (section, name) => {
      const text = step(section, name);
      const start =
        text.indexOf('\n        run: |-\n') + '\n        run: |-\n'.length;
      expect(start).toBeGreaterThan('\n        run: |-\n'.length - 1);
      return text.slice(start).replace(/^ {10}/gm, '');
    };
    const packageBlock = runBlock(resolveJob, 'Package resolution');
    const verifyBlock = runBlock(publishJob, 'Resolution check');
    expect(packageBlock).not.toContain('${{');
    expect(verifyBlock).not.toContain('${{');

    // 【補足】gitEnv: コミット作者を固定し、開発者のグローバル/システム git 設定（署名やフック等）の影響を
    // 遮断した環境。git() は失敗したら stdout/stderr 付きで例外を投げ、成功時は stdout を返す小さなヘルパー。
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: 'fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.com',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const git = (cwd, ...args) => {
      const r = spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
      if (r.status !== 0) {
        throw new Error(
          `git ${args.join(' ')} in ${cwd}:\n${r.stdout}\n${r.stderr}`,
        );
      }
      return r.stdout.trim();
    };
    const root = mkdtempSync(path.join(tmpdir(), 'qwen-resolve-split-'));
    try {
      // Origin: main and a PR head that conflict on a.txt; main also adds c.txt.
      // 日本語: origin: a.txt で競合する main と PR の head を用意する。main は c.txt も追加する。
      const origin = path.join(root, 'origin.git');
      const seed = path.join(root, 'seed');
      git(root, 'init', '-q', '--bare', origin);
      git(root, 'init', '-q', '-b', 'main', seed);
      writeFileSync(path.join(seed, 'a.txt'), 'shared\n');
      git(seed, 'add', '.');
      git(seed, 'commit', '-q', '-m', 'chore: seed');
      git(seed, 'checkout', '-q', '-b', 'feature');
      writeFileSync(path.join(seed, 'a.txt'), 'feature side\n');
      git(seed, 'commit', '-q', '-am', 'feat: feature');
      const headSha = git(seed, 'rev-parse', 'HEAD');
      git(seed, 'checkout', '-q', 'main');
      writeFileSync(path.join(seed, 'a.txt'), 'main side\n');
      writeFileSync(path.join(seed, 'c.txt'), 'from main\n');
      git(seed, 'add', '.');
      git(seed, 'commit', '-q', '-m', 'feat: main');
      git(seed, 'remote', 'add', 'origin', origin);
      git(seed, 'push', '-q', 'origin', 'main', 'feature:refs/pull/1/head');

      // Agent side: the checkout the agent resolved in, plus its WORKDIR.
      // 日本語: エージェント側: エージェントが解決作業をした checkout と、その WORKDIR。
      // 【補足】merge --no-commit で競合状態を作り、resolveWith() が「エージェントの解決」（a.txt を書き換えてコミット）
      // を模倣する。extraFile を渡すと競合範囲外のファイルも混入させられる（ケース (e) 用）。
      // pkg() は 'Package resolution' を、verify() は毎回新しいクローン上で 'Resolution check' を実行し、
      // GITHUB_OUTPUT に書かれた outcome=... / failure_kind=... を outputs として返す。
      const agent = path.join(root, 'agent');
      git(root, 'clone', '-q', origin, agent);
      git(
        agent,
        'fetch',
        '-q',
        'origin',
        '+refs/pull/1/head:refs/remotes/origin/qwen-resolve/pr-1/head',
      );
      git(
        agent,
        'checkout',
        '-q',
        '-B',
        'qwen-resolve/pr-1',
        'refs/remotes/origin/qwen-resolve/pr-1/head',
      );
      spawnSync('git', ['merge', '--no-commit', 'origin/main'], {
        cwd: agent,
        env: gitEnv,
      });
      const resolveWith = (extraFile) => {
        writeFileSync(path.join(agent, 'a.txt'), 'resolved by agent\n');
        git(agent, 'add', 'a.txt');
        if (extraFile) {
          writeFileSync(path.join(agent, extraFile), 'planted\n');
          git(agent, 'add', extraFile);
        }
        git(
          agent,
          'commit',
          '-q',
          '-m',
          'fix: resolve merge conflicts with main',
        );
      };
      resolveWith(null);
      const resolvedSha = git(agent, 'rev-parse', 'HEAD');

      const pkg = (workdir, extraEnv = {}) => {
        rmSync(workdir, { recursive: true, force: true });
        mkdirSync(workdir, { recursive: true });
        const r = spawnSync('bash', ['-c', packageBlock], {
          cwd: agent,
          env: {
            ...gitEnv,
            WORKDIR: workdir,
            HEAD_SHA: headSha,
            PR_NUMBER: '1',
            ...extraEnv,
          },
          encoding: 'utf8',
        });
        return r;
      };
      const verify = (workdir, extraEnv = {}) => {
        const publish = path.join(
          root,
          `publish-${Math.random().toString(36).slice(2)}`,
        );
        git(root, 'clone', '-q', origin, publish);
        const out = path.join(publish, 'outputs.txt');
        writeFileSync(out, '');
        const r = spawnSync('bash', ['-c', verifyBlock], {
          cwd: publish,
          env: {
            ...gitEnv,
            WORKDIR: workdir,
            PR_NUMBER: '1',
            BASE_REF: 'main',
            HEAD_FETCH_REF: 'refs/remotes/origin/qwen-resolve/pr-1/head',
            HEAD_SHA: headSha,
            RESOLVE_OUTCOME: 'success',
            GITHUB_OUTPUT: out,
            ...extraEnv,
          },
          encoding: 'utf8',
        });
        return { ...r, outputs: readFileSync(out, 'utf8'), publish };
      };

      // (a) The happy path: the bundle imports, descends from the head, and
      // every structural check passes on the publish side.
      // 日本語: (a) 正常系: bundle が取り込め、head の子孫であり、publish 側で構造的な検査がすべて通る。
      const w1 = path.join(root, 'w1');
      const p1 = pkg(w1);
      expect(p1.status, p1.stdout + p1.stderr).toBe(0);
      expect(existsSync(path.join(w1, 'resolution.bundle'))).toBe(true);
      writeFileSync(path.join(w1, 'address-summary.md'), 'summary\n');
      const v1 = verify(w1);
      expect(v1.status, v1.stdout + v1.stderr).toBe(0);
      expect(v1.outputs).toContain('outcome=fixed');
      expect(git(v1.publish, 'rev-parse', 'HEAD')).toBe(resolvedSha);
      expect(
        git(
          v1.publish,
          'rev-parse',
          'refs/remotes/origin/qwen-resolve/pr-1/head',
        ),
      ).toBe(headSha);

      // (b) A bundle whose commit does not descend from the head the agent
      // resolved from — built on main alone, as a prompt-injected agent that
      // abandoned the PR branch would produce — is refused before any
      // content check runs.
      // 日本語: (b) エージェントが起点とした head の子孫ではないコミットの bundle — PR ブランチを放棄して main だけを
      // 土台にしたもの、つまりプロンプトインジェクションを受けたエージェントが作りうる形 — は、内容の検査より前に拒否される。
      const w2 = path.join(root, 'w2');
      mkdirSync(w2, { recursive: true });
      git(agent, 'checkout', '-q', '-B', 'stray', 'origin/main');
      writeFileSync(path.join(agent, 'a.txt'), 'stray\n');
      git(agent, 'commit', '-q', '-am', 'fix: stray');
      git(agent, 'update-ref', 'refs/heads/qwen-resolve/pr-1', 'stray');
      git(
        agent,
        'bundle',
        'create',
        path.join(w2, 'resolution.bundle'),
        `${headSha}..refs/heads/qwen-resolve/pr-1`,
      );
      writeFileSync(path.join(w2, 'address-summary.md'), 'summary\n');
      const v2 = verify(w2);
      expect(v2.status).toBe(1);
      expect(v2.stdout).toContain('does not descend from the PR head');
      expect(v2.outputs).toContain('outcome=failed');
      expect(v2.outputs).not.toContain('outcome=fixed');
      git(agent, 'checkout', '-q', 'qwen-resolve/pr-1');
      git(agent, 'reset', '-q', '--hard', resolvedSha);

      // (b2) A bundle whose prerequisite the publish runner has never seen
      // (an agent-local commit) fails `git bundle verify` outright.
      // 日本語: (b2) publish 側ランナーが一度も見たことのない前提コミット（エージェントのローカルだけのコミット）を
      // 要求する bundle は、`git bundle verify` の時点で失敗する。
      const w2b = path.join(root, 'w2b');
      mkdirSync(w2b, { recursive: true });
      git(agent, 'checkout', '-q', '-B', 'local-only', headSha);
      writeFileSync(path.join(agent, 'z.txt'), 'local\n');
      git(agent, 'add', 'z.txt');
      git(agent, 'commit', '-q', '-m', 'chore: local only');
      const localOnly = git(agent, 'rev-parse', 'HEAD');
      writeFileSync(path.join(agent, 'a.txt'), 'on local\n');
      git(agent, 'commit', '-q', '-am', 'fix: on local');
      git(agent, 'update-ref', 'refs/heads/qwen-resolve/pr-1', 'local-only');
      git(
        agent,
        'bundle',
        'create',
        path.join(w2b, 'resolution.bundle'),
        `${localOnly}..refs/heads/qwen-resolve/pr-1`,
      );
      const v2b = verify(w2b);
      expect(v2b.status).toBe(1);
      expect(v2b.stdout).toContain('does not verify against the PR head');
      expect(v2b.outputs).toContain('outcome=failed');
      git(agent, 'checkout', '-q', '-B', 'qwen-resolve/pr-1', resolvedSha);

      // (c) No bundle (the agent changed nothing) plus no-action.md → noop.
      // 日本語: (c) bundle なし（エージェントは何も変更しなかった）＋ no-action.md → noop（何もしない成功）。
      const w3 = path.join(root, 'w3');
      const p3 = pkg(w3, { HEAD_SHA: resolvedSha });
      expect(p3.status).toBe(0);
      expect(p3.stdout).toContain('branch unchanged');
      expect(existsSync(path.join(w3, 'resolution.bundle'))).toBe(false);
      writeFileSync(path.join(w3, 'no-action.md'), 'nothing to do\n');
      // A no-op is only accepted when the head really merges cleanly: verify
      // against a base the head does not conflict with (the merge-tree check
      // runs first and refuses a no-action.md on a still-conflicting head).
      // 日本語: noop が受け入れられるのは head が本当にきれいにマージできる場合だけ: head と競合しないベース（base2）
      // に対して検証する（merge-tree の検査が先に走り、まだ競合している head での no-action.md は拒否される — v3c で確認）。
      git(seed, 'push', '-q', 'origin', `${headSha}:refs/heads/base2`);
      const v3 = verify(w3, { BASE_REF: 'base2' });
      expect(v3.status, v3.stdout + v3.stderr).toBe(0);
      expect(v3.outputs).toContain('outcome=noop');
      const v3c = verify(w3);
      expect(v3c.status).toBe(1);
      expect(v3c.stdout).toContain(
        'Branch still has merge conflicts with main',
      );

      // (d) A SUCCESSFUL agent step whose artifact is gone (its upload
      // failed or expired) — the shape a partial "Re-run failed jobs" used
      // to hit when the download missed the artifact. Classify the lost
      // artifact, never the agent run: the infra comment would blame a run
      // that succeeded and forbid the re-run that re-produces the artifact.
      // 日本語: (d) エージェントのステップは「成功」したがアーティファクトが無い（アップロード失敗または期限切れ）—
      // 部分的な「Re-run failed jobs」でダウンロードがアーティファクトを取り逃していた頃に起きていた形。
      // 分類対象は失われたアーティファクトであって、エージェントの実行ではない: インフラ用コメントだと、成功した実行を
      // 責め、アーティファクトを作り直せる再実行を禁じてしまう。
      const v4 = verify(path.join(root, 'missing'));
      expect(v4.status).toBe(1);
      expect(v4.outputs).toContain('outcome=failed');
      expect(v4.outputs).toContain('failure_kind=artifact_missing');
      expect(v4.outputs).not.toContain('failure_kind=infra');

      // (d2) A non-success agent step keeps the infra contract whatever the
      // artifact state: the never-ran block fires before the import.
      // 日本語: (d2) エージェントのステップが success でなければ、アーティファクトの状態にかかわらず infra の取り決めを維持する:
      // never-ran ブロックが取り込みより前に発動する。
      const v4b = verify(path.join(root, 'missing'), {
        RESOLVE_OUTCOME: 'failure',
      });
      expect(v4b.status).toBe(1);
      expect(v4b.outputs).toContain('outcome=failed');
      expect(v4b.outputs).toContain('failure_kind=infra');

      // (e) The scope guard still bites on the imported bundle: an extra file
      // outside the base-changed set travels in the bundle and is refused.
      // 日本語: (e) 取り込んだ bundle にも範囲ガードは効く: ベース側の変更集合の外にある余分なファイルが bundle に
      // 含まれていると拒否される。
      git(agent, 'reset', '-q', '--hard', headSha);
      spawnSync('git', ['merge', '--no-commit', 'origin/main'], {
        cwd: agent,
        env: gitEnv,
      });
      resolveWith('planted.txt');
      const w5 = path.join(root, 'w5');
      pkg(w5);
      writeFileSync(path.join(w5, 'address-summary.md'), 'summary\n');
      const v5 = verify(w5);
      expect(v5.status).toBe(1);
      expect(v5.stdout).toContain(
        'Agent modified files outside the conflict set',
      );
      expect(v5.outputs).toContain('outcome=failed');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('supports dry-run and workflow_dispatch', () => {
    // 【補足】手動起動（workflow_dispatch, command=resolve）と、push せずに結果だけ報告する dry-run 入力が残っていることを確認。
    expect(workflow).toContain('github.event.inputs.dry_run');
    expect(workflow).toContain('in dry-run mode');
    expect(workflow).toContain("github.event_name == 'workflow_dispatch'");
    expect(workflow).toContain("github.event.inputs.command == 'resolve'");
  });

  it('classifies push failures so forks get an actionable comment', () => {
    // Resolving merges the base in, so the push carries the base's workflow-file
    // changes; a token without the `workflow` scope is rejected, and that gets its
    // own actionable reason. A 403 (maintainer-edits off / org-owned fork / PAT
    // lacking push) and a stale force-with-lease are reported differently too.
    // 日本語: 解決ではベースをマージするので、push にはベース側のワークフローファイル変更も含まれる。`workflow` スコープの
    // ないトークンは拒否され、それには専用の対処可能な理由を付ける。403（maintainer による編集の許可がオフ /
    // 組織所有のフォーク / push 権限のない PAT）と、古くなった force-with-lease（head が動いた）も別々に報告する。
    expect(publishJob).toContain("push_fail_reason='workflow_scope'");
    expect(publishJob).toContain('grant that scope to the push bot');
    expect(publishJob).toContain("push_fail_reason='permission'");
    expect(publishJob).toContain("push_fail_reason='moved'");
    expect(publishJob).toContain('Allow edits by maintainers');
  });
});

// A /resolve request is lost after the agent succeeded whenever the push is
// declined, and before the agent even runs whenever a preflight refuses it.
// The suite below pins the recovery paths added for the largest of those
// losses (2026-06-25..08-27, 839 requests): the head moving during the run
// (17 resolutions lost), fork PRs the bot cannot push to (10 agent runs
// wasted), transient permission-API errors (silent denials), and the draft
// gate (182 skip comments on explicit requests).
//
// 日本語
// /resolve のリクエストは、エージェントが成功した後でも push が拒否されれば失われ、事前チェック（preflight）が
// 拒否すればエージェントが動く前に失われる。下のスイートは、そうした損失のうち最大のもの
// （2026-06-25〜08-27、839 件のリクエスト）に対して追加した回復経路を固定する: 実行中の head の移動
// （17 件の解決が消失）、bot が push できないフォーク PR（10 回のエージェント実行が無駄に）、権限 API の一時エラー
// （黙った拒否）、ドラフトのゲート（明示的なリクエストに対する 182 件のスキップコメント）。
// 【補足】head が動いた場合は「replay（再適用）」: エージェントの解決結果を新しい head の上に機械的に
// 載せ直して再 push を試みる。replay_* 関数群は 'Report result' ステップ内に定義されたシェル関数で、
// replayFunctions() で切り出して本物の git フィクスチャ上で実行する。
describe('qwen resolve workflow: recovering requests that used to be lost', () => {
  const workflow = readFileSync(
    path.join(repoRoot, '.github/workflows/qwen-code-pr-review.yml'),
    'utf8',
  );
  const resolveJob = job(workflow, 'resolve-pr');
  const publishJob = job(workflow, 'publish-resolution');
  const authorizeJob = job(workflow, 'authorize');
  const prepareStep = step(resolveJob, 'Prepare pull request branch');
  const reportStep = step(publishJob, 'Report result');
  const authorizeStep = step(authorizeJob, 'Check principal write permission');

  // The replay functions, dedented out of the `run: |-` block so a real git
  // fixture can exercise them exactly as the runner will.
  // 日本語: replay 用の関数群。本物の git フィクスチャがランナーと全く同じ形で実行できるよう、`run: |-` ブロックから
  // 字下げを除去して切り出す（replay_give_up() { から `if [ "$OUTCOME" = "fixed" ]` の手前まで）。
  function replayFunctions() {
    return extractBlock(
      reportStep,
      'replay_give_up() {',
      '\n          if [ "$OUTCOME" = "fixed" ]',
      { includeEnd: false },
    );
  }

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  function git(cwd, ...args) {
    const result = spawnSync('git', args, {
      cwd,
      env: gitEnv,
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      throw new Error(
        `git ${args.join(' ')} failed in ${cwd}:\n${result.stdout}\n${result.stderr}`,
      );
    }
    return result.stdout.trim();
  }

  // Builds: a bare origin with `main` and refs/pull/1/head; a runner checkout
  // on branch qwen-resolve/pr-1 holding the agent's resolution of a.txt (the
  // conflicted file) merged on top of the ORIGINAL head; and a contributor
  // clone that can move the head. Returns the paths and the original head SHA.
  // 日本語: 次のものを構築する: `main` と refs/pull/1/head を持つ bare の origin、元の head の上にエージェントによる
  // a.txt（競合ファイル）の解決をマージした qwen-resolve/pr-1 ブランチの runner checkout、そして head を動かせる
  // コントリビューターのクローン。パスと元の head SHA を返す。
  // 【補足】resolveWith でエージェントの解決の仕方（編集 'edit'・削除など）を切り替え、options.conflicted で競合ファイル名、
  // options.sibling で隣接ファイルを指定できる（パス名の扱いの検証用）。
  function makeFixture(resolveWith = 'edit', options = {}) {
    const { conflicted = 'a.txt', sibling = null } = options;
    const root = mkdtempSync(path.join(tmpdir(), 'qwen-resolve-replay-'));
    const origin = path.join(root, 'origin.git');
    const contributor = path.join(root, 'contributor');
    const runner = path.join(root, 'runner');
    git(root, 'init', '-q', '--bare', origin);
    git(root, 'init', '-q', '-b', 'main', contributor);
    writeFileSync(path.join(contributor, conflicted), 'shared line\n');
    writeFileSync(path.join(contributor, 'b.txt'), 'b original\n');
    if (sibling) {
      writeFileSync(path.join(contributor, sibling), 'sibling original\n');
    }
    git(contributor, 'add', '.');
    git(contributor, 'commit', '-q', '-m', 'chore: seed');
    git(contributor, 'checkout', '-q', '-b', 'feature');
    writeFileSync(path.join(contributor, conflicted), 'feature side\n');
    git(contributor, 'commit', '-q', '-am', 'feat: feature side');
    const originalHead = git(contributor, 'rev-parse', 'HEAD');
    git(contributor, 'checkout', '-q', 'main');
    writeFileSync(path.join(contributor, conflicted), 'main side\n');
    writeFileSync(path.join(contributor, 'c.txt'), 'c from main\n');
    git(contributor, 'add', '.');
    git(contributor, 'commit', '-q', '-m', 'feat: main side');
    git(contributor, 'remote', 'add', 'origin', origin);
    git(
      contributor,
      'push',
      '-q',
      'origin',
      'main',
      'feature:refs/pull/1/head',
    );

    git(root, 'clone', '-q', origin, runner);
    git(
      runner,
      'fetch',
      '-q',
      'origin',
      '+refs/pull/1/head:refs/remotes/origin/qwen-resolve/pr-1/head',
      '+refs/heads/main:refs/remotes/origin/main',
    );
    git(
      runner,
      'checkout',
      '-q',
      '-B',
      'qwen-resolve/pr-1',
      'refs/remotes/origin/qwen-resolve/pr-1/head',
    );
    // The agent's merge: a.txt conflicts, resolved to a line neither side had.
    // 日本語: エージェントのマージ: a.txt が競合し、どちらの側にもなかった行で解決する。
    spawnSync('git', ['merge', '--no-commit', 'origin/main'], {
      cwd: runner,
      env: gitEnv,
    });
    if (resolveWith === 'delete') {
      // Deleting the conflicted file IS the agent's resolution of it.
      // Literal pathspecs: a glob-named file must not take its wildcard
      // siblings with it.
      // 日本語: 競合ファイルを削除すること自体がエージェントによる解決。パス指定はリテラル扱い（GIT_LITERAL_PATHSPECS）:
      // glob 文字を含む名前のファイルが、ワイルドカードにマッチする隣のファイルまで巻き込んではならない。
      spawnSync('git', ['rm', '-q', '--', conflicted], {
        cwd: runner,
        env: { ...gitEnv, GIT_LITERAL_PATHSPECS: '1' },
      });
    } else {
      writeFileSync(path.join(runner, conflicted), 'resolved by agent\n');
      spawnSync('git', ['add', '--', conflicted], {
        cwd: runner,
        env: { ...gitEnv, GIT_LITERAL_PATHSPECS: '1' },
      });
    }
    git(runner, 'commit', '-q', '-m', 'fix: resolve merge conflicts with main');
    const resolvedCommit = git(runner, 'rev-parse', 'HEAD');
    return { root, origin, contributor, runner, originalHead, resolvedCommit };
  }

  // 【補足】コントリビューターが PR の head に新しいコミットを push した状況（エージェント実行中の head 移動）を再現し、
  // 新しい head SHA を返す。
  function moveHead(fixture, file, content) {
    git(fixture.contributor, 'checkout', '-q', 'feature');
    writeFileSync(path.join(fixture.contributor, file), content);
    git(fixture.contributor, 'add', file);
    git(
      fixture.contributor,
      'commit',
      '-q',
      '-m',
      `chore: move head (${file})`,
    );
    git(
      fixture.contributor,
      'push',
      '-q',
      'origin',
      'feature:refs/pull/1/head',
    );
    return git(fixture.contributor, 'rev-parse', 'HEAD');
  }

  function runReplay(fixture) {
    // The production step has already scrubbed the workspace before the
    // replay runs (#10428): no .git/config — so no `origin` remote and no
    // user.name/email — and no global config. Reproduce that state so the
    // replay must carry its own identity and fetch by URL.
    // 日本語: 本番のステップでは replay の実行前にワークスペースが掃除済み（#10428）: .git/config がない — つまり
    // `origin` リモートも user.name/email もない — し、グローバル設定もない。その状態を再現し、replay が自前の
    // コミット者情報を持ち、URL で fetch しなければならないようにする。
    // 【補足】スクリプトは replay_on_moved_head を実行し、結果（rc, 更新後の HEAD_SHA, replayed_on, HEAD, ブランチ,
    // 作業ツリー状態）を `key=value` 行で出力する。それを Object.fromEntries でオブジェクト化して返す。
    const replayEnv = { ...gitEnv };
    for (const key of [
      'GIT_AUTHOR_NAME',
      'GIT_AUTHOR_EMAIL',
      'GIT_COMMITTER_NAME',
      'GIT_COMMITTER_EMAIL',
    ]) {
      delete replayEnv[key];
    }
    const script = [
      'set -euo pipefail',
      'rm -f .git/config',
      replayFunctions(),
      'replayed_on=""',
      'if replay_on_moved_head; then rc=0; else rc=$?; fi',
      'echo "rc=$rc"',
      'echo "HEAD_SHA=$HEAD_SHA"',
      'echo "replayed_on=$replayed_on"',
      'echo "head=$(git rev-parse HEAD)"',
      'echo "branch=$(git rev-parse --abbrev-ref HEAD)"',
      'echo "status=$(git status --porcelain | tr "\\n" ";")"',
    ].join('\n');
    const result = spawnSync('bash', ['-c', script], {
      cwd: fixture.runner,
      env: {
        ...replayEnv,
        PR_NUMBER: '1',
        HEAD_SHA: fixture.originalHead,
        BASE_REF: 'main',
        REPO: 'QwenLM/qwen-code',
        // The replay fetches by URL (the scrub removes the `origin` remote
        // with .git/config); point it at the fixture's bare repository.
        // 日本語: replay は URL で fetch する（掃除で .git/config ごと `origin` リモートが消えるため）。フィクスチャの bare リポジトリを指す。
        RESOLVE_ORIGIN_URL: fixture.origin,
      },
      encoding: 'utf8',
    });
    const out = Object.fromEntries(
      result.stdout
        .split('\n')
        .filter((line) =>
          /^(rc|HEAD_SHA|replayed_on|head|branch|status)=/.test(line),
        )
        .map((line) => line.split(/=(.*)/s).slice(0, 2)),
    );
    return { ...out, stdout: result.stdout, stderr: result.stderr };
  }

  it('replays the resolution when the head moved in files the conflict did not touch', () => {
    // 【補足】head が競合と無関係なファイル（b.txt）だけを変えて動いた場合、エージェントの解決を新しい head 上に
    // 載せ直せる（replay 成功）ことを検証する。エージェントを再実行せずに解決を救えるのがポイント。
    const fixture = makeFixture();
    try {
      const newHead = moveHead(
        fixture,
        'b.txt',
        'b changed after the agent started\n',
      );
      const out = runReplay(fixture);
      expect(out.rc, out.stdout + out.stderr).toBe('0');
      // The lease for the second push is taken on the NEW head.
      // 日本語: 2 回目の push のリース（force-with-lease の期待値）は「新しい」head に対して取る。
      expect(out.HEAD_SHA).toBe(newHead);
      expect(out.replayed_on).toBe(newHead);
      expect(out.status).toBe('');
      // The replayed commit sits on the new head, merges the base, keeps the
      // agent's resolution and the contributor's new change, and reuses the
      // agent's commit message (CI rejects git's default merge message).
      // 日本語: replay したコミットは新しい head の上にあり、ベースをマージし、エージェントの解決とコントリビューターの
      // 新しい変更の両方を保ち、エージェントのコミットメッセージを再利用する（CI は git 既定のマージメッセージを拒否する）。
      const parents = git(
        fixture.runner,
        'log',
        '-1',
        '--format=%P',
        out.head,
      ).split(' ');
      expect(parents).toContain(newHead);
      expect(parents).toContain(
        git(fixture.runner, 'rev-parse', 'origin/main'),
      );
      expect(readFileSync(path.join(fixture.runner, 'a.txt'), 'utf8')).toBe(
        'resolved by agent\n',
      );
      expect(readFileSync(path.join(fixture.runner, 'b.txt'), 'utf8')).toBe(
        'b changed after the agent started\n',
      );
      expect(readFileSync(path.join(fixture.runner, 'c.txt'), 'utf8')).toBe(
        'c from main\n',
      );
      expect(git(fixture.runner, 'log', '-1', '--format=%s', out.head)).toBe(
        'fix: resolve merge conflicts with main',
      );
      // The scrub removed user.name/email with .git/config; the replay must
      // bring the bot identity itself (the author is reused from the agent's
      // commit by -C).
      // 日本語: 掃除で .git/config ごと user.name/email が消えているので、replay は bot の身元を自分で持ち込む必要がある
      // （作者 author は -C によってエージェントのコミットから再利用する）。
      expect(
        git(fixture.runner, 'log', '-1', '--format=%cn <%ce>', out.head),
      ).toBe('qwen-code-dev-bot <qwen-code-dev-bot@users.noreply.github.com>');
      // Only base-changed files differ from the new head: the scope guard holds.
      // 日本語: 新しい head との差分はベース側で変わったファイルだけ: 範囲ガードが保たれている。
      expect(
        git(fixture.runner, 'diff', '--name-only', newHead, out.head)
          .split('\n')
          .sort(),
      ).toEqual(['a.txt', 'c.txt']);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('gives up, and restores the original resolution, when the new head touched a conflicted file', () => {
    // 【補足】新しい head が競合ファイル（a.txt）自体を変えていた場合、機械的な再適用は安全でないので諦める（rc=1）。
    const fixture = makeFixture();
    try {
      moveHead(fixture, 'a.txt', 'feature side, edited again\n');
      const out = runReplay(fixture);
      expect(out.rc, out.stdout + out.stderr).toBe('1');
      expect(out.stdout).toContain(
        'Replay gave up: a.txt still conflicts and the new head changed it',
      );
      // Nothing was taken from the agent's merge for a file the contributor
      // rewrote, the lease SHA is untouched, and the checkout is back on the
      // original resolution with a clean tree — the artifact and the "moved"
      // comment describe exactly what exists.
      // 日本語: コントリビューターが書き換えたファイルについてエージェントのマージから何も持ち込まず、リースの SHA は
      // そのまま、checkout はきれいな作業ツリーで元の解決に戻っている — アーティファクトと「moved」コメントが
      // 実在するものを正確に表すようにするため。
      expect(out.HEAD_SHA).toBe(fixture.originalHead);
      expect(out.replayed_on).toBe('');
      expect(out.branch).toBe('qwen-resolve/pr-1');
      expect(out.head).toBe(fixture.resolvedCommit);
      expect(out.status).toBe('');
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('gives up when the head did not move at all (the push failed for another reason)', () => {
    // 【補足】head が動いていないのに呼ばれた場合（push 失敗の原因が別）は replay しても意味がないので諦める。
    const fixture = makeFixture();
    try {
      const out = runReplay(fixture);
      expect(out.rc, out.stdout + out.stderr).toBe('1');
      expect(out.stdout).toContain('the push was declined for another reason');
      expect(out.head).toBe(fixture.resolvedCommit);
      expect(out.branch).toBe('qwen-resolve/pr-1');
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('wires the replay into the push path with a lease on the new head, and never re-runs the agent', () => {
    // 【補足】push 失敗理由が moved のときだけ replay → 再 push する配線になっていることを静的に確認する。
    expect(reportStep).toContain(
      '[ "$push_fail_reason" = "moved" ] && replay_on_moved_head && push_resolution',
    );
    // The lease still names ${HEAD_SHA}; the replay moves that variable to the
    // new head instead of pushing with a bare --force.
    // 日本語: リースは引き続き ${HEAD_SHA} を指す。replay は素の --force で push する代わりに、その変数を新しい head に移す。
    expect(reportStep).toContain(
      '--force-with-lease="refs/heads/${HEAD_REF}:${HEAD_SHA}"',
    );
    expect(reportStep).toContain('HEAD_SHA="$new_sha"');
    expect(reportStep).not.toContain('--force ');
    // The replay re-applies the structural checks of 'Resolution check'.
    // 日本語: replay は 'Resolution check' の構造的検査（競合マーカー、merge-tree、範囲の比較）をもう一度適用する。
    const replay = replayFunctions();
    expect(replay).toContain("grep -InE -e '^(<<<<<<<|>>>>>>>) '");
    expect(replay).toContain(
      'git merge-tree --write-tree "origin/${BASE_REF}" HEAD',
    );
    expect(replay).toContain('comm -23 <(printf');
    expect(replay).not.toContain('qwen-code-action');
    // The credentialed steps remove the workspace .git/config — and with it
    // the `origin` remote — before they run, so the replay must fetch by URL.
    // 日本語: 認証情報付きのステップは実行前にワークスペースの .git/config — と一緒に `origin` リモート — を削除するので、
    // replay は URL で fetch しなければならない。
    expect(replay).toContain(
      'git fetch "${RESOLVE_ORIGIN_URL:-https://github.com/${REPO}.git}"',
    );
    expect(replay).not.toContain('git fetch origin');
    // And the comment says a replay happened, and where the pushed tree is:
    // the first artifact holds the ORIGINAL resolution (uploaded before the
    // replay ran), so a replay records what it pushed for a second upload.
    // 日本語: さらにコメントは replay が行われたことと、push したツリーの場所を伝える: 最初のアーティファクトには
    // 「元の」解決（replay 前にアップロード）が入っているので、replay は push した内容を記録して 2 回目のアップロードに回す。
    expect(reportStep).toContain('the resolution was replayed on top of it');
    expect(reportStep).toContain(
      'git diff "origin/${BASE_REF}...HEAD" > "${WORKDIR}/pushed/pushed.diff"',
    );
    expect(reportStep).toContain('qwen-resolve-pr-${PR_NUMBER}-pushed');
    const pushedUpload = step(publishJob, 'Upload pushed tree');
    expect(pushedUpload).toContain(
      "name: 'qwen-resolve-pr-${{ needs.resolve-pr.outputs.pr_number }}-pushed'",
    );
    expect(pushedUpload).toContain("path: '${{ env.WORKDIR }}/pushed/'");
    // always() (not the resolve-pr prepare gate, which has no meaning here);
    // quote style is the workflow author's choice, so match either.
    // 日本語: 条件は always()（resolve-pr の prepare ゲートはこのジョブでは意味を持たない）。引用符の種類は
    // ワークフロー作者の好みなので、どちらにもマッチさせる。
    expect(pushedUpload).toMatch(/if:\s*['"]\$\{\{ always\(\) \}\}['"]/);
    expect(pushedUpload).not.toContain('steps.prepare.outputs.decision');
    expect(publishJob.indexOf("- name: 'Upload pushed tree'")).toBeGreaterThan(
      publishJob.indexOf("- name: 'Report result'"),
    );
  });

  it('defines every uppercase variable the resolve-pr and publish run blocks expand', () => {
    // The steps run under `set -u`; a ${NAME} the env block does not define
    // aborts the step at first use. The replay was shipped once with BASE_REF
    // missing from 'Report result' — the fixture test injected it, so nothing
    // noticed. Cover every run block of the job, not just that one.
    // 日本語: ステップは `set -u` の下で動くので、env ブロックで定義されていない ${NAME} は最初の使用時にステップを
    // 中断させる。replay は一度 'Report result' に BASE_REF が無いまま出荷された — フィクスチャテストが値を注入して
    // いたので誰も気づかなかった。その 1 ステップだけでなく、ジョブのすべての run ブロックを対象にする。
    // 【補足】手順: (1) ジョブレベル env（インデント 6）とステップレベル env（インデント 10）の変数名を集める、
    // (2) run 本文内で `NAME=` と代入される変数を集める、(3) `$NAME`/`${NAME}` で参照される大文字変数から
    // GITHUB_* と組み込み変数（builtins）を除き、どこにも定義のないものを missing として報告する。
    const builtins = new Set([
      'GITHUB_OUTPUT',
      'GITHUB_REPOSITORY',
      'GITHUB_STEP_SUMMARY',
      'GITHUB_ENV',
      'GITHUB_PATH',
      'RUNNER_TEMP',
      'HOME',
      'PATH',
      'RANDOM',
      'PIPESTATUS',
      'BASH_REMATCH',
    ]);
    for (const jobText of [resolveJob, publishJob]) {
      const jobEnv = new Set(
        [...jobText.matchAll(/^ {6}([A-Z][A-Z0-9_]*): /gm)].map((m) => m[1]),
      );
      const stepBlocks = jobText.split(/\n {6}- name: /).slice(1);
      for (const block of stepBlocks) {
        if (!/\n {8}run: \|-?\n/.test(block)) {
          continue;
        }
        const name = block.slice(0, block.indexOf('\n'));
        const stepEnv = new Set(
          [...block.matchAll(/^ {10}([A-Z][A-Z0-9_]*): /gm)].map((m) => m[1]),
        );
        const run = block.slice(block.search(/\n {8}run: \|-?\n/));
        const assigned = new Set(
          [...run.matchAll(/(?:^|[\s;{(])([A-Z][A-Z0-9_]*)=/gm)].map(
            (m) => m[1],
          ),
        );
        const referenced = new Set(
          [...run.matchAll(/\$\{?([A-Z][A-Z0-9_]+)\b/g)]
            .map((m) => m[1])
            .filter((v) => !v.startsWith('GITHUB_')),
        );
        const missing = [...referenced].filter(
          (v) =>
            !jobEnv.has(v) &&
            !stepEnv.has(v) &&
            !assigned.has(v) &&
            !builtins.has(v),
        );
        expect(
          missing,
          `step ${name} expands undefined: ${missing.join(', ')}`,
        ).toEqual([]);
      }
    }
    // And the one that shipped missing is now there (the replay lives in the
    // publish job, whose refs come from the agent job's outputs).
    // 日本語: そして以前欠けたまま出荷された変数が、今は存在する（replay は publish ジョブにあり、その ref は
    // エージェントジョブの出力から来る）。
    expect(step(publishJob, 'Report result')).toContain(
      "BASE_REF: '${{ needs.resolve-pr.outputs.base_ref }}'",
    );
  });

  it('refuses fork PRs the bot cannot push to before spending an agent run', () => {
    // 【補足】フォーク PR で「Allow edits by maintainers」がオフだと bot は push できない。エージェントを動かす前
    // （prepare ステップ）に断ることで、無駄な実行（過去に 10 回）を防ぐ。
    expect(prepareStep).toContain('maintainerCanModify');
    expect(prepareStep).toContain(
      '[ "$head_repo" != "$REPO" ] && [ "$maintainer_can_modify" != "true" ]',
    );
    expect(prepareStep).toContain('**Allow edits by maintainers** off');
    // Same-repo PRs report maintainerCanModify=false too; the fork check must
    // be conjoined with the head-repo comparison or every in-repo PR is refused.
    // 日本語: 同一リポジトリの PR でも maintainerCanModify=false が返る。フォーク判定は head リポジトリの比較と
    // AND で組み合わせなければ、リポジトリ内のすべての PR が拒否されてしまう。
    expect(prepareStep).not.toMatch(
      /\n\s+if \[ "\$maintainer_can_modify" != "true" \]; then/,
    );
  });

  it('no longer refuses draft PRs', () => {
    // /resolve is an explicit request by a writer; a draft with conflicts is
    // where resolving is cheapest. The automatic review lane keeps its gate.
    // 日本語: /resolve は書き込み権限を持つ人による明示的なリクエストであり、競合のあるドラフトこそ解決コストが
    // 最も安い段階。自動レビューのレーンはドラフトのゲートを維持する。
    expect(prepareStep).not.toContain('is draft.');
    expect(prepareStep).not.toContain('isDraft');
    expect(job(workflow, 'delay-automatic-review')).toContain('is draft.');
  });

  it('retries a transient permission-API error before denying, and still fails closed', () => {
    expect(authorizeJob).toContain(
      'failed transiently (attempt ${attempt} of 3)',
    );
    expect(authorizeJob).toContain('No server is currently available');
    // The strings above stay put if the loop itself regresses: the bound,
    // the backoff, and the retry branch are pinned by the behavioural tests
    // below, and their YAML anchors here.
    // 日本語: 上の文字列はループ自体が退行しても残りうる: 回数上限・バックオフ・リトライ分岐は下の振る舞いテストで固定し、
    // ここではその YAML 上の目印を固定する。
    expect(authorizeJob).toContain('[ "$attempt" -lt 3 ]');
    expect(authorizeJob).toContain('sleep $((attempt * 5))');
    // After the retries the original fail-closed denial is unchanged.
    // 日本語: リトライを使い切った後は、従来どおり安全側に倒した拒否（should_review=false）のまま。
    expect(authorizeJob).toContain(
      '::error::Permission API call failed for ${principal}: ${api_error}',
    );
    expect(authorizeJob).toContain(
      'echo "should_review=false" >> "$GITHUB_OUTPUT"',
    );
  });

  // --- classify_push_failure: order pin + behaviour against real push logs ---
  // 日本語: --- classify_push_failure: 判定順の固定と、実際の push ログに対する振る舞い ---
  // 【補足】classify_push_failure は 'Report result' 内のシェル関数で、push ログ（$push_log）を読んで
  // push_fail_reason を workflow_scope / moved / permission / other のいずれかに設定する。

  it('tests the lease-decline signature before the permission patterns', () => {
    // git echoes the destination branch into the push log; the permission
    // patterns are substrings of plausible branch names, the moved patterns
    // are server phrases a branch name cannot contain. Order is the guard.
    // 日本語: git は push ログに宛先ブランチ名をそのまま出力する。permission のパターン（"403" や "permission" 等）は
    // ありがちなブランチ名の部分文字列になりうるが、moved のパターンはブランチ名に含まれえないサーバーの文言。
    // だから判定の順序（workflow_scope → moved → permission）そのものがガードになる。
    const scope = reportStep.indexOf("push_fail_reason='workflow_scope'");
    const moved = reportStep.indexOf("push_fail_reason='moved'");
    const permission = reportStep.indexOf("push_fail_reason='permission'");
    expect(scope).toBeGreaterThan(-1);
    expect(scope).toBeLessThan(moved);
    expect(moved).toBeLessThan(permission);
  });

  // 【補足】classifyFunction: ワークフローから classify_push_failure() の定義を切り出す。
  // classifyScript: 与えた行を push.log に書き、関数定義＋scriptLines を bash で実行する。
  // classifyLog: 1 回分類して reason=... の値を返す簡易版。staleInfoLog: リース拒否（stale info）の典型的な push ログ。
  function classifyFunction() {
    return extractBlock(
      reportStep,
      'classify_push_failure() {',
      '\n          }',
    );
  }

  function classifyScript(lines, scriptLines, extraEnv = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), 'qwen-classify-'));
    try {
      const pushLog = path.join(dir, 'push.log');
      writeFileSync(pushLog, `${lines.join('\n')}\n`);
      return spawnSync(
        'bash',
        [
          '-c',
          ['set -euo pipefail', classifyFunction(), ...scriptLines].join('\n'),
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, push_log: pushLog, ...extraEnv },
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function classifyLog(lines) {
    const result = classifyScript(lines, [
      'classify_push_failure',
      'printf "reason=%s\\n" "$push_fail_reason"',
    ]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout.match(/^reason=(.*)$/m)?.[1];
  }

  const staleInfoLog = (branch) => [
    'To github.com:contributor/repo.git',
    ` ! [remote rejected] HEAD -> ${branch} (stale info)`,
    "error: failed to push some refs to 'github.com/contributor/repo.git'",
  ];

  it('classifies a moved head by its lease decline even when the branch name echoes a permission substring', () => {
    expect(classifyLog(staleInfoLog('feature'))).toBe('moved');
    expect(classifyLog(staleInfoLog('fix/permission-prompt'))).toBe('moved');
    expect(classifyLog(staleInfoLog('fix-403-error'))).toBe('moved');
    // A branch that merely CONTAINS a moved-reason phrase — even parenthesised,
    // which refnames legally allow — is not a lease decline: git prints the
    // real reason last on the line, and the moved arm anchors to end-of-line.
    // These also pin the parenthesised patterns against a bare-word
    // regression, which every one of these branch names would trip.
    // 日本語: moved の理由を表す文言を名前に「含むだけ」のブランチ — ref 名として合法な括弧付きであっても — は
    // リース拒否ではない: git は本当の理由を行の最後に出力し、moved の分岐は行末に固定（アンカー）している。
    // これらは括弧付きパターンを素の単語マッチに戻す退行も防ぐ（そう退行すると、ここのどのブランチ名でも誤判定する）。
    expect(
      classifyLog([
        ' ! [remote rejected] HEAD -> x(non-fast-forward)y (protected branch hook declined)',
      ]),
    ).toBe('permission');
    expect(
      classifyLog([
        ' ! [remote rejected] HEAD -> fix/non-fast-forward (cannot be updated)',
      ]),
    ).toBe('permission');
    expect(
      classifyLog([
        ' ! [remote rejected] HEAD -> fix/non-fast-forward-retry (pre-receive hook declined)',
        "fatal: unable to access 'https://github.com/contributor/repo.git/': The requested URL returned error: 403",
      ]),
    ).toBe('permission');
    // Genuine access problems still classify as permission, the workflow-scope
    // arm keeps its priority over both, and unknown failures stay 'other'.
    // 日本語: 本物のアクセス問題は引き続き permission と分類され、workflow スコープの分岐は両者より優先され、
    // 未知の失敗は 'other' のまま。
    expect(
      classifyLog([
        "fatal: unable to access 'https://github.com/contributor/repo.git/': The requested URL returned error: 403",
      ]),
    ).toBe('permission');
    expect(
      classifyLog([
        'remote: refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope',
      ]),
    ).toBe('workflow_scope');
    expect(classifyLog(['error: something else entirely'])).toBe('other');
  });

  it('re-classifies from the current push log when the replay push fails for a new reason', () => {
    // After a failed replay push, classify_push_failure runs a second time;
    // the reported reason must come from the second push's log, not the stale
    // 'moved' from the first.
    // 日本語: replay 後の push が失敗すると classify_push_failure が 2 回目に実行される。報告する理由は、1 回目の古い
    // 'moved' ではなく 2 回目の push のログから得たものでなければならない（前回の値が残らないこと）。
    const result = classifyScript(
      staleInfoLog('feature'),
      [
        'classify_push_failure',
        'printf "first=%s\\n" "$push_fail_reason"',
        'printf "%s\\n" "$SECOND_LOG" > "$push_log"',
        'classify_push_failure',
        'printf "second=%s\\n" "$push_fail_reason"',
      ],
      {
        SECOND_LOG:
          "fatal: unable to access 'https://github.com/contributor/repo.git/': The requested URL returned error: 403",
      },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('first=moved');
    expect(result.stdout).toContain('second=permission');
  });

  it('says in the replay comment what the run artifact does and does not describe', () => {
    // The artifact's pr.diff is computed before the replay runs; the pushed
    // tree is the replay. The comment must say so, and must not claim files
    // were taken from the agent's merge when the replay merged clean.
    // 日本語: アーティファクトの pr.diff は replay の実行前に計算され、push したツリーは replay の結果。コメントはそう伝え、
    // replay がきれいにマージできた場合に「ファイルをエージェントのマージから持ってきた」と主張してはならない。
    const armStart = reportStep.indexOf('elif [ -n "$replayed_on" ]; then');
    expect(armStart).toBeGreaterThan(-1);
    const arm = reportStep.slice(
      armStart,
      reportStep.indexOf('\n                else', armStart),
    );
    expect(arm).toContain('the resolution was replayed on top of it');
    expect(arm).toContain(
      'where a file still conflicted and the new commits had not touched it',
    );
    expect(arm).toContain(
      'describes the original resolution it was replayed from',
    );
  });

  // --- replay fixtures: the empty-merge give-up and deletion resolutions ---
  // 日本語: --- replay のフィクスチャ: 空マージでの断念と、削除による解決 ---

  // The contributor merges the base into their PR branch while the agent
  // runs; the replay's re-merge of the base then changes nothing, so the
  // lane must give up cleanly instead of committing an unchanged tree.
  // 日本語: エージェント実行中に、コントリビューターがベースを自分の PR ブランチにマージする。すると replay での
  // ベースの再マージは何も変えないので、変更のないツリーをコミットせずにきれいに諦めなければならない。
  function mergeMainIntoHead(fixture) {
    git(fixture.contributor, 'checkout', '-q', 'feature');
    const merge = spawnSync('git', ['merge', '--no-edit', 'main'], {
      cwd: fixture.contributor,
      env: gitEnv,
      encoding: 'utf8',
    });
    // a.txt still conflicts between feature and main; the contributor keeps
    // their side and completes the merge themselves.
    // 日本語: a.txt は feature と main の間でまだ競合する。コントリビューターは自分の側を残してマージを自分で完了させる。
    expect(merge.status).not.toBe(0);
    writeFileSync(
      path.join(fixture.contributor, 'a.txt'),
      'feature side, merged by the contributor\n',
    );
    git(fixture.contributor, 'add', 'a.txt');
    git(fixture.contributor, 'commit', '-q', '--no-edit');
    git(
      fixture.contributor,
      'push',
      '-q',
      'origin',
      'feature:refs/pull/1/head',
    );
    return git(fixture.contributor, 'rev-parse', 'HEAD');
  }

  it('gives up cleanly when the new head already merged the base itself', () => {
    const fixture = makeFixture();
    try {
      const newHead = mergeMainIntoHead(fixture);
      expect(newHead).not.toBe(fixture.originalHead);
      const out = runReplay(fixture);
      expect(out.rc, out.stdout + out.stderr).toBe('1');
      expect(out.stdout).toContain('changes nothing');
      expect(out.HEAD_SHA).toBe(fixture.originalHead);
      expect(out.replayed_on).toBe('');
      expect(out.branch).toBe('qwen-resolve/pr-1');
      expect(out.head).toBe(fixture.resolvedCommit);
      expect(out.status).toBe('');
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('replays a resolution that deleted the conflicted file', () => {
    const fixture = makeFixture('delete');
    try {
      const newHead = moveHead(
        fixture,
        'b.txt',
        'b changed after the agent started\n',
      );
      const out = runReplay(fixture);
      expect(out.rc, out.stdout + out.stderr).toBe('0');
      expect(out.HEAD_SHA).toBe(newHead);
      expect(out.replayed_on).toBe(newHead);
      // The agent's version of a.txt IS its deletion: the pushed tree must
      // not have the file back, and the scope guard still holds.
      // 日本語: エージェントにとっての a.txt の解決は「削除」そのもの: push したツリーにファイルが復活してはならず、範囲ガードも保たれる。
      expect(existsSync(path.join(fixture.runner, 'a.txt'))).toBe(false);
      expect(
        git(fixture.runner, 'ls-tree', '--name-only', out.head),
      ).not.toContain('a.txt');
      expect(
        git(fixture.runner, 'diff', '--name-only', newHead, out.head)
          .split('\n')
          .sort(),
      ).toEqual(['a.txt', 'c.txt']);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  // Conflicted filenames legally carry glob characters; the replay's per-file
  // diff/checkout/rm pathspecs must stay literal (GIT_LITERAL_PATHSPECS) or a
  // file named `a[1].txt` widens every one of them to its sibling `a1.txt`.
  // 日本語: 競合ファイル名には glob 文字が合法的に含まれうる。replay がファイルごとに使う diff/checkout/rm のパス指定は
  // リテラルのまま（GIT_LITERAL_PATHSPECS）でなければならない。さもないと `a[1].txt` という名前のファイルが、
  // それらすべてを隣の `a1.txt` にまで広げてしまう（`[1]` が文字クラスとして解釈されるため）。
  it('replays when the head moved only in a glob sibling of the conflicted file', () => {
    const fixture = makeFixture('edit', {
      conflicted: 'a[1].txt',
      sibling: 'a1.txt',
    });
    try {
      const newHead = moveHead(
        fixture,
        'a1.txt',
        'sibling edited by the new head\n',
      );
      const out = runReplay(fixture);
      expect(out.rc, out.stdout + out.stderr).toBe('0');
      expect(out.HEAD_SHA).toBe(newHead);
      expect(out.replayed_on).toBe(newHead);
      // Both files intact: the agent's resolution of the conflicted file and
      // the new head's edit of its wildcard sibling.
      // 日本語: 両方のファイルが無傷: 競合ファイルに対するエージェントの解決と、ワイルドカード上の隣ファイルへの新しい head の編集。
      expect(readFileSync(path.join(fixture.runner, 'a[1].txt'), 'utf8')).toBe(
        'resolved by agent\n',
      );
      expect(readFileSync(path.join(fixture.runner, 'a1.txt'), 'utf8')).toBe(
        'sibling edited by the new head\n',
      );
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('keeps a glob sibling alive when a deletion resolution is replayed', () => {
    const fixture = makeFixture('delete', {
      conflicted: 'a[1].txt',
      sibling: 'a1.txt',
    });
    try {
      const newHead = moveHead(
        fixture,
        'a1.txt',
        'sibling edited by the new head\n',
      );
      const out = runReplay(fixture);
      expect(out.rc, out.stdout + out.stderr).toBe('0');
      expect(out.HEAD_SHA).toBe(newHead);
      expect(out.replayed_on).toBe(newHead);
      // The agent deleted a[1].txt; `git rm` must not have staged its
      // wildcard sibling along with it.
      // 日本語: エージェントは a[1].txt を削除した。`git rm` がワイルドカード上の隣ファイルまで一緒にステージしていてはならない。
      expect(existsSync(path.join(fixture.runner, 'a[1].txt'))).toBe(false);
      expect(readFileSync(path.join(fixture.runner, 'a1.txt'), 'utf8')).toBe(
        'sibling edited by the new head\n',
      );
      expect(
        git(fixture.runner, 'ls-tree', '--name-only', out.head).split('\n'),
      ).toContain('a1.txt');
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  // --- authorize retry loop: behaviour against a scripted gh ---
  // 日本語: --- authorize のリトライループ: 台本どおりに応答する gh スタブに対する振る舞い ---
  // 【補足】runAuthorizeRetry(plan) の仕組み:
  //   1. plan の各行（`ok:<出力>` か `fail:<エラー>`）を n 回目の gh 呼び出しの応答として順に返す gh スタブを置く。
  //   2. sleep をシェル関数で上書きし、実際には待たずに秒数を sleeps.log に記録する（テストを速く保つ）。
  //   3. authorize ステップのリトライ部分を bash で実行し、GITHUB_OUTPUT・サマリー・呼び出し履歴・sleep 履歴を返す。
  function authorizeRetryBlock() {
    return extractBlock(
      authorizeStep,
      'api_error_file="$(mktemp)"',
      '\n          esac',
    );
  }

  function runAuthorizeRetry(plan) {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'qwen-authorize-retry-'));
    try {
      const binDir = path.join(tempDir, 'bin');
      mkdirSync(binDir);
      const planFile = path.join(tempDir, 'plan.txt');
      const callLog = path.join(tempDir, 'calls.log');
      const sleepLog = path.join(tempDir, 'sleeps.log');
      const outputFile = path.join(tempDir, 'output');
      const summaryFile = path.join(tempDir, 'summary');
      writeFileSync(planFile, `${plan.join('\n')}\n`);
      writeFileSync(callLog, '');
      writeFileSync(sleepLog, '');
      writeFileSync(outputFile, '');
      writeFileSync(summaryFile, '');
      writeFileSync(
        path.join(binDir, 'gh'),
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'printf "%s\\n" "$*" >> "$AUTHORIZE_CALL_LOG"',
          'n="$(cat "$AUTHORIZE_CALL_COUNT" 2>/dev/null || echo 0)"',
          'n=$((n + 1))',
          'printf "%s\\n" "$n" > "$AUTHORIZE_CALL_COUNT"',
          'line="$(sed -n "${n}p" "$AUTHORIZE_PLAN_FILE")"',
          'case "$line" in',
          '  ok:*) printf "%s\\n" "${line#ok:}" ;;',
          '  fail:*) printf "%s\\n" "${line#fail:}" >&2; exit 1 ;;',
          'esac',
        ].join('\n'),
      );
      chmodSync(path.join(binDir, 'gh'), 0o755);
      const result = spawnSync(
        'bash',
        [
          '-c',
          [
            'set -euo pipefail',
            'sleep() { printf "%s\\n" "$1" >> "$AUTHORIZE_SLEEP_LOG"; }',
            'principal=commenter',
            'GITHUB_REPOSITORY=owner/repo',
            authorizeRetryBlock(),
          ].join('\n'),
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
            AUTHORIZE_PLAN_FILE: planFile,
            AUTHORIZE_CALL_COUNT: path.join(tempDir, 'count'),
            AUTHORIZE_CALL_LOG: callLog,
            AUTHORIZE_SLEEP_LOG: sleepLog,
            GITHUB_OUTPUT: outputFile,
            GITHUB_STEP_SUMMARY: summaryFile,
          },
        },
      );
      return {
        ...result,
        output: readFileSync(outputFile, 'utf8'),
        summary: readFileSync(summaryFile, 'utf8'),
        calls: readFileSync(callLog, 'utf8').split('\n').filter(Boolean),
        sleeps: readFileSync(sleepLog, 'utf8').split('\n').filter(Boolean),
      };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  const TRANSIENT_503 = 'fail:HTTP 503: No server is currently available';

  // 【補足】以下 3 つ: 一時的な 503 は 5 秒・10 秒のバックオフで最大 3 回まで試行して成功すれば許可、
  // 3 回とも失敗なら拒否（fail closed）、404 のような一時的でないエラーはリトライせず即拒否、を検証する。
  it('retries a transient permission-API error twice, then allows the writer', () => {
    const out = runAuthorizeRetry([TRANSIENT_503, TRANSIENT_503, 'ok:write']);
    expect(out.status, out.stdout + out.stderr).toBe(0);
    expect(out.output).toContain('should_review=true');
    expect(out.calls).toHaveLength(3);
    for (const call of out.calls) {
      expect(call).toBe(
        'api repos/owner/repo/collaborators/commenter/permission --jq .permission',
      );
    }
    expect(out.sleeps).toEqual(['5', '10']);
    expect(out.stdout).toContain('failed transiently (attempt 1 of 3)');
    expect(out.stdout).toContain('failed transiently (attempt 2 of 3)');
  });

  it('denies after three transient failures — fail closed', () => {
    const out = runAuthorizeRetry([
      TRANSIENT_503,
      TRANSIENT_503,
      TRANSIENT_503,
    ]);
    expect(out.status, out.stdout + out.stderr).toBe(0);
    expect(out.output).toContain('should_review=false');
    expect(out.output).not.toContain('should_review=true');
    expect(out.calls).toHaveLength(3);
    expect(out.stdout).toContain(
      '::error::Permission API call failed for commenter',
    );
    expect(out.summary).toContain(
      'Failed to check permission for commenter (API error:',
    );
  });

  it('denies a non-transient permission-API error on the first attempt', () => {
    const out = runAuthorizeRetry(['fail:HTTP 404: Not Found']);
    expect(out.status, out.stdout + out.stderr).toBe(0);
    expect(out.output).toContain('should_review=false');
    expect(out.output).not.toContain('should_review=true');
    expect(out.calls).toHaveLength(1);
    expect(out.sleeps).toEqual([]);
    expect(out.summary).toContain(
      'Failed to check permission for commenter (API error:',
    );
  });
});
