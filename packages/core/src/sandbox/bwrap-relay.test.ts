/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: bwrap-relay.ts / landlock-relay.ts（サンドボックスのバックエンドを起動して見張る
// 「リレー」プロセス）の stdin 取り扱いを、実際に子プロセスを起動して確かめる結合テスト。Linux でのみ実行される。
// 本物の bwrap や Landlock ランナーの代わりに「偽バックエンド」（fake-bwrap.mjs）を用意し、受け取った stdin の
// 種類・内容・権限操作の可否をレポートファイルに書かせることで、次のことを検証する:
// - ホスト上のファイルやディレクトリを stdin にした場合、その fd をサンドボックスに直接渡さず、
//   入力ブリッジ（qwen-landlock-run --relay-stdin）経由のソケットで中身だけを渡す
//   （fd をそのまま渡すと、サンドボックス内から chmod や /proc/self/fd/0 の再オープンでホストのファイルを操作できてしまう）
// - 匿名パイプはそのまま共有してストリーミングできる
// - ブリッジが無い・起動に失敗した場合は、実行対象を動かさずに「未実行」を記録する
// - 起動後にブリッジが失敗した場合は「不明」のままにする（実行済みの可能性があるため）
import { spawn } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveLandlockRunner } from './landlock-runner-path.js';
import type { SandboxStatus } from './sandbox-status.js';

// 【補足】偽バックエンドが書き出すレポートの形。
// content: stdin から読めた内容 / is*: stdin の fd の種類（fstat の結果）/
// chmod: fd 0 に fchmod できたか（'allowed' かエラーコード）/
// reopen: /proc/self/fd/0 を読み書きで開き直せたか（'pipe' / 'host-backed' / エラーコード）。
interface RelayReport {
  content: string;
  isDirectory: boolean;
  isFile: boolean;
  isFIFO: boolean;
  isSocket: boolean;
  chmod: string;
  reopen: string;
}

