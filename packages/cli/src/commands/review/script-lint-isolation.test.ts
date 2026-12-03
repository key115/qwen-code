/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The hadolint config-isolation FAIL-CLOSED guard, in its own file on purpose.
//
// `emptyHadolintConfig()` caches its result at module scope, so once any earlier test
// in a shared file has warmed the cache the failure path is unreachable — no stub can
// reach it there. vitest gives each file a fresh module registry, so this file points
// `TMPDIR` at a path that does not exist in `beforeAll`, before any test makes the
// first — lazy — `emptyHadolintConfig()` call; that call then fails to `mkdtempSync`,
// and the guard fires. The import below is STATIC on purpose: the module graph
// (script-lint → diff-plan → the core barrel) costs seconds to instantiate, and a
// static import pays that in the collect phase — a dynamic in-test import paid it
// inside the test's timeout window and timed out under CI contention.
//
// Two properties, deliberately split so a mutation attributes cleanly:
//   1. buildToolInvocation adds no `--config` — the argv logic; holds with or
//      without the guard.
//   2. runScriptLint fails the hadolint run CLOSED (errored, ok=false) — THIS is the
//      guard. Delete `if (tool === 'hadolint' && !emptyHadolintConfig())` and the run
//      falls through to a real hadolint invocation, so #2 reddens and #1 stays green.
//
// 日本語
// hadolint の設定分離（config isolation）が使えないときに「安全側に倒して失敗する（FAIL-CLOSED）」
// ガードのテスト。わざと独立したファイルにしている。
//
// `emptyHadolintConfig()` は結果をモジュールスコープにキャッシュするため、同じファイル内の先行テストが
// 一度でもキャッシュを温めてしまうと、失敗経路にはもう到達できない（スタブでも届かない）。vitest は
// ファイルごとに新しいモジュールレジストリを使うので、このファイルでは `beforeAll` で `TMPDIR` を
// 存在しないパスに向け、最初の（遅延評価の）`emptyHadolintConfig()` 呼び出しより前に壊しておく。
// するとその呼び出しは `mkdtempSync` に失敗し、ガードが発動する。下の import は意図的に STATIC
// （静的 import）にしている。モジュールグラフ（script-lint → diff-plan → core のバレル）は
// インスタンス化に数秒かかり、静的 import ならテスト収集（collect）フェーズでそのコストを払える。
// テスト内の動的 import にすると、そのコストがテストのタイムアウト時間内に入り、CI が混雑すると
// タイムアウトしていた。
//
// 検証する性質は 2 つで、ミューテーション（コードを壊したとき）でどちらが赤くなるか明確に分かるよう
// 意図的に分けている:
//   1. buildToolInvocation が `--config` を付けない — 引数（argv）組み立てのロジック。ガードの
//      有無に関係なく成り立つ。
//   2. runScriptLint が hadolint の実行を CLOSED（errored 扱い、ok=false）にする — これがガード本体。
//      `if (tool === 'hadolint' && !emptyHadolintConfig())` を消すと本物の hadolint 実行に
//      素通りし、#2 が赤くなり #1 は緑のまま。
//
// 【補足】なぜ fail-closed が必要か: 設定分離なしで hadolint を実行すると、レビュー対象リポジトリの
// カレントディレクトリにある `.hadolint.yaml` が読み込まれる。PR 作成者がそこに「全ルール無視」を
// 仕込めば指摘を握りつぶせるため、分離できないなら lint 自体を「エラー」として報告する。
// 実装は同ディレクトリの script-lint.ts（buildToolInvocation / runScriptLint / emptyHadolintConfig）。

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildToolInvocation, runScriptLint } from './script-lint.js';

// `os.tmpdir()` reads TMPDIR on POSIX but TEMP/TMP on Windows — override all three
// so the "no private config could be created" path is exercised on every platform,
// not left vacuous on the Windows job.
// `os.tmpdir()` は POSIX では TMPDIR、Windows では TEMP/TMP を読む。3 つすべてを上書きし、
// 「プライベート設定を作れない」経路がどのプラットフォームでも実際に通るようにする
// （Windows ジョブで中身のないテストにならないように）。
// 【補足】`as const` は配列をリテラル型の読み取り専用タプルとして扱わせる TypeScript の構文。
// savedTmp は元の値を保存し、afterAll で復元するための退避領域（他ファイルへの影響を防ぐ）。
const TMP_VARS = ['TMPDIR', 'TEMP', 'TMP'] as const;
const savedTmp: Record<string, string | undefined> = {};
let workDir: string;

