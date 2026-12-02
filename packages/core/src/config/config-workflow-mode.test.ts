/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Config（packages/core/src/config/config.ts）の「ワークフローモード（workflow mode）」の
// 永続化・通知・復元を検証するテスト。ワークフローモードはセッション単位のオン/オフ状態で、
//   - setWorkflowMode(enabled) で変更し、transcript（JSONL）に session_workflow_mode システムレコードとして永続化する
//   - 永続化に成功してから onWorkflowModeChange のリスナーへ通知（publication）する
//   - prepareWorkflowMode() がモデルへのリクエストに添える reminder（「Workflow mode is enabled / off」等の通知文）を返し、
//     onModelRequestDispatched() で「通知済み」と確定する（packages/core/src/core/client.ts、cli の Session.ts から呼ばれる）
//   - セッション再開（resume）、セッション切り替え（startNewSession）、ロールバック（capture/restoreWorkflowModeState）で状態を正しく引き継ぐ
// 状態は requested（ユーザーの要求）・available（ワークフロー機能が使えるか）・effective（両方満たすか）の 3 つで表す。
// テストは実際の一時ディレクトリに transcript を書き出し、そのレコードを読み直して検証する。

import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config, deriveConfig, type ConfigParameters } from './config.js';
import { Storage } from './storage.js';
import { ToolNames } from '../tools/tool-names.js';
import { ToolMode } from '../tools/code-mode.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { LlmChat } from '../core/llm-chat.js';
import { CompressionStatus } from '../core/turn.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import type { ExecutionEnvironment } from '../services/execution-environment.js';
import { buildSessionHistoryFromConversation } from '../services/session-api-history.js';
import { runWithInvocationContext } from '../utils/invocation-context.js';

let root: string;
let projectDir: string;
let configs: Config[];

// 【補足】テストごとに一時ディレクトリと Storage の保存先を用意し、ワークフロー関連の環境変数を空にして
// 実行環境の設定に左右されないようにする（vi.stubEnv は afterEach の unstubAllEnvs で元に戻る）。
// 作った Config は configs に集め、afterEach でセッションライターを閉じる（ファイルハンドルの解放）。
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'qwen-workflow-mode-'));
  projectDir = path.join(root, 'project');
  await mkdir(projectDir);
  Storage.setRuntimeBaseDir(path.join(root, 'runtime'));
  configs = [];
  vi.stubEnv('QWEN_CODE_ENABLE_WORKFLOWS', '');
  vi.stubEnv('QWEN_CODE_DISABLE_WORKFLOWS', '');
});

