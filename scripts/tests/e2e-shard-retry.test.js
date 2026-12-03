/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CI の E2E 実行スクリプト .github/scripts/run-e2e-tests.sh のうち、
// sandbox:none シャード（shard。テストを分割した 1 区画）の「1 回だけの再試行（retry）」と
// 「ジョブ残り時間による再試行可否の判定（budget gate）」を、実際に bash で実行して検証する。
// npm と date を PATH 上のスタブ（偽コマンド）に差し替えることで、
//   - 何回目の npm 呼び出しを失敗させるか（NPM_FAIL_CALLS）
//   - ジョブ開始からの経過秒数（E2E_JOB_START_EPOCH を now - elapsedSeconds に設定）
// を自由に操作できる。run_shard は npm を 2 回呼ぶ（1 回目: 本体シャード、2 回目: 隔離スイート）ので、
// npm の呼び出し回数から「再試行したか」「どこで止まったか」を判定している。

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Executes the E2E runner with npm stubbed and the clock pinned, so the
// retry's exit-code semantics and budget gate are witnessed by bash rather
// than by shape assertions alone. Bash-driven, so it is excluded from the
// Windows lanes in vitest.config.ts.
//
// 日本語
// npm をスタブ化し時計を固定した状態で E2E ランナーを実際に実行し、再試行の終了コードの意味と
// 予算ゲート（budget gate）を、形（スクリプトの文字列）へのアサーションだけでなく bash 上の挙動で確認する。
// bash で動かすため、vitest.config.ts で Windows 向けレーンからは除外されている。
describe('e2e workflow sandbox:none shard retry execution', () => {
  const script = readFileSync('.github/scripts/run-e2e-tests.sh', 'utf8');

  // 【補足】一時ディレクトリにスクリプト群とスタブを用意して run-e2e-tests.sh を実行し、
  // { exitCode, output, npmCalls } を返す。failCalls は失敗させる npm 呼び出し番号の空白区切り文字列
  // （例: '1 2'）、elapsedSeconds はジョブ開始からの経過秒数として見せかける値。
  function runStepScript({ failCalls, elapsedSeconds }) {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-e2e-retry-'));
    try {
      // Copy the whole scripts dir so any sibling the runner sources comes
      // along, instead of hand-maintaining a per-file list (#16278 R2-2). The
      // probe lands at dir/apt-mirror-probe.sh, where dirname BASH_SOURCE looks.
      // ランナーが source する兄弟ファイルも一緒に来るよう、ファイルを個別に列挙して保守するのではなく
      // scripts ディレクトリ全体をコピーする（#16278 R2-2）。プローブ用スクリプトは
      // dir/apt-mirror-probe.sh に置かれ、これは `dirname BASH_SOURCE` が探す場所と一致する。
      // 【補足】下の npm スタブは呼び出し回数をファイルに数え、NPM_FAIL_CALLS に含まれる回だけ exit 1 する。
      cpSync('.github/scripts', dir, { recursive: true });
      const callCountFile = join(dir, 'npm-call-count');
      const npmStub = join(dir, 'npm');
      writeFileSync(callCountFile, '0');
      writeFileSync(
        npmStub,
        [
          '#!/usr/bin/env bash',
          'call=$(( $(cat "$NPM_CALL_COUNT_FILE") + 1 ))',
          'printf "%s" "$call" > "$NPM_CALL_COUNT_FILE"',
          'for bad in $NPM_FAIL_CALLS; do',
          '  [ "$call" = "$bad" ] && exit 1',
          'done',
          'exit 0',
        ].join('\n'),
      );
      chmodSync(npmStub, 0o755);
      // The clock is pinned so the budget-gate boundary cases are exact:
      // with the real clock, elapsed only ever grows between this process
      // and the script's `date +%s`, which would race the 2100s threshold.
      // 予算ゲートの境界ケースを厳密にするため時計を固定する: 実時計だと、このプロセスから
      // スクリプトの `date +%s` 実行までの間に経過時間が増える一方になり、2100 秒のしきい値と競合する。
      const now = Math.floor(Date.now() / 1000);
      const dateStub = join(dir, 'date');
      writeFileSync(
        dateStub,
        ['#!/usr/bin/env bash', `printf '%s' '${now}'`].join('\n'),
      );
      chmodSync(dateStub, 0o755);
      const scriptFile = join(dir, 'run-e2e-tests.sh');
      writeFileSync(scriptFile, script);
      let exitCode = 0;
      let output = '';
      try {
        output = execFileSync(
          'bash',
          ['-e', scriptFile, 'sandbox:none', '1/3'],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              NPM_CALL_COUNT_FILE: callCountFile,
              NPM_FAIL_CALLS: failCalls,
              E2E_JOB_START_EPOCH: String(now - elapsedSeconds),
            },
            encoding: 'utf8',
          },
        );
      } catch (err) {
        // 【補足】execFileSync は終了コードが 0 以外だと例外を投げる。その場合も終了コードと出力を回収する。
        exitCode = err.status;
        output = `${err.stdout ?? ''}${err.stderr ?? ''}`;
      }
      return {
        exitCode,
        output,
        npmCalls: Number(readFileSync(callCountFile, 'utf8')),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('runs a green shard straight through with no retry noise', () => {
    // The green first-attempt path needs its own witness: without one, an
    // unconditional pre-gate side effect (a spurious ::warning:: before
    // `run_shard || {`) ships with every other witness green.
    // 初回で成功する経路にも専用の確認が必要: これが無いと、無条件に起きる副作用
    // （例えば `run_shard || {` の前に出る不要な ::warning::）が、他のテストが全部緑のまま出荷されてしまう。
    // 【補足】`::warning::` / `::error::` は GitHub Actions のワークフローコマンドで、ログに注釈を出す。
    const { exitCode, npmCalls, output } = runStepScript({
      failCalls: '',
      elapsedSeconds: 1200,
    });
    expect(npmCalls).toBe(2);
    expect(output).not.toContain('::warning::');
    expect(output).not.toContain('::error::');
    expect(exitCode).toBe(0);
  });

  it('retries a shard that dies once and passes on the second attempt', () => {
    // The transient class the retry exists for: first attempt dead, re-run
    // green (runs 33293739505, 33302550436, 33317457036).
    // 再試行が存在する理由である「一時的な失敗」のクラス: 1 回目は死に、再実行で成功する
    // （実際の CI 実行 33293739505, 33302550436, 33317457036 の事例）。
    const { exitCode, npmCalls, output } = runStepScript({
      failCalls: '1',
      elapsedSeconds: 1200,
    });
    expect(npmCalls).toBe(3);
    expect(output).toContain('::warning::');
    expect(exitCode).toBe(0);
  });

  // 【補足】2 回目の npm 呼び出し（隔離スイート）だけ失敗 → run_shard 全体を再実行するので npm は計 4 回。
  it('retries when the isolated suites die once', () => {
    const { exitCode, npmCalls, output } = runStepScript({
      failCalls: '2',
      elapsedSeconds: 1200,
    });
    expect(npmCalls).toBe(4);
    expect(output).toContain('::warning::');
    expect(exitCode).toBe(0);
  });

  it('keeps the step red when the shard fails both attempts', () => {
    // A deterministic failure must not be absorbed: appending `|| true` to
    // the brace group turns this red.
    // 決定的な（毎回起きる）失敗は吸収してはならない: ブレースグループに `|| true` を付け足す
    // 変更をするとこのテストが赤になる。
    const { exitCode, npmCalls } = runStepScript({
      failCalls: '1 2',
      elapsedSeconds: 1200,
    });
    expect(npmCalls).toBe(2);
    expect(exitCode).not.toBe(0);
  });

  it('keeps the step red when the isolated suites fail both attempts', () => {
    const { exitCode, npmCalls } = runStepScript({
      failCalls: '2 4',
      elapsedSeconds: 1200,
    });
    expect(npmCalls).toBe(4);
    expect(exitCode).not.toBe(0);
  });

  it('retries at exactly the 2100s budget-gate threshold', () => {
    // The gate admits a retry at elapsed <= 2100. Threshold mutations in
    // either direction must not ship silently between the 1200/3000 probes.
    // ゲートは経過時間 <= 2100 秒のとき再試行を許可する。しきい値がどちらの方向にずれても、
    // 1200 秒と 3000 秒のテストの間に隠れて気付かれないまま出荷されてはならない（だから境界値を直接試す）。
    const { exitCode, npmCalls, output } = runStepScript({
      failCalls: '1',
      elapsedSeconds: 2100,
    });
    expect(npmCalls).toBe(3);
    expect(output).toContain('::warning::');
    expect(exitCode).toBe(0);
  });

  it('refuses a retry one second past the 2100s budget-gate threshold', () => {
    const { exitCode, npmCalls, output } = runStepScript({
      failCalls: '1',
      elapsedSeconds: 2101,
    });
    expect(npmCalls).toBe(1);
    expect(output).toContain('::error::');
    expect(exitCode).not.toBe(0);
  });

  it('fails fast when the remaining job budget cannot fit a retried shard', () => {
    // 3000s spent of the 3600s job budget leaves 10 minutes — the exact
    // shape of runs 33293739505 and 33302550436. An unconditional retry
    // would call npm again and be cancelled mid-flight by timeout-minutes.
    // 3600 秒のジョブ予算のうち 3000 秒を使うと残りは 10 分 —— 実行 33293739505 と 33302550436 と
    // まったく同じ状況。無条件に再試行すると npm を再度呼び、timeout-minutes により実行途中でキャンセルされる。
    const { exitCode, npmCalls, output } = runStepScript({
      failCalls: '1',
      elapsedSeconds: 3000,
    });
    expect(npmCalls).toBe(1);
    expect(output).toContain('::error::');
    expect(exitCode).not.toBe(0);
  });
});