beforeAll(() => {
  // A real dir to hold the plan/worktree (built with absolute paths, so it does not
  // depend on the temp vars), created BEFORE we break them.
  // plan/worktree を置く本物のディレクトリ（絶対パスで組み立てるので一時ディレクトリ用の環境変数に
  // 依存しない）。環境変数を壊す「前に」作っておく。
  workDir = mkdtempSync(join(tmpdir(), 'iso-'));
  const nope = join(workDir, 'nope') + '/'; // a path that does not exist （存在しないパス）
  for (const v of TMP_VARS) {
    savedTmp[v] = process.env[v];
    // → `os.tmpdir()` returns it, and `mkdtempSync(join(tmpdir(), …))` inside
    //   emptyHadolintConfig hits ENOENT and throws: the fail-closed path.
    // → `os.tmpdir()` がこのパスを返し、emptyHadolintConfig 内の `mkdtempSync(join(tmpdir(), …))`
    //   が ENOENT（存在しない）で例外を投げる。これが fail-closed 経路になる。
    process.env[v] = nope;
  }
});

// 【補足】保存しておいた環境変数を復元する。元々未定義だったものは delete で消す
// （`process.env[v] = undefined` だと文字列 "undefined" が入ってしまうため）。
afterAll(() => {
  for (const v of TMP_VARS) {
    if (savedTmp[v] === undefined) delete process.env[v];
    else process.env[v] = savedTmp[v];
  }
});

describe('script-lint — hadolint fails closed when config isolation is unavailable', () => {
  it('adds no --config when a private neutral config cannot be created', () => {
    // No private config → no `--config` on the argv (and the run fails closed below,
    // so hadolint never lints unisolated against a cwd `.hadolint.yaml`).
    // プライベート設定がない → argv に `--config` は付かない（そして下のテストのとおり実行は
    // fail closed になるので、hadolint がカレントの `.hadolint.yaml` を使って分離なしで lint することはない）。
    expect(buildToolInvocation('hadolint', '/w/Dockerfile').argv).not.toContain(
      '--config',
    );
  });

  it('errors a Dockerfile (fail closed) instead of linting it unisolated', () => {
    const wt = join(workDir, 'repo');
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, 'Dockerfile'), 'FROM alpine\nRUN echo hi\n');
    const plan = join(wt, 'plan.json');
    writeFileSync(
      plan,
      JSON.stringify({ files: [{ path: 'Dockerfile', kind: 'source' }] }),
    );

    // 【補足】plan.json は lint 対象ファイル一覧（diff-plan 形式）。Dockerfile を 1 件だけ渡して
    // runScriptLint を実行し、hadolint が「errored」に振り分けられることを確認する。
    const r = runScriptLint({ plan, worktree: wt });
    // Not linted against a config we cannot vouch for: errored, not checked, ok false.
    // 信頼できない設定では lint しない: checked ではなく errored に入り、ok は false。
    expect(r.checked).toEqual([]);
    expect(r.errored).toHaveLength(1);
    expect(r.errored[0].tool).toBe('hadolint');
    expect(r.errored[0].reason).toContain('isolation');
    expect(r.ok).toBe(false);
  });
});

// The actionlint twin of the guard above (PR #16001 review): without the
// private neutral config, actionlint auto-loads the reviewed repository's
// `.github/actionlint.yaml`, and a PR-added ignore-all rule there suppresses
// every diagnostic — the exact #15974 expression finding included. Same two
// properties, same mutation attribution: delete the actionlint guard in
// `runTool` and #2 reddens while #1 stays green.
//
// 日本語
// 上のガードの actionlint 版（PR #16001 のレビューで追加）。プライベートな中立設定がないと、
// actionlint はレビュー対象リポジトリの `.github/actionlint.yaml` を自動で読み込む。PR がそこに
// 「全部無視」ルールを追加すると、#15974 の式（expression）に関する指摘も含め全診断が握りつぶされる。
// 検証する 2 つの性質とミューテーション時の切り分けは hadolint と同じ: `runTool` 内の actionlint
// ガードを消すと #2 が赤くなり #1 は緑のまま。
describe('script-lint — actionlint fails closed when config isolation is unavailable', () => {
  it('adds no -config-file when a private neutral config cannot be created', () => {
    expect(
      buildToolInvocation('actionlint', '/w/.github/workflows/ci.yml').argv,
    ).not.toContain('-config-file');
  });

  it('errors a workflow (fail closed) instead of linting it unisolated', () => {
    const wt = join(workDir, 'repo-al');
    mkdirSync(join(wt, '.github', 'workflows'), { recursive: true });
    writeFileSync(
      join(wt, '.github', 'workflows', 'ci.yml'),
      'name: CI\non: push\njobs: {}\n',
    );
    const plan = join(wt, 'plan.json');
    writeFileSync(
      plan,
      JSON.stringify({
        files: [{ path: '.github/workflows/ci.yml', kind: 'source' }],
      }),
    );

    const r = runScriptLint({ plan, worktree: wt });
    expect(r.checked).toEqual([]);
    expect(r.errored).toHaveLength(1);
    expect(r.errored[0].tool).toBe('actionlint');
    expect(r.errored[0].reason).toContain('isolation');
    expect(r.ok).toBe(false);
  });
});
