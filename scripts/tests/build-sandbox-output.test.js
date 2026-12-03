/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: scripts/build_sandbox.js（サンドボックス用 Docker イメージを
// ビルドするスクリプト）が、ビルド失敗時にビルドログをどう表示するかを検証するテスト。
// 本物の docker は使わず、PATH の先頭に偽の `docker` シェルスクリプトを置いて差し替える。
// 検証する 3 つの挙動:
//   1. 通常（静か）モード: 出力はバッファに溜め、失敗時だけ末尾 200 行を表示する
//   2. CI=true: 出力をその場でストリーミング（inherit）し、失敗後に再表示しない
//   3. VERBOSE=true: CI と同様にストリーミングする
// 以前は失敗時にログが捨てられ、Dockerfile のどこで落ちたか分からなかったための回帰テスト。
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const scriptPath = path.join(repoRoot, 'scripts', 'build_sandbox.js');

// The marker stands in for whatever the Dockerfile prints before it fails —
// the packaging size guard, an apt error, a killed process. BuildKit puts the
// actionable failure on stderr, so the fixture does too.
//
// 日本語
// このマーカー文字列は、Dockerfile が失敗する直前に出力する何らかのメッセージ
// （パッケージサイズのガード、apt のエラー、強制終了されたプロセスなど）の代役。
// BuildKit は対処に必要な失敗情報を stderr に出すので、偽 docker も stderr に出す。
const FAILURE_MARKER = 'FAKE-DOCKER-BUILD-FAILURE-MARKER';

let fakeBinDir;

/**
 * Installs a `docker` on PATH that echoes a marker and exits non-zero for
 * `build`, and succeeds for everything else (`image prune`, version probes).
 *
 * 日本語
 * PATH 上に偽の `docker` を設置する。`build` サブコマンドではマーカーを出力して
 * 非 0 で終了し、それ以外（`image prune` やバージョン確認）では成功を返す。
 * 【補足】`build` 時はまず awk で 40000 行のダミー行（PAD-LINE-n）を stdout に出す。
 * これは「出力が 200 行より長いとき、末尾だけが表示されるか」を確かめるための水増し。
 * FAKE_DOCKER_PAUSE=true のときは失敗前に 1 秒待ち、ストリーミングされているか
 * （終了前に出力が届くか）をテストで観測できるようにしている。
 */
function installFakeDocker() {
  const fakeDocker = path.join(fakeBinDir, 'docker');
  writeFileSync(
    fakeDocker,
    [
      '#!/bin/sh',
      'if [ "$1" = "build" ]; then',
      `  awk 'BEGIN{for(i=0;i<40000;i++) print "PAD-LINE-" i}'`,
      `  echo "${FAILURE_MARKER}" >&2`,
      '  [ "$FAKE_DOCKER_PAUSE" = "true" ] && sleep 1',
      '  exit 1',
      'fi',
      'exit 0',
      '',
    ].join('\n'),
  );
  chmodSync(fakeDocker, 0o755);
}

