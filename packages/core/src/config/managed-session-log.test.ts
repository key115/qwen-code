/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from './approval-mode.js';
import { Config, deriveConfig, type ConfigParameters } from './config.js';
import { Storage } from './storage.js';
import { MCPServerConfig } from './mcp-server-config.js';
import { DiscoveredTool, ToolRegistry } from '../tools/tool-registry.js';
import { McpClientManager } from '../tools/mcp-client-manager.js';
import type { AnyDeclarativeTool } from '../tools/tools.js';
import {
  MANAGED_RUNTIME_TOOL_NAMES,
  type ExecutionEnvironment,
} from '../services/execution-environment.js';
import {
  ManagedSessionRecordRefusedError,
  type ChatRecord,
} from '../services/chatRecordingService.js';
import { SessionExecutionEngineError } from '../services/session-execution-engine.js';
import { ManagedRuntimeOutcomeUnknownError } from '../services/execution-environment.js';
import { SessionService } from '../services/sessionService.js';
import { SessionTranscriptReader } from '../services/session-transcript-reader.js';
import {
  getSessionWriterLockPath,
  SessionWriterLease,
  SessionWriterUnavailableError,
} from '../services/session-writer-lease.js';
import {
  MANAGED_SESSION_COMMIT_SUBTYPE,
  MANAGED_SESSION_EVENT_SUBTYPE,
  MANAGED_SESSION_HEADER_SUBTYPE,
} from '../managed-runtime/managed-session-records.js';
import { LocalJsonlManagedSessionJournalStore } from '../managed-runtime/local-jsonl-managed-session-journal-store.js';
import type { ManagedSession } from '../managed-runtime/managed-session-assembly.js';
import {
  LocalManagedSessionAuthority,
  ManagedSessionConflictError,
} from '../managed-runtime/managed-session-authority.js';
import { LocalManagedSessionResourceStore } from '../managed-runtime/managed-session-resources.js';
import { ManagedSessionRecordSink } from '../managed-runtime/managed-session-record-sink.js';
import { readManagedSessionRecords } from '../managed-runtime/managed-session-message-projection.js';
import {
  isManagedSessionTranscriptSync,
  LITE_READ_BUF_SIZE,
  localManagedSessionKey,
  managedSessionResourceRoot,
} from '../utils/sessionStorageUtils.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';
import { isSlowTestHost } from '../test-utils/slow-test-host.js';

const SESSION_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

// Mirrors METADATA_REANCHOR_BYTES in chatRecordingService.ts.
//
// 日本語
// chatRecordingService.ts の METADATA_REANCHOR_BYTES と揃える。
const REANCHOR_GROWTH_BYTES = 32 * 1024 + 2 * 1024;

// The title tests below push tens of KiB through the writer — via a renewal
// loop or a burst of records — so their duration is set by per-append cost
// under host contention, not by the assertions. The renewal loops overran the
// 60 s ecs-qwen lane ceiling in #14581, and the record burst overran it on
// shard 7/8 of run 42569326136. Slow hosts get double the ceiling; fast hosts
// keep the lane default.
//
// 日本語
// 下のタイトルのテストは、更新ループや多数のレコードの書き込みで
// 数十 KiB を書き込み側に渡す。所要時間を決めるのは検証処理ではなく、
// ホスト上での負荷の競合による追記ごとのコスト。#14581 の更新ループは
// ecs-qwen の60秒制限を超え、まとまったレコードの書き込みも
// 実行 42569326136 の分割7/8で超過した。遅いホストでは上限を二倍にし、
// 速いホストではジョブの既定値を使う。
const heavyTitleTimeoutMs = isSlowTestHost() ? 120_000 : undefined;

let root: string;
let projectDir: string;
let runtimeDir: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'qwen-managed-log-'));
  projectDir = path.join(root, 'project');
  runtimeDir = path.join(root, 'runtime');
  await mkdir(projectDir, { recursive: true });
  // An exported QWEN_RUNTIME_DIR outranks the static override.
  //
  // 日本語
  // エクスポートした QWEN_RUNTIME_DIR は固定の上書き値より優先する。
  vi.stubEnv('QWEN_RUNTIME_DIR', runtimeDir);
  Storage.setRuntimeBaseDir(runtimeDir);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Storage.setRuntimeBaseDir(null);
  await rm(root, { recursive: true, force: true });
});

/** What a crash leaves: the writer's lock, naming a process that is gone. （クラッシュで残るものを再現する。終了済みプロセスを指す、書き込み側のロック。） */
async function crashWriterLock(): Promise<Record<string, unknown>> {
  const crashed = await lockRecord();
  await writeFile(
    getSessionWriterLockPath(runtimeDir, SESSION_ID),
    JSON.stringify({ ...crashed, pid: 999_999 }),
  );
  return crashed;
}

function sessionService(): SessionService {
  return new SessionService(projectDir, { runtimeBaseDir: runtimeDir });
}

/** A Config the way a Managed host would build one for this session. （管理ホストがこのセッション用に構築する形式の Config。） */
function managedConfig(params: Partial<ConfigParameters> = {}): Config {
  return new Config({
    sessionId: SESSION_ID,
    cwd: projectDir,
    targetDir: projectDir,
    debugMode: false,
    model: 'test-model',
    chatRecording: true,
    usageStatisticsEnabled: false,
    overrideExtensions: [],
    experimentalZedIntegration: true,
    sessionWriterLeaseEnabled: true,
    sessionExecutionEngine: 'managed',
    ...params,
  });
}

/** A Config that restores this session through its projection, as the daemon does. （デーモンと同様に、投影を使ってこのセッションを復元する Config。） */
function restoringConfig(): Config {
  return managedConfig({
    sessionRestoreProjectionSource: () =>
      sessionService().readRestoreProjection(SESSION_ID, {
        replay: { kind: 'none' },
      }),
  });
}

// Stops initialization where hooks, MCP and tools would start.
//
// 日本語
// フック、MCP、ツールが開始する直前で初期化を止める。
async function start(config: Config): Promise<Config> {
  vi.spyOn(
    config as unknown as { initializeInternal(): Promise<void> },
    'initializeInternal',
  ).mockResolvedValue(undefined);
  await config.initialize();
  return config;
}

async function transcriptRecords(): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(
    sessionService().getSessionTranscriptPath(SESSION_ID),
    'utf8',
  );
  return raw
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function writeOwnerOnlyTranscript(): Promise<void> {
  const transcriptPath = sessionService().getSessionTranscriptPath(SESSION_ID);
  await mkdir(path.dirname(transcriptPath), { recursive: true });
  // What a create leaves when it stops between its two appends.
  //
  // 日本語
  // 二回の追記の間で作成処理が止まった場合に残る内容。
  await writeFile(
    transcriptPath,
    `${JSON.stringify({
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: new Date().toISOString(),
      type: 'system',
      subtype: 'session_execution_engine',
      cwd: projectDir,
      version: 'test',
      systemPayload: { version: 1, engine: 'managed' },
    })}\n`,
  );
}

async function lockRecord(): Promise<Record<string, unknown>> {
  return JSON.parse(
    await readFile(getSessionWriterLockPath(runtimeDir, SESSION_ID), 'utf8'),
  ) as Record<string, unknown>;
}

function recordUser(config: Config, text: string): void {
  config.getChatRecordingService()!.recordUserMessage([{ text }]);
}

async function activeChatTexts(config: Config): Promise<string[]> {
  const chain = await config
    .getChatRecordingService()!
    .readActiveTranscriptChain();
  return chain
    .filter((record) => record.type === 'user')
    .map((record) => {
      const parts = (record.message?.parts ?? []) as Array<{ text?: string }>;
      return parts.map((part) => part.text ?? '').join('');
    });
}

