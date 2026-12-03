/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: scripts/check-build-status.js（開発用起動スクリプト scripts/start.js
// が CLI 起動前に毎回実行する「ビルドが古くないか」のチェッカー）の振る舞いを検証するテスト。
// チェッカーは packages/cli/dist/.last_build のタイムスタンプとソースの更新時刻を比べ、
// 古ければ警告を環境変数 QWEN_CODE_WARNINGS_FILE が指すファイルに書く。その警告ファイルは
// CLI 側（packages/cli/src/utils/startupWarnings.ts）が起動時に読み、ユーザーに表示する。
// 主な検証点: stdout に何も出さないこと／警告ファイルの作成・削除・パーミッション（0600）。
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('scripts/check-build-status.js', () => {
  // 【補足】一時ディレクトリ cwd に packages/cli の最小構成（package.json, tsconfig.json,
  // src/fixture.ts, dist/.last_build）を作り、utimesSync で更新時刻を操作する。
  // sourceIsNewer=true ならソースをビルドより 1 秒新しく（＝要再ビルド）、
  // false なら全ファイルをビルドより古く（＝ビルドは最新）する。
  function createBuildFixture(cwd, { sourceIsNewer }) {
    const cliDir = join(cwd, 'packages', 'cli');
    const distDir = join(cliDir, 'dist');
    const sourceDir = join(cliDir, 'src');
    const buildTimestamp = join(distDir, '.last_build');
    const sourceFile = join(sourceDir, 'fixture.ts');
    const watchedFiles = [
      join(cliDir, 'package.json'),
      join(cliDir, 'tsconfig.json'),
      sourceFile,
    ];

    mkdirSync(distDir, { recursive: true });
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(watchedFiles[0], '{}');
    writeFileSync(watchedFiles[1], '{}');
    writeFileSync(sourceFile, 'export const fixture = true;');
    writeFileSync(buildTimestamp, '');

    const buildMtime = new Date(Date.now() - 1_000);
    const oldMtime = new Date(buildMtime.getTime() - 1_000);
    const sourceMtime = sourceIsNewer
      ? new Date(buildMtime.getTime() + 1_000)
      : oldMtime;
    utimesSync(buildTimestamp, buildMtime, buildMtime);
    utimesSync(watchedFiles[0], oldMtime, oldMtime);
    utimesSync(watchedFiles[1], oldMtime, oldMtime);
    utimesSync(sourceFile, sourceMtime, sourceMtime);

    return { warningsFile: join(cwd, 'warnings.txt') };
  }

  // 【補足】チェッカーを子プロセスとして実行し、stdout/stderr を Promise で返す。
  // cwd を変えることで、チェッカーが相対パスで参照する packages/cli を差し替えられる。
  function runChecker(cwd, env = process.env) {
    return new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [join(root, 'scripts', 'check-build-status.js')],
        { cwd, env },
        (err, stdout, stderr) => {
          // The checker may exit non-zero without a spawn failure; the contract
          // under test is the stream, not the verdict. A SPAWN failure must
          // reject: execFile still hands back an empty-string stdout there, so
          // resolving would let the empty-stdout assertion pass green on a run
          // that never happened. Spawn-level errors (a missing node binary)
          // carry a string code; process exit codes are numbers.
          //
          // 日本語
          // チェッカーは起動失敗でなくても非 0 で終了することがある。ここで検証したいのは
          // 出力ストリームの中身であって、判定結果（終了コード）ではない。ただし「起動（spawn）
          // 自体の失敗」は reject しなければならない。その場合でも execFile は空文字の stdout を
          // 返すため、resolve してしまうと、実行されてもいないのに「stdout が空」の検証が
          // 成功（グリーン）になってしまう。起動レベルのエラー（node バイナリが無い等）は
          // err.code が文字列、プロセスの終了コードは数値なので、型で区別できる。
          if (err && typeof err.code === 'string') reject(err);
          else resolve({ stdout, stderr });
        },
      );
    });
  }

  it('writes nothing to stdout — start.js runs it in front of piped review JSON', async () => {
    // `scripts/start.js` executes this checker with `stdio: 'inherit'` before
    // every spawn, and start.js is a QWEN_CODE_CLI entry whose stdout callers
    // consume: `… review parse-args --stdin | tee plan.json` must produce a file
    // whose first line is JSON. One `console.log` here — the shape this pins
    // against — puts "Checking build status..." at the top of that file. Status
    // and warnings belong on stderr, whatever build state the checker finds.
    //
    // 日本語
    // `scripts/start.js` は子プロセスを起動する前に毎回このチェッカーを
    // `stdio: 'inherit'`（親の標準入出力をそのまま共有）で実行する。start.js は
    // QWEN_CODE_CLI のエントリでもあり、その stdout は呼び出し側が消費する。例えば
    // `… review parse-args --stdin | tee plan.json` で作られるファイルの 1 行目は JSON で
    // なければならない。ここに `console.log` が 1 つでもあると（このテストが防ぐ形）、
    // そのファイルの先頭に "Checking build status..." が入ってしまう。状態表示や警告は、
    // ビルド状態がどうであれ stderr に出すべきである。
    const { stdout } = await runChecker(root, {
      ...process.env,
      QWEN_CODE_WARNINGS_FILE: '',
    });
    expect(stdout).toBe('');
  });

  // 【補足】空の一時ディレクトリで実行＝.last_build が存在しない状態。警告ファイルに
  // 「Build timestamp file ...」の警告が書かれ、POSIX 環境ではパーミッションが 0600
  // （所有者のみ読み書き）であることを確認する（他ユーザーに読まれないようにするため）。
  it('writes missing-build warnings to the configured file', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'qwen-check-build-'));
    const warningsFile = join(cwd, 'warnings.txt');
    try {
      await runChecker(cwd, {
        ...process.env,
        QWEN_CODE_WARNINGS_FILE: warningsFile,
      });
      expect(readFileSync(warningsFile, 'utf8')).toContain(
        'Build timestamp file',
      );
      if (process.platform !== 'win32') {
        expect(statSync(warningsFile).mode & 0o777).toBe(0o600);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  // 【補足】QWEN_CODE_WARNINGS_FILE が未設定なら、警告ファイルを一切作らないこと。
  // TMPDIR 等を一時ディレクトリに向け、OS の一時ディレクトリに既定名
  // （qwen-code-warnings.txt）で勝手に書き出す退行が無いかも確認している。
  it('does not create a warnings file when the variable is unset', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'qwen-check-build-'));
    const warningsFile = join(cwd, 'warnings.txt');
    const env = { ...process.env, TMPDIR: cwd, TMP: cwd, TEMP: cwd };
    delete env.QWEN_CODE_WARNINGS_FILE;
    try {
      await runChecker(cwd, env);
      expect(() => readFileSync(warningsFile)).toThrow();
      expect(existsSync(join(cwd, 'qwen-code-warnings.txt'))).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  // 【補足】ビルドが最新なら、前回実行時に残った古い警告ファイルを削除すること
  // （削除しないと、CLI が既に解消した警告を表示し続けてしまう）。
  it('deletes a stale warnings file when the build is up to date', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'qwen-check-build-'));
    const { warningsFile } = createBuildFixture(cwd, {
      sourceIsNewer: false,
    });
    writeFileSync(warningsFile, 'stale warning');
    try {
      await runChecker(cwd, {
        ...process.env,
        QWEN_CODE_WARNINGS_FILE: warningsFile,
      });
      expect(existsSync(warningsFile)).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  // 【補足】ソースがビルドより新しい場合に「modified since the last build」の警告が書かれること。
  it('writes source-newer warnings to the configured file', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'qwen-check-build-'));
    const { warningsFile } = createBuildFixture(cwd, {
      sourceIsNewer: true,
    });
    try {
      await runChecker(cwd, {
        ...process.env,
        QWEN_CODE_WARNINGS_FILE: warningsFile,
      });
      expect(readFileSync(warningsFile, 'utf8')).toContain(
        'modified since the last build',
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