// 【補足】describe.skipIf(条件) で Linux 以外ではスキップし、.each で bwrap と landlock の 2 つのリレーに同じテストを適用する。
describe.skipIf(process.platform !== 'linux').each(['bwrap', 'landlock'])(
  '%s relay stdin',
  (backend) => {
    let root: string;
    let fakeBwrap: string;
    let sequence: number;

    // 【補足】各テストの前に一時ディレクトリと偽バックエンドのスクリプトを作る。偽バックエンドの動作:
    // 1. fd 3（状態ストリーム）に、本物と同じ形式の「起動した」記録を書く
    //    （bwrap なら {"child-pid": ...}、landlock なら {"state":"prepared","abi":3}）
    // 2. stdin（fd 0）の種類を調べ、fchmod と /proc/self/fd/0 の再オープンを試す（ホストのファイルを操作できないかの確認）
    // 3. stdin の内容と調査結果を、最後の引数で渡されたレポートファイルに JSON で書く
    // 4. bwrap の場合は fd 3 に {"exit-code": 0} を書く（bwrap は終了時にこれを出す）
    // テンプレートリテラル内の ${JSON.stringify(backend)} で、生成時にバックエンド名をスクリプトへ埋め込んでいる。
    beforeEach(() => {
      root = mkdtempSync(path.join(os.tmpdir(), 'bwrap-relay-'));
      fakeBwrap = path.join(root, 'fake-bwrap.mjs');
      sequence = 0;
      writeFileSync(
        fakeBwrap,
        `#!/usr/bin/env node
import {
  closeSync,
  fchmodSync,
  fstatSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from 'node:fs';

const errorCode = (error) =>
  error && typeof error === 'object' && 'code' in error
    ? String(error.code)
    : 'unknown';
writeSync(3, JSON.stringify(${JSON.stringify(backend)} === 'bwrap' ? { 'child-pid': process.pid } : { state: 'prepared', abi: 3 }) + '\\n');
const input = fstatSync(0);
let chmod = 'allowed';
try {
  fchmodSync(0, 0o600);
} catch (error) {
  chmod = errorCode(error);
}
let reopen;
try {
  const reopened = openSync('/proc/self/fd/0', 'r+');
  try {
    reopen = fstatSync(reopened).isFIFO() ? 'pipe' : 'host-backed';
  } finally {
    closeSync(reopened);
  }
} catch (error) {
  reopen = errorCode(error);
}
writeFileSync(
  process.argv.at(-1),
  JSON.stringify({
    content: readFileSync(0, 'utf8'),
    isDirectory: input.isDirectory(),
    isFile: input.isFile(),
    isFIFO: input.isFIFO(),
    isSocket: input.isSocket(),
    chmod,
    reopen,
  }),
);
if (${JSON.stringify(backend)} === 'bwrap') writeSync(3, JSON.stringify({ 'exit-code': 0 }) + '\\n');
`,
        { mode: 0o755 },
      );
      chmodSync(fakeBwrap, 0o755);
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    // 【補足】リレーを実際に子プロセスとして起動するヘルパー。
    // - stdin: リレーに渡す stdin。ファイルディスクリプタ番号（ホストのファイル等）か 'pipe'（匿名パイプ）
    // - content: 'pipe' の場合に書き込む内容
    // - bridge: 入力ブリッジのパス。既定は本物の qwen-landlock-run、'' で「ブリッジなし」を表す
    // リレーの引数は本番（bwrap-execution.ts / landlock-execution.ts）と同じ順序:
    //   <親 PID> <状態ファイル> <環境変数 JSON ファイル> <ブリッジ> <バックエンド> ...<バックエンドへの引数>
    // ここでは親 PID にこのテストプロセス自身の PID を渡し、バックエンドへの引数としてレポートファイルのパスを渡す。
    // TypeScript のソースを直接動かすため node --import tsx で起動する。
    // 終了後、終了コード・stderr・リレーが書いた状態ファイル・（あれば）偽バックエンドのレポートを返す。
    const runRelay = async (
      stdin: number | 'pipe',
      content?: string,
      bridge = resolveLandlockRunner(),
    ): Promise<{
      code: number | null;
      stderr: string;
      status: SandboxStatus;
      report?: RelayReport;
    }> => {
      const id = sequence++;
      const statusPath = path.join(root, `status-${id}.json`);
      const envPath = path.join(root, `env-${id}.json`);
      const reportPath = path.join(root, `report-${id}.json`);
      writeFileSync(
        envPath,
        JSON.stringify({ PATH: process.env['PATH'] ?? '/usr/bin:/bin' }),
        { mode: 0o600 },
      );
      const relay = spawn(
        process.execPath,
        [
          '--import',
          'tsx',
          fileURLToPath(new URL(`./${backend}-relay.ts`, import.meta.url)),
          String(process.pid),
          statusPath,
          envPath,
          bridge,
          fakeBwrap,
          reportPath,
        ],
        { stdio: [stdin, 'pipe', 'pipe'] },
      );
      let stderr = '';
      relay.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      relay.stdout?.resume();
      const relayStdin = relay.stdin;
      if (stdin === 'pipe') {
        if (!relayStdin) throw new Error('relay stdin pipe is unavailable');
        relayStdin.end(content);
      }
      // 【補足】once(emitter, 'close') はイベントが 1 回発生するまで待つ Promise を返す（引数の配列で解決される）。
      const [code] = (await once(relay, 'close')) as [number | null];
      return {
        code,
        stderr,
        status: JSON.parse(readFileSync(statusPath, 'utf8')) as SandboxStatus,
        ...(existsSync(reportPath)
          ? {
              report: JSON.parse(
                readFileSync(reportPath, 'utf8'),
              ) as RelayReport,
            }
          : {}),
      };
    };

    // 【補足】ホスト上の通常ファイルを stdin にした場合: 内容は届くが、偽バックエンドから見た stdin は
    // ファイルではなくソケット（ブリッジが中継）になっており、/proc/self/fd/0 の再オープンも ENXIO で失敗する。
    // テスト後にファイルの権限（0644）と内容が変わっていないことも確認し、サンドボックス内からホストのファイルを
    // 書き換えられないことを保証する。
    it('copies a host file through a read-only relay socket', async () => {
      const inputPath = path.join(root, 'input.txt');
      writeFileSync(inputPath, 'regular-file-input', { mode: 0o644 });
      const input = openSync(inputPath, 'r');
      try {
        await expect(runRelay(input)).resolves.toMatchObject({
          code: 0,
          status: { state: 'confirmed', exitCode: 0 },
          report: {
            content: 'regular-file-input',
            isDirectory: false,
            isFile: false,
            isFIFO: false,
            isSocket: true,
            reopen: 'ENXIO',
          },
        });
      } finally {
        closeSync(input);
      }
      expect(statSync(inputPath).mode & 0o777).toBe(0o644);
      expect(readFileSync(inputPath, 'utf8')).toBe('regular-file-input');
    });

    // 【補足】匿名パイプはホストのファイルを指さないので、ブリッジなし（''）でもそのまま共有して内容が届くこと。
    // 例: `echo foo | qwen ...` のようにパイプで渡された入力をストリーミングのまま使えることの確認。
    it('keeps anonymous pipe input streaming', async () => {
      await expect(
        runRelay('pipe', 'streamed-input', ''),
      ).resolves.toMatchObject({
        code: 0,
        status: { state: 'confirmed', exitCode: 0 },
        report: {
          content: 'streamed-input',
          isDirectory: false,
          isFile: false,
        },
      });
    });

    // 【補足】ディレクトリの fd を stdin にした場合も、fd そのものは共有せずソケットに置き換えること
    // （内容は空）。ディレクトリの fd が渡ると、サンドボックス内からそのディレクトリを起点に
    // ファイルを開けてしまう恐れがあるため。ディレクトリの権限が変わらないことも確認する。
    it('does not share a host directory descriptor', async () => {
      const inputDirectory = path.join(root, 'input-directory');
      mkdirSync(inputDirectory, { mode: 0o755 });
      const originalMode = statSync(inputDirectory).mode & 0o777;
      const input = openSync(inputDirectory, constants.O_RDONLY);
      try {
        await expect(runRelay(input)).resolves.toMatchObject({
          code: 0,
          status: { state: 'confirmed', exitCode: 0 },
          report: {
            content: '',
            isDirectory: false,
            isFile: false,
            isFIFO: false,
            isSocket: true,
            reopen: 'ENXIO',
          },
        });
      } finally {
        closeSync(input);
      }
      expect(statSync(inputDirectory).mode & 0o777).toBe(originalMode);
    });
    // 【補足】ホストのファイルが stdin でブリッジも無い場合: 安全に中継できないので、バックエンドを起動せずに
    // 終了コード 125 で終わり、「未実行（payloadExitObserved: false）」を記録する。
    // レポートが無い（偽バックエンドが動いていない）こと、入力が読み進められていないことも確認する。
    it('refuses host-backed stdin without a bridge before backend execution', async () => {
      const inputPath = path.join(root, 'input.txt');
      writeFileSync(inputPath, 'untouched');
      const input = openSync(inputPath, 'r');
      try {
        const result = await runRelay(input, undefined, '');
        expect(result).toMatchObject({
          code: 125,
          status: { state: 'unconfirmed', payloadExitObserved: false },
        });
        expect(result.stderr).toContain('Host-backed stdin requires');
        expect(result.report).toBeUndefined();
        expect(readFileSync(input, 'utf8')).toBe('untouched');
      } finally {
        closeSync(input);
      }
    });

    // 【補足】偽バックエンドから実行権限を外し（0644）、ブリッジがバックエンドを exec できない状況を作る。
    // この場合も実行対象は動いていないことが明確なので「未実行」が記録され、入力も消費されないこと。
    it('attests an explicit bridge exec failure without consuming input', async () => {
      chmodSync(fakeBwrap, 0o644);
      const inputPath = path.join(root, 'input.txt');
      writeFileSync(inputPath, 'untouched');
      const input = openSync(inputPath, 'r');
      try {
        const result = await runRelay(input);
        expect(result).toMatchObject({
          code: 125,
          status: { state: 'unconfirmed', payloadExitObserved: false },
        });
        expect(result.stderr).toContain('qwen-landlock-run: exec failed:');
        expect(result.report).toBeUndefined();
        expect(readFileSync(input, 'utf8')).toBe('untouched');
      } finally {
        closeSync(input);
      }
    });

    // 【補足】ブリッジ役の偽スクリプトが「レポートを書く（＝実行対象が副作用を起こした）」後に
    // 'stdio-failed' を記録して 125 で終了する状況。実行対象は実際に動いているので、
    // 「未実行」と判定してはいけない（payloadExitObserved プロパティ自体が無い＝不明）ことを確認する。
    // ここで「未実行」と誤判定すると、呼び出し側が安全だと思って再実行し、副作用が二重に起きる恐れがある。
    it('keeps post-exec bridge failure unknown even after a side effect', async () => {
      const bridge = path.join(root, 'post-exec-failure.mjs');
      writeFileSync(
        bridge,
        `#!/usr/bin/env node
import { writeFileSync, writeSync } from 'node:fs';
writeFileSync(process.argv.at(-1), JSON.stringify({ content: 'payload-ran' }));
writeSync(3, '{"state":"stdio-failed"}\\n');
process.exit(125);
`,
        { mode: 0o755 },
      );
      chmodSync(bridge, 0o755);
      const inputPath = path.join(root, 'input.txt');
      writeFileSync(inputPath, 'untouched');
      const input = openSync(inputPath, 'r');
      try {
        const result = await runRelay(input, undefined, bridge);
        expect(result).toMatchObject({
          code: 125,
          status: { state: 'unconfirmed' },
          report: { content: 'payload-ran' },
        });
        expect(result.status).not.toHaveProperty('payloadExitObserved');
      } finally {
        closeSync(input);
      }
    });
  },
);
