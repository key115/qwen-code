/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: scripts/lint.js（CI の lint ジョブと `npm run lint` が使うリンター実行スクリプト）の単体テスト。
// lint.js は eslint / prettier / shellcheck / yamllint / actionlint を、必要ならダウンロード・インストールして実行する。
// ここでは主に次を検証する:
//   1. import しただけでは lint が走らないこと（エントリポイントのガード）
//   2. リンターの一時ディレクトリ・キャッシュディレクトリの決め方と、アーカイブのダウンロード/検証/再利用/リトライ
//      （getCachedArchiveInstaller() が生成するシェルスクリプトを実際に実行する）
//   3. git ls-files でファイル一覧を作るレーン（yamllint/shellcheck）が、一覧が空や git 失敗のときに
//      「何も検査せず成功」にならないこと
//   4. prettier レーンが書き換え（--write）ではなく検査（--check）であること
// 差分だけを lint する仕組みのテストは scripts/tests/lint-scope.test.js にある。
// 【補足】curl・git・shellcheck などは、PATH の先頭に置いた偽スクリプト（スタブ）で置き換えて挙動を再現する。

// getLinterTempDir joins with the platform separator; compare normalized
// paths so the suite also passes on the Windows gate.
// getLinterTempDir はプラットフォームの区切り文字で結合するので、Windows のゲートでもこのスイートが
// 通るよう、パスを正規化（'/' 区切り）してから比較する。
const toPosix = (value) => value.replaceAll(path.sep, '/');

describe('entry-point guard (import purity)', () => {
  // The CI provisioning steps import this module for its installer helpers;
  // an unconditional main() turned every such import into a full lint pass
  // that never installed anything (PR #16001, F2). The guard is only
  // observable from a CHILD process: in-process, the suite's own argv
  // (set in the describe below) carries no lane flag, so even the unguarded
  // module runs nothing here — which is exactly how mutation M19 survived
  // the repo suite. A fresh `node -e` import has no argv[1] and no lane
  // flags: unguarded, it walks into setup + every lane and either fails or
  // outruns the timeout; guarded, it prints the marker and exits at once.
  // CI の準備ステップは、インストーラー用のヘルパーを使うためにこのモジュールを import する。
  // 無条件に main() を呼んでいた頃は、そうした import がすべて「何もインストールしない全体 lint」に
  // なっていた（PR #16001, F2）。このガードは「子プロセス」からでないと観察できない: 同一プロセス内では、
  // このスイート自身の argv（下の describe で設定）にレーンのフラグが無いので、ガードの無いモジュールでも
  // ここでは何も実行しない — まさにそれが理由で、ミューテーション M19（意図的にガードを壊す変更）が
  // リポジトリのスイートをすり抜けた。新しい `node -e` での import には argv[1] もレーンのフラグも無い:
  // ガードが無ければ setup と全レーンに突入して失敗するかタイムアウトを超え、ガードがあれば
  // 目印（IMPORT-PURE）を出力してすぐ終了する。
  // 【補足】--input-type=module で -e のコードを ESM として実行し、トップレベル await で動的 import している。
  it('importing lint.js from a fresh node process runs no lint lane (M19)', () => {
    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../..',
    );
    const lintUrl = pathToFileURL(
      path.join(repoRoot, 'scripts', 'lint.js'),
    ).href;
    const r = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `await import(${JSON.stringify(lintUrl)}); console.log('IMPORT-PURE');`,
      ],
      { cwd: repoRoot, encoding: 'utf8', timeout: 30_000 },
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('IMPORT-PURE');
  });
});