describe('Managed Session log recording', () => {
  it('records a new session as a Managed Session log', async () => {
    const building = managedConfig({
      model: 'definition-model',
      approvalMode: ApprovalMode.YOLO,
    });
    // The definition records the mode the session has when it starts, not
    // the one it was built with.
    //
    // 日本語
    // 定義に記録するのは、構築時のモードではなく、
    // セッション開始時のモード。
    building.setApprovalMode(ApprovalMode.PLAN);
    const config = await start(building);
    recordUser(config, 'first prompt');
    await config.getChatRecordingService()!.flush();

    const records = await transcriptRecords();
    // The authority writes the owner record before the header, so Legacy
    // entries refuse the session even if the header never lands.
    //
    // 日本語
    // 管理側はヘッダーより前に所有者レコードを書く。
    // そのためヘッダーがなくても、従来の経路はこのセッションを拒否する。
    expect(records[0]).toMatchObject({
      type: 'system',
      subtype: 'session_execution_engine',
      systemPayload: { version: 1, engine: 'managed' },
    });
    expect(records[1]?.['subtype']).toBe(MANAGED_SESSION_HEADER_SUBTYPE);
    // Every other line belongs to a committed Managed transaction; the user
    // record never lands raw.
    //
    // 日本語
    // ほかの行はすべて確定済みの管理トランザクションに属し、
    // ユーザーのレコードが加工されずに書かれることはない。
    for (const record of records.slice(2)) {
      expect([
        MANAGED_SESSION_EVENT_SUBTYPE,
        MANAGED_SESSION_COMMIT_SUBTYPE,
      ]).toContain(record['subtype']);
    }
    const scan = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: sessionService().getSessionTranscriptPath(SESSION_ID),
      runtimeBaseDir: runtimeDir,
      sessionKey: localManagedSessionKey(projectDir, SESSION_ID),
    });
    expect(scan.uncommitted).toBe(0);
    // The session is the activation's worker, with a five-minute horizon.
    //
    // 日本語
    // セッションはアクティブ化のワーカーになり、有効期間は5分。
    expect(scan.activation?.workerId).toBe(SESSION_ID);
    expect(
      scan.events.find((event) => event.kind === 'activation.changed')?.payload[
        'leaseDurationMs'
      ],
    ).toBe(5 * 60 * 1000);
    // The definition carries configuration identity only.
    //
    // 日本語
    // 定義に含めるのは設定の識別情報だけ。
    const definition = JSON.parse(
      (
        await LocalManagedSessionResourceStore.create({
          runtimeBaseDir: runtimeDir,
          sessionKey: localManagedSessionKey(projectDir, SESSION_ID),
        }).read(scan.header!.definitionRef)
      ).toString('utf8'),
    ) as Record<string, unknown>;
    expect(definition).toEqual({
      version: 1,
      engine: 'managed',
      model: 'definition-model',
      approvalMode: 'plan',
    });
    expect(records.some((record) => record['type'] === 'user')).toBe(false);
    expect(
      records.filter(
        (record) => record['subtype'] === 'session_execution_engine',
      ),
    ).toHaveLength(1);

    const transcriptPath =
      sessionService().getSessionTranscriptPath(SESSION_ID);
    expect(isManagedSessionTranscriptSync(transcriptPath)).toBe(true);
    expect(() =>
      sessionService().assertLegacySessionExecution(SESSION_ID),
    ).toThrow(SessionExecutionEngineError);
    expect(await activeChatTexts(config)).toEqual(['first prompt']);

    // The writer pins the Managed schema while the session is open.
    //
    // 日本語
    // セッションを開いている間、書き込み側は管理形式のスキーマを固定する。
    expect(await lockRecord()).toMatchObject({
      state: 'active',
      schema_version: 3,
    });
    await config.closeSessionWriter();
  });

  it('seals the writer on close and restores the same history', async () => {
    const first = await start(managedConfig());
    recordUser(first, 'first prompt');
    await first.closeSessionWriter();

    // Releasing would delete the lock and leave the log open to any writer.
    //
    // 日本語
    // 解放するとロックが削除され、誰でもログに書き込めるようになる。
    const sealed = await lockRecord();
    expect(sealed).toMatchObject({ state: 'sealed', schema_version: 3 });
    // The log records that the session stopped advancing before the seal.
    //
    // 日本語
    // ログには、封印前にセッションの進行が止まったことが記録される。
    const scan = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: sessionService().getSessionTranscriptPath(SESSION_ID),
      runtimeBaseDir: runtimeDir,
      sessionKey: localManagedSessionKey(projectDir, SESSION_ID),
    });
    expect(scan.activation?.phase).toBe('released');
    expect(scan.uncommitted).toBe(0);
    const bytesAtClose = (
      await stat(sessionService().getSessionTranscriptPath(SESSION_ID))
    ).size;

    const second = await start(restoringConfig());
    expect(await activeChatTexts(second)).toEqual(['first prompt']);
    recordUser(second, 'second prompt');
    await second.getChatRecordingService()!.flush();
    expect(await activeChatTexts(second)).toEqual([
      'first prompt',
      'second prompt',
    ]);
    await second.closeSessionWriter();
    expect(
      (await stat(sessionService().getSessionTranscriptPath(SESSION_ID))).size,
    ).toBeGreaterThan(bytesAtClose);

    const third = await start(restoringConfig());
    expect(await activeChatTexts(third)).toEqual([
      'first prompt',
      'second prompt',
    ]);
    await third.closeSessionWriter();
    expect(await lockRecord()).toMatchObject({ state: 'sealed' });
  });

  it('completes a create that stopped after its owner record', async () => {
    await writeOwnerOnlyTranscript();
    expect(() =>
      sessionService().assertLegacySessionExecution(SESSION_ID),
    ).toThrow(SessionExecutionEngineError);

    const config = await start(restoringConfig());
    recordUser(config, 'after the interrupted create');
    await config.getChatRecordingService()!.flush();
    const subtypes = (await transcriptRecords()).map(
      (record) => record['subtype'],
    );
    expect(subtypes.slice(0, 2)).toEqual([
      'session_execution_engine',
      MANAGED_SESSION_HEADER_SUBTYPE,
    ]);
    expect(await activeChatTexts(config)).toEqual([
      'after the interrupted create',
    ]);
    await config.closeSessionWriter();
  });

  it('repairs a transaction a crash left without its commit marker', async () => {
    const first = await start(managedConfig());
    recordUser(first, 'committed prompt');
    await first.getChatRecordingService()!.flush();
    const transcriptPath =
      sessionService().getSessionTranscriptPath(SESSION_ID);
    const committedBytes = await readFile(transcriptPath);

    // The process dies after writing a transaction's events and before its
    // commit marker; its lock is reclaimed afterwards.
    //
    // 日本語
    // トランザクションのイベントを書いた後、コミットマーカーを書く前にプロセスが終了する。
    // その後ロックを回収する。
    const appendJsonLine = SessionWriterLease.prototype.appendJsonLine;
    const append = vi
      .spyOn(SessionWriterLease.prototype, 'appendJsonLine')
      .mockImplementation(async function (
        this: SessionWriterLease,
        value: unknown,
      ) {
        if (
          (value as { subtype?: unknown }).subtype ===
          MANAGED_SESSION_COMMIT_SUBTYPE
        ) {
          throw new Error('process died');
        }
        return appendJsonLine.call(this, value);
      });
    recordUser(first, 'lost prompt');
    await first
      .getChatRecordingService()!
      .flush()
      .catch(() => undefined);
    append.mockRestore();
    await crashWriterLock();
    expect((await readFile(transcriptPath)).length).toBeGreaterThan(
      committedBytes.length,
    );

    const second = await start(restoringConfig());
    expect(await activeChatTexts(second)).toEqual(['committed prompt']);
    // The committed prefix stays; the tail moved to the diagnostic file.
    //
    // 日本語
    // 確定済みの先頭部分は残り、末尾の未確定部分は診断用ファイルに移った。
    expect(
      (await readFile(transcriptPath)).subarray(0, committedBytes.length),
    ).toEqual(committedBytes);
    await expect(
      readFile(`${transcriptPath}.uncommitted-tail`, 'utf8'),
    ).resolves.toContain(MANAGED_SESSION_EVENT_SUBTYPE);
    recordUser(second, 'after the repair');
    await second.getChatRecordingService()!.flush();
    expect(await activeChatTexts(second)).toEqual([
      'committed prompt',
      'after the repair',
    ]);
    await second.closeSessionWriter();
    expect(await lockRecord()).toMatchObject({ state: 'sealed' });
  });

  it(
    'keeps its title where the session list and a restore read it',
    async () => {
      // This case reads the log by byte offset, so its own records must be the
      // only writers. The activation renewal ticks at a third of the lease
      // (100 s), which this case's raised ceiling admits: one tick both moves
      // the rename off the offset sampled for it and charges its growth after
      // the title reset, landing the next anchor a record early. Renewal-driven
      // anchoring has its own cases below.
      //
      // 日本語
      // このケースはバイトオフセットでログを読むため、
      // テスト自身のレコード以外が書き込まれてはいけない。アクティブ化の更新は
      // リース期間の3分の1（100秒）ごとで、延長したこのテストの制限内に発生し得る。
      // 更新が一度入ると、タイトル変更のために計測したオフセットがずれ、その増分が
      // タイトルのリセット後にも計上されるため、次のアンカーが1レコード早く入る。
      // 更新を契機とするアンカーの検証は、下に別途ある。
      vi.spyOn(
        LocalManagedSessionAuthority.prototype,
        'renewActivation',
      ).mockResolvedValue(undefined);
      const config = await start(managedConfig());
      const recorder = config.getChatRecordingService()!;
      const titleRecords = async () =>
        (
          await readFile(
            sessionService().getSessionTranscriptPath(SESSION_ID),
            'utf8',
          )
        ).split('"domain":"session_metadata"').length - 1;
      await expect(
        recorder.recordCustomTitle('Early title', 'auto'),
      ).resolves.toBe(true);
      // The session list scans 64 KiB at each end of the log. The rename lands
      // past the head window, and the records after it would push it past the tail
      // window too if the recorder did not re-anchor it. The burst is counted in
      // records, not bytes: a message body goes to the resource store and the
      // log carries only its ref, so every record adds the same ~2 KiB here no
      // matter how much text it holds.
      //
      // 日本語
      // セッション一覧はログの先頭と末尾をそれぞれ64 KiB 読む。
      // タイトル変更は先頭の範囲を外れ、その後のレコードで末尾側の範囲からも外れる。
      // レコーダーがアンカーを付け直さない場合にそうなる。大量の書き込みは
      // バイト数ではなくレコード数で数える。メッセージ本文はリソースストアに入り、
      // ログには参照だけが含まれるため、テキストの長さによらず一件あたり
      // 約2 KiB 増える。
      for (let index = 0; index < 45; index++) {
        recordUser(config, `before the rename ${index}`);
      }
      await recorder.flush();
      const transcriptPath =
        sessionService().getSessionTranscriptPath(SESSION_ID);
      const renamedAt = (await stat(transcriptPath)).size;
      await expect(
        recorder.recordCustomTitle('Renamed title', 'manual'),
      ).resolves.toBe(true);
      for (let index = 0; index < 45; index++) {
        recordUser(config, `after the rename ${index}`);
      }
      await recorder.flush();
      // Both windows must actually miss the rename, or the read below would
      // pass without any re-anchor having happened.
      //
      // 日本語
      // 両方の範囲で実際にタイトル変更を見落とす必要がある。
      // そうしないと、アンカーが付け直されていなくても下の読み取りが成功する。
      expect(renamedAt).toBeGreaterThan(LITE_READ_BUF_SIZE);
      expect(renamedAt).toBeLessThan(
        (await stat(transcriptPath)).size - LITE_READ_BUF_SIZE,
      );
      expect(sessionService().getSessionTitleInfo(SESSION_ID)).toMatchObject({
        title: 'Renamed title',
        source: 'manual',
      });
      // Re-anchors come no more often than every 32 KiB of growth.
      //
      // 日本語
      // アンカーの付け直しは、ログが32 KiB 増えるごとに最大一度。
      const offsets: number[] = [];
      let offset = 0;
      for (const line of (await readFile(transcriptPath, 'utf8')).split('\n')) {
        if (line.includes('"domain":"session_metadata"')) offsets.push(offset);
        offset += Buffer.byteLength(line, 'utf8') + 1;
      }
      expect(offsets.length).toBeGreaterThan(4);
      for (let index = 1; index < offsets.length; index++) {
        if (offsets[index] === renamedAt) continue;
        expect(offsets[index]! - offsets[index - 1]!).toBeGreaterThanOrEqual(
          32 * 1024,
        );
      }
      await config.closeSessionWriter();

      const restored = await start(restoringConfig());
      expect(restored.getChatRecordingService()!.getCurrentCustomTitle()).toBe(
        'Renamed title',
      );
      // A restored rename commits one record, not the rename and a re-anchor.
      //
      // 日本語
      // 復元後のタイトル変更では、タイトル変更とアンカーの二件ではなく一件だけ確定する。
      const before = await titleRecords();
      await expect(
        restored
          .getChatRecordingService()!
          .recordCustomTitle('Final title', 'manual'),
      ).resolves.toBe(true);
      await restored.getChatRecordingService()!.flush();
      expect(await titleRecords()).toBe(before + 1);
      expect(sessionService().getSessionTitleInfo(SESSION_ID)).toMatchObject({
        title: 'Final title',
      });
      await restored.closeSessionWriter();
    },
    heavyTitleTimeoutMs,
  );

  it(
    're-anchors its title on finalize after renewals alone moved the log on',
    async () => {
      const config = await start(managedConfig());
      const recorder = config.getChatRecordingService()!;
      for (let index = 0; index < 40; index++) {
        recordUser(config, `prompt ${index}`);
      }
      await recorder.flush();
      await expect(
        recorder.recordCustomTitle('Idle title', 'manual'),
      ).resolves.toBe(true);
      const transcriptPath =
        sessionService().getSessionTranscriptPath(SESSION_ID);
      const titledAt = (await stat(transcriptPath)).size;
      // While the session is idle, the renewal timer is the only writer.
      //
      // 日本語
      // セッションがアイドル中に書き込むのは、更新タイマーだけ。
      const { authority } = (
        config as unknown as { managedSession: ManagedSession }
      ).managedSession;
      while ((await stat(transcriptPath)).size - titledAt < 70 * 1024) {
        await authority.renewActivation({ leaseDurationMs: 5 * 60 * 1000 });
      }
      expect(sessionService().getSessionTitleInfo(SESSION_ID)?.title).not.toBe(
        'Idle title',
      );

      recorder.finalize();
      await recorder.flush();
      expect(sessionService().getSessionTitleInfo(SESSION_ID)).toMatchObject({
        title: 'Idle title',
      });
      // The title it wrote is not on the chain the next record continues.
      //
      // 日本語
      // 更新タイマーが書いたタイトルは、次のレコードが継ぐチェーンには含まれない。
      recordUser(config, 'after finalize');
      const texts = await activeChatTexts(config);
      expect(texts[0]).toBe('prompt 0');
      expect(texts.at(-1)).toBe('after finalize');
      await config.closeSessionWriter();
    },
    heavyTitleTimeoutMs,
  );

  it.each([
    'a handoff close',
    'a close after a failed write',
    'a crash',
  ] as const)(
    'keeps a rename that renewals moved out of the list windows through %s',
    async (ending) => {
      const building = managedConfig();
      // The takeover policy the ACP host sets; without it a handoff close is
      // an ordinary one.
      //
      // 日本語
      // ACP ホストが設定する引き継ぎポリシー。これがなければ、
      // 引き継ぎ時の終了も通常の終了として扱う。
      if (ending === 'a handoff close') {
        building.setSessionWriterTakeoverPolicy('certified');
      }
      const config = await start(building);
      const recorder = config.getChatRecordingService()!;
      await recorder.recordCustomTitle('Early title', 'auto');
      for (let index = 0; index < 40; index++) {
        recordUser(config, `prompt ${index}`);
      }
      await recorder.flush();
      await expect(
        recorder.recordCustomTitle('Renamed title', 'manual'),
      ).resolves.toBe(true);
      const transcriptPath =
        sessionService().getSessionTranscriptPath(SESSION_ID);
      const renamedAt = (await stat(transcriptPath)).size;
      const { authority } = (
        config as unknown as { managedSession: ManagedSession }
      ).managedSession;
      while ((await stat(transcriptPath)).size - renamedAt < 70 * 1024) {
        await authority.renewActivation({ leaseDurationMs: 5 * 60 * 1000 });
      }
      // The session list now finds only the early title, in the head window.
      //
      // 日本語
      // セッション一覧の先頭側の読み取り範囲では、現在は初期のタイトルだけが見つかる。
      expect(sessionService().getSessionTitleInfo(SESSION_ID)).toMatchObject({
        title: 'Early title',
      });

      if (ending === 'a handoff close') {
        // The daemon's Managed shutdown closes the writer without finalize().
        //
        // 日本語
        // デーモンの管理セッション終了は finalize() を呼ばず、書き込み側を閉じる。
        await config.closeSessionWriter({ handoff: true });
        expect(sessionService().getSessionTitleInfo(SESSION_ID)).toMatchObject({
          title: 'Renamed title',
        });
      } else if (ending === 'a close after a failed write') {
        const write = ManagedSessionRecordSink.prototype.write;
        const failing = vi
          .spyOn(ManagedSessionRecordSink.prototype, 'write')
          .mockImplementation(async function (
            this: ManagedSessionRecordSink,
            record: ChatRecord,
          ) {
            if (record.type === 'user') throw new Error('disk full');
            return write.call(this, record);
          });
        recordUser(config, 'not recorded');
        await expect(recorder.flush()).rejects.toThrow('disk full');
        failing.mockRestore();
        await config.closeSessionWriter().catch(() => undefined);
        expect(sessionService().getSessionTitleInfo(SESSION_ID)).toMatchObject({
          title: 'Renamed title',
        });
      } else {
        // The process dies; its lock is reclaimed afterwards.
        //
        // 日本語
        // プロセスが終了し、その後ロックを回収する。
        await crashWriterLock();
      }

      const restored = await start(restoringConfig());
      expect(restored.getChatRecordingService()!.getCurrentCustomTitle()).toBe(
        'Renamed title',
      );
      recordUser(restored, 'after the restore');
      await restored.getChatRecordingService()!.flush();
      await restored.closeSessionWriter();
      expect(sessionService().getSessionTitleInfo(SESSION_ID)).toMatchObject({
        title: 'Renamed title',
      });
    },
    heavyTitleTimeoutMs,
  );

  it('adds no title on finalize right behind an anchor', async () => {
    const config = await start(managedConfig());
    const recorder = config.getChatRecordingService()!;
    await recorder.recordCustomTitle('Managed title', 'manual');
    const transcriptPath =
      sessionService().getSessionTranscriptPath(SESSION_ID);
    const titleRecords = async () =>
      (await readFile(transcriptPath, 'utf8')).split(
        '"domain":"session_metadata"',
      ).length - 1;
    // Records until an anchor lands behind the last of them.
    //
    // 日本語
    // 最後のレコードより後にアンカーが入るまでレコードを書き込む。
    let anchored = false;
    for (let index = 0; index < 40 && !anchored; index++) {
      const before = await titleRecords();
      recordUser(config, `prompt ${index}`);
      await recorder.flush();
      anchored = (await titleRecords()) > before;
    }
    expect(anchored).toBe(true);
    const count = await titleRecords();

    recorder.finalize();
    await recorder.flush();
    expect(await titleRecords()).toBe(count);
    await config.closeSessionWriter();
  });

  it('restores its session source', async () => {
    const first = await start(managedConfig());
    await expect(
      first.getChatRecordingService()!.recordSessionSource('creator', 'one'),
    ).resolves.toBe(true);
    recordUser(first, 'first prompt');
    await first.closeSessionWriter();

    const projection = await sessionService().readRestoreProjection(
      SESSION_ID,
      { replay: { kind: 'none' } },
    );
    expect(projection?.runtime.recording).toMatchObject({
      sourceType: 'creator',
      sourceId: 'one',
    });
    const restored = await start(restoringConfig());
    const recorder = restored.getChatRecordingService()!;
    // As on a Legacy restore: the source is already recorded, and another is
    // refused.
    //
    // 日本語
    // 従来のセッションの復元と同じく、入力元はすでに記録済みなので、
    // 別の入力元は拒否する。
    await expect(recorder.recordSessionSource('creator', 'one')).resolves.toBe(
      true,
    );
    await expect(recorder.recordSessionSource('intruder', 'two')).resolves.toBe(
      false,
    );
    await recorder.flush();
    const journal = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: sessionService().getSessionTranscriptPath(SESSION_ID),
      runtimeBaseDir: runtimeDir,
      sessionKey: localManagedSessionKey(projectDir, SESSION_ID),
    });
    expect(
      journal.events.filter(
        (event) =>
          event.kind === 'domain.committed' &&
          event.payload['domain'] === 'session_source',
      ),
    ).toHaveLength(1);
    await restored.closeSessionWriter();
  });

  // An unreadable file is made with chmod, which neither Windows nor root
  // with its DAC capabilities honours.
  //
  // 日本語
  // chmod で読めないファイルを作る。Windows と、DAC を上書きする権限を持つ root では、
  // この読み取り制限が効かない。
  it.skipIf(!arePermissionBitsEnforced())(
    'keeps a reclaimed lock when it cannot read the log',
    async () => {
      const first = await start(managedConfig());
      recordUser(first, 'first prompt');
      await first.getChatRecordingService()!.flush();
      const transcriptPath =
        sessionService().getSessionTranscriptPath(SESSION_ID);
      const crashed = await crashWriterLock();
      try {
        // The lock is reclaimed first; then the log becomes unreadable and the
        // restore fails.
        //
        // 日本語
        // まずロックを回収し、その後ログが読めなくなるため、
        // 復元が失敗する。
        const config = managedConfig({
          sessionRestoreProjectionSource: async () => {
            await chmod(transcriptPath, 0o000);
            throw new Error('projection unavailable');
          },
        });
        vi.spyOn(
          config as unknown as { initializeInternal(): Promise<void> },
          'initializeInternal',
        ).mockResolvedValue(undefined);
        await expect(config.initialize()).rejects.toThrow(
          'projection unavailable',
        );
        await config.closeSessionWriter().catch(() => undefined);
        // Nothing tells whether the log holds Managed records, so the Managed
        // lock it took over stays in place rather than being dropped.
        //
        // 日本語
        // ログに管理形式のレコードがあるか分からないので、
        // 引き継いだ管理用ロックは解除せずそのまま保持する。
        const kept = await lockRecord();
        expect(kept).toMatchObject({ state: 'active', schema_version: 3 });
        expect(kept['owner_id']).not.toBe(crashed['owner_id']);
      } finally {
        await chmod(transcriptPath, 0o644);
      }
    },
  );

  it('writes a due anchor right behind the record that made it due', async () => {
    const config = await start(managedConfig());
    const recorder = config.getChatRecordingService()!;
    await recorder.recordSessionSource('test-source');
    // Queued at once, so the source falls due while most of them still wait.
    //
    // 日本語
    // まとめてキューに入れると、大半のレコードがまだ待機中の間に、再記録すべき項目の期限が来る。
    for (let index = 0; index < 30; index++) {
      recordUser(config, `burst ${index}`);
    }
    await recorder.flush();

    const records = await readManagedSessionRecords({
      transcriptPath: sessionService().getSessionTranscriptPath(SESSION_ID),
      runtimeBaseDir: runtimeDir,
      sessionKey: localManagedSessionKey(projectDir, SESSION_ID),
    });
    const sources = records.flatMap((record, index) =>
      record.subtype === 'session_source' ? [index] : [],
    );
    expect(sources).toHaveLength(2);
    const anchorAt = sources[1]!;
    // Among the queued records, with the record before it in the log as its
    // parent rather than the last record queued.
    //
    // 日本語
    // キューに入れたレコードの間に書く。親は最後にキューに入れたレコードではなく、
    // ログ上で直前のレコードにする。
    expect(anchorAt).toBeLessThan(records.length - 1);
    expect(records[anchorAt]!.parentUuid).toBe(records[anchorAt - 1]!.uuid);
    await config.closeSessionWriter();
  });

  it(
    'does not anchor the title that a rename in flight replaces',
    async () => {
      const config = await start(managedConfig());
      const recorder = config.getChatRecordingService()!;
      await recorder.recordCustomTitle('Old title', 'manual');
      const transcriptPath =
        sessionService().getSessionTranscriptPath(SESSION_ID);
      const { authority } = (
        config as unknown as { managedSession: ManagedSession }
      ).managedSession;
      // The log moves past the re-anchor threshold while the rename is written,
      // so the anchor falls due as the rename lands.
      //
      // 日本語
      // タイトル変更の書き込み中にログがアンカーのしきい値を超えるため、
      // タイトル変更の確定時にアンカーも必要になる。
      const write = ManagedSessionRecordSink.prototype.write;
      vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
        async function (this: ManagedSessionRecordSink, record: ChatRecord) {
          const payload = record.systemPayload as
            | { customTitle?: unknown }
            | undefined;
          if (payload?.customTitle === 'New title') {
            const from = (await stat(transcriptPath)).size;
            while ((await stat(transcriptPath)).size - from < 34 * 1024) {
              await authority.renewActivation({
                leaseDurationMs: 5 * 60 * 1000,
              });
            }
          }
          return write.call(this, record);
        },
      );

      await expect(
        recorder.recordCustomTitle('New title', 'manual'),
      ).resolves.toBe(true);
      await recorder.flush();
      expect(sessionService().getSessionTitleInfo(SESSION_ID)).toMatchObject({
        title: 'New title',
      });
      vi.restoreAllMocks();
      await config.closeSessionWriter();
    },
    heavyTitleTimeoutMs,
  );

  it(
    'seals the log when the title anchor written on close fails',
    async () => {
      const config = await start(managedConfig());
      const recorder = config.getChatRecordingService()!;
      await recorder.recordCustomTitle('Managed title', 'manual');
      recordUser(config, 'committed prompt');
      await recorder.flush();
      // Renewals alone make the title due, so its anchor is written on close.
      //
      // 日本語
      // 更新だけでタイトルの再記録時期に達するので、終了時にアンカーを書く。
      const transcriptPath =
        sessionService().getSessionTranscriptPath(SESSION_ID);
      const from = (await stat(transcriptPath)).size;
      const { authority } = (
        config as unknown as { managedSession: ManagedSession }
      ).managedSession;
      while ((await stat(transcriptPath)).size - from < REANCHOR_GROWTH_BYTES) {
        await authority.renewActivation({ leaseDurationMs: 5 * 60 * 1000 });
      }
      const write = ManagedSessionRecordSink.prototype.write;
      const failing = vi
        .spyOn(ManagedSessionRecordSink.prototype, 'write')
        .mockImplementation(async function (
          this: ManagedSessionRecordSink,
          record: ChatRecord,
        ) {
          if (record.subtype === 'custom_title') throw new Error('disk full');
          return write.call(this, record);
        });

      await config.closeSessionWriter();
      expect(failing).toHaveBeenCalledWith(
        expect.objectContaining({ subtype: 'custom_title' }),
      );
      failing.mockRestore();
      expect(await lockRecord()).toMatchObject({
        state: 'sealed',
        schema_version: 3,
      });
      // The failed anchor does not skip the stop: the log records that the
      // session stopped advancing before the seal.
      //
      // 日本語
      // アンカーの書き込みに失敗しても停止は省かない。ログには
      // 封印の前にセッションの進行を止めたことを記録する。
      const scan = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: sessionService().getSessionTranscriptPath(SESSION_ID),
        runtimeBaseDir: runtimeDir,
        sessionKey: localManagedSessionKey(projectDir, SESSION_ID),
      });
      expect(scan.activation?.phase).toBe('released');
      const restored = await start(restoringConfig());
      expect(await activeChatTexts(restored)).toEqual(['committed prompt']);
      await restored.closeSessionWriter();
    },
    heavyTitleTimeoutMs,
  );

  it('keeps a record committed when the anchor behind it fails', async () => {
    const first = await start(managedConfig());
    await first
      .getChatRecordingService()!
      .recordCustomTitle('Managed title', 'manual');
    recordUser(first, 'first prompt');
    await first.closeSessionWriter();

    // A restored session anchors its title behind the first record it writes.
    //
    // 日本語
    // 復元したセッションは、最初に書くレコードの直後でタイトルにアンカーを付ける。
    const restored = await start(restoringConfig());
    const write = ManagedSessionRecordSink.prototype.write;
    vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
      async function (this: ManagedSessionRecordSink, record: ChatRecord) {
        if (record.subtype === 'custom_title') throw new Error('disk full');
        return write.call(this, record);
      },
    );
    const recorder = restored.getChatRecordingService()!;
    await expect(recorder.recordSessionSource('test-source')).resolves.toBe(
      true,
    );
    // Only the writes after it fail.
    //
    // 日本語
    // それより後の書き込みだけが失敗する。
    await expect(recorder.flush()).rejects.toThrow('disk full');
    vi.restoreAllMocks();
    await restored.closeSessionWriter().catch(() => undefined);
    expect(await lockRecord()).toMatchObject({ state: 'sealed' });
    const projection = await sessionService().readRestoreProjection(
      SESSION_ID,
      { replay: { kind: 'none' } },
    );
    expect(projection?.runtime.recording).toMatchObject({
      sourceType: 'test-source',
    });
  });

  it('keeps the chain through records that are not messages', async () => {
    // The same records on a Legacy session, whose chain includes the title.
    //
    // 日本語
    // 同じレコードを従来のセッションに書く。従来のチェーンにはタイトルが含まれる。
    const describeChain = async (config: Config) =>
      (await config.getChatRecordingService()!.readActiveTranscriptChain()).map(
        (record) =>
          record.type === 'user'
            ? `user:${(
                (record.message?.parts ?? []) as Array<{ text?: string }>
              )
                .map((part) => part.text)
                .join('')}`
            : (record.subtype ?? record.type),
      );
    const recordSequence = async (config: Config, sessionId: string) => {
      const recorder = config.getChatRecordingService()!;
      recordUser(config, 'A');
      await recorder.recordCustomTitle('Title', 'manual');
      recorder.recordTurnResult({
        promptId: `${sessionId}########1`,
        state: 'completed',
        endedAt: Date.now(),
      });
      await recorder.recordSessionSource('test-source');
      recordUser(config, 'B');
      // What a session switch or an artifact migration writes before the
      // session goes on.
      //
      // 日本語
      // セッションの切り替えや成果物の移行が、
      // セッション再開前に書く内容。
      recorder.finalize();
      recordUser(config, 'C');
      await recorder.flush();
    };

    const legacyId = randomUUID();
    const legacy = await start(
      managedConfig({ sessionId: legacyId, sessionExecutionEngine: 'legacy' }),
    );
    await recordSequence(legacy, legacyId);
    const legacyChain = await describeChain(legacy);
    await legacy.closeSessionWriter();

    const managed = await start(managedConfig());
    await recordSequence(managed, SESSION_ID);
    // The owner record precedes a Managed header and a Managed title is
    // metadata, so neither is in the chain; everything else is the chain
    // Legacy keeps.
    //
    // 日本語
    // 所有者レコードは管理用ヘッダーの前にあり、管理形式のタイトルはメタデータなので、
    // どちらもチェーンには含まれない。ほかのすべてのレコードは、
    // 従来形式でも維持するチェーンを構成する。
    const expected = legacyChain.filter(
      (entry) =>
        entry !== 'custom_title' && entry !== 'session_execution_engine',
    );
    expect(expected).toEqual([
      'user:A',
      'turn_result',
      'session_source',
      'user:B',
      'user:C',
    ]);
    expect(await describeChain(managed)).toEqual(expected);
    await managed.closeSessionWriter();

    const restored = await start(restoringConfig());
    expect(await describeChain(restored)).toEqual(expected);
    await restored.closeSessionWriter();
  });

  it('refuses a record its log cannot carry and keeps recording', async () => {
    const config = await start(managedConfig());
    const recorder = config.getChatRecordingService()!;

    await expect(
      recorder.recordUserTextElements({ content: 'hello', textElements: [] }),
    ).rejects.toThrow(ManagedSessionRecordRefusedError);
    // A carried kind in a shape its mapping cannot take is refused the same
    // way, before it reaches the log.
    //
    // 日本語
    // 引き継いだ種類でも、対応する変換が受け付けない形式なら、
    // ログに届く前に同じように拒否する。
    await expect(recorder.recordCustomTitle('', 'manual')).resolves.toBe(false);
    // Written without waiting: dropped instead of failing later writes.
    //
    // 日本語
    // 待たずに書き込む。後続の書き込みを失敗させず、そのレコードを捨てる。
    recorder.recordNotification([{ text: 'background done' }], 'done');

    recordUser(config, 'still recorded');
    await recorder.flush();
    expect(await activeChatTexts(config)).toEqual(['still recorded']);
    const raw = await readFile(
      sessionService().getSessionTranscriptPath(SESSION_ID),
      'utf8',
    );
    expect(raw).not.toContain('background done');
    expect(raw).not.toContain('user_text_elements');
    await config.closeSessionWriter();
    expect(await lockRecord()).toMatchObject({ state: 'sealed' });
  });

  it.each<[string, Partial<ConfigParameters>]>([
    ['without chat recording', { chatRecording: false }],
    ['without the writer lease', { sessionWriterLeaseEnabled: false }],
  ])('refuses a Managed session %s', async (_name, params) => {
    const config = managedConfig(params);
    vi.spyOn(
      config as unknown as { initializeInternal(): Promise<void> },
      'initializeInternal',
    ).mockResolvedValue(undefined);

    await expect(config.initialize()).rejects.toThrow(
      'managed execution requires chat recording and a writer lease',
    );
    await expect(
      stat(sessionService().getSessionTranscriptPath(SESSION_ID)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses to restore a Managed session without a projection', async () => {
    const first = await start(managedConfig());
    recordUser(first, 'first prompt');
    await first.closeSessionWriter();
    const before = await readFile(
      sessionService().getSessionTranscriptPath(SESSION_ID),
    );

    const config = managedConfig();
    vi.spyOn(
      config as unknown as { initializeInternal(): Promise<void> },
      'initializeInternal',
    ).mockResolvedValue(undefined);
    await expect(config.initialize()).rejects.toThrow(
      'managed restore requires a restore projection',
    );
    expect(
      await readFile(sessionService().getSessionTranscriptPath(SESSION_ID)),
    ).toEqual(before);
    expect(await lockRecord()).toMatchObject({ state: 'sealed' });

    // Sealed again at the position the log stands at, so a restore takes it
    // over.
    //
    // 日本語
    // ログの現在位置で再度封印し、次の復元処理で
    // 引き継げるようにする。
    const restored = await start(restoringConfig());
    expect(await activeChatTexts(restored)).toEqual(['first prompt']);
    await restored.closeSessionWriter();
  });

  it('derives navigation turns from the Managed log with the physical builder semantics', async () => {
    const config = await start(managedConfig());
    const recorder = config.getChatRecordingService()!;
    recorder.recordUserMessage(
      [{ text: 'first prompt' }],
      undefined,
      undefined,
      undefined,
      'daemon-prompt-1',
    );
    recorder.recordTurnResult({
      promptId: 'turn-result-prompt-1',
      state: 'completed',
      endedAt: Date.now(),
    });
    recordUser(config, 'second prompt');
    recorder.recordTurnResult({
      promptId: 'prompt-2',
      state: 'completed',
      endedAt: Date.now(),
    });
    await recorder.flush();
    await config.closeSessionWriter();

    // Same rules as the physical index builder: a daemon prompt id is
    // filled at the turn record, and a later turn result is first-wins.
    //
    // 日本語
    // 実ファイルの索引を構築するときと同じ規則。デーモンのプロンプト ID は
    // ターンレコードの時点で補い、後続のターン結果は最初のものを採用する。
    const page = await new SessionTranscriptReader(
      projectDir,
    ).readTurnIndexPage(SESSION_ID);
    expect(page.turns).toEqual([
      expect.objectContaining({ kind: 'prompt', promptId: 'daemon-prompt-1' }),
      expect.objectContaining({ kind: 'prompt', promptId: 'prompt-2' }),
    ]);
    const projection = await sessionService().readRestoreProjection(
      SESSION_ID,
      { replay: { kind: 'none' } },
    );
    expect(projection?.runtime.recording.turnDaemonPromptIds).toEqual([
      'daemon-prompt-1',
      undefined,
    ]);
  });

  it('skips a malformed file-history record instead of failing the managed restore', async () => {
    const transcriptPath =
      sessionService().getSessionTranscriptPath(SESSION_ID);
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    const sessionKey = localManagedSessionKey(projectDir, SESSION_ID);
    const store = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: runtimeDir,
      sessionKey,
    });
    const lease = await LocalManagedSessionAuthority.acquireWriter({
      runtimeBaseDir: runtimeDir,
      sessionId: SESSION_ID,
      transcriptPath,
    });
    try {
      const authority = await LocalManagedSessionAuthority.open({
        journal: LocalJsonlManagedSessionJournalStore.fromLease(
          lease,
          sessionKey,
        ),
        sessionKey,
        cwd: projectDir,
        version: 'test',
        resources: store,
        create: {
          definitionRef: await store.publish(
            'managed-definition',
            Buffer.from('{}', 'utf8'),
          ),
          rootSnapshotRef: await store.publish(
            'managed-root',
            Buffer.from('{}', 'utf8'),
          ),
          createdBy: 'test',
        },
      });
      await authority.installActivation({
        activationId: 'act-1',
        workerId: 'worker-1',
        leaseDurationMs: 60_000,
      });
      const sink = new ManagedSessionRecordSink(authority, store, () => ({
        class: 'harness',
        activation: { activationId: 'act-1', epoch: 1 },
      }));
      await sink.write({
        uuid: 'rec-user-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: projectDir,
        version: 'test',
        message: { role: 'user', parts: [{ text: 'before the damage' }] },
      } as ChatRecord);
      await sink.write({
        uuid: 'rec-history-1',
        parentUuid: 'rec-user-1',
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'file_history_snapshot',
        cwd: projectDir,
        version: 'test',
        // A mixed batch pins the skip granularity: the guard is per record,
        // so the healthy sibling entry is dropped with the torn one rather
        // than restored on its own.
        //
        // 日本語
        // 正常項目と欠損項目を混ぜたバッチで、除外の単位を固定する。判定はレコード単位なので、
        // 正常な同居項目だけを復元せず、
        // 不完全な項目と一緒に除く。
        systemPayload: {
          snapshots: [
            {
              promptId: 'prompt-torn-sibling',
              trackedFileBackups: {},
              timestamp: new Date().toISOString(),
            },
            null,
          ],
        },
      } as unknown as ChatRecord);
      // A healthy record after the damaged one: a whole-loop catch would
      // truncate the projection to the prefix before the damage.
      //
      // 日本語
      // 破損したレコードの後に正常なレコードがある。ループ全体でまとめて例外を捕捉すると、
      // 投影は破損前の先頭部分までに切り詰められてしまう。
      await sink.write({
        uuid: 'rec-user-2',
        parentUuid: 'rec-user-1',
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: projectDir,
        version: 'test',
        message: { role: 'user', parts: [{ text: 'after the damage' }] },
      } as ChatRecord);
      // A valid snapshot after the damaged one: the catch must skip the
      // damaged record and keep accumulating, so this one survives.
      //
      // 日本語
      // 破損したレコードの後に有効なスナップショットがある。
      // 例外処理は破損レコードだけを飛ばし、蓄積を続けてこれを残す必要がある。
      await sink.write({
        uuid: 'rec-history-2',
        parentUuid: 'rec-user-2',
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'file_history_snapshot',
        cwd: projectDir,
        version: 'test',
        systemPayload: {
          snapshots: [
            {
              promptId: 'prompt-survivor',
              trackedFileBackups: {},
              timestamp: new Date().toISOString(),
            },
          ],
        },
      } as unknown as ChatRecord);

      const projection = await sessionService().readRestoreProjection(
        SESSION_ID,
        { replay: { kind: 'none' } },
      );
      expect(projection).toBeDefined();
      expect(projection?.runtime.apiHistory).toMatchObject([
        { role: 'user', parts: [{ text: 'before the damage' }] },
        { role: 'user', parts: [{ text: 'after the damage' }] },
      ]);
      expect(
        projection?.runtime.fileHistorySnapshots?.map(
          (snapshot) => snapshot.promptId,
        ),
      ).toEqual(['prompt-survivor']);
      const page = await new SessionTranscriptReader(
        projectDir,
      ).readTurnIndexPage(SESSION_ID);
      expect(page.turns).toEqual([
        expect.objectContaining({ kind: 'prompt', turnId: 'rec-user-1' }),
        expect.objectContaining({ kind: 'prompt', turnId: 'rec-user-2' }),
      ]);
    } finally {
      await lease.release().catch(() => undefined);
    }
  });

  it.each<[string, () => Config]>([
    [
      'a restore',
      () => {
        // Closed while the restore reads its projection.
        //
        // 日本語
        // 復元処理が投影を読み込んでいる間に閉じる。
        const source = sessionService();
        const closing = managedConfig({
          sessionRestoreProjectionSource: async () => {
            void closing.closeSessionWriter().catch(() => undefined);
            return source.readRestoreProjection(SESSION_ID, {
              replay: { kind: 'none' },
            });
          },
        });
        return closing;
      },
    ],
    [
      'a new session',
      () => {
        // Closed while the create publishes the resources its header needs.
        //
        // 日本語
        // 作成処理が、ヘッダーに必要なリソースを公開している間に閉じる。
        const closing = managedConfig();
        const publish = LocalManagedSessionResourceStore.prototype.publish;
        vi.spyOn(
          LocalManagedSessionResourceStore.prototype,
          'publish',
        ).mockImplementation(async function (
          this: LocalManagedSessionResourceStore,
          kind: string,
          bytes: Buffer,
        ) {
          void closing.closeSessionWriter().catch(() => undefined);
          return publish.call(this, kind, bytes);
        });
        return closing;
      },
    ],
  ])('seals the log when a close interrupts %s', async (name, build) => {
    if (name === 'a restore') {
      const first = await start(managedConfig());
      recordUser(first, 'first prompt');
      await first.closeSessionWriter();
    }
    const config = build();
    vi.spyOn(
      config as unknown as { initializeInternal(): Promise<void> },
      'initializeInternal',
    ).mockResolvedValue(undefined);
    await expect(config.initialize()).rejects.toThrow();
    await config.closeSessionWriter().catch(() => undefined);
    vi.restoreAllMocks();

    expect(await lockRecord()).toMatchObject({
      state: 'sealed',
      schema_version: 3,
    });
    const restored = await start(restoringConfig());
    recordUser(restored, 'after the close');
    await restored.getChatRecordingService()!.flush();
    expect(await activeChatTexts(restored)).toEqual(
      name === 'a restore'
        ? ['first prompt', 'after the close']
        : ['after the close'],
    );
    await restored.closeSessionWriter();
  });

  it('keeps the lock of a Managed log it cannot read', async () => {
    const first = await start(managedConfig());
    recordUser(first, 'first prompt');
    await first.closeSessionWriter();
    const transcriptPath =
      sessionService().getSessionTranscriptPath(SESSION_ID);
    // A line the Managed format does not allow after its header, and no lock.
    //
    // 日本語
    // 管理形式のヘッダーの後に許されない行があり、ロックはない。
    await writeFile(
      transcriptPath,
      `${await readFile(transcriptPath, 'utf8')}${JSON.stringify({
        uuid: randomUUID(),
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: projectDir,
        version: 'test',
        message: { role: 'user', parts: [{ text: 'raw' }] },
      })}\n`,
    );
    await rm(getSessionWriterLockPath(runtimeDir, SESSION_ID));

    const config = managedConfig();
    vi.spyOn(
      config as unknown as { initializeInternal(): Promise<void> },
      'initializeInternal',
    ).mockResolvedValue(undefined);
    await expect(config.initialize()).rejects.toThrow(
      'managed restore requires a restore projection',
    );
    await config.closeSessionWriter().catch(() => undefined);
    // No position to seal it at, so it stays held rather than released.
    //
    // 日本語
    // 封印する位置を特定できないので、解放せず保持したままにする。
    expect(await lockRecord()).toMatchObject({
      state: 'active',
      schema_version: 3,
    });
  });

  it('refuses to open a Legacy-owned transcript as a Managed log', async () => {
    const legacy = await start(
      managedConfig({ sessionExecutionEngine: 'legacy' }),
    );
    recordUser(legacy, 'legacy prompt');
    await legacy.closeSessionWriter();
    const before = await readFile(
      sessionService().getSessionTranscriptPath(SESSION_ID),
    );

    const config = restoringConfig();
    vi.spyOn(
      config as unknown as { initializeInternal(): Promise<void> },
      'initializeInternal',
    ).mockResolvedValue(undefined);
    await expect(config.initialize()).rejects.toThrow(
      SessionExecutionEngineError,
    );
    expect(
      await readFile(sessionService().getSessionTranscriptPath(SESSION_ID)),
    ).toEqual(before);
    // Nothing Managed was written, so the lock is released for Legacy.
    //
    // 日本語
    // 管理形式では何も書いていないので、従来形式で使えるようロックを解放する。
    await expect(
      stat(getSessionWriterLockPath(runtimeDir, SESSION_ID)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a restore whose projection names another owner', async () => {
    const first = await start(managedConfig());
    recordUser(first, 'first prompt');
    await first.closeSessionWriter();
    const transcriptPath =
      sessionService().getSessionTranscriptPath(SESSION_ID);
    const before = await readFile(transcriptPath);

    // The projection is checked before the log is opened, which writes to it.
    //
    // 日本語
    // ログを開くと書き込みが発生するので、開く前に投影を検証する。
    const source = sessionService();
    const config = managedConfig({
      sessionRestoreProjectionSource: async () => {
        const projection = (await source.readRestoreProjection(SESSION_ID, {
          replay: { kind: 'none' },
        }))!;
        return {
          ...projection,
          executionEngine: {
            ...projection.executionEngine,
            engine: 'legacy',
          } as typeof projection.executionEngine,
        };
      },
    });
    vi.spyOn(
      config as unknown as { initializeInternal(): Promise<void> },
      'initializeInternal',
    ).mockResolvedValue(undefined);
    await expect(config.initialize()).rejects.toThrow(
      SessionExecutionEngineError,
    );
    await config.closeSessionWriter().catch(() => undefined);
    expect(await readFile(transcriptPath)).toEqual(before);
    expect(await lockRecord()).toMatchObject({ state: 'sealed' });
  });

  it("leaves a Legacy session's handoff seal in place", async () => {
    const legacy = managedConfig({ sessionExecutionEngine: 'legacy' });
    legacy.setSessionWriterTakeoverPolicy('certified');
    await start(legacy);
    recordUser(legacy, 'legacy prompt');
    await legacy.closeSessionWriter({ handoff: true });
    const sealed = await lockRecord();
    expect(sealed).toMatchObject({ state: 'sealed', schema_version: 2 });
    const before = await readFile(
      sessionService().getSessionTranscriptPath(SESSION_ID),
    );

    // Refused before the lease is taken, so the seal a Legacy successor
    // checks the transcript against is never retired.
    //
    // 日本語
    // リースを取る前に拒否する。従来形式の後継が
    // トランスクリプトの照合に使う封印は解除されない。
    const config = restoringConfig();
    vi.spyOn(
      config as unknown as { initializeInternal(): Promise<void> },
      'initializeInternal',
    ).mockResolvedValue(undefined);
    await expect(config.initialize()).rejects.toThrow(
      SessionExecutionEngineError,
    );
    await config.closeSessionWriter().catch(() => undefined);
    expect(await lockRecord()).toEqual(sealed);
    expect(
      await readFile(sessionService().getSessionTranscriptPath(SESSION_ID)),
    ).toEqual(before);
  });

  it('releases the lock of a new session that fails before writing anything', async () => {
    vi.spyOn(
      LocalManagedSessionResourceStore.prototype,
      'publish',
    ).mockRejectedValue(new Error('resource store unavailable'));
    const config = managedConfig();
    vi.spyOn(
      config as unknown as { initializeInternal(): Promise<void> },
      'initializeInternal',
    ).mockResolvedValue(undefined);
    await expect(config.initialize()).rejects.toThrow(
      'resource store unavailable',
    );
    await config.closeSessionWriter().catch(() => undefined);
    // Nothing was written, so there is nothing for a lock to guard.
    //
    // 日本語
    // 何も書いていないため、ロックで守る対象がない。
    await expect(
      stat(sessionService().getSessionTranscriptPath(SESSION_ID)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      stat(getSessionWriterLockPath(runtimeDir, SESSION_ID)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('seals a handoff close whose last flush failed', async () => {
    const building = managedConfig();
    building.setSessionWriterTakeoverPolicy('certified');
    const config = await start(building);
    recordUser(config, 'committed prompt');
    await config.getChatRecordingService()!.flush();
    const write = ManagedSessionRecordSink.prototype.write;
    vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
      async function (this: ManagedSessionRecordSink, record: ChatRecord) {
        if (record.type === 'user') throw new Error('disk full');
        return write.call(this, record);
      },
    );
    recordUser(config, 'not recorded');

    // A Legacy handoff keeps its lock active here; a Managed log is sealed at
    // its committed position, which the failed record is not part of.
    //
    // 日本語
    // 従来形式の引き継ぎではここでロックが有効なままになる。管理ログは
    // 確定済みの位置で封印するため、書き込みに失敗したレコードは含まれない。
    await config.closeSessionWriter({ handoff: true }).catch(() => undefined);
    vi.restoreAllMocks();
    expect(await lockRecord()).toMatchObject({
      state: 'sealed',
      schema_version: 3,
    });
    const restored = await start(restoringConfig());
    expect(await activeChatTexts(restored)).toEqual(['committed prompt']);
    await restored.closeSessionWriter();
  });

  it('refuses snapshot conversion when the title dependency is missing', async () => {
    const first = await start(managedConfig());
    await first
      .getChatRecordingService()!
      .recordCustomTitle('Managed title', 'manual');
    recordUser(first, 'first prompt');
    await first.closeSessionWriter();
    await rm(
      path.join(
        managedSessionResourceRoot(runtimeDir, SESSION_ID),
        'managed-session_metadata',
      ),
      { recursive: true },
    );

    // A damaged title costs the title, not the session.
    //
    // 日本語
    // タイトルの破損で失うのはタイトルだけで、セッションは維持する。
    await expect(
      sessionService().readLiveRestoreProjection(SESSION_ID, {
        replay: { kind: 'none' },
      }),
    ).resolves.toBeDefined();
    await expect(start(restoringConfig())).rejects.toThrow(/not present/);
    expect(await lockRecord()).toMatchObject({
      state: 'sealed',
      format_version: 2,
    });
  });

  it('gives back the seal it took over when the log does not match it', async () => {
    const first = await start(managedConfig());
    recordUser(first, 'first prompt');
    await first.closeSessionWriter();
    // A seal that names an earlier commit than the log holds, as when the log
    // changed after the session was sealed.
    //
    // 日本語
    // 封印のコミット位置がログの位置より前にある。
    // セッション封印後にログが変更された場合などが該当する。
    const sealed = await lockRecord();
    const mismatched = {
      ...sealed,
      last_commit_sequence: (sealed['last_commit_sequence'] as number) - 1,
    };
    await writeFile(
      getSessionWriterLockPath(runtimeDir, SESSION_ID),
      JSON.stringify(mismatched),
    );

    // Refused every time, with the log's own error rather than as writer
    // contention.
    //
    // 日本語
    // 書き込み側の競合ではなく、ログ自身のエラーとして
    // 毎回拒否する。
    for (let attempt = 0; attempt < 2; attempt++) {
      const config = restoringConfig();
      vi.spyOn(
        config as unknown as { initializeInternal(): Promise<void> },
        'initializeInternal',
      ).mockResolvedValue(undefined);
      await expect(config.initialize()).rejects.toThrow(
        ManagedSessionConflictError,
      );
      await config.closeSessionWriter().catch(() => undefined);
      expect(await lockRecord()).toMatchObject({
        state: 'sealed',
        last_commit_sequence: mismatched.last_commit_sequence,
        committed_prefix_hash: sealed['committed_prefix_hash'],
      });
    }
  });

  it('seals the lock of a Managed log it could not open', async () => {
    await writeOwnerOnlyTranscript();
    const config = managedConfig();
    vi.spyOn(
      config as unknown as { initializeInternal(): Promise<void> },
      'initializeInternal',
    ).mockResolvedValue(undefined);
    await expect(config.initialize()).rejects.toThrow(
      'managed restore requires a restore projection',
    );
    // The lock it acquired stays as a seal at the log's committed position,
    // which a later restore takes over.
    //
    // 日本語
    // 取得したロックは、ログの確定位置を示す封印として残る。
    // 後の復元処理がそのロックを引き継ぐ。
    expect(await lockRecord()).toMatchObject({
      state: 'sealed',
      schema_version: 3,
    });

    const restored = await start(restoringConfig());
    recordUser(restored, 'after the failed restore');
    await restored.getChatRecordingService()!.flush();
    expect(await activeChatTexts(restored)).toEqual([
      'after the failed restore',
    ]);
    await restored.closeSessionWriter();
  });

  it.each([
    ['a Legacy recorder that already accepts records', 'legacy'],
    ['a Managed recorder that already accepts records', 'managed'],
  ] as const)('refuses to bind a log to %s', async (_name, engine) => {
    const config = await start(
      managedConfig({ sessionExecutionEngine: engine }),
    );
    expect(() =>
      config.getChatRecordingService()!.bindManagedSink({
        canCarry: () => true,
        write: async () => undefined,
        project: async () => [],
        stopAdvancing: async () => undefined,
        commitProof: () => ({
          last_commit_sequence: 0,
          committed_prefix_hash: '0'.repeat(64),
        }),
        logSize: () => undefined,
      }),
    ).toThrow(SessionWriterUnavailableError);
    await config.closeSessionWriter();
  });

  it('refuses to bind a second log before activation', () => {
    const recorder = managedConfig().getChatRecordingService()!;
    const writer = {
      canCarry: () => true,
      write: async () => undefined,
      project: async () => [],
      stopAdvancing: async () => undefined,
      commitProof: () => ({
        last_commit_sequence: 0,
        committed_prefix_hash: '0'.repeat(64),
      }),
      logSize: () => undefined,
    };
    recorder.bindManagedSink(writer);
    expect(() => recorder.bindManagedSink(writer)).toThrow(
      SessionWriterUnavailableError,
    );
  });

  it('blocks a restore whose log shows Runtime work that never settled', async () => {
    const created = await start(managedConfig());
    await created.getManagedRuntimeOutcomes()!.admit({
      functionCallId: 'call-a',
      toolName: 'read_file',
      promptId: 'prompt-a',
      params: { file_path: path.join(projectDir, 'a.txt') },
      toolDefinition: { name: 'read_file', parametersJsonSchema: {} },
      workerIncarnation: 'incarnation-a',
    });
    await created.closeSessionWriter();

    const restored = await start(restoringConfig());
    const block = restored.getManagedSessionBlock();
    expect(block).toBeInstanceOf(ManagedRuntimeOutcomeUnknownError);
    expect(block?.message).toContain('never settled');
    await restored.closeSessionWriter();
  });

  it('blocks a restore whose newest checkpoint state cannot be read', async () => {
    const created = await start(managedConfig());
    await created.getManagedRuntimeOutcomes()!.admit({
      functionCallId: 'call-a',
      toolName: 'read_file',
      promptId: 'prompt-a',
      params: { file_path: path.join(projectDir, 'a.txt') },
      toolDefinition: { name: 'read_file', parametersJsonSchema: {} },
      workerIncarnation: 'incarnation-a',
    });
    await created.closeSessionWriter();

    // A crash-damaged store: the checkpoint's state body no longer reads.
    //
    // 日本語
    // クラッシュで破損したストア。チェックポイントの状態本文はもう読めない。
    const stateRoot = path.join(runtimeDir, 'resources', SESSION_ID);
    let zeroed = 0;
    for (const kind of await readdir(stateRoot)) {
      const dir = path.join(stateRoot, kind);
      for (const file of await readdir(dir)) {
        if (file.startsWith('.')) continue;
        const candidate = path.join(dir, file);
        if ((await readFile(candidate)).includes('ckpt-')) {
          await writeFile(candidate, Buffer.alloc(0));
          zeroed += 1;
        }
      }
    }
    expect(zeroed).toBeGreaterThan(0);

    // Conversion refuses an incomplete resource closure before admitting work.
    //
    // 日本語
    // 作業を開始する前に、必要な関連リソースが欠けていれば変換を拒否する。
    await expect(start(restoringConfig())).rejects.toThrow(
      /on disk where|digest|not present/,
    );
    expect(await lockRecord()).toMatchObject({
      state: 'sealed',
      format_version: 2,
    });
  });

  it('restores a log whose Runtime calls settled, without blocking', async () => {
    const created = await start(managedConfig());
    const outcomes = created.getManagedRuntimeOutcomes()!;
    await outcomes.admit({
      functionCallId: 'call-a',
      toolName: 'read_file',
      promptId: 'prompt-a',
      params: { file_path: path.join(projectDir, 'a.txt') },
      toolDefinition: { name: 'read_file', parametersJsonSchema: {} },
      workerIncarnation: 'incarnation-a',
    });
    await outcomes.settle({
      functionCallId: 'call-a',
      executionStatus: 'success',
      payload: { executionStatus: 'success', responseParts: [] },
    });
    await created.closeSessionWriter();

    const restored = await start(restoringConfig());
    expect(restored.getManagedSessionBlock()).toBeUndefined();
    await restored.closeSessionWriter();
  });

  it('proves a call whose settle failed after its receipt committed, on both opens', async () => {
    const created = await start(managedConfig());
    const outcomes = created.getManagedRuntimeOutcomes()!;
    // The crash window: the outcome and the receipt commit, then the
    // checkpoint's resolve fails.
    //
    // 日本語
    // クラッシュが起きる時間帯。結果と受領記録が確定した後に、
    // チェックポイントの確定処理が失敗する。
    const harness = (
      outcomes as unknown as {
        harness: {
          resolveAwaitRuntime: (id: string, ref: never) => Promise<unknown>;
        };
      }
    ).harness;
    let sabotaged = false;
    const settling = harness.resolveAwaitRuntime.bind(harness);
    harness.resolveAwaitRuntime = async (id, ref) => {
      if (!sabotaged) {
        sabotaged = true;
        throw new Error('crashed between the receipt and the settlement');
      }
      return settling(id, ref);
    };
    await outcomes.admit({
      functionCallId: 'call-a',
      toolName: 'read_file',
      promptId: 'prompt-a',
      params: { file_path: path.join(projectDir, 'a.txt') },
      toolDefinition: { name: 'read_file', parametersJsonSchema: {} },
      workerIncarnation: 'incarnation-a',
    });
    await expect(
      outcomes.settle({
        functionCallId: 'call-a',
        executionStatus: 'success',
        payload: { executionStatus: 'success', responseParts: [] },
      }),
    ).rejects.toThrow('crashed between');
    // The receipt the failure left behind is the durable proof the call took
    // effect — and what proves a call may never block.
    //
    // 日本語
    // 失敗で残った受領記録は、呼び出しが実際に作用したことを示す永続的な証拠。
    // その呼び出しを理由に処理を止めてはいけないことも示す。
    expect(outcomes.hasCommittedReceipt('call-a')).toBe(true);
    expect(outcomes.hasCommittedReceipt('call-b')).toBe(false);
    await created.closeSessionWriter();

    // The same durable bytes open unblocked: the restore repair settles the
    // item the failed resolve left in progress.
    //
    // 日本語
    // 同じ永続データを開いたとき、処理は止まらない。
    // 復元時の修復が、前回の失敗で進行中に残った項目を確定するため。
    const restored = await start(restoringConfig());
    expect(restored.getManagedSessionBlock()).toBeUndefined();
    await restored.closeSessionWriter();
  });

  it('hands the reopen the history its own repair writes', async () => {
    const created = await start(managedConfig());
    const outcomes = created.getManagedRuntimeOutcomes()!;
    const harness = (
      outcomes as unknown as {
        harness: {
          resolveAwaitRuntime: (id: string, ref: never) => Promise<unknown>;
        };
      }
    ).harness;
    let sabotaged = false;
    const settling = harness.resolveAwaitRuntime.bind(harness);
    harness.resolveAwaitRuntime = async (id, ref) => {
      if (!sabotaged) {
        sabotaged = true;
        throw new Error('crashed between the receipt and the settlement');
      }
      return settling(id, ref);
    };
    recordUser(created, 'read the file');
    // The model's call is on the log; its result never lands — the crash
    // window the restore repair exists for.
    //
    // 日本語
    // モデルの呼び出しはログにあるが、結果は一度も記録されていない。
    // 復元時に修復する対象となる、クラッシュの時間帯。
    created.getChatRecordingService()!.recordAssistantTurn({
      model: 'test-model',
      message: [
        {
          functionCall: {
            id: 'call-a',
            name: 'read_file',
            args: { file_path: path.join(projectDir, 'a.txt') },
          },
        },
      ],
    });
    await created.getChatRecordingService()!.flush();
    await outcomes.admit({
      functionCallId: 'call-a',
      toolName: 'read_file',
      promptId: 'prompt-a',
      params: { file_path: path.join(projectDir, 'a.txt') },
      toolDefinition: { name: 'read_file', parametersJsonSchema: {} },
      workerIncarnation: 'incarnation-a',
    });
    await expect(
      outcomes.settle({
        functionCallId: 'call-a',
        executionStatus: 'success',
        payload: {
          executionStatus: 'success',
          responseParts: [{ type: 'text', text: 'the recovered answer' }],
        },
      }),
    ).rejects.toThrow('crashed between');
    await created.closeSessionWriter();

    const restored = await start(restoringConfig());
    expect(restored.getManagedSessionBlock()).toBeUndefined();
    // The repair re-records the settled result, and the projection this open
    // seeds the chat from must carry it: otherwise the first request after a
    // crash hands the model a functionCall that nothing answers.
    //
    // 日本語
    // 修復は確定済みの結果を記録し直す。この読み込みで、チャットの初期化に使う
    // 投影にはその結果が含まれる必要がある。そうでなければ、
    // クラッシュ後の最初のリクエストは答えのない functionCall をモデルに渡す。
    const apiHistory = restored.getSessionRestoreRuntime()?.apiHistory ?? [];
    const functionResponses = apiHistory
      .flatMap((content) => content.parts ?? [])
      .map((part) => part?.functionResponse)
      .filter((response) => response !== undefined);
    expect(functionResponses).toContainEqual(
      expect.objectContaining({
        id: 'call-a',
        name: 'read_file',
        response: { output: 'the recovered answer' },
      }),
    );
    await restored.closeSessionWriter();
  });
});

describe('Managed host tools', () => {
  it('builds a registry without offering it any tool', async () => {
    const offers = [
      vi.spyOn(ToolRegistry.prototype, 'registerTool'),
      vi.spyOn(ToolRegistry.prototype, 'registerFactory'),
      vi.spyOn(ToolRegistry.prototype, 'registerPermissionDeferredFactory'),
    ];
    const legacy = await managedConfig({
      sessionExecutionEngine: 'legacy',
    }).createToolRegistry(undefined, { skipDiscovery: true });
    expect(legacy.getAllToolNames()).not.toHaveLength(0);
    expect(offers.some((offer) => offer.mock.calls.length > 0)).toBe(true);
    for (const offer of offers) offer.mockClear();

    const managed = await managedConfig().createToolRegistry(undefined, {
      skipDiscovery: true,
    });
    expect(managed.getAllToolNames()).toEqual([]);
    for (const offer of offers) expect(offer).not.toHaveBeenCalled();
  });

  it('hands a pending MCP budget callback to its registry once', async () => {
    const setOnBudgetEvent = vi.spyOn(
      McpClientManager.prototype,
      'setOnBudgetEvent',
    );
    const config = managedConfig();
    const callback = vi.fn();
    config.setMcpBudgetEventCallback(callback);

    await config.createToolRegistry(undefined, { skipDiscovery: true });
    expect(setOnBudgetEvent).toHaveBeenCalledExactlyOnceWith(callback);

    // A later registry, such as a subagent's, does not inherit it.
    //
    // 日本語
    // サブエージェント用など、後から作るレジストリには引き継がない。
    await config.createToolRegistry(undefined, { skipDiscovery: true });
    expect(setOnBudgetEvent).toHaveBeenCalledOnce();
  });

  it.each([
    [
      'legacy',
      ['discovered_tool', 'late_deferred', 'late_factory', 'late_tool'],
    ],
    ['managed', []],
  ] as const)(
    'a %s registry keeps %j of the tools registered later',
    async (engine, kept) => {
      const config = managedConfig({ sessionExecutionEngine: engine });
      const registry = new ToolRegistry(config);
      const tool = {
        name: 'late_tool',
        shouldDefer: false,
      } as unknown as AnyDeclarativeTool;
      const factory = async () => tool;
      registry.registerTool(tool);
      registry.registerFactory('late_factory', factory);
      registry.registerPermissionDeferredFactory('late_deferred', factory);
      const source = new ToolRegistry(
        managedConfig({ sessionExecutionEngine: 'legacy' }),
      );
      const discovered = Object.create(DiscoveredTool.prototype, {
        name: { value: 'discovered_tool' },
      }) as DiscoveredTool;
      source.registerTool(discovered);
      registry.copyDiscoveredToolsFrom(source);

      expect(registry.getAllToolNames().sort()).toEqual(kept);
    },
  );

  it('has no MCP servers and starts no MCP discovery', async () => {
    const mcpServers = { configured: new MCPServerConfig('node') };
    expect(
      managedConfig({
        sessionExecutionEngine: 'legacy',
        mcpServers,
      }).getMcpServers(),
    ).toHaveProperty('configured');
    const config = managedConfig({ mcpServers });
    expect(config.getMcpServers()).toEqual({});

    const initializeInternal = vi
      .spyOn(
        config as unknown as {
          initializeInternal(
            options?: unknown,
            ripgrepAvailability?: Promise<boolean>,
          ): Promise<void>;
        },
        'initializeInternal',
      )
      .mockResolvedValue(undefined);
    await config.initialize();
    expect(initializeInternal).toHaveBeenCalledWith(
      expect.objectContaining({ skipMcpDiscovery: true }),
      undefined,
    );

    // A settings reload or a working-directory change reconciles MCP servers
    // after initialization; a Managed session starts none.
    //
    // 日本語
    // 設定の再読み込みや作業ディレクトリの変更は、初期化後に MCP サーバーを再構成する。
    // 管理セッションはサーバーを一つも起動しない。
    (config as unknown as { initialized: boolean }).initialized = true;
    const getToolRegistry = vi.spyOn(config, 'getToolRegistry');
    await config.reinitializeMcpServers(mcpServers);
    expect(getToolRegistry).not.toHaveBeenCalled();
    await config.closeSessionWriter();
  });
});

describe('Managed Runtime tools', () => {
  function runtimeEnvironment(): ExecutionEnvironment {
    return {
      toolNames: MANAGED_RUNTIME_TOOL_NAMES,
      prepare: vi.fn(),
      permission: vi.fn(),
      confirmation: vi.fn(),
      confirm: vi.fn(),
      execute: vi.fn(),
      modificationContent: vi.fn(),
      release: vi.fn(),
      invalidateReadCache: vi.fn(),
      dispose: vi.fn(async () => undefined),
    };
  }

  it('registers the first-phase tools to execute in its environment', async () => {
    const environment = runtimeEnvironment();
    const factory = vi.fn(() => environment);
    const config = managedConfig({ managedRuntimeEnvironment: factory });

    const registry = await config.createToolRegistry(undefined, {
      skipDiscovery: true,
    });
    await registry.warmAll({ strict: true });
    expect(registry.getAllToolNames().sort()).toEqual([
      'edit',
      'read_file',
      'run_shell_command',
      'write_file',
    ]);
    for (const tool of registry.getAllTools()) {
      expect((tool as { environment?: unknown }).environment).toBe(environment);
    }
    // One environment per session, built for this Config.
    //
    // 日本語
    // セッションごとに一つの環境を、この Config のために作る。
    await config.createToolRegistry(undefined, { skipDiscovery: true });
    expect(factory).toHaveBeenCalledExactlyOnceWith(config);
  });

  it('keeps the permission decisions on registration', async () => {
    const config = managedConfig({
      managedRuntimeEnvironment: runtimeEnvironment,
      disabledTools: ['read_file'],
    });
    vi.spyOn(config, 'getPermissionManager').mockReturnValue({
      getToolRegistrationStatus: async (name: string) =>
        name === 'write_file'
          ? 'disabled'
          : name === 'edit'
            ? 'deferred'
            : 'registered',
    } as unknown as ReturnType<Config['getPermissionManager']>);

    const registry = await config.createToolRegistry(undefined, {
      skipDiscovery: true,
    });
    expect(registry.getAllToolNames().sort()).toEqual([
      'edit',
      'run_shell_command',
    ]);
    expect(registry.isPermissionDeferred('edit')).toBe(true);
    expect(registry.isPermissionDeferred('run_shell_command')).toBe(false);
  });

  it('admits no other tool through the Runtime-backed path', async () => {
    const environment = runtimeEnvironment();
    const config = managedConfig({
      managedRuntimeEnvironment: () => environment,
    });
    config.getManagedRuntimeEnvironment();
    const registry = new ToolRegistry(config);
    const hostTool = { name: 'read_file' } as unknown as AnyDeclarativeTool;
    // Another name, or another session's environment.
    //
    // 日本語
    // 別の名前、または別セッションの環境。
    registry.registerRuntimeBackedFactory(
      'image_gen',
      async () => hostTool,
      environment,
      false,
    );
    registry.registerRuntimeBackedFactory(
      'edit',
      async () => hostTool,
      runtimeEnvironment(),
      false,
    );
    expect(registry.getAllToolNames()).toEqual([]);
    // A tool under an admitted name that does not run in the environment.
    //
    // 日本語
    // 許可済みの名前に該当するが、環境内で動かないツール。
    registry.registerRuntimeBackedFactory(
      'read_file',
      async () => hostTool,
      environment,
      false,
    );
    await expect(registry.ensureTool('read_file')).rejects.toThrow(
      'not Runtime-backed',
    );

    const legacy = new ToolRegistry(
      managedConfig({ sessionExecutionEngine: 'legacy' }),
    );
    legacy.registerRuntimeBackedFactory(
      'read_file',
      async () => hostTool,
      environment,
      false,
    );
    expect(legacy.getAllToolNames()).toEqual([]);
  });

  it('builds no environment for another engine or a derived Config', async () => {
    const factory = vi.fn(runtimeEnvironment);
    const legacy = managedConfig({
      sessionExecutionEngine: 'legacy',
      managedRuntimeEnvironment: factory,
    });
    const registry = await legacy.createToolRegistry(undefined, {
      skipDiscovery: true,
    });
    expect(legacy.getManagedRuntimeEnvironment()).toBeUndefined();
    expect(
      registry
        .getAllTools()
        .some((tool) => (tool as { environment?: unknown }).environment),
    ).toBe(false);
    expect(factory).not.toHaveBeenCalled();

    const config = managedConfig({ managedRuntimeEnvironment: factory });
    expect(deriveConfig(config).getManagedRuntimeEnvironment()).toBeUndefined();
    expect(factory).not.toHaveBeenCalled();
  });

  it('reads nothing it could cache', () => {
    expect(managedConfig().getFileReadCacheDisabled()).toBe(true);
    expect(
      managedConfig({
        sessionExecutionEngine: 'legacy',
      }).getFileReadCacheDisabled(),
    ).toBe(false);
  });

  it('stops its environment before the session writer closes', async () => {
    const environment = runtimeEnvironment();
    const config = managedConfig({
      managedRuntimeEnvironment: () => environment,
    });
    config.getManagedRuntimeEnvironment();
    const order: string[] = [];
    vi.mocked(environment.dispose).mockImplementation(async () => {
      // A slow stop: the writer must wait for it.
      //
      // 日本語
      // 停止が遅い場合。書き込み側は停止を待つ必要がある。
      await new Promise((resolve) => setTimeout(resolve, 50));
      order.push('dispose');
    });
    const closeSessionWriter = config.closeSessionWriter.bind(config);
    vi.spyOn(config, 'closeSessionWriter').mockImplementation(async () => {
      order.push('closeSessionWriter');
      await closeSessionWriter();
    });
    await config.shutdown({ shutdownTelemetry: false });
    expect(order).toEqual(['dispose', 'closeSessionWriter']);
  });

  it('stays in the directory its Runtime worker is bound to', async () => {
    const below = path.join(projectDir, 'below');
    await mkdir(below);
    const config = managedConfig();
    await expect(
      config.relocateWorkingDirectory(below, undefined, {
        skipProcessChdir: true,
        skipArtifactMigration: true,
      }),
    ).rejects.toThrow('A Managed session cannot change its directory.');
    expect(config.getTargetDir()).toBe(projectDir);
  });

  it('builds no environment once its Runtime is closed or it shuts down', async () => {
    const factory = vi.fn(runtimeEnvironment);
    const closed = managedConfig({ managedRuntimeEnvironment: factory });
    await closed.closeManagedRuntime();
    expect(closed.getManagedRuntimeEnvironment()).toBeUndefined();

    const shutDown = managedConfig({ managedRuntimeEnvironment: factory });
    await shutDown.shutdown({ shutdownTelemetry: false });
    expect(shutDown.getManagedRuntimeEnvironment()).toBeUndefined();
    expect(factory).not.toHaveBeenCalled();
  });

  it('hands out no environment after closing the one it built', async () => {
    const environment = runtimeEnvironment();
    const config = managedConfig({
      managedRuntimeEnvironment: () => environment,
    });
    expect(config.getManagedRuntimeEnvironment()).toBe(environment);
    await config.closeManagedRuntime();
    expect(environment.dispose).toHaveBeenCalledOnce();
    // A stopped worker serves no later registry.
    //
    // 日本語
    // 停止済みのワーカーは、後から作られるレジストリでは使わない。
    expect(config.getManagedRuntimeEnvironment()).toBeUndefined();
    const registry = await config.createToolRegistry(undefined, {
      skipDiscovery: true,
    });
    expect(registry.getAllToolNames()).toEqual([]);
  });

  it('stops its environment once, and still finishes the log when it cannot', async () => {
    const environment = runtimeEnvironment();
    const failure = new Error('process groups survived');
    vi.mocked(environment.dispose).mockRejectedValue(failure);
    const config = managedConfig({
      managedRuntimeEnvironment: () => environment,
    });
    config.getManagedRuntimeEnvironment();
    const closeSessionWriter = vi.spyOn(config, 'closeSessionWriter');

    await expect(config.closeManagedRuntime()).rejects.toBe(failure);
    await config.shutdown({
      shutdownTelemetry: false,
      strictResourceCleanup: true,
    });
    expect(environment.dispose).toHaveBeenCalledOnce();
    expect(closeSessionWriter).toHaveBeenCalled();
  });

  it('keeps the first reason it was blocked for, from any derived Config', () => {
    const config = managedConfig();
    expect(config.getManagedSessionBlock()).toBeUndefined();
    const first = new Error('first');
    deriveConfig(config).blockManagedSession(first);
    config.blockManagedSession(new Error('second'));
    expect(config.getManagedSessionBlock()).toBe(first);
    expect(deriveConfig(config).getManagedSessionBlock()).toBe(first);
  });

  it('reports and clears an engine quarantine, also through a derived Config', () => {
    const onManagedEngineQuarantine = vi.fn();
    const config = managedConfig({ onManagedEngineQuarantine });
    const reason = new Error('the stop could not be proven');
    config.reportManagedEngineQuarantine(reason);
    expect(onManagedEngineQuarantine).toHaveBeenNthCalledWith(1, true, reason);
    deriveConfig(config).clearManagedEngineQuarantine(reason);
    expect(onManagedEngineQuarantine).toHaveBeenNthCalledWith(2, false, reason);
    expect(onManagedEngineQuarantine).toHaveBeenCalledTimes(2);
  });

  it('ignores a quarantine callback for an engine that is not managed', () => {
    const onManagedEngineQuarantine = vi.fn();
    const config = managedConfig({
      sessionExecutionEngine: 'legacy',
      onManagedEngineQuarantine,
    });
    config.reportManagedEngineQuarantine(new Error('irrelevant'));
    config.clearManagedEngineQuarantine(new Error('irrelevant'));
    expect(onManagedEngineQuarantine).not.toHaveBeenCalled();
  });
});