afterEach(async () => {
  await Promise.all(configs.map((config) => config.closeSessionWriter()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Storage.setRuntimeBaseDir(null);
  await rm(root, { recursive: true, force: true });
});

// 【補足】ワークフローが利用可能（available）と判定される最小構成の Config を作る。
// initializeInternal（フック・MCP・ツール等の重い初期化）を空実装にし、ツールレジストリは WORKFLOW ツールだけを持つ偽物にする。
function createConfig(params: Partial<ConfigParameters> = {}): Config {
  const config = new Config({
    sessionId: randomUUID(),
    cwd: projectDir,
    targetDir: projectDir,
    debugMode: false,
    model: 'test-model',
    chatRecording: true,
    workflowsEnabled: true,
    usageStatisticsEnabled: false,
    overrideExtensions: [],
    ...params,
  });
  configs.push(config);
  vi.spyOn(
    config as unknown as { initializeInternal(): Promise<void> },
    'initializeInternal',
  ).mockResolvedValue();
  vi.spyOn(config, 'getToolRegistry').mockReturnValue({
    getAllToolNames: () => [ToolNames.WORKFLOW],
    getAllTools: () => [],
    getTool: () => undefined,
  } as unknown as ToolRegistry);
  vi.spyOn(config, 'isWorkflowNameOnly').mockReturnValue(true);
  vi.spyOn(config, 'getToolMode').mockReturnValue(ToolMode.Direct);
  return config;
}

// 【補足】現在のセッションの transcript からワークフローモードのレコードだけを取り出す（ファイルが無ければ空配列）。
async function modeRecords(config: Config): Promise<ChatRecord[]> {
  const contents = await readFile(config.getTranscriptPath(), 'utf8').catch(
    () => '',
  );
  return contents
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ChatRecord)
    .filter((record) => record.subtype === 'session_workflow_mode');
}

describe('Config durable workflow mode', () => {
  // 【補足】呼び出しコンテキスト（runWithInvocationContext。デーモン経由の要求に付く情報）で
  // workflowModeWriteAllowed: false の場合、オン/オフどちらの書き込みも 'Workspace is not trusted' で拒否され、
  // transcript への記録・リスナー通知・状態変更・reminder のいずれも起きないことを確認する。
  it.each([false, true])(
    'rejects a daemon-denied mode write %s before persistence or publication',
    async (enabled) => {
      const config = createConfig({ trustedFolder: true });
      await config.initialize();
      const listener = vi.fn();
      config.onWorkflowModeChange(listener);
      const context = {
        version: 1 as const,
        sessionId: config.getSessionId(),
        promptId: 'untrusted-owner',
        workflowModeWriteAllowed: false,
      };

      await expect(
        runWithInvocationContext(context, () =>
          config.setWorkflowMode(enabled),
        ),
      ).rejects.toThrow('Workspace is not trusted');
      expect(await modeRecords(config)).toEqual([]);
      expect(listener).not.toHaveBeenCalled();
      expect(config.getWorkflowMode().requested).toBe(false);
      expect(config.prepareWorkflowMode(null).reminder).toBeUndefined();
    },
  );

  // 【補足】ワークフロー機能が無効（available: false）でも、状態の参照と「オフ」の書き込みは許可され、記録される。
  // 権限情報が無い（undefined）場合と許可（true）の場合の両方で確認する。
  it.each([undefined, true])(
    'preserves status/off with unavailable tools when daemon permission is %s',
    async (workflowModeWriteAllowed) => {
      const config = createConfig({ workflowsEnabled: false });
      await config.initialize();
      const context = {
        version: 1 as const,
        sessionId: config.getSessionId(),
        promptId: 'allowed-owner',
        ...(workflowModeWriteAllowed !== undefined
          ? { workflowModeWriteAllowed }
          : {}),
      };
      await runWithInvocationContext(context, async () => {
        expect(config.getWorkflowMode().available).toBe(false);
        await expect(config.setWorkflowMode(false)).resolves.toMatchObject({
          requested: false,
          available: false,
        });
      });
      expect(
        (await modeRecords(config)).map((record) => record.systemPayload),
      ).toEqual([{ enabled: false }]);
    },
  );

  // 【補足】既定値と同じ false でも、最初の明示的な書き込みは記録する。同時に出した同じ値の書き込みは 1 件にまとめる（coalesce）。
  // リスナーは false 確定時と true 変更時の計 2 回通知される。
  it('writes the first explicit false and coalesces committed identical writes', async () => {
    const config = createConfig();
    await config.initialize();
    expect(config.prepareWorkflowMode(null).reminder).toBeUndefined();
    const listener = vi.fn();
    config.onWorkflowModeChange(listener);
    await Promise.all([
      config.setWorkflowMode(false),
      config.setWorkflowMode(false),
    ]);
    expect(
      (await modeRecords(config)).map((record) => record.systemPayload),
    ).toEqual([{ enabled: false }]);
    expect(config.getWorkflowMode()).toEqual({
      requested: false,
      available: true,
      effective: false,
    });
    await config.setWorkflowMode(true);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenLastCalledWith({
      requested: true,
      available: true,
      effective: true,
    });
  });

  // 【補足】永続化が完了するまで状態は変わらず通知もしない。永続化が失敗（disk failed）すれば状態は元のまま。
  // その後の再試行が成功すれば反映される。「ディスクに書けた状態だけを公開する」という一貫性の確認。
  it('does not publish failed or still-pending persistence', async () => {
    const config = createConfig();
    await config.initialize();
    const recorder = config.getChatRecordingService()!;
    let reject!: (error: Error) => void;
    const blocked = new Promise<void>((_resolve, fail) => {
      reject = fail;
    });
    const write = vi
      .spyOn(recorder, 'recordSessionWorkflowMode')
      .mockReturnValueOnce(blocked);
    const listener = vi.fn();
    config.onWorkflowModeChange(listener);
    const pending = config.setWorkflowMode(true);
    const failure = pending.catch((error: unknown) => error);
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    expect(config.getWorkflowMode().requested).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    reject(new Error('disk failed'));
    expect(await failure).toMatchObject({ message: 'disk failed' });
    expect(config.getWorkflowMode().requested).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    await config.setWorkflowMode(true);
    expect(config.getWorkflowMode().requested).toBe(true);
    expect(await modeRecords(config)).toHaveLength(1);
  });

  // 【補足】再開したセッションは記録済みの true を復元し、初回の reminder で有効であることを通知する。
  // 起動オプション workflowMode: false（staged override）を付けて再開すると、復元後に一度だけ適用されて false が追記される。
  // startNewSession() で新しいセッションに切り替えると、override は持ち越されず記録もない。
  it('restores true/false records and applies the staged override after restore once', async () => {
    const original = createConfig({ workflowMode: true });
    await original.initialize();
    const sessionId = original.getSessionId();
    const data = await original.getSessionService().loadSession(sessionId);
    expect(data).toBeDefined();
    const resumed = createConfig({ sessionId, sessionData: data });
    await resumed.initialize();
    expect(resumed.getWorkflowMode().effective).toBe(true);
    expect(await modeRecords(resumed)).toHaveLength(1);
    const notice = resumed.prepareWorkflowMode(null);
    expect(notice.reminder).toContain('is enabled');
    notice.onModelRequestDispatched?.();

    const overridden = createConfig({
      sessionId,
      sessionData: data,
      workflowMode: false,
    });
    await overridden.initialize();
    expect(overridden.getWorkflowMode().requested).toBe(false);
    expect((await modeRecords(overridden)).at(-1)?.systemPayload).toEqual({
      enabled: false,
    });
    overridden.startNewSession();
    expect(overridden.getWorkflowMode().requested).toBe(false);
    expect(overridden.prepareWorkflowMode(null).reminder).toBeUndefined();
    expect(await modeRecords(overridden)).toHaveLength(0);
  });

  // 【補足】呼び出し元から渡された sessionData（stale: 古い時点の読み込み結果）ではなく、
  // 書き込みリースを持つライターが読み直した transcript（authoritative: 正本）から状態を復元することを確認する。
  // その上で false の override を適用すると、記録は false → true → false の順になる。
  it('uses the writer-authoritative restore before applying an explicit false override', async () => {
    const original = createConfig({ workflowMode: false });
    await original.initialize();
    const sessionId = original.getSessionId();
    const stale = await original.getSessionService().loadSession(sessionId);
    await original.setWorkflowMode(true);
    await original.closeSessionWriter();

    const authoritative = createConfig({
      sessionId,
      sessionData: stale,
      experimentalZedIntegration: true,
      sessionWriterLeaseEnabled: true,
    });
    await authoritative.initialize();
    expect(authoritative.getWorkflowMode().requested).toBe(true);
    expect(await modeRecords(authoritative)).toHaveLength(2);
    await authoritative.closeSessionWriter();

    const overridden = createConfig({
      sessionId,
      sessionData: stale,
      experimentalZedIntegration: true,
      sessionWriterLeaseEnabled: true,
      workflowMode: false,
    });
    await overridden.initialize();
    expect(overridden.getWorkflowMode().requested).toBe(false);
    expect(
      (await modeRecords(overridden)).map((record) => record.systemPayload),
    ).toEqual([{ enabled: false }, { enabled: true }, { enabled: false }]);
  });

  // 【補足】書き込み中にセッションを切り替えた場合、保留中の追記は元のセッションの transcript（oldPath）に書かれ、
  // 新しいセッションには混入しない。呼び出し側には 'Workflow mode session changed' で失敗を返し、新セッションの状態は変えない。
  it('pins an old pending append to its original transcript after a switch', async () => {
    const config = createConfig();
    await config.initialize();
    const oldPath = config.getTranscriptPath();
    const oldId = config.getSessionId();
    const recorder = config.getChatRecordingService()!;
    const append = recorder.recordSessionWorkflowMode.bind(recorder);
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const write = vi
      .spyOn(recorder, 'recordSessionWorkflowMode')
      .mockImplementationOnce(async (enabled) => {
        await held;
        await append(enabled);
      });
    const pending = config.setWorkflowMode(true);
    const failure = pending.catch((error: unknown) => error);
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    config.startNewSession();
    finish();
    expect(await failure).toMatchObject({
      message: 'Workflow mode session changed',
    });
    expect(config.getWorkflowMode().requested).toBe(false);
    expect(await modeRecords(config)).toHaveLength(0);
    const persisted = (await readFile(oldPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as ChatRecord);
    expect(persisted).toContainEqual(
      expect.objectContaining({
        sessionId: oldId,
        subtype: 'session_workflow_mode',
        systemPayload: { enabled: true },
      }),
    );
  });

  // 【補足】stageInitialWorkflowMode()（初期化時に適用する初期値の予約）の制約: 同じ値は可、矛盾する値・boolean 以外は拒否、
  // 初期化後の呼び出しは拒否。予約しただけでは記録しない。
  it('stages only before initialization and rejects invalid or conflicting values', async () => {
    const config = createConfig({ workflowMode: false });
    config.stageInitialWorkflowMode(false);
    expect(() => config.stageInitialWorkflowMode(true)).toThrow('Conflicting');
    expect(() =>
      config.stageInitialWorkflowMode('false' as unknown as boolean),
    ).toThrow('boolean');
    expect(await modeRecords(config)).toHaveLength(0);
    await config.initialize();
    expect(() => config.stageInitialWorkflowMode(false)).toThrow(
      'before initialization',
    );
  });

  // 【補足】ワークフロー機能が無効なのに初期値 true を予約していると、黙って無視せず初期化自体を失敗させる。
  it('fails initialization when the staged choice cannot be applied', async () => {
    const config = createConfig({
      workflowMode: true,
      workflowsEnabled: false,
    });
    await expect(config.initialize()).rejects.toThrow('unavailable');
    expect(await modeRecords(config)).toHaveLength(0);
  });

  // 【補足】有効中にワークフロー機能が使えなくなった場合、requested は true のまま保持し（effective は false、
  // reason 'workflow_unavailable'）、reminder で「一時的に利用不可」と伝える。新たなオンは拒否するが、オフは記録できる。
  it('retains requested on while unavailable and allows a durable off', async () => {
    const config = createConfig({ workflowMode: true });
    await config.initialize();
    const announced = config.prepareWorkflowMode(null);
    announced.onModelRequestDispatched?.();
    const listener = vi.fn();
    config.onWorkflowModeChange(listener);
    config.setWorkflowsEnabled(false);
    expect(config.getWorkflowMode()).toEqual({
      requested: true,
      available: false,
      effective: false,
      reason: 'workflow_unavailable',
    });
    await expect(config.setWorkflowMode(true)).rejects.toThrow('unavailable');
    expect(await modeRecords(config)).toHaveLength(1);
    expect(config.prepareWorkflowMode(null).reminder).toContain(
      'temporarily unavailable',
    );
    await config.setWorkflowMode(false);
    expect((await modeRecords(config)).at(-1)?.systemPayload).toEqual({
      enabled: false,
    });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  // 【補足】ロールバック（会話の巻き戻し）のシナリオ:
  //   1. true の状態をスナップショットとして保存し、その後 false の書き込みを保留させたままセッションを切り替える
  //   2. 遅れて終わった旧セッションの書き込みは新セッションに影響しない（フェンス）。旧 reminder トークンの確定も無視される
  //   3. 旧セッションに戻してスナップショットを復元すると、effective が true に戻り、記録サービスの状態も true になる
  //   4. 復元後は通知をやり直す（pending: true）ため、次の reminder で「有効」と再通知し、その後は静かになる
  it('fences a late old-session write and restores rollback mode state', async () => {
    const config = createConfig();
    await config.initialize();
    await config.setWorkflowMode(true);
    config.prepareWorkflowMode(null).onModelRequestDispatched?.();
    const oldId = config.getSessionId();
    const snapshot = await config.captureWorkflowModeState();
    const oldToken = config.prepareWorkflowMode(null);
    const recorder = config.getChatRecordingService()!;
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const write = vi
      .spyOn(recorder, 'recordSessionWorkflowMode')
      .mockReturnValueOnce(held);
    const pending = config.setWorkflowMode(false);
    const failure = pending.catch((error: unknown) => error);
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    config.startNewSession();
    const listener = vi.fn();
    config.onWorkflowModeChange(listener);
    finish();
    expect(await failure).toMatchObject({
      message: 'Workflow mode session changed',
    });
    oldToken.onModelRequestDispatched?.();
    expect(config.getWorkflowMode().requested).toBe(false);
    expect(config.prepareWorkflowMode(null).reminder).toBeUndefined();
    expect(listener).not.toHaveBeenCalled();
    config.startNewSession(oldId);
    config.restoreWorkflowModeState(snapshot);
    oldToken.onModelRequestDispatched?.();
    expect(config.getWorkflowMode().effective).toBe(true);
    expect(await config.captureWorkflowModeState()).toEqual({
      ...snapshot,
      pending: true,
      announced: undefined,
      turns: 0,
    });
    expect(config.getChatRecordingService()?.getSessionWorkflowMode()).toBe(
      true,
    );
    const notice = config.prepareWorkflowMode(null);
    expect(notice.reminder).toContain('is enabled');
    notice.onModelRequestDispatched?.();
    expect(config.prepareWorkflowMode(null).reminder).toBeUndefined();
  });

  // 【補足】履歴圧縮（compression）との組み合わせ: 「有効」通知を含む履歴を圧縮した後にオフへ切り替えると、
  // 永続化された API 履歴には「有効」の通知しか残らない（「オフ」の通知は圧縮後の生の履歴にしか無い）。
  // ロールバックで永続履歴を再生した場合でも、モデルに誤って「有効」と思わせないよう「オフ」を再通知し、
  // その後 30 ターン分は余計な reminder を出さないことを確認する。
  it('reannounces off after rollback replays a compressed enabled notice', async () => {
    const config = createConfig({ workflowMode: true });
    await config.initialize();
    const recorder = config.getChatRecordingService()!;
    const enabled = config.prepareWorkflowMode(null);
    expect(enabled.reminder).toContain('is enabled');
    const reply = [
      { text: 'thinking '.repeat(100), thought: true },
      { text: 'answer' },
    ];
    recorder.recordUserMessage('before compression');
    recorder.recordAssistantTurn({ model: 'test-model', message: reply });
    const chat = new LlmChat(
      config,
      {},
      [
        {
          role: 'user',
          parts: [{ text: enabled.reminder }, { text: 'before compression' }],
        },
        { role: 'model', parts: reply },
      ],
      recorder,
    );
    enabled.onModelRequestDispatched?.();
    const client = config.getLlmClient();
    vi.spyOn(client, 'getChat').mockReturnValue(chat);
    expect((await client.tryCompressChatFast()).compressionStatus).toBe(
      CompressionStatus.COMPRESSED,
    );

    await config.setWorkflowMode(false);
    const off = config.prepareWorkflowMode(null);
    expect(off.reminder).toContain('is off');
    recorder.recordUserMessage('after compression');
    chat.addHistory({
      role: 'user',
      parts: [{ text: off.reminder }, { text: 'after compression' }],
    });
    recorder.recordAssistantTurn({
      model: 'test-model',
      message: [{ text: 'off acknowledged' }],
    });
    off.onModelRequestDispatched?.();
    const snapshot = await config.captureWorkflowModeState();
    expect(snapshot).toMatchObject({ requested: false, pending: false });
    await recorder.flush();
    const oldId = config.getSessionId();
    const data = await config.getSessionService().loadSession(oldId);
    expect(data).toBeDefined();
    const { apiHistory } = buildSessionHistoryFromConversation(
      data!.conversation,
    );
    expect(JSON.stringify(apiHistory)).toContain('Workflow mode is enabled');
    expect(JSON.stringify(apiHistory)).not.toContain('Workflow mode is off');

    config.startNewSession();
    config.startNewSession(oldId, data);
    config.restoreWorkflowModeState(snapshot);
    expect(config.getWorkflowMode()).toMatchObject({
      requested: false,
      effective: false,
    });
    expect(config.getChatRecordingService()?.getSessionWorkflowMode()).toBe(
      false,
    );
    const recovered = config.prepareWorkflowMode(null);
    expect(recovered.reminder).toContain('Workflow mode is off');
    recovered.onModelRequestDispatched?.();
    for (let turn = 0; turn < 30; turn++) {
      expect(config.prepareWorkflowMode(null).reminder).toBeUndefined();
    }
    expect(
      (await modeRecords(config)).map((record) => record.systemPayload),
    ).toEqual([{ enabled: true }, { enabled: false }]);
  });

  // 【補足】一度もモードを記録していない既定のセッションは、ロールバック後も reminder を出さず、記録も作らない。
  it('keeps a never-recorded default session quiet after rollback', async () => {
    const config = createConfig();
    await config.initialize();
    const oldId = config.getSessionId();
    const snapshot = await config.captureWorkflowModeState();
    config.startNewSession();
    config.startNewSession(oldId);
    config.restoreWorkflowModeState(snapshot);
    expect(await config.captureWorkflowModeState()).toEqual(snapshot);
    expect(config.prepareWorkflowMode(null).reminder).toBeUndefined();
    expect(
      config.getChatRecordingService()?.getSessionWorkflowMode(),
    ).toBeUndefined();
    expect(await modeRecords(config)).toEqual([]);
  });

  // 【補足】セッション切り替え処理中（beginTelemetrySwap() から commit/abort まで）は、どちらのモード書き込みも
  // 'A session switch is in progress' で拒否する。切り替えが確定または中止された後は書き込める。
  // `client[settle]()` は文字列のメソッド名で呼び分ける書き方（Java のリフレクションに近いが型安全）。
  it.each(['commitTelemetrySwap', 'abortTelemetrySwap'] as const)(
    'rejects mode writes until a session switch ends with %s',
    async (settle) => {
      const config = createConfig();
      await config.initialize();
      await config.setWorkflowMode(false);
      const client = config.getLlmClient();
      const listener = vi.fn();
      config.onWorkflowModeChange(listener);

      expect(client.beginTelemetrySwap()).toBe(true);
      for (const enabled of [true, false]) {
        await expect(config.setWorkflowMode(enabled)).rejects.toThrow(
          'A session switch is in progress',
        );
      }
      expect(config.getWorkflowMode().requested).toBe(false);
      expect(listener).not.toHaveBeenCalled();
      expect((await modeRecords(config)).map((r) => r.systemPayload)).toEqual([
        { enabled: false },
      ]);

      client[settle]();
      await expect(config.setWorkflowMode(true)).resolves.toMatchObject({
        requested: true,
        effective: true,
      });
      expect((await modeRecords(config)).map((r) => r.systemPayload)).toEqual([
        { enabled: false },
        { enabled: true },
      ]);
    },
  );

  // 【補足】書き込み中（true）とキュー待ち（false → true）の書き込みがある状態でスナップショットを取ると、
  // スナップショットはそれらがすべて終わるまで完了せず（capturedBeforeWriteFinished が false）、最終値 true を含む。
  // 復元後の状態は、同じセッションを新しい Config で冷えた状態（cold）から再開した結果と一致する。
  it('includes in-flight and queued mode writes in the rollback snapshot', async () => {
    const config = createConfig();
    await config.initialize();
    await config.setWorkflowMode(false);
    const oldId = config.getSessionId();
    const recorder = config.getChatRecordingService()!;
    const record = recorder.recordSessionWorkflowMode.bind(recorder);
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const write = vi
      .spyOn(recorder, 'recordSessionWorkflowMode')
      .mockImplementationOnce(async (enabled) => {
        await held;
        return record(enabled);
      });
    const pending = config.setWorkflowMode(true);
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    const queuedOff = config.setWorkflowMode(false);
    const queuedOn = config.setWorkflowMode(true);
    const client = config.getLlmClient();
    expect(client.beginTelemetrySwap()).toBe(true);
    let captured = false;
    const snapshotPromise = Promise.resolve(
      config.captureWorkflowModeState(),
    ).then((snapshot) => {
      captured = true;
      return snapshot;
    });
    await Promise.resolve();
    const capturedBeforeWriteFinished = captured;
    finish();
    const acknowledgments = await Promise.all([pending, queuedOff, queuedOn]);
    expect(capturedBeforeWriteFinished).toBe(false);
    expect(acknowledgments.map((state) => state.requested)).toEqual([
      true,
      false,
      true,
    ]);
    const snapshot = await snapshotPromise;
    expect(snapshot.requested).toBe(true);
    const data = await config.getSessionService().loadSession(oldId);
    config.startNewSession();
    config.startNewSession(oldId, data);
    config.restoreWorkflowModeState(snapshot);
    client.abortTelemetrySwap();
    const live = config.getWorkflowMode();
    expect(live.effective).toBe(true);
    expect((await modeRecords(config)).map((r) => r.systemPayload)).toEqual([
      { enabled: false },
      { enabled: true },
      { enabled: false },
      { enabled: true },
    ]);

    await config.closeSessionWriter();
    const cold = createConfig({ sessionId: oldId, sessionData: data });
    await cold.initialize();
    expect(cold.getWorkflowMode()).toEqual(live);
  });

  // 【補足】ワークフローモードを扱えない Config の一覧（Config.isWorkflowModeSupported() の条件に対応）:
  // 派生 Config（サブエージェント等）、記録なし、managed エンジン、リモート実行環境あり、エージェントのセッション、
  // セッション元が 'agent' / 'agent-host'。これらはすべて unsupported で、状態は常にオフ、書き込みも予約も拒否される。
  // 親が有効でも子に権限（authority）が共有されないことを確認する。
  it('does not share mode authority with derived, managed, remote or unrecorded owners', async () => {
    const parent = createConfig({ workflowMode: true });
    await parent.initialize();
    const child = deriveConfig(parent, {});
    const cases = [
      child,
      createConfig({ chatRecording: false }),
      createConfig({ sessionExecutionEngine: 'managed' }),
      createConfig({ executionEnvironment: {} as ExecutionEnvironment }),
    ];
    const agent = createConfig();
    agent.setSessionSource('agent');
    agent.markSessionAgentSession();
    cases.push(agent);
    for (const sourceType of ['agent', 'agent-host']) {
      const hidden = createConfig();
      hidden.setSessionSource(sourceType);
      cases.push(hidden);
    }
    for (const config of cases) {
      expect(config.isWorkflowModeSupported()).toBe(false);
      expect(config.getWorkflowMode()).toMatchObject({
        requested: false,
        effective: false,
      });
      expect(config.hasWorkflowModeContext()).toBe(false);
      await expect(config.setWorkflowMode(false)).rejects.toThrow(
        'unsupported',
      );
      expect(() => config.stageInitialWorkflowMode(true)).toThrow(
        'unsupported',
      );
    }
    expect(parent.getWorkflowMode().effective).toBe(true);
  });
});
