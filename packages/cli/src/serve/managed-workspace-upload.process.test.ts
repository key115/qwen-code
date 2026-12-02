/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime-bootstrap.ts の runManagedRuntimeBootstrap()（SSH ランタイム
// のブートストラップ。stdin で JSON エンベロープを受け取り、stdout に 1 行の JSON 応答を返す）を
// 実際の別プロセスとして起動し、ワークスペースへのファイルアップロード経路を検証するプロセス結合テスト。
// TypeScript ソースを直接実行するため、tsx のローダーを登録する小さなエントリースクリプト（entry.mjs）を
// 一時ディレクトリに生成して node で起動する。主な観点:
//   - --workspace-file-upload 専用エントリーでのみ大きなバイナリを受理し、上限超過入力を拒否すること
//   - 一度も開始されなかったアップロードを「墓標（tombstone）」で確定させ、後から書き込ませないこと
//   - 書き込み中プロセスが生きている間は pending、SIGKILL で死んだ後は回復して completed になること
//   - 待機ヘルパー waitForCleanupMarker のタイムアウト予算の扱い（CI の不安定さ対策 #16580）

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSettleTimeout } from '../test-utils/settle-timeout.js';

// 【補足】api は tsx の ESM ローダー API の file URL、source はテスト対象 TS ソースの URL、tsconfig は
// CLI パッケージの tsconfig.json の実パス。createRequire は ESM から CommonJS の require.resolve を使うための関数。
const api = pathToFileURL(
  createRequire(import.meta.url).resolve('tsx/esm/api'),
).href;
const source = new URL('./managed-runtime-bootstrap.ts', import.meta.url).href;
const tsconfig = fileURLToPath(new URL('../../tsconfig.json', import.meta.url));