// 【補足】リンターのインストール先ディレクトリ（ジョブ単位の一時ディレクトリ）と、ダウンロードしたアーカイブの
// キャッシュ（ジョブをまたいで共有）に関するテスト。
describe('linter directories', () => {
  const originalArgv = process.argv;
  // 【補足】import 時に main() が走らないよう、argv をテスト用の値に差し替え、終了後に戻す。

  beforeEach(() => {
    process.argv = ['node', 'scripts/lint.js', '--test-import'];
  });

  afterEach(() => {
    process.argv = originalArgv;
  });

  // 【補足】GitHub Actions 上では <RUNNER_TEMP>/qwen-code-linters/<run_id>-<attempt>-<job> になり、
  // 同じランナーで並行・連続して動く別ジョブ同士が互いのインストール先を消し合わないことを確認する。
  it('isolates GitHub Actions linter installs by run and job', async () => {
    const { getLinterTempDir } = await import('../lint.js');

    const first = getLinterTempDir({
      cwd: '/runner/_work/qwen-code/qwen-code',
      env: {
        RUNNER_TEMP: '/runner/_work/_temp',
        GITHUB_RUN_ID: '28501834362',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_JOB: 'test',
      },
    });
    const second = getLinterTempDir({
      cwd: '/runner/_work/qwen-code/qwen-code',
      env: {
        RUNNER_TEMP: '/runner/_work/_temp',
        GITHUB_RUN_ID: '28501834363',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_JOB: 'integration_cli',
      },
    });

    expect(toPosix(first)).toBe(
      '/runner/_work/_temp/qwen-code-linters/28501834362-1-test',
    );
    expect(toPosix(second)).toBe(
      '/runner/_work/_temp/qwen-code-linters/28501834363-1-integration_cli',
    );
    expect(first).not.toBe(second);
  });

  // 【補足】ローカル実行では作業ディレクトリのパスの SHA-256 先頭 16 桁で分け、
  // 別のチェックアウト同士で衝突しないことを確認する。
  it('isolates local linter installs by workspace', async () => {
    const { getLinterTempDir } = await import('../lint.js');

    const first = getLinterTempDir({
      cwd: '/tmp/qwen-code-a',
      env: {},
    });
    const second = getLinterTempDir({
      cwd: '/tmp/qwen-code-b',
      env: {},
    });

    expect(toPosix(first)).toMatch(/\/qwen-code-linters\/local-[a-f0-9]{16}$/);
    expect(toPosix(second)).toMatch(/\/qwen-code-linters\/local-[a-f0-9]{16}$/);
    expect(first).not.toBe(second);
  });

  // 【補足】キャッシュは run_id に依存せず XDG_CACHE_HOME（未設定なら ~/.cache）配下の固定パスにし、
  // 実行をまたいでダウンロード済みアーカイブを再利用できることを確認する。
  it('shares cached downloads across GitHub Actions runs', async () => {
    const { getLinterCacheDir } = await import('../lint.js');

    const first = getLinterCacheDir({
      env: {
        XDG_CACHE_HOME: '/runner/cache',
        GITHUB_RUN_ID: '31583913822',
      },
    });
    const second = getLinterCacheDir({
      env: {
        XDG_CACHE_HOME: '/runner/cache',
        GITHUB_RUN_ID: '31583913823',
      },
    });

    expect(toPosix(first)).toBe('/runner/cache/qwen-code/linters');
    expect(second).toBe(first);
    expect(
      toPosix(getLinterCacheDir({ env: {}, homeDir: '/home/runner' })),
    ).toBe('/home/runner/.cache/qwen-code/linters');
  });

  it.skipIf(process.platform === 'win32')(
    // 【補足】getCachedArchiveInstaller() が返すシェルスクリプトを実際に実行し、次の順で確認する:
    //   1. SHA-256 のピン（期待するハッシュ値）が無ければ例外（改ざんされたアーカイブを使わないため必須）
    //   2. キャッシュにハッシュの合わない偽物（'validator-passing plant': 形式チェックは通るが中身が違う）がある状態で、
    //      ダウンロードも壊れていればインストールは失敗し、キャッシュは書き換えない
    //   3. 正しいダウンロードならキャッシュを正規のアーカイブで置き換え、実行ファイルを展開する
    //   4. 展開結果が実行可能でなければ（chmod +x なし）失敗する（最後の test -x）
    //   5. ダウンロード元が消えても、正しいキャッシュがあればダウンロードせずにインストールできる
    //   6. キャッシュのディレクトリごと消えていれば再ダウンロードしてキャッシュを作り直す
    //   7. キャッシュのパスがディレクトリで書き込めなくても（EISDIR）、警告だけ出してインストールは成功する
    // curl はスタブで、呼ばれるたびに curl.log に 'download' を追記するので、ダウンロード回数を数えられる。
    'verifies and reuses archives without depending on cache writes',
    async () => {
      const { getCachedArchiveInstaller } = await import('../lint.js');
      const root = mkdtempSync(path.join(tmpdir(), 'linter-cache-'));

      try {
        const binDir = path.join(root, 'bin');
        const cacheArchive = path.join(root, 'cache', 'tool.tar');
        const localArchive = path.join(root, 'job', 'tool.tar');
        const executable = path.join(root, 'job', 'tool');
        const fixture = path.join(root, 'official.tar');
        const curlLog = path.join(root, 'curl.log');
        const curl = path.join(binDir, 'curl');
        mkdirSync(binDir, { recursive: true });
        mkdirSync(path.dirname(cacheArchive), { recursive: true });
        mkdirSync(path.dirname(localArchive), { recursive: true });
        writeFileSync(cacheArchive, 'validator-passing plant');
        writeFileSync(fixture, 'official archive');
        writeFileSync(
          curl,
          '#!/bin/sh\nprintf "download\\n" >> "$CURL_LOG"\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "-o" ]; then\n    if [ "$CORRUPT_DOWNLOAD" = "1" ]; then printf corrupt > "$2"; else cp "$FIXTURE_ARCHIVE" "$2"; fi\n    exit\n  fi\n  shift\ndone\nexit 1\n',
        );
        chmodSync(curl, 0o755);

        const expectedSha256 = createHash('sha256')
          .update(readFileSync(fixture))
          .digest('hex');
        expect(() =>
          getCachedArchiveInstaller({
            cacheArchive,
            localArchive,
            downloadUrl: 'https://example.invalid/unpinned.tar',
          }),
        ).toThrow('Missing SHA-256 pin');
        const installer = getCachedArchiveInstaller({
          cacheArchive,
          localArchive,
          expectedSha256,
          downloadUrl: 'https://example.invalid/tool.tar',
          archiveCheck: 'true',
          extract: `cp "${localArchive}" "${executable}" && chmod +x "${executable}"`,
          executable,
        });
        const env = {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          CURL_LOG: curlLog,
          CORRUPT_DOWNLOAD: '0',
          FIXTURE_ARCHIVE: fixture,
        };

        expect(() =>
          execSync(installer, {
            env: { ...env, CORRUPT_DOWNLOAD: '1' },
          }),
        ).toThrow();
        expect(readFileSync(cacheArchive, 'utf8')).toBe(
          'validator-passing plant',
        );

        execSync(installer, { env });
        expect(readFileSync(cacheArchive, 'utf8')).toBe('official archive');
        expect(readFileSync(executable, 'utf8')).toBe('official archive');
        expect(readFileSync(curlLog, 'utf8')).toBe('download\ndownload\n');

        rmSync(localArchive);
        rmSync(executable);
        const nonExecutableInstaller = getCachedArchiveInstaller({
          cacheArchive,
          localArchive,
          expectedSha256,
          downloadUrl: 'https://example.invalid/tool.tar',
          archiveCheck: 'true',
          extract: `cp "${localArchive}" "${executable}"`,
          executable,
        });
        expect(() => execSync(nonExecutableInstaller, { env })).toThrow();

        rmSync(localArchive);
        rmSync(executable);
        rmSync(fixture);
        execSync(installer, { env });
        expect(readFileSync(executable, 'utf8')).toBe('official archive');
        expect(readFileSync(curlLog, 'utf8')).toBe('download\ndownload\n');

        writeFileSync(fixture, 'official archive');
        rmSync(localArchive);
        rmSync(executable);
        rmSync(path.dirname(cacheArchive), { recursive: true });
        execSync(installer, { env });
        expect(readFileSync(cacheArchive, 'utf8')).toBe('official archive');
        expect(readFileSync(curlLog, 'utf8')).toBe(
          'download\ndownload\ndownload\n',
        );

        rmSync(localArchive);
        rmSync(executable);
        rmSync(cacheArchive);
        mkdirSync(cacheArchive);
        const result = spawnSync(installer, { env, shell: true });
        expect(result.status).toBe(0);
        expect(result.stderr.toString()).toContain('EISDIR');
        expect(result.stderr.toString()).toContain(
          'Warning: could not persist linter archive',
        );
        expect(readFileSync(executable, 'utf8')).toBe('official archive');
        expect(statSync(cacheArchive).isDirectory()).toBe(true);
        expect(readFileSync(curlLog, 'utf8')).toBe(
          'download\ndownload\ndownload\ndownload\n',
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it.skipIf(process.platform === 'win32')(
    // 【補足】1 回目の curl は途中まで（"offic"）書いてタイムアウト（exit 28）し、2 回目は続き（"ial archive"）を
    // 追記するスタブ。`--continue-at -`（既存ファイルの続きから再開）を毎回付けることで、
    // 途中まで受信したバイトを捨てずにダウンロードを完了できることを確認する。sleep もスタブにして待ち時間を省く。
    'resumes a truncated archive download instead of restarting it',
    async () => {
      const { getCachedArchiveInstaller } = await import('../lint.js');
      const root = mkdtempSync(path.join(tmpdir(), 'linter-resume-'));

      try {
        const binDir = path.join(root, 'bin');
        const cacheArchive = path.join(root, 'cache', 'tool.tar');
        const localArchive = path.join(root, 'job', 'tool.tar');
        const executable = path.join(root, 'job', 'tool');
        const fixture = path.join(root, 'official.tar');
        const curlLog = path.join(root, 'curl.log');
        const curlAttemptFile = path.join(root, 'curl-attempt');
        mkdirSync(binDir, { recursive: true });
        mkdirSync(path.dirname(localArchive), { recursive: true });
        writeFileSync(fixture, 'official archive');
        writeFileSync(
          path.join(binDir, 'curl'),
          `#!/bin/sh\nattempt=$(cat "${curlAttemptFile}" 2>/dev/null || echo 0)\nattempt=$((attempt + 1))\necho "$attempt" > "${curlAttemptFile}"\nprintf "%s\\n" "$*" >> "$CURL_LOG"\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi\n  shift\ndone\nif [ "$attempt" -eq 1 ]; then\n  printf "offic" > "$out"\n  exit 28\nfi\nprintf "ial archive" >> "$out"\n`,
        );
        writeFileSync(path.join(binDir, 'sleep'), '#!/bin/sh\nexit 0\n');
        chmodSync(path.join(binDir, 'curl'), 0o755);
        chmodSync(path.join(binDir, 'sleep'), 0o755);

        const installer = getCachedArchiveInstaller({
          cacheArchive,
          localArchive,
          expectedSha256: createHash('sha256')
            .update(readFileSync(fixture))
            .digest('hex'),
          downloadUrl: 'https://example.invalid/tool.tar',
          archiveCheck: 'true',
          extract: `cp "${localArchive}" "${executable}" && chmod +x "${executable}"`,
          executable,
        });

        execSync(installer, {
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH}`,
            CURL_LOG: curlLog,
          },
        });

        expect(readFileSync(executable, 'utf8')).toBe('official archive');
        const attempts = readFileSync(curlLog, 'utf8').trim().split('\n');
        expect(attempts).toHaveLength(2);
        expect(attempts[0]).toContain('--continue-at -');
        expect(attempts[1]).toContain('--continue-at -');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    15_000,
  );

  // curl resolves `--continue-at -` against a missing file to offset 0 and
  // sends no Range header, so the resume flag cannot corrupt attempt 1 on its
  // own. What needs pinning is the 33/36 branch: a mirror that answers a
  // ranged request with 200 makes curl exit 33 and leave the partial
  // byte-identical, so without the rm -f every attempt re-sends the same
  // offset and the budget is spent without ever recovering. Deleting that
  // rm -f left the suite green before this test existed.
  // curl は存在しないファイルに対する `--continue-at -` をオフセット 0 と解釈し、Range ヘッダーを送らないので、
  // 再開フラグ単独で 1 回目の試行を壊すことはない。固定が必要なのは 33/36 の分岐: Range 付きリクエストに
  // 200（全体）で応答するミラーだと curl は exit 33 で終了し、途中までのファイルをバイト単位でそのまま残す。
  // そのため rm -f が無いと、毎回同じオフセットを送り直すだけで回復しないまま試行回数を使い切る。
  // このテストができるまでは、その rm -f を削除してもスイートは緑のままだった。
  it.skipIf(process.platform === 'win32')(
    'drops the partial archive when a mirror answers a ranged request with 200',
    async () => {
      const { getCachedArchiveInstaller } = await import('../lint.js');
      const root = mkdtempSync(path.join(tmpdir(), 'linter-range-refusal-'));

      try {
        const binDir = path.join(root, 'bin');
        const cacheArchive = path.join(root, 'cache', 'tool.tar');
        const localArchive = path.join(root, 'job', 'tool.tar');
        const executable = path.join(root, 'job', 'tool');
        const fixture = path.join(root, 'official.tar');
        const attemptFile = path.join(root, 'attempt');
        mkdirSync(binDir, { recursive: true });
        mkdirSync(path.dirname(localArchive), { recursive: true });
        writeFileSync(fixture, 'official archive');
        // Attempt 1 dies mid-transfer (28) leaving a partial behind. Later
        // attempts hit a mirror that answers the ranged request with 200, so
        // curl exits 33 and leaves those bytes untouched; only the 33/36
        // branch's rm -f gets back to a full-body download. Measured against
        // real curl: exit 33, output file byte-identical.
        // 1 回目は転送途中で失敗（28）し、途中までのファイルを残す。以降の試行は Range 付きリクエストに 200 で
        // 応答するミラーに当たるので、curl は exit 33 で終了してそのバイトに手を付けない。全体のダウンロードに
        // 戻れるのは 33/36 分岐の rm -f だけ。本物の curl で計測済み: exit 33、出力ファイルはバイト単位で同一。
        // 【補足】スタブは「出力ファイルが存在すれば exit 33、無ければ全体を書く」。3 回目で成功するはず。
        writeFileSync(
          path.join(binDir, 'curl'),
          `#!/bin/sh\nattempt=$(cat "${attemptFile}" 2>/dev/null || echo 0)\nattempt=$((attempt + 1))\necho "$attempt" > "${attemptFile}"\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi\n  shift\ndone\nif [ "$attempt" -eq 1 ]; then\n  printf "offic" > "$out"\n  exit 28\nfi\nif [ -e "$out" ]; then\n  exit 33\nfi\nprintf "official archive" > "$out"\n`,
        );
        writeFileSync(path.join(binDir, 'sleep'), '#!/bin/sh\nexit 0\n');
        chmodSync(path.join(binDir, 'curl'), 0o755);
        chmodSync(path.join(binDir, 'sleep'), 0o755);

        const installer = getCachedArchiveInstaller({
          cacheArchive,
          localArchive,
          expectedSha256: createHash('sha256')
            .update(readFileSync(fixture))
            .digest('hex'),
          downloadUrl: 'https://example.invalid/tool.tar',
          archiveCheck: 'true',
          extract: `cp "${localArchive}" "${executable}" && chmod +x "${executable}"`,
          executable,
        });

        execSync(installer, {
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH}`,
          },
        });

        expect(readFileSync(executable, 'utf8')).toBe('official archive');
        expect(readFileSync(attemptFile, 'utf8').trim()).toBe('3');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    15_000,
  );

  // Raising the attempt cap from 3 to 99 also left the suite green, so the
  // loop's only exit was unpinned: a permanent failure would retry until the
  // CI step timed out instead of failing with curl's own status.
  // 試行回数の上限を 3 から 99 に上げてもスイートは緑のままだった。つまりループの唯一の出口が固定されて
  // いなかった: 恒久的な障害でも、curl 自身の終了コードで失敗せず、CI ステップのタイムアウトまで再試行し続けてしまう。
  // 【補足】常に exit 7（接続失敗）を返す curl スタブで、ちょうど 3 回試行し、終了コード 7 で終わることを確認する。
  it.skipIf(process.platform === 'win32')(
    'stops after the attempt cap and exits with the last curl status',
    async () => {
      const { getCachedArchiveInstaller } = await import('../lint.js');
      const root = mkdtempSync(path.join(tmpdir(), 'linter-attempt-cap-'));

      try {
        const binDir = path.join(root, 'bin');
        const cacheArchive = path.join(root, 'cache', 'tool.tar');
        const localArchive = path.join(root, 'job', 'tool.tar');
        const executable = path.join(root, 'job', 'tool');
        const curlLog = path.join(root, 'curl.log');
        mkdirSync(binDir, { recursive: true });
        mkdirSync(path.dirname(localArchive), { recursive: true });
        writeFileSync(
          path.join(binDir, 'curl'),
          '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CURL_LOG"\nexit 7\n',
        );
        writeFileSync(path.join(binDir, 'sleep'), '#!/bin/sh\nexit 0\n');
        chmodSync(path.join(binDir, 'curl'), 0o755);
        chmodSync(path.join(binDir, 'sleep'), 0o755);

        const installer = getCachedArchiveInstaller({
          cacheArchive,
          localArchive,
          expectedSha256: 'a'.repeat(64),
          downloadUrl: 'https://example.invalid/tool.tar',
          archiveCheck: 'true',
          extract: 'true',
          executable,
        });

        let status;
        let stderr = '';
        try {
          execSync(installer, {
            env: {
              ...process.env,
              PATH: `${binDir}:${process.env.PATH}`,
              CURL_LOG: curlLog,
            },
            stdio: ['ignore', 'ignore', 'pipe'],
          });
        } catch (error) {
          status = error.status;
          stderr = String(error.stderr);
        }

        expect(status).toBe(7);
        expect(readFileSync(curlLog, 'utf8').trim().split('\n')).toHaveLength(
          3,
        );
        // The cap exits before the retry line, so without this terminal line a
        // degraded (continue-on-error) run ends on "retrying in 10s..." naming
        // neither the archive nor the exhausted budget.
        // 上限到達時は「再試行します」の行より前で終了するので、この最終行が無いと、劣化扱い
        // （continue-on-error）の実行は "retrying in 10s..." で終わり、どのアーカイブか、試行回数を
        // 使い切ったのかが分からない。
        const terminal = stderr.trim().split('\n').pop();
        expect(terminal).toContain('failed after 3 attempts (curl exit 7)');
        expect(terminal).toContain('https://example.invalid/tool.tar');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    15_000,
  );
});

// #12647 (2026-09-24, runner ecs-qwen-hk4-19): `git ls-files` died with
// "fatal: detected dubious ownership", so the git-sourced file list reached
// the lanes empty — yamllint failed on a zero-file invocation whose only
// output was its own usage screen, and shellcheck PASSED having linted
// nothing (its pipeline ends in sed, which swallows every upstream status).
// Both lanes now stage the list first and refuse to run on an empty one, so
// the lane fails on git's own error instead of a misleading usage screen or
// a false green. `xargs -r` alone would only convert the loud failure into
// the same false green, so it is deliberately not used.
//
// 日本語
// #12647（2026-09-24、ランナー ecs-qwen-hk4-19）: `git ls-files` が "fatal: detected dubious ownership"
// （リポジトリの所有者が実行ユーザーと異なるという git の安全チェック）で失敗し、git から得るファイル一覧が
// 空のまま各レーンに渡った — yamllint はファイル 0 個で呼ばれ、自身の使い方（usage）画面だけを出して失敗し、
// shellcheck は何も検査しないまま成功してしまった（パイプラインの最後が sed なので、上流の終了コードを
// すべて飲み込む）。現在は両レーンとも、まず一覧を作ってから空なら実行を拒否するので、紛らわしい usage 画面や
// 偽の成功ではなく、git 自身のエラーでレーンが失敗する。`xargs -r`（入力が空なら実行しない）だけだと、
// 目立つ失敗を同じ偽の成功に変えるだけなので、あえて使っていない。
// 【補足】ここでは getLinters() が返す各レーンの実行コマンド（シェル文字列）を、スタブを入れた PATH で実行して検証する。
describe('git-sourced lint lanes', () => {
  const originalArgv = process.argv;

  beforeEach(() => {
    process.argv = ['node', 'scripts/lint.js', '--test-import'];
  });

  afterEach(() => {
    process.argv = originalArgv;
  });

  // A scratch dir with a stub bin/ on PATH; when `files` is given, a real
  // git repo holding exactly those files (git ls-files reads the index, so
  // `git add` suffices — no commit needed).
  // スタブ用 bin/ を PATH に置く一時ディレクトリを作る。`files` を渡した場合は、ちょうどそのファイルだけを
  // 持つ本物の git リポジトリも作る（git ls-files はインデックスを読むので、コミット不要で `git add` だけでよい）。
  const setup = (files) => {
    const root = mkdtempSync(path.join(tmpdir(), 'lint-lanes-'));
    const bin = path.join(root, 'bin');
    mkdirSync(bin);
    let repo = root;
    if (files) {
      repo = path.join(root, 'repo');
      mkdirSync(repo);
      for (const [name, content] of Object.entries(files)) {
        const file = path.join(repo, name);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, content);
      }
      execSync('git init -q && git add -A', { cwd: repo });
    }
    return { root, repo, bin };
  };

  // 【補足】bin/<name> に、指定した本文を持つ実行可能な /bin/sh スクリプト（スタブ）を作る。
  const stub = (bin, name, body) => {
    const file = path.join(bin, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  };

  // 【補足】レーンのコマンド文字列をシェル経由で repo で実行する。PATH の先頭にスタブの bin を置く。
  const runLane = (run, { repo, bin }) =>
    spawnSync(run, {
      shell: true,
      cwd: repo,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    });

  // The lane cases need the linter table, which getPlatformArch() only
  // builds on hosts with pinned linter builds (linux/x64, darwin/*); on any
  // other host — win32, linux/arm64, … — skip instead of failing at the
  // throw. Probe the capability, not the platform, so the gate cannot drift
  // when the pin table grows a new entry. Only the unsupported-platform
  // throw is a skippable absent capability: anything else getLinters()
  // throws (e.g. a Missing SHA-256 pin after a table edit) is a real defect
  // in the table and must fail the lane cases, not read as green skips.
  // レーンのケースはリンター表を必要とするが、getPlatformArch() はリンターのビルドをピン留めしてある
  // ホスト（linux/x64, darwin/*）でしか表を作らない。それ以外のホスト（win32, linux/arm64 など）では
  // 例外で失敗させずにスキップする。プラットフォームではなく「能力」を調べることで、ピン表に新しい
  // エントリが増えても判定がずれない。スキップしてよいのは「未対応プラットフォーム」の例外だけ:
  // getLinters() が投げるそれ以外の例外（表を編集した後の Missing SHA-256 pin など）は表の本物の欠陥なので、
  // 緑のスキップに見せず、レーンのケースを失敗させなければならない。
  // 【補足】ctx はテストコンテキスト。ctx.skip() を呼ぶとそのテストは実行時にスキップ扱いになる。
  const getLintersOrSkip = async (ctx) => {
    const { getLinters } = await import('../lint.js');
    try {
      return getLinters();
    } catch (error) {
      if (
        !String(error?.message).startsWith('Unsupported platform/architecture')
      ) {
        throw error;
      }
      return ctx.skip();
    }
  };

  // 【補足】git を「dubious ownership で exit 128」するスタブにし、yamllint レーンが git のエラーで失敗し、
  // yamllint 自体は一度も呼ばれない（ログファイルが作られない）ことを確認する。
  it('yamllint fails on the git error and never runs yamllint when git ls-files fails', async (ctx) => {
    const linters = await getLintersOrSkip(ctx);
    const { root, repo, bin } = setup(null);
    try {
      const yamllintLog = path.join(root, 'yamllint.log');
      // The #12647 failure mode, verbatim.
      // #12647 の失敗をそのまま再現する。
      stub(
        bin,
        'git',
        "echo 'fatal: detected dubious ownership in repository' >&2\nexit 128",
      );
      stub(bin, 'yamllint', `echo "$@" >> '${yamllintLog}'`);

      const result = runLane(linters.yamllint.run, { repo, bin });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('dubious ownership');
      expect(result.stderr).toContain('git ls-files failed');
      expect(existsSync(yamllintLog)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 【補足】YAML ファイルが 1 つも無いリポジトリでは「no yaml files」で失敗し、yamllint を呼ばないことを確認する。
  it('yamllint refuses to lint an empty file list', async (ctx) => {
    const linters = await getLintersOrSkip(ctx);
    const { root, repo, bin } = setup({ 'index.js': 'console.log(1)\n' });
    try {
      const yamllintLog = path.join(root, 'yamllint.log');
      stub(bin, 'yamllint', `echo "$@" >> '${yamllintLog}'`);

      const result = runLane(linters.yamllint.run, { repo, bin });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('no yaml files');
      expect(existsSync(yamllintLog)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('yamllint lints exactly the yaml files git lists', async (ctx) => {
    const linters = await getLintersOrSkip(ctx);
    const { root, repo, bin } = setup({
      'ci.yml': 'on: push\n',
      'deploy.yaml': '---\n',
      'index.js': 'console.log(1)\n',
    });
    try {
      const yamllintLog = path.join(root, 'yamllint.log');
      stub(bin, 'yamllint', `echo "$@" >> '${yamllintLog}'`);

      const result = runLane(linters.yamllint.run, { repo, bin });
      expect(result.status).toBe(0);
      const args = readFileSync(yamllintLog, 'utf8');
      // Exact argv, not substrings: xargs appends the file list after the
      // flags, so this also pins `--format github` and the exclusion of
      // index.js — deleting the flag must turn this red.
      // 部分一致ではなく引数全体を比較する: xargs はフラグの後ろにファイル一覧を追加するので、これで
      // `--format github` と index.js の除外も固定できる — フラグを消したらこのテストが失敗しなければならない。
      expect(args.trim()).toBe('--format github ci.yml deploy.yaml');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails the lane when yamllint itself exits non-zero', async (ctx) => {
    const linters = await getLintersOrSkip(ctx);
    const { root, repo, bin } = setup({ 'ci.yml': 'on: push\n' });
    try {
      const yamllintLog = path.join(root, 'yamllint.log');
      stub(bin, 'yamllint', `echo "$@" >> '${yamllintLog}'\nexit 1`);

      const result = runLane(linters.yamllint.run, { repo, bin });
      expect(result.status).not.toBe(0);
      // The log distinguishes "yamllint ran and failed" from a guard firing
      // before the linter was ever invoked.
      // ログがあることで、「yamllint が実行されて失敗した」のか「リンターを呼ぶ前にガードが発動した」のかを区別できる。
      // 【補足】パイプラインの途中で yamllint の失敗が握りつぶされず、レーン全体が失敗することを確認している。
      expect(existsSync(yamllintLog)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 【補足】以下 shellcheck レーンも同様に、git 失敗・候補なし・シェルスクリプト検出なしのいずれでも
  // shellcheck を呼ばずに失敗すること、検出された分だけを正しい引数で検査することを確認する。
  // file コマンド（MIME タイプでシェルスクリプトかを判定する）もスタブにしている。
  it('shellcheck fails on the git error and never runs shellcheck when git ls-files fails', async (ctx) => {
    const linters = await getLintersOrSkip(ctx);
    const { root, repo, bin } = setup(null);
    try {
      const shellcheckLog = path.join(root, 'shellcheck.log');
      stub(
        bin,
        'git',
        "echo 'fatal: detected dubious ownership in repository' >&2\nexit 128",
      );
      stub(bin, 'file', 'exit 0');
      stub(bin, 'shellcheck', `echo "$@" >> '${shellcheckLog}'`);

      const result = runLane(linters.shellcheck.run, { repo, bin });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('dubious ownership');
      expect(result.stderr).toContain('git ls-files failed');
      expect(existsSync(shellcheckLog)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('shellcheck refuses to pass when git lists no shell-script candidates', async (ctx) => {
    const linters = await getLintersOrSkip(ctx);
    // Only dotfiles: nothing matches the candidate grep.
    // ドットファイルしか無い: 候補を選ぶ grep に何もマッチしない。
    const { root, repo, bin } = setup({ '.yamllint.yml': '---\n' });
    try {
      const shellcheckLog = path.join(root, 'shellcheck.log');
      stub(bin, 'file', 'exit 0');
      stub(bin, 'shellcheck', `echo "$@" >> '${shellcheckLog}'`);

      const result = runLane(linters.shellcheck.run, { repo, bin });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('no shell-script candidates');
      expect(existsSync(shellcheckLog)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('shellcheck refuses to pass when no shell scripts are detected', async (ctx) => {
    const linters = await getLintersOrSkip(ctx);
    const { root, repo, bin } = setup({ 'README.md': '# hi\n' });
    try {
      const shellcheckLog = path.join(root, 'shellcheck.log');
      stub(
        bin,
        'file',
        '[ "$1" = "--mime-type" ] && shift\nfor f in "$@"; do echo "$f: text/plain"; done',
      );
      stub(bin, 'shellcheck', `echo "$@" >> '${shellcheckLog}'`);

      const result = runLane(linters.shellcheck.run, { repo, bin });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('no shell scripts');
      expect(existsSync(shellcheckLog)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('shellcheck lints exactly the files file(1) detects as shell scripts', async (ctx) => {
    const linters = await getLintersOrSkip(ctx);
    const { root, repo, bin } = setup({
      'tool.sh': '#!/bin/sh\necho hi\n',
      'main.js': 'console.log(1)\n',
    });
    try {
      const shellcheckLog = path.join(root, 'shellcheck.log');
      stub(
        bin,
        'file',
        '[ "$1" = "--mime-type" ] && shift\nfor f in "$@"; do\n  case "$f" in\n    *.sh) echo "$f: text/x-shellscript";;\n    *) echo "$f: text/plain";;\n  esac\ndone',
      );
      // Emit one note:-level finding on stdout so the lane's trailing sed
      // severity rewrite is observed end to end, not just present in source.
      // stdout に note: レベルの指摘を 1 つ出し、レーン末尾の sed による重大度の書き換え（note: → warning:）が
      // ソースに存在するだけでなく、端から端まで実際に効いていることを観察する。
      stub(
        bin,
        'shellcheck',
        `echo "$@" >> '${shellcheckLog}'\necho 'tool.sh:1:1: note: double quote to prevent globbing [SC2086]'`,
      );

      const result = runLane(linters.shellcheck.run, { repo, bin });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        'tool.sh:1:1: warning: double quote to prevent globbing [SC2086]',
      );
      expect(result.stdout).not.toContain('note:');
      // Exact argv: pins --format=gcc, --enable=all, the exclude list and
      // the awk colon-strip (a surviving colon would log 'tool.sh:').
      // 引数全体を比較: --format=gcc、--enable=all、除外リスト、そして awk によるコロン除去
      // （file の出力 "tool.sh: text/x-shellscript" からコロンが残ると 'tool.sh:' がログに出る）を固定する。
      const args = readFileSync(shellcheckLog, 'utf8');
      expect(args.trim()).toBe(
        '--check-sourced --enable=all --exclude=SC2002,SC2129,SC2310' +
          ' --severity=style --format=gcc --color=never tool.sh',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'enrols the sourced apt-mirror probe in the shellcheck lane via its shebang',
    async (ctx) => {
      // Drive the lane's own candidate selection (name regex + real file(1)
      // mime filter) with only shellcheck stubbed, so a change to the lane's
      // filter that drops the probe is caught here (#16278 R2-1). The fixture
      // sits at the probe's real dot-directory path: `^([^.]+)` cannot match a
      // leading dot, so only the `.*\.(sh|zsh|bash)` arm can select it —
      // at the repo root that arm could be deleted without reddening this
      // case. Removing the probe's shebang still makes file(1) report
      // text/plain and reddens it too.
      // レーン自身の候補選択（ファイル名の正規表現 + 本物の file(1) による MIME フィルター）を、shellcheck だけ
      // スタブにして実行する。これにより、レーンのフィルター変更で probe が外れたらここで検出できる（#16278 R2-1）。
      // フィクスチャは probe の実際のドットディレクトリ配下のパスに置く: `^([^.]+)` は先頭のドットにマッチ
      // できないので、選択できるのは `.*\.(sh|zsh|bash)` の分岐だけ — リポジトリ直下に置くと、その分岐を
      // 削除してもこのケースは失敗しない。probe のシバン（#!）を削除しても、file(1) が text/plain と報告して失敗する。
      // 【補足】.github/scripts/apt-mirror-probe.sh は他のスクリプトから source される apt ミラー確認用スクリプト。
      const linters = await getLintersOrSkip(ctx);
      const probeSrc = readFileSync(
        '.github/scripts/apt-mirror-probe.sh',
        'utf8',
      );
      const probePath = '.github/scripts/apt-mirror-probe.sh';
      const { root, repo, bin } = setup({ [probePath]: probeSrc });
      try {
        const shellcheckLog = path.join(root, 'shellcheck.log');
        stub(bin, 'shellcheck', `echo "$@" >> '${shellcheckLog}'`);
        const result = runLane(linters.shellcheck.run, { repo, bin });
        expect(result.status).toBe(0);
        // Exact argv: pins the lane options and the awk colon-strip, and
        // proves this file (not a root-level namesake) reached shellcheck.
        // 引数全体を比較: レーンのオプションと awk のコロン除去を固定し、（リポジトリ直下の同名ファイルではなく）
        // このファイルが shellcheck に届いたことを証明する。
        expect(readFileSync(shellcheckLog, 'utf8').trim()).toBe(
          '--check-sourced --enable=all --exclude=SC2002,SC2129,SC2310' +
            ` --severity=style --format=gcc --color=never ${probePath}`,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // 【補足】getLinterPath() が作る PATH の順序を確認する:
  //   先頭 = リポジトリの node_modules/.bin → 一時ディレクトリの actionlint/shellcheck → 継承した PATH →
  //   最後に pip --user のインストール先（Linux: ~/.local/bin、macOS: ~/Library/Python/3.12/bin、Windows: なし）
  // pip のディレクトリを後ろに置くのは、システムのコマンドを pip 由来のもので上書きしないため【推測】。
  it('appends the pip --user bin dir after the inherited PATH', async () => {
    const { getLinterPath } = await import('../lint.js');
    const env = { HOME: '/home/runner', PATH: '/usr/bin:/bin' };

    const linux = toPosix(
      getLinterPath({
        env,
        platform: 'linux',
        cwd: '/repo',
        tempDir: '/tmp/linters',
      }),
    );
    expect(linux.startsWith('/repo/node_modules/.bin:')).toBe(true);
    expect(linux).toContain('/tmp/linters/actionlint:/tmp/linters/shellcheck:');
    expect(linux.indexOf('/home/runner/.local/bin')).toBeGreaterThan(
      linux.indexOf('/usr/bin'),
    );

    const darwin = toPosix(
      getLinterPath({ env, platform: 'darwin', cwd: '/repo' }),
    );
    const darwinUserBin = '/home/runner/Library/Python/3.12/bin';
    expect(darwin.indexOf(darwinUserBin)).toBeGreaterThan(-1);
    expect(darwin.indexOf(darwinUserBin)).toBeGreaterThan(
      darwin.indexOf('/usr/bin'),
    );

    const win32 = toPosix(
      getLinterPath({ env, platform: 'win32', cwd: '/repo' }),
    );
    expect(win32).not.toContain('.local/bin');
    expect(win32.endsWith(':/usr/bin:/bin')).toBe(true);
  });

  // The suite's only no-argument call, which is how production's runCommand
  // invokes it: the witness for the `= {}` fallback and the tempDir and cwd
  // defaults — TEMP_DIR is the directory the installers actually extract
  // into, and cwd puts this repo's node_modules/.bin first on the lane PATH.
  // getLinterTempDir never reaches getPlatformArch(), so this case also runs
  // on the Windows gate.
  // 本番の runCommand と同じく「引数なし」で呼ぶ、スイート内で唯一のケース: `= {}` のフォールバックと
  // tempDir・cwd のデフォルト値を確認する証拠になる — TEMP_DIR はインストーラーが実際に展開する先であり、
  // cwd はこのリポジトリの node_modules/.bin をレーンの PATH の先頭に置く。getLinterTempDir は
  // getPlatformArch() に到達しないので、このケースは Windows のゲートでも実行される。
  it('defaults to the module temp dir the installers extract into', async () => {
    const { getLinterPath, getLinterTempDir } = await import('../lint.js');
    const temp = toPosix(getLinterTempDir());
    expect(toPosix(getLinterPath())).toContain(
      `${temp}/actionlint:${temp}/shellcheck:`,
    );
    // startsWith, not toContain: npm/npx prepend this repo's
    // node_modules/.bin to process.env.PATH, so a containment check is
    // satisfied by the inherited PATH tail even when the cwd default is
    // broken — only the leading segment witnesses it.
    // toContain ではなく startsWith: npm/npx は process.env.PATH の先頭にこのリポジトリの node_modules/.bin を
    // 追加するので、包含チェックだと cwd のデフォルトが壊れていても継承した PATH の後半で満たされてしまう —
    // 先頭部分だけがそれを証明できる。
    expect(
      toPosix(getLinterPath()).startsWith(
        `${toPosix(process.cwd())}/node_modules/.bin:`,
      ),
    ).toBe(true);
  });
});

// The --write to --check flip in runPrettier() is the whole point of the
// Prettier lane: --write reformats in place and exits 0 whether or not
// anything changed, so the lane reported a pass on unformatted code for as
// long as it was there (#11109). Nothing else pins the flag —
// ci-platform-lanes.test.js asserts the step exists and is gated, not what it
// runs — so a refactor or a well-meant "make lint auto-fix again" could
// restore the silent pass with every suite green.
//
// 日本語
// runPrettier() で --write を --check に切り替えたことこそが Prettier レーンの存在意義: --write はその場で
// 整形し、何か変わったかどうかに関係なく 0 で終了するので、このレーンは --write だった間ずっと、未整形の
// コードを合格と報告していた（#11109）。このフラグを固定しているものは他に無い — ci-platform-lanes.test.js は
// ステップが存在しゲートされていることを確認するだけで、何を実行するかは見ていない — ので、リファクタリングや
// 善意の「lint をまた自動修正にしよう」で、全スイートが緑のまま黙って合格する状態に戻りうる。
// 【補足】このブロックは lint.js のソースを文字列として読み込んで検査する。
describe('prettier lane', () => {
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
  );
  const lintSource = readFileSync(
    path.join(repoRoot, 'scripts', 'lint.js'),
    'utf8',
  );

  it('checks formatting rather than rewriting it', () => {
    expect(lintSource).toContain('prettier --experimental-cli --check .');
    expect(lintSource).not.toMatch(/prettier[^\n'"]*--write/);
  });

  // The gate and the remedy it points people at must resolve the same file
  // set. The classic CLI reads only the repo-root .gitignore while the
  // experimental one also honours nested ones, and this repo has 23 of those,
  // so a mismatch lets the lane go red on files `npm run format` cannot reach.
  // ゲート（検査）と、それが案内する修正手段（npm run format）は、同じファイル集合を対象にしなければならない。
  // 従来の CLI はリポジトリ直下の .gitignore しか読まないが、実験的 CLI はネストしたものも尊重し、このリポジトリには
  // それが 23 個ある。食い違うと、`npm run format` では直せないファイルでレーンが失敗しうる。
  it('uses the same Prettier CLI as npm run format', () => {
    const pkg = JSON.parse(
      readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
    );
    const formatIsExperimental =
      pkg.scripts.format.includes('--experimental-cli');
    const gateIsExperimental = lintSource.includes(
      'prettier --experimental-cli --check',
    );
    expect(gateIsExperimental).toBe(formatIsExperimental);
  });
});
