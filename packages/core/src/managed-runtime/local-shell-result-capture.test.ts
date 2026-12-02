/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ShellExecutionService,
  type ShellRawCaptureSink,
} from '../services/shellExecutionService.js';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import { LocalToolResultSegmentStore } from './local-managed-tool-result-store.js';
import { LocalShellResultCapture } from './local-shell-result-capture.js';
import { parseToolResultManifestBytes } from './managed-tool-result.js';
import type { ToolResultSegmentStore } from './managed-tool-result-store.js';

// 【補足】このファイルの役割: local-shell-result-capture.ts の LocalShellResultCapture（フォアグラウンド Shell
// 実行の生出力を欠落なくセグメントストアへ保存する ShellRawCaptureSink 実装）と、
// services/shellExecutionService.ts の ShellExecutionService.executeLaunch() の rawCapture 連携を検証する。
// 実際に node プロセスを子として起動し、本物のパイプ経由で出力を流す結合寄りのテストが中心。
// 検証項目: 大量出力でのメモリ上限、プロセス終了後のパイプ吸い出し（drain）の扱い、キャンセル時の seal、
// セグメント境界での書き込みの直列化、リース喪失・ストア拒否時の storage_failed 扱い。

// 【補足】テスト用のセッションキーと、キャプチャの期待 ID（readRange で照合される）。
const sessionKey = {
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
  sessionId: 'session-a',
};

const identity = {
  tenantId: sessionKey.tenantId,
  sessionId: sessionKey.sessionId,
  turnId: 'turn-a',
  executionCallId: 'execution-a',
  callId: 'call-a',
  invocationDigest: 'digest-a',
  bindingGeneration: '1',
  captureId: 'capture-a',
  revision: 1,
};

const roots = new Set<string>();
afterEach(async () => {
  for (const root of roots) await fs.rm(root, { recursive: true, force: true });
  roots.clear();
});

// 【補足】一時ディレクトリにランタイムを作り、書き込みリース・セグメントストア（書き込み可能）・
// セッションリソースストア（ページとマニフェストの公開先）を用意する。後始末（close/release）は各テストで行う。
async function createStore() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-shell-o1c-'));
  roots.add(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(runtimeBaseDir, 'chats', 'session-a.jsonl');
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  const lease = await SessionWriterLease.acquire({
    runtimeBaseDir,
    sessionId: sessionKey.sessionId,
    transcriptPath,
  });
  const store = await LocalToolResultSegmentStore.openWritable({
    lease,
    sessionKey,
  });
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir,
    sessionKey,
  });
  return { root, lease, store, resources };
}