describe('Managed Workspace upload bootstrap processes', () => {
  let temporary: string;
  let root: string;
  let entry: string;
  let envelope: Record<string, unknown>;
  const children = new Set<ChildProcessWithoutNullStreams>();

  // 【補足】各テストの準備: 一時ディレクトリ下に workspace を作り、そのルートの同一性（dev/ino）や
  // 状態保存ディレクトリ・許可ルートを含む基本エンベロープ（operation: 'probe'）を用意する。
  // さらに tsx ローダーを登録してから runManagedRuntimeBootstrap(--help の有無, --workspace-file-upload の有無)
  // を呼ぶエントリースクリプト entry.mjs を生成する。
  beforeEach(async () => {
    temporary = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-upload-process-')),
    );
    root = path.join(temporary, 'workspace');
    await fs.mkdir(root);
    const stat = await fs.stat(root, { bigint: true });
    envelope = {
      protocolVersion: 1,
      operation: 'probe',
      nodeId: 'node-a',
      root,
      stateDirectory: path.join(temporary, 'private'),
      allowedRoots: [temporary],
      localRootIdentity: { device: String(stat.dev), inode: String(stat.ino) },
      cwdRelative: '.',
    };
    entry = path.join(temporary, 'entry.mjs');
    await fs.writeFile(
      entry,
      `import {register} from ${JSON.stringify(api)};\nregister({tsconfig:${JSON.stringify(tsconfig)}});\nawait (await import(${JSON.stringify(source)})).runManagedRuntimeBootstrap(process.argv.includes('--help'),process.argv.includes('--workspace-file-upload'));\n`,
    );
  });

  // 【補足】まだ終了していない子プロセスを SIGKILL し、exit を待ってから一時ディレクトリを削除する。
  afterEach(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise((resolve) => child.once('exit', resolve));
      }
    }
    children.clear();
    await fs.rm(temporary, { recursive: true, force: true });
  });

  // 【補足】アップロードのメタデータ（一意な uploadId、保存先パス、サイズ、SHA-256）を作る。
  function metadata(bytes: Buffer) {
    return {
      protocolVersion: 1,
      uploadId: randomUUID(),
      path: 'file.bin',
      sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  }

  // 【補足】ブートストラップを子プロセスとして起動し、stdin に input を書いて閉じる。
  // finished は終了コード 0 なら stdout を JSON として解析して resolve する Promise（stdout が 64 KiB 未満の
  // 1 行であることも検証）。非 0 なら stderr 付きで reject する。
  function launch(
    input: string,
    args = ['--workspace-file-upload'],
    executable = entry,
  ) {
    const child = spawn(process.execPath, [executable, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.stdin.on('error', () => {
      /* A bounded reader may close before a rejected oversized write finishes. */
      // 上限付きの読み手は、拒否される巨大な書き込みが終わる前にパイプを閉じることがある。
      // 【補足】そのときの EPIPE などのエラーで未処理例外にならないよう、ここで握りつぶしている。
    });
    child.stdin.end(input);
    const finished = new Promise<Record<string, unknown>>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => {
        if (code !== 0)
          return reject(new Error(`Bootstrap exited ${code}: ${stderr}`));
        try {
          expect(Buffer.byteLength(stdout)).toBeLessThan(64 * 1024);
          expect(stdout.trim().split('\n')).toHaveLength(1);
          resolve(JSON.parse(stdout) as Record<string, unknown>);
        } catch (error) {
          reject(error);
        }
      });
    });
    return { child, finished };
  }

  // The child must boot Node, register the tsx loader and import the
  // bootstrap before it reaches the unlink hook. A fixed iteration count
  // races that real I/O under CI contention (#16580), so poll against a
  // wall-clock deadline instead. Capture the budget once: the helper's
  // second argument caps the magnitude it returns, not elapsed time, so
  // re-reading it as a predicate would let the cap go inert and poll to the
  // lane ceiling. The helper already reserves the reporting second, and a
  // disabled test timeout still yields the finite cap here.
  //
  // 日本語
  // 子プロセスは unlink フックに到達する前に、Node を起動し、tsx ローダーを登録し、ブートストラップを
  // import しなければならない。固定の反復回数では CI の負荷下で実際の I/O と競合してしまう（#16580）ため、
  // 代わりに実時間の締め切りに対してポーリングする。予算は一度だけ取得すること: ヘルパーの第 2 引数は
  // 返す値の大きさの上限であって経過時間ではないので、述語として毎回読み直すと上限が効かなくなり、
  // レーン全体の上限までポーリングし続けてしまう。ヘルパーは報告用の 1 秒をすでに確保しており、
  // テストのタイムアウトが無効（0）でもここでは有限の上限が得られる。
  // 【補足】entered（マーカーファイル）が現れるまで 25ms 間隔で待ち、予算を使い切ったら説明的なエラーを投げる。
  async function waitForCleanupMarker(
    entered: string,
    testTimeoutMs: number,
    capMs = 30_000,
  ) {
    const cleanupBudgetMs = createSettleTimeout(testTimeoutMs, capMs)();
    const cleanupDeadline = performance.now() + cleanupBudgetMs;
    for (;;) {
      if (
        await fs.access(entered).then(
          () => true,
          () => false,
        )
      )
        return;
      if (performance.now() >= cleanupDeadline)
        throw new Error('Original upload did not reach cleanup.');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  // 【補足】--help ではケイパビリティ（読み取り workspaceFiles とアップロード workspaceFileUpload が
  // 別々に宣言される）だけを返すこと。
  it('advertises the upload handshake separately from read access', async () => {
    const response = await launch('', ['--help']).finished;
    expect(response).toEqual({
      protocolVersion: 1,
      capabilities: { workspaceFiles: 1, workspaceFileUpload: 1 },
    });
  });

  // 【補足】128 KiB のバイナリを base64 で送ると、通常エントリー（引数なし）では ok: false で何も書かれず、
  // アップロード専用エントリーでは completed になり、内容がバイト単位で一致することを検証。
  it('accepts a large binary payload only through the bounded dedicated entry', async () => {
    const bytes = Buffer.alloc(128 * 1024, 0xfa);
    const info = metadata(bytes);
    const request = JSON.stringify({
      ...envelope,
      files: { ...info, operation: 'upload', data: bytes.toString('base64') },
    });
    expect(await launch(request, []).finished).toMatchObject({ ok: false });
    expect(await fs.readdir(root)).toEqual([]);
    expect(await launch(request).finished).toMatchObject({
      ok: true,
      result: { files: { ...info, state: 'completed' } },
    });
    expect(await fs.readFile(path.join(root, info.path))).toEqual(bytes);
  });

  // 【補足】専用エントリーはアップロード以外の操作（probe）を拒否し、12 MiB を 1 バイト超える入力も拒否する。
  it('rejects non-upload operations and transport input beyond 12 MiB', async () => {
    expect(await launch(JSON.stringify(envelope)).finished).toMatchObject({
      ok: false,
    });
    expect(
      await launch(' '.repeat(12 * 1024 * 1024 + 1)).finished,
    ).toMatchObject({ ok: false });
    expect(await fs.readdir(root)).toEqual([]);
  });

  // 【補足】まだ開始していない uploadId に upload-status を問い合わせると、failed
  // （ssh_runtime_file_upload_not_started）として墓標化され、その後に同じ uploadId で upload を送っても
  // 同じ失敗応答が返りファイルは作られないことを検証（遅れて届いた要求による書き込みを防ぐ）。
  it('tombstones a never-started upload before a later process can mutate', async () => {
    const bytes = Buffer.from('late');
    const info = metadata(bytes);
    const status = {
      ...envelope,
      files: { ...info, operation: 'upload-status' },
    };
    const response = await launch(JSON.stringify(status)).finished;
    expect(response).toMatchObject({
      ok: true,
      result: {
        files: { state: 'failed', code: 'ssh_runtime_file_upload_not_started' },
      },
    });
    expect(
      await launch(
        JSON.stringify({
          ...envelope,
          files: {
            ...info,
            operation: 'upload',
            data: bytes.toString('base64'),
          },
        }),
      ).finished,
    ).toEqual(response);
    expect(await fs.readdir(root)).toEqual([]);
  });

  // 【補足】書き込みプロセスのクラッシュ回復の検証:
  //   1. fs.unlink を差し替えた paused.mjs で起動し、一時ファイル削除（後片付け）の直前で
  //      マーカーファイルを書いて永久に停止させる
  //   2. マーカーを待ってから upload-status を問い合わせると、書き手が生きているので pending
  //   3. 元のプロセスを SIGKILL した後の upload-status では回復処理が走り completed になり、
  //      ファイル内容が一致し、ワークスペースには目的のファイルだけが残る（一時ファイルが消えている）
  // `({ task })` は Vitest のテストコンテキストで、task.timeout からテストのタイムアウト値を得る。
  it('keeps a live writer pending and recovers the original path after its process dies', async ({
    task,
  }) => {
    const bytes = Buffer.from([0, 0xff, 0x80, 10]);
    const info = metadata(bytes);
    const entered = path.join(temporary, 'before-cleanup');
    const paused = path.join(temporary, 'paused.mjs');
    await fs.writeFile(
      paused,
      `import {register} from ${JSON.stringify(api)};\nimport {promises as fs} from 'node:fs';\nregister({tsconfig:${JSON.stringify(tsconfig)}});\nconst unlink=fs.unlink.bind(fs);\nfs.unlink=async function(file){if(String(file).endsWith(${JSON.stringify(`.qwen-managed-upload-${info.uploadId}.tmp`)})){await fs.writeFile(${JSON.stringify(entered)},'ready');await new Promise(()=>setInterval(()=>{},1000));}return unlink(file);};\nawait (await import(${JSON.stringify(source)})).runManagedRuntimeBootstrap(false,true);\n`,
    );
    const original = launch(
      JSON.stringify({
        ...envelope,
        files: { ...info, operation: 'upload', data: bytes.toString('base64') },
      }),
      [],
      paused,
    );
    const stopped = original.finished.catch(() => undefined);
    await waitForCleanupMarker(entered, task.timeout);
    const status = JSON.stringify({
      ...envelope,
      files: { ...info, operation: 'upload-status' },
    });
    expect(await launch(status).finished).toMatchObject({
      ok: true,
      result: { files: { state: 'pending' } },
    });
    original.child.kill('SIGKILL');
    await stopped;
    expect(await launch(status).finished).toMatchObject({
      ok: true,
      result: { files: { state: 'completed', ...info } },
    });
    expect(await fs.readFile(path.join(root, info.path))).toEqual(bytes);
    expect(await fs.readdir(root)).toEqual([info.path]);
  });

  it(
    'reports the descriptive cleanup error before the runner timeout',
    { timeout: 3_000 },
    async ({ task }) => {
      // Park a child that never writes the marker so the poll must exhaust
      // its budget. This ceiling is deliberately small: deriving the budget
      // from `task.timeout` leaves a second to report, while ignoring it
      // would let the runner timeout fire first and lose the descriptive
      // error that #16580's lane depends on.
      // マーカーを決して書かない子プロセスを待機させ、ポーリングに予算を使い切らせる。この上限は
      // 意図的に小さい: 予算を `task.timeout` から導けば報告用に 1 秒が残るが、それを無視すると
      // ランナーのタイムアウトが先に発火し、#16580 のレーンが頼りにしている説明的なエラーが失われる。
      // 【補足】テストのタイムアウト（3 秒）内に 'Original upload did not reach cleanup.' が出ることを検証。
      const parked = path.join(temporary, 'parked.mjs');
      await fs.writeFile(
        parked,
        'await new Promise(()=>setInterval(()=>{},1000));\n',
      );
      const child = launch('', [], parked);
      child.finished.catch(() => undefined);
      await expect(
        waitForCleanupMarker(
          path.join(temporary, 'never-written'),
          task.timeout,
        ),
      ).rejects.toThrow('Original upload did not reach cleanup.');
    },
  );

  it(
    'caps the cleanup poll at the budget rather than the lane ceiling',
    { timeout: 5_000 },
    async ({ task }) => {
      // A cap below the ceiling separates a captured budget from re-reading
      // the helper as a predicate: the predicate stays above its floor until
      // the ceiling, so the throw would land near 4s instead of near 1s.
      // 上限（cap）を全体の天井より低くすることで、「予算を一度だけ取得する」実装と「ヘルパーを
      // 述語として読み直す」実装を区別できる。後者では天井までは述語が下限を上回り続けるため、
      // 例外は約 1 秒ではなく約 4 秒後に発生してしまう。
      // 【補足】cap 1 秒を指定し、2.5 秒未満で失敗することを確認している。
      const startedAt = performance.now();
      await expect(
        waitForCleanupMarker(
          path.join(temporary, 'never-written'),
          task.timeout,
          1_000,
        ),
      ).rejects.toThrow('Original upload did not reach cleanup.');
      expect(performance.now() - startedAt).toBeLessThan(2_500);
    },
  );
});