// 【補足】子プロセスに渡す環境変数を組み立てる。偽 docker のディレクトリを PATH の先頭に置き、
// VERBOSE / CI を空にして「静かモード」を既定にする。引数 env で各テストが上書きする。
function buildSandboxEnv(env) {
  return {
    ...process.env,
    PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}`,
    QWEN_SANDBOX: 'docker',
    VERBOSE: '',
    CI: '',
    ...env,
  };
}

/** Runs build_sandbox.js with the fake docker, never throwing on failure. （偽 docker を使って build_sandbox.js を実行する。失敗しても例外を投げず、終了コードと出力を返す） */
// 【補足】execFileSync は非 0 終了で例外を投げるので、catch で err.status / err.stdout /
// err.stderr を取り出して成功時と同じ形 { status, stdout, stderr } に揃えている。
function runBuildSandbox(env) {
  try {
    const stdout = execFileSync(
      process.execPath,
      [scriptPath, '-s', '--no-prune'],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        env: buildSandboxEnv(env),
      },
    );
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: err.stdout?.toString() ?? '',
      stderr: err.stderr?.toString() ?? '',
    };
  }
}

// 【補足】偽 docker が /bin/sh スクリプトなので Windows ではスキップする。
// describe.skipIf(条件) は条件が true のときブロック全体をスキップする vitest の API。
// 各テストの前に一時ディレクトリへ偽 docker を作り、後で削除する。
describe.skipIf(os.platform() === 'win32')(
  'build_sandbox.js image build output',
  () => {
    beforeEach(() => {
      fakeBinDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-fake-docker-'));
      installFakeDocker();
    });

    afterEach(() => {
      rmSync(fakeBinDir, { recursive: true, force: true });
    });

    // 【補足】静かモードで失敗したとき、「--- last 200 lines of ...」〜「--- end of build output」
    // の区間に失敗マーカーが含まれ、先頭のダミー行（PAD-LINE-0）は含まれない（末尾だけ表示）
    // ことを確認する。マーカーで split して長さ 2 ＝ マーカーがちょうど 1 回だけ表示される
    // （ストリーミングと再表示の二重出力が無い）ことも検証している。
    it('prints the captured build output when a quiet build fails', () => {
      const { status, stdout, stderr } = runBuildSandbox({});
      const combined = `${stdout}${stderr}`;
      const blockStart = combined.indexOf('--- last 200 lines of');
      const blockEnd = combined.indexOf('--- end of build output');
      const block = combined.slice(blockStart, blockEnd);

      expect(status).not.toBe(0);
      expect(blockStart).not.toBe(-1);
      expect(blockEnd).toBeGreaterThan(blockStart);
      expect(block).toContain(FAILURE_MARKER);
      expect(block).not.toContain('PAD-LINE-0\n');
      expect(combined.split(FAILURE_MARKER)).toHaveLength(2);
    });

    // 【補足】CI=true ではビルド出力がリアルタイムに流れることを検証する。
    // 手順:
    //   1. spawn（非同期の子プロセス起動）で build_sandbox.js を動かし、stdout/stderr を監視
    //   2. マーカーを受信したら outputSeen を resolve（値は undefined）
    //   3. 子プロセス終了時に closed を resolve（値は終了コード）
    //   4. Promise.race で先に決着した方を見る。偽 docker は 1 秒待ってから終了するので、
    //      ストリーミングされていれば outputSeen が先に勝ち、結果は undefined になる。
    //      バッファしてから出す実装なら closed が先に勝ち、終了コード（数値）になって失敗する。
    it('streams the build output under CI without waiting for a failure', async () => {
      const child = spawn(process.execPath, [scriptPath, '-s', '--no-prune'], {
        cwd: repoRoot,
        env: buildSandboxEnv({ CI: 'true', FAKE_DOCKER_PAUSE: 'true' }),
      });
      let combined = '';
      let markOutputSeen;
      const outputSeen = new Promise((resolve) => {
        markOutputSeen = resolve;
      });
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('data', (chunk) => {
          combined += chunk.toString();
          if (combined.includes(FAILURE_MARKER)) markOutputSeen();
        });
      }
      const closed = new Promise((resolve) => {
        child.once('close', (status) => resolve(status ?? 1));
      });

      expect(await Promise.race([outputSeen, closed])).toBeUndefined();
      const status = await closed;
      expect(status).not.toBe(0);
      expect(combined).toContain(FAILURE_MARKER);
      // Streamed output is not re-printed from a capture buffer.
      // ストリーミング済みの出力を、キャプチャバッファから再表示しないこと。
      expect(combined).not.toContain('end of build output');
    });

    // 【補足】VERBOSE=true でも CI と同じくストリーミングされ、末尾再表示ブロックが出ないことを確認する。
    it('streams the build output under VERBOSE', () => {
      const { status, stdout, stderr } = runBuildSandbox({ VERBOSE: 'true' });
      const combined = `${stdout}${stderr}`;

      expect(status).not.toBe(0);
      expect(combined).toContain(FAILURE_MARKER);
      expect(combined).not.toContain('end of build output');
    });
  },
);