describe('foreground Shell local result capture', () => {
  // 【補足】子プロセスが stdout に 1MiB×100 個（O1C_STRESS=1 なら 1024 個＝1GiB）を書き、stderr に
  // 非 UTF-8 を含む 5 バイトを書く。検証すること:
  //   - 全バイトが保存され、マニフェストのバイト数・SHA-256 が期待値と一致する（complete）。
  //   - ShellExecutionService がメモリに保持する rawOutput は上限（64KiB）以内。
  //   - ストアへの同時 publish 数は 2 以下（背圧が効いており、無制限に溜め込まない）。
  //   - ArrayBuffer 増加 80MiB 未満、RSS 増加 256MiB 未満（25ms ごとにサンプリング）。
  //   - readRange で stdout 末尾・stderr のバイナリがそのまま読み戻せる。
  // observedStore は実ストアを包んで同時実行数を計測するラッパー（デコレーター）。
  it('retains 100 MiB or 1 GiB of raw pipe bytes with bounded memory', async () => {
    const { root, lease, store, resources } = await createStore();
    try {
      const count = process.env['O1C_STRESS'] === '1' ? 1024 : 100;
      let inFlight = 0;
      let peakInFlight = 0;
      const observedStore: ToolResultSegmentStore = {
        publish: async (request) => {
          inFlight++;
          peakInFlight = Math.max(peakInFlight, inFlight);
          try {
            if (process.env['O1C_STRESS'] === '1') {
              await new Promise((resolve) => setTimeout(resolve, 2));
            }
            return await store.publish(request);
          } finally {
            inFlight--;
          }
        },
        seal: (request) => store.seal(request),
        prefix: (request) => store.prefix(request),
        readRange: (request) => store.readRange(request),
        close: () => store.close(),
      };
      const capture = new LocalShellResultCapture(
        observedStore,
        resources,
        identity,
      );
      const unit = Buffer.alloc(1024 * 1024, 0x91);
      const expected = createHash('sha256');
      for (let index = 0; index < count; index++) expected.update(unit);
      const initialBuffers = process.memoryUsage().arrayBuffers;
      let peakBuffers = initialBuffers;
      const initialRss = process.memoryUsage().rss;
      let peakRss = initialRss;
      const sample = setInterval(() => {
        const usage = process.memoryUsage();
        peakBuffers = Math.max(peakBuffers, usage.arrayBuffers);
        peakRss = Math.max(peakRss, usage.rss);
      }, 25);
      const source = `
        const { once } = require('node:events');
        (async () => {
          const bytes = Buffer.alloc(1024 * 1024, 0x91);
          for (let index = 0; index < ${count}; index++) {
            if (!process.stdout.write(bytes)) await once(process.stdout, 'drain');
          }
          process.stderr.write(Buffer.from([0, 255, 192, 0, 169]));
        })().catch(() => process.exit(1));
      `;
      const handle = await ShellExecutionService.executeLaunch(
        {
          executable: process.execPath,
          args: ['-e', source],
          cwd: root,
          env: Object.fromEntries(
            Object.entries(process.env).filter(
              (entry): entry is [string, string] => entry[1] !== undefined,
            ),
          ),
        },
        () => {},
        new AbortController().signal,
        false,
        { maxBufferedOutputBytes: 64 * 1024 },
        { rawCapture: capture },
      );
      expect(handle.pid).toBeGreaterThan(0);
      capture.setStarted(handle.pid!);
      let result;
      try {
        result = await handle.result;
      } finally {
        clearInterval(sample);
      }
      capture.setProcessResult(result);
      expect(result.rawOutput.byteLength).toBeLessThanOrEqual(64 * 1024);
      const envelope = await capture.finalize('success', []);
      expect(envelope.capture?.captureStatus).toBe('complete');
      const manifestRef = envelope.capture?.manifest;
      expect(manifestRef).not.toBeNull();
      const manifest = parseToolResultManifestBytes(
        await resources.read(manifestRef!),
      );
      const stdout = manifest.contents.find(
        (item) => item.streamId === 'stdout',
      )!;
      const stderr = manifest.contents.find(
        (item) => item.streamId === 'stderr',
      )!;
      expect(stdout.byteLength).toBe(count * 1024 * 1024);
      expect(stdout.digest).toBe(expected.digest('hex'));
      expect(stderr.byteLength).toBe(5);
      expect(peakInFlight).toBeLessThanOrEqual(2);
      expect(peakBuffers - initialBuffers).toBeLessThan(80 * 1024 * 1024);
      expect(peakRss - initialRss).toBeLessThan(256 * 1024 * 1024);
      expect(
        await store.readRange({
          manifestRef: manifestRef!,
          expectedIdentity: identity,
          streamId: 'stdout',
          offset: stdout.byteLength - 5,
          length: 5,
        }),
      ).toEqual({ status: 'ok', result: Buffer.alloc(5, 0x91) });
      expect(
        await store.readRange({
          manifestRef: manifestRef!,
          expectedIdentity: identity,
          streamId: 'stderr',
          offset: 0,
          length: 5,
        }),
      ).toEqual({
        status: 'ok',
        result: Buffer.from([0, 255, 192, 0, 169]),
      });
    } finally {
      await store.close();
      await lease.release();
    }
  }, 180_000);

  // 【補足】書き込み 1 回に 1.5 秒かかる遅い sink でも、両ストリームが complete=true で終わることを検証する。
  // ShellExecutionService はプロセス終了後、パイプの残りを吸い出すため一定時間（rawCapture では 1000ms）
  // 待つが、sink への書き込み中はその待ち時間のタイマーを止める。遅い永続化のせいで出力が
  // 「途中で打ち切られた」と誤判定されないことの確認。
  it('does not count slow persistence against the post-exit pipe drain', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-shell-drain-'));
    roots.add(root);
    const finished: Array<[string, boolean]> = [];
    const sink: ShellRawCaptureSink = {
      write: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
      },
      finish: async (streamId, complete) => {
        finished.push([streamId, complete]);
      },
      setStarted: () => {},
      setProcessResult: () => {},
    };
    const handle = await ShellExecutionService.executeLaunch(
      {
        executable: process.execPath,
        args: ['-e', 'process.stdout.write("last bytes")'],
        cwd: root,
        env: {},
      },
      () => {},
      new AbortController().signal,
      false,
      { maxBufferedOutputBytes: 64 * 1024 },
      { rawCapture: sink },
    );
    await handle.result;
    expect(finished).toContainEqual(['stdout', true]);
    expect(finished).toContainEqual(['stderr', true]);
  }, 10_000);

  // 【補足】子プロセスが stdout を継承した孫プロセス（2.5 秒生存）を残して終了すると、パイプが閉じないので
  // 吸い出し待ちの上限で打ち切られる。その場合 stdout は complete=false（不完全）として finish される
  // ことを検証する（全出力を保存できたと偽らない）。
  it('marks an inherited pipe tail incomplete after the drain boundary', async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-shell-inherit-'),
    );
    roots.add(root);
    const finished: Array<[string, boolean]> = [];
    const sink: ShellRawCaptureSink = {
      write: async () => {},
      finish: async (streamId, complete) => {
        finished.push([streamId, complete]);
      },
      setStarted: () => {},
      setProcessResult: () => {},
    };
    const source = `
      const { spawn } = require('node:child_process');
      spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2500)'], {
        stdio: ['ignore', 'inherit', 'ignore'],
      }).unref();
      process.stdout.write('prefix');
    `;
    const handle = await ShellExecutionService.executeLaunch(
      {
        executable: process.execPath,
        args: ['-e', source],
        cwd: root,
        env: {},
      },
      () => {},
      new AbortController().signal,
      false,
      { maxBufferedOutputBytes: 64 * 1024 },
      { rawCapture: sink },
    );
    await handle.result;
    expect(finished).toContainEqual(['stdout', false]);
  }, 10_000);

  // 【補足】実行中のプロセスを AbortController でキャンセルした場合でも、それまでに受け取った出力は
  // seal され、キャプチャ状態が complete になることを検証する。最初の書き込みが届いたこと（wrote）を
  // 待ってから abort するので、少なくとも 'prefix' が保存されている状態でキャンセルされる。
  // `let firstWrite!: ...` の `!` は「代入前に使わない」ことをコンパイラに約束する明確な代入アサーション。
  it('can seal accepted bytes when a running process is cancelled', async () => {
    const { root, lease, store, resources } = await createStore();
    try {
      const capture = new LocalShellResultCapture(store, resources, identity);
      const cancellation = new AbortController();
      let firstWrite!: () => void;
      const wrote = new Promise<void>((resolve) => {
        firstWrite = resolve;
      });
      const sink: ShellRawCaptureSink = {
        write: async (streamId, chunk) => {
          await capture.write(streamId, chunk);
          firstWrite();
        },
        finish: (streamId, complete) => capture.finish(streamId, complete),
        setStarted: (pid) => capture.setStarted(pid),
        setProcessResult: (result) => capture.setProcessResult(result),
      };
      const handle = await ShellExecutionService.executeLaunch(
        {
          executable: process.execPath,
          args: [
            '-e',
            'process.stdout.write("prefix"); setInterval(() => {}, 1000)',
          ],
          cwd: root,
          env: {},
        },
        () => {},
        cancellation.signal,
        false,
        { maxBufferedOutputBytes: 64 * 1024 },
        { rawCapture: sink },
      );
      sink.setStarted(handle.pid!);
      await wrote;
      cancellation.abort();
      const result = await handle.result;
      sink.setProcessResult(result);
      expect(result.aborted).toBe(true);
      const envelope = await capture.finalize('cancelled', []);
      expect(envelope.capture?.captureStatus).toBe('complete');
    } finally {
      await store.close();
      await lease.release();
    }
  }, 10_000);

  // 【補足】ちょうど 1MiB（セグメント境界）の書き込みと 9 バイトの書き込みを、待たずに同時に投げても、
  // 内部キューで直列化されてセグメント 0・1 の順に公開され、バイト数とダイジェストが連結結果と一致する
  // ことを検証する。
  it('serializes overlapping writes that reach a segment boundary', async () => {
    const { lease, store, resources } = await createStore();
    try {
      const published: string[] = [];
      const observedStore: ToolResultSegmentStore = {
        publish: async (request) => {
          const { streamId, ordinal } = request as {
            streamId: string;
            ordinal: number;
          };
          published.push(`${streamId}#${ordinal}`);
          return store.publish(request);
        },
        seal: (request) => store.seal(request),
        prefix: (request) => store.prefix(request),
        readRange: (request) => store.readRange(request),
        close: () => store.close(),
      };
      const capture = new LocalShellResultCapture(
        observedStore,
        resources,
        identity,
      );
      capture.setStarted(42);
      // Node resumes a paused pipe when the child exits, so a second chunk
      // can arrive while the boundary publication is still in flight.
      // Node は子プロセスが終了すると一時停止中のパイプを再開するので、境界でのセグメント公開が
      // まだ処理中のうちに 2 つ目のチャンクが届くことがある。
      const first = Buffer.alloc(1024 * 1024, 0x41);
      const second = Buffer.alloc(9, 0x42);
      await Promise.all([
        capture.write('stdout', first),
        capture.write('stdout', second),
      ]);
      await capture.finish('stdout', true);
      await capture.finish('stderr', true);
      capture.setProcessResult({
        rawOutput: Buffer.alloc(0),
        output: '',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 42,
        executionMethod: 'child_process',
      });
      const envelope = await capture.finalize('success', []);
      expect(published).toEqual(['stdout#0', 'stdout#1']);
      expect(envelope.capture?.captureStatus).toBe('complete');
      const stdout = parseToolResultManifestBytes(
        await resources.read(envelope.capture!.manifest!),
      ).contents.find((item) => item.streamId === 'stdout')!;
      expect(stdout.byteLength).toBe(first.byteLength + second.byteLength);
      expect(stdout.digest).toBe(
        createHash('sha256').update(first).update(second).digest('hex'),
      );
    } finally {
      await store.close();
      await lease.release();
    }
  });

  // 【補足】実パイプで 1MiB + 64KiB（セグメント境界を少し越える）を出力した場合に、端数部分も含めて
  // 全バイトが保存され complete になることを検証する（境界直後の最終セグメントの取りこぼし防止）。
  it('seals a real pipe that ends just past a segment boundary', async () => {
    const { root, lease, store, resources } = await createStore();
    try {
      const capture = new LocalShellResultCapture(store, resources, identity);
      const size = 1024 * 1024 + 64 * 1024;
      const handle = await ShellExecutionService.executeLaunch(
        {
          executable: process.execPath,
          args: ['-e', `process.stdout.write(Buffer.alloc(${size}, 0x61))`],
          cwd: root,
          env: {},
        },
        () => {},
        new AbortController().signal,
        false,
        { maxBufferedOutputBytes: 64 * 1024 },
        { rawCapture: capture },
      );
      capture.setStarted(handle.pid!);
      capture.setProcessResult(await handle.result);
      const envelope = await capture.finalize('success', []);
      expect(envelope.capture?.captureStatus).toBe('complete');
      const stdout = parseToolResultManifestBytes(
        await resources.read(envelope.capture!.manifest!),
      ).contents.find((item) => item.streamId === 'stdout')!;
      expect(stdout.byteLength).toBe(size);
    } finally {
      await store.close();
      await lease.release();
    }
  }, 30_000);

  // 【補足】1 セグメント目を公開した後でセッション書き込みリースを失うと、以後の公開は行われず、
  // キャプチャは unavailable / storage_failed になることを検証する。読み取り専用で確認すると、
  // リース喪失前の 1MiB だけが保存されている（リースの無い書き手がデータを書き足さない）。
  it('stops publishing after the Session writer lease is lost', async () => {
    const { root, lease, store, resources } = await createStore();
    try {
      const capture = new LocalShellResultCapture(store, resources, identity);
      capture.setStarted(42);
      await capture.write('stdout', Buffer.alloc(1024 * 1024, 0x41));
      await lease.release();
      await capture.write('stdout', Buffer.alloc(1024 * 1024, 0x42));
      await capture.finish('stdout', true);
      await capture.finish('stderr', true);
      capture.setProcessResult({
        rawOutput: Buffer.alloc(0),
        output: '',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 42,
        executionMethod: 'child_process',
      });
      const envelope = await capture.finalize('success', []);
      expect(envelope.capture?.captureStatus).toBe('unavailable');
      expect(envelope.capture?.captureReason).toBe('storage_failed');
      const reader = await LocalToolResultSegmentStore.openReadOnly({
        runtimeBaseDir: path.join(root, 'runtime'),
        sessionKey,
      });
      try {
        expect(
          await reader.prefix({ captureId: 'capture-a', streamId: 'stdout' }),
        ).toMatchObject({
          status: 'ok',
          result: { byteLength: 1024 * 1024 },
        });
      } finally {
        await reader.close();
      }
    } finally {
      await store.close();
      await lease.release();
    }
  });

  // 【補足】セグメントストアが publish を拒否（digest_mismatch / invalid）しても、コマンド自体の実行結果
  // （executionStatus: 'success'）は変えず、キャプチャだけを unavailable / storage_failed とすることを検証する。
  // 保存の失敗を「コマンドの失敗」と混同しないための仕様。
  it.each([
    'managed_tool_result_digest_mismatch',
    'managed_tool_result_invalid',
  ] as const)(
    'keeps a successful physical outcome when segment storage refuses %s',
    async (code) => {
      const { store, lease, resources } = await createStore();
      try {
        const capture = new LocalShellResultCapture(
          {
            publish: async () => ({
              status: 'refused',
              code,
            }),
            seal: (request) => store.seal(request),
            prefix: (request) => store.prefix(request),
            readRange: (request) => store.readRange(request),
            close: () => store.close(),
          },
          resources,
          identity,
        );
        capture.setStarted(42);
        await capture.write('stdout', Buffer.alloc(1024 * 1024, 0x41));
        await capture.finish('stdout', true);
        await capture.finish('stderr', true);
        capture.setProcessResult({
          rawOutput: Buffer.alloc(0),
          output: '',
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 42,
          executionMethod: 'child_process',
        });
        const envelope = await capture.finalize('success', []);
        expect(envelope.executionStatus).toBe('success');
        expect(envelope.capture).toMatchObject({
          captureStatus: 'unavailable',
          captureReason: 'storage_failed',
        });
      } finally {
        await store.close();
        await lease.release();
      }
    },
  );
});
