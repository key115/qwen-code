/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import nodeFs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { ApiResponseEvent } from '../telemetry/types.js';
import { EVENT_API_RESPONSE } from '../telemetry/constants.js';
import type { UiEvent } from '../telemetry/uiTelemetry.js';
import { LlmChat } from '../core/llm-chat.js';
import { CompressionStatus } from '../core/turn.js';
import { markApiHistoryPrompt } from './session-api-history.js';
import type { Content } from '@google/genai';
import {
  ChatRecordingService,
  type ChatRecord,
} from './chatRecordingService.js';
import {
  SessionWriterLease,
  SessionTranscriptChangedError,
  SessionWriterUnavailableError,
} from './session-writer-lease.js';
import { parseMessageGroupTranscript } from '../utils/message-group-deletion.js';
import { prepareTranscriptRecords } from '../utils/transcript-records.js';
import { computeInitialTurnFromHistory } from './session-turn-state.js';

// 【補足】このファイルの役割: ChatRecordingService の「記録済みメッセージの削除」機能の結合テスト。
// セッション記録（トランスクリプト、chats/<id>.jsonl）は ChatRecord を 1 行 1 JSON で追記していくファイルで、
// ユーザーの 1 入力とその応答・ツール呼び出し等をまとめた単位を「メッセージグループ」と呼ぶ。
// getMessageGroups() でグループ一覧と snapshot（ファイル内容の版を表す値）を取得し、
// deleteMessageGroups({ snapshot, groupIds }) で指定グループを物理的に削除してファイルを丸ごと置き換える。
// 呼び出し元: ACP の Session（packages/cli/src/acp-integration/session/Session.ts）や
// serve のセッション API（packages/cli/src/serve/routes/session.ts）。
// 検証している主な性質:
//   - 楽観的排他: 取得後に記録が増えて snapshot が古くなったら 'conflict' で拒否し、何も消さない
//   - 原子性: ファイル置き換え（rename）が失敗しても元ファイルは無傷で、その後も記録を続けられる
//   - 書き込みリース（SessionWriterLease、1 セッション 1 書き込みプロセスを保証する仕組み）との整合
//   - 削除後も parentUuid の連鎖に欠け（gap）が無く、削除したプロンプトに属する遅延テレメトリも残らない
// 実ファイルシステム（OS の一時ディレクトリ）を使う。

// 【補足】node:fs/promises の rename だけを「本物を呼ぶスパイ」（vi.fn(actual.rename)）に包む。
// ESM のモジュール名前空間は直接書き換えられないため、vi.spyOn(fs, 'rename') を可能にするにはここで差し替えておく必要がある。
// 後のテストで rename を 1 回だけ失敗させ、原子的置き換えの失敗時の挙動を検証するのに使う。
// vi.mock はファイル先頭に巻き上げ（hoist）られ、import より先に適用される。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

// 【補足】テスト中に作った一時ディレクトリ・リース・レコーダーの後片付け処理を積んでおき、
// afterEach で逆順（作成と逆の順序）に実行する。vi.restoreAllMocks() でスパイも毎回元に戻す。
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// 【補足】共通の前準備:
//   1. 一時ディレクトリにトランスクリプトのパスを用意し、書き込みリースを取得する
//   2. 最小限の偽 Config で ChatRecordingService を作り（第 3 引数 true = リース必須）、そのリースを activate で結び付ける
//   3. 'delete-me' というユーザーメッセージを 1 件記録して flush（非同期の書き込みキューを待つ）
// recordUserMessage の第 4・5 引数は API 側のプロンプト ID と daemon 側のプロンプト ID。
async function fixture() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-delete-messages-'),
  );
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const transcriptPath = path.join(root, 'chats', 'session.jsonl');
  const options = {
    runtimeBaseDir: root,
    sessionId: 'session',
    transcriptPath,
  };
  const lease = await SessionWriterLease.acquire(options);
  cleanups.push(() => lease.release());
  const config = {
    getSessionId: () => 'session',
    getResumedSessionData: () => undefined,
    getProjectRoot: () => root,
    getCliVersion: () => 'test',
    getModel: () => 'model',
    getAuthType: () => undefined,
    getApprovalMode: () => ApprovalMode.DEFAULT,
  } as unknown as Config;
  const recorder = new ChatRecordingService(config, undefined, true);
  recorder.activate(lease);
  cleanups.push(() => recorder.close().catch(() => undefined));
  recorder.recordUserMessage(
    'delete-me',
    undefined,
    undefined,
    'api-first',
    'daemon-first',
  );
  await recorder.flush();
  return { root, transcriptPath, options, lease, recorder, config };
}

// 【補足】削除処理の基本動作と、失敗・競合時に記録が壊れないことの検証。
describe('recorded message deletion', () => {
  // 【補足】リース無し（isSessionWriterLeaseEnabled: false）の従来型レコーダーでも削除できること。
  // 削除時に初めてリースを取得して書き込み権を得る（hasWriteOwnership が false → true）。
  // 削除後も追記でき、close() でリースを正しく手放すので、後継のプロセスがリースを取得し
  // 「ファイルが自分の知る内容から変わっていない」検証（assertOwnedAndUnchanged）にも通る。
  it('upgrades a default legacy recorder to a writer lease, deletes, appends and releases ownership', async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-delete-default-'),
    );
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const transcriptPath = path.join(root, 'chats', 'session.jsonl');
    const config = {
      storage: { getProjectDir: () => root, getRuntimeBaseDir: () => root },
      isSessionWriterLeaseEnabled: () => false,
      getSessionId: () => 'session',
      getResumedSessionData: () => undefined,
      getProjectRoot: () => root,
      getCliVersion: () => 'test',
      getModel: () => 'model',
      getAuthType: () => undefined,
      getApprovalMode: () => ApprovalMode.DEFAULT,
    } as unknown as Config;
    const recorder = new ChatRecordingService(config);
    cleanups.push(() => recorder.close().catch(() => undefined));
    expect(recorder.supportsMessageGroupDeletion()).toBe(true);
    recorder.recordUserMessage(
      'default delete',
      undefined,
      undefined,
      'api-first',
      'daemon-first',
    );
    const before = await recorder.getMessageGroups();
    expect(recorder.hasWriteOwnership()).toBe(false);
    await recorder.deleteMessageGroups({
      snapshot: before.snapshot,
      groupIds: [before.groups[0]!.id],
    });
    expect(await fs.readFile(transcriptPath, 'utf8')).not.toContain(
      'default delete',
    );
    expect(recorder.hasWriteOwnership()).toBe(true);
    recorder.recordUserMessage(
      'default next',
      undefined,
      undefined,
      'api-next',
      'daemon-next',
    );
    await recorder.flush();
    expect((await recorder.getMessageGroups()).groups).toHaveLength(1);
    expect(await fs.readFile(transcriptPath, 'utf8')).toContain('default next');
    await recorder.close();
    const successor = await SessionWriterLease.acquire({
      runtimeBaseDir: root,
      sessionId: 'session',
      transcriptPath,
    });
    cleanups.push(() => successor.release());
    await expect(successor.assertOwnedAndUnchanged()).resolves.toBeUndefined();
  });

  // 【補足】唯一のターンを削除すると、ファイルから本文が物理的に消え、削除したプロンプト ID が返る。
  // その後の追記レコードは親子関係（parentUuid）が正しくつながり、gaps（連鎖の欠け）が無いこと、
  // close 後に別のリースが引き継いで追記できることも確認する。
  it('physically removes the only turn and permits appends and a successor writer', async () => {
    const { transcriptPath, options, lease, recorder } = await fixture();
    const before = await recorder.getMessageGroups();
    const result = await recorder.deleteMessageGroups({
      snapshot: before.snapshot,
      groupIds: before.groups.map((group) => group.id),
    });
    expect(result.deletedPromptIds).toEqual(['daemon-first']);
    expect(await fs.readFile(transcriptPath, 'utf8')).not.toContain(
      '"text":"delete-me"',
    );
    expect((await recorder.getMessageGroups()).groups).toEqual([]);
    recorder.recordUserMessage(
      'next',
      undefined,
      undefined,
      'api-next',
      'daemon-next',
    );
    await recorder.flush();
    const records = parseMessageGroupTranscript(
      await fs.readFile(transcriptPath, 'utf8'),
    );
    expect(records).toHaveLength(2);
    expect(records[1]?.parentUuid).toBe(records[0]?.uuid);
    expect(prepareTranscriptRecords(records).gaps).toEqual([]);
    await recorder.close();
    expect(lease.isReleased).toBe(true);
    const next = await SessionWriterLease.acquire(options);
    cleanups.push(() => next.release());
    await expect(next.assertOwnedAndUnchanged()).resolves.toBeUndefined();
    await next.appendJsonLine({
      ...records[0],
      uuid: 'later',
      parentUuid: records[1]!.uuid,
    });
  });

  // 【補足】一覧取得後に新しいメッセージが記録されると snapshot が古くなる。古い snapshot での削除は
  // code: 'conflict' で拒否され、ファイルは一切変わらず、レコーダーも使える状態のまま（2 グループ残る）。
  // ユーザーが見ていた一覧と実際の内容がずれたまま削除してしまう事故を防ぐ楽観的排他制御。
  it('rejects a stale snapshot without poisoning the writer or deleting messages', async () => {
    const { transcriptPath, recorder } = await fixture();
    const before = await recorder.getMessageGroups();
    recorder.recordUserMessage(
      'keep-me',
      undefined,
      undefined,
      'api-second',
      'daemon-second',
    );
    await recorder.flush();
    const unchanged = await fs.readFile(transcriptPath, 'utf8');
    await expect(
      recorder.deleteMessageGroups({
        snapshot: before.snapshot,
        groupIds: [before.groups[0]!.id],
      }),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(await fs.readFile(transcriptPath, 'utf8')).toBe(unchanged);
    expect((await recorder.getMessageGroups()).groups).toHaveLength(2);
  });

  // 【補足】テレメトリ（UI 用の計測イベント）や自動生成タイトルの追記は snapshot を変えない
  // （メッセージ構成に影響しないため）。そのため、それらが後から届いても削除は受け付けられる。
  // 削除後も、選ばなかったグループ・テレメトリ・タイトルは残り、さらに追記しても連鎖に欠けが無い。
  it('accepts a selection after late telemetry and automatic title updates and retains the latest unselected history', async () => {
    const { transcriptPath, recorder } = await fixture();
    recorder.recordUserMessage(
      'keep-me',
      undefined,
      undefined,
      'api-kept',
      'daemon-kept',
    );
    const before = await recorder.getMessageGroups();
    for (const executionId of ['late-1', 'late-2']) {
      recorder.recordUiTelemetryEvent({
        v: 1,
        kind: 'request',
        executionId,
        sessionId: 'session',
        promptId: 'api-kept',
        model: 'model',
        startedAt: 1,
        phase: 'ended',
        endedAt: 2,
        durationMs: 1,
        outcome: 'success',
        'event.name': 'request_lifecycle',
      });
    }
    await recorder.recordCustomTitle('Background title', 'auto');
    await recorder.flush();
    expect((await recorder.getMessageGroups()).snapshot).toBe(before.snapshot);
    await recorder.deleteMessageGroups({
      snapshot: before.snapshot,
      groupIds: [before.groups[0]!.id],
    });
    const kept = parseMessageGroupTranscript(
      await fs.readFile(transcriptPath, 'utf8'),
    );
    expect(
      kept.some((record) => record.daemonPromptId === 'daemon-first'),
    ).toBe(false);
    expect(kept.some((record) => record.daemonPromptId === 'daemon-kept')).toBe(
      true,
    );
    expect(
      kept.filter((record) => record.subtype === 'ui_telemetry'),
    ).toHaveLength(2);
    expect(
      kept.find((record) => record.subtype === 'custom_title')?.systemPayload,
    ).toEqual({ customTitle: 'Background title', titleSource: 'auto' });
    recorder.recordUserMessage(
      'next',
      undefined,
      undefined,
      'api-next',
      'daemon-next',
    );
    await recorder.flush();
    expect((await recorder.getMessageGroups()).groups).toHaveLength(2);
    expect(
      prepareTranscriptRecords(
        parseMessageGroupTranscript(await fs.readFile(transcriptPath, 'utf8')),
      ).gaps,
    ).toEqual([]);
  });

  // 【補足】置き換えは「一時ファイルに書いて rename」で行う。rename を 1 回だけ失敗させても、
  // 元ファイルは変わらず、削除機能も書き込み権も保たれ、続けて記録できることを確認する。
  it('does not alter the original file when atomic replacement fails', async () => {
    const { transcriptPath, recorder } = await fixture();
    const before = await recorder.getMessageGroups();
    const unchanged = await fs.readFile(transcriptPath, 'utf8');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('rename failed'));
    await expect(
      recorder.deleteMessageGroups({
        snapshot: before.snapshot,
        groupIds: [before.groups[0]!.id],
      }),
    ).rejects.toThrow();
    expect(await fs.readFile(transcriptPath, 'utf8')).toBe(unchanged);
    expect(recorder.supportsMessageGroupDeletion()).toBe(true);
    expect(recorder.hasWriteOwnership()).toBe(true);
    recorder.recordUserMessage(
      'next',
      undefined,
      undefined,
      'api-next',
      'daemon-next',
    );
    await recorder.flush();
    expect((await recorder.getMessageGroups()).groups).toHaveLength(
      before.groups.length + 1,
    );
  });

  it.skipIf(process.platform === 'win32')(
    // 【補足】ファイルを置き換えても元のパーミッション（ここでは 0o640）が維持されること。
    // 置き換え用の新ファイルは既定の権限で作られるため、明示的に引き継がないと権限が変わってしまう。
    // replaceTranscript の第 2 引数は「置き換え前の内容の SHA-256」で、内容が想定どおりのときだけ置き換える。
    'preserves transcript permissions during replacement',
    async () => {
      const { transcriptPath, lease, options } = await fixture();
      await lease.release();
      await fs.chmod(transcriptPath, 0o640);
      const replacementLease = await SessionWriterLease.acquire(options);
      cleanups.push(() => replacementLease.release());
      const original = await replacementLease.readTranscript();
      await replacementLease.replaceTranscript(
        '{"retained":true}\n',
        createHash('sha256').update(original).digest('hex'),
      );
      expect((await fs.stat(transcriptPath)).mode & 0o777).toBe(0o640);
    },
  );

  // 【補足】(1) 同時に発行した置き換えと追記が直列化され、置き換え後に追記が載ること（['replacement', 'appended']）。
  // (2) リース外の書き込み（外部プロセスによる追記）を検出すると SessionTranscriptChangedError で置き換えを拒否し、
  // 外部の内容を上書きしないこと（フェンシング: 権限の無い書き手を締め出す仕組み）。
  it('fences an outside writer and serializes replacement with appends', async () => {
    const { transcriptPath, lease } = await fixture();
    const original = await lease.readTranscript();
    const records = parseMessageGroupTranscript(original);
    const replacement: ChatRecord = { ...records[0]!, uuid: 'replacement' };
    const text = `${JSON.stringify(replacement)}\n`;
    await Promise.all([
      lease.replaceTranscript(
        text,
        createHash('sha256').update(original).digest('hex'),
      ),
      lease.appendJsonLine({
        ...replacement,
        uuid: 'appended',
        parentUuid: 'replacement',
      }),
    ]);
    expect(
      parseMessageGroupTranscript(await lease.readTranscript()).map(
        (record) => record.uuid,
      ),
    ).toEqual(['replacement', 'appended']);
    await fs.appendFile(transcriptPath, '{"foreign":true}\n');
    const foreign = await fs.readFile(transcriptPath, 'utf8');
    await expect(
      lease.replaceTranscript(
        text,
        createHash('sha256').update(foreign).digest('hex'),
      ),
    ).rejects.toBeInstanceOf(SessionTranscriptChangedError);
    expect(await fs.readFile(transcriptPath, 'utf8')).toBe(foreign);
  });
});

// 【補足】削除したプロンプトに属するテレメトリ（hook の実行記録や API 応答本文）が、削除処理の
// 前・読み込み中・置き換え中・後のどのタイミングで遅れて届いても、ファイルに残らないこと。
// 削除したはずの内容（'private deleted response'）が後から復活するとプライバシー上の問題になるため。
// read / replace のタイミングは、リースのメソッドを 1 回だけ差し替えて途中で late() を呼ぶことで再現する。
// 残すべきプロンプトのテレメトリ（'retained response'）は残り、連鎖に欠けが無いことも確認する。
it.each(['before', 'read', 'replace', 'after'] as const)(
  'removes late telemetry owned by the deleted prompt arriving %s deletion',
  async (phase) => {
    const { recorder, lease, transcriptPath } = await fixture();
    recorder.recordUserMessage(
      'keep',
      undefined,
      undefined,
      'api-kept',
      'daemon-kept',
    );
    const catalog = await recorder.getMessageGroups();
    const late = () => {
      recorder.recordUiTelemetryEvent({
        v: 1,
        kind: 'hook',
        'event.name': 'hook_lifecycle',
        executionId: 'deleted-hook-execution',
        runtimeId: 'runtime',
        sessionId: 'session',
        promptId: 'api-first',
        agentId: null,
        eventName: 'Stop',
        hookType: 'command',
        source: 'project',
        name: 'safe',
        startedAt: 1,
        phase: 'ended',
        endedAt: 2,
        durationMs: 1,
        outcome: 'success',
      });
      recorder.recordUiTelemetryEvent({
        ...new ApiResponseEvent(
          'response',
          'model',
          1,
          'api-first',
          undefined,
          undefined,
          'private deleted response',
        ),
        'event.name': EVENT_API_RESPONSE,
      } as UiEvent);
    };
    if (phase === 'before') late();
    if (phase === 'read') {
      const read = lease.readTranscript.bind(lease);
      vi.spyOn(lease, 'readTranscript').mockImplementationOnce(async () => {
        late();
        return read();
      });
    }
    if (phase === 'replace') {
      const replace = lease.replaceTranscript.bind(lease);
      vi.spyOn(lease, 'replaceTranscript').mockImplementationOnce(
        async (...args) => {
          late();
          return replace(...args);
        },
      );
    }
    await recorder.deleteMessageGroups({
      snapshot: catalog.snapshot,
      groupIds: [catalog.groups[0]!.id],
    });
    if (phase === 'after') late();
    recorder.recordUiTelemetryEvent({
      ...new ApiResponseEvent(
        'kept',
        'model',
        1,
        'api-kept',
        undefined,
        undefined,
        'retained response',
      ),
      'event.name': EVENT_API_RESPONSE,
    } as UiEvent);
    await recorder.flush();
    const text = await fs.readFile(transcriptPath, 'utf8');
    expect(text).not.toContain('private deleted response');
    expect(text).not.toContain('deleted-hook-execution');
    expect(text).toContain('retained response');
    expect(
      prepareTranscriptRecords(parseMessageGroupTranscript(text)).gaps,
    ).toEqual([]);
  },
);

// 【補足】会話圧縮（chat_compression）のチェックポイントを含む記録で削除しても、
// 圧縮チェックポイントの要約部分（summaryPrefixLength=2 と先頭 2 件の要約）が保たれること。
// 本物の LlmChat.compressFast()（思考パートなどを落とす高速圧縮）を実行して実際の記録を作っている。
// markApiHistoryPrompt は API 履歴のエントリにプロンプト ID を紐付け、削除対象の判定に使われる。
it('keeps the existing summary boundary through actual fast compression', async () => {
  const { recorder, config, transcriptPath } = await fixture();
  Object.assign(config, {
    isInteractive: () => false,
    getExperimentalZedIntegration: () => false,
    getClearContextOnIdle: () => ({
      toolResultsThresholdMinutes: 30,
      toolResultsNumToKeep: 1,
    }),
    getUsageStatisticsEnabled: () => false,
    getToolRegistry: () => undefined,
  });
  const summary: Content[] = [
    { role: 'user', parts: [{ text: 'preserved summary' }] },
    { role: 'model', parts: [{ text: 'Acknowledged.' }] },
  ];
  recorder.recordChatCompression({
    info: {
      originalTokenCount: 100,
      newTokenCount: 10,
      compressionStatus: CompressionStatus.COMPRESSED,
    },
    compressedHistory: summary,
    summaryPrefixLength: 2,
  });
  const input: Content = { role: 'user', parts: [{ text: 'keep' }] };
  markApiHistoryPrompt(input, 'api-kept');
  const reply: Content = {
    role: 'model',
    parts: [
      { text: 'thought '.repeat(100), thought: true },
      { text: 'answer' },
    ],
  };
  recorder.recordUserMessage(
    'keep',
    undefined,
    undefined,
    'api-kept',
    'daemon-kept',
  );
  recorder.recordAssistantTurn({ model: 'model', message: reply.parts! });
  const chat = new LlmChat(config, {}, [...summary, input, reply], recorder);
  expect(chat.compressFast().info.compressionStatus).toBe(
    CompressionStatus.COMPRESSED,
  );
  const catalog = await recorder.getMessageGroups();
  await recorder.deleteMessageGroups({
    snapshot: catalog.snapshot,
    groupIds: [catalog.groups[0]!.id],
  });
  const checkpoints = parseMessageGroupTranscript(
    await fs.readFile(transcriptPath, 'utf8'),
  ).filter((record) => record.subtype === 'chat_compression');
  for (const record of checkpoints) {
    const payload = record.systemPayload as {
      summaryPrefixLength: number;
      compressedHistory: Content[];
    };
    expect(payload.summaryPrefixLength).toBe(2);
    expect(payload.compressedHistory.slice(0, 2)).toEqual(summary);
  }
});

// 【補足】リース無しの従来型レコーダーで:
//   1. 一覧取得（読み込み）が失敗しても、リースは取得されず、書き込み権も持たず、記録は続けられる
//   2. 削除時のリース取得が SessionWriterUnavailableError（他プロセスが書き込み中など）で失敗しても、
//      記録は壊れず続けられ、書き込み失敗リスナー（failure）も呼ばれない
// 「読むだけ」「失敗した変更」が記録機能を巻き添えにしないことの確認。
it('does not acquire a lease or poison legacy recording on a failed listing', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-delete-read-'));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const config = {
    storage: { getProjectDir: () => root, getRuntimeBaseDir: () => root },
    isSessionWriterLeaseEnabled: () => false,
    getSessionId: () => 'session',
    getResumedSessionData: () => undefined,
    getProjectRoot: () => root,
    getCliVersion: () => 'test',
    getModel: () => 'model',
    getAuthType: () => undefined,
    getApprovalMode: () => ApprovalMode.DEFAULT,
  } as unknown as Config;
  const failure = vi.fn();
  const recorder = new ChatRecordingService(config, failure);
  cleanups.push(() => recorder.close().catch(() => undefined));
  recorder.recordUserMessage('before');
  await recorder.flush();
  const acquire = vi.spyOn(SessionWriterLease, 'acquire');
  const read = vi
    .spyOn(nodeFs.promises, 'readFile')
    .mockRejectedValueOnce(new Error('read failed'));
  await expect(recorder.getMessageGroups()).rejects.toThrow('read failed');
  read.mockRestore();
  expect(recorder.supportsMessageGroupDeletion()).toBe(true);
  expect(recorder.hasWriteOwnership()).toBe(false);
  recorder.recordUserMessage('after');
  await recorder.flush();
  expect((await recorder.getMessageGroups()).groups).toHaveLength(2);
  expect(acquire).not.toHaveBeenCalled();
  const catalog = await recorder.getMessageGroups();
  acquire.mockRejectedValueOnce(new SessionWriterUnavailableError());
  await expect(
    recorder.deleteMessageGroups({
      snapshot: catalog.snapshot,
      groupIds: [catalog.groups[0]!.id],
    }),
  ).rejects.toBeInstanceOf(SessionWriterUnavailableError);
  recorder.recordUserMessage('after rejected mutation');
  await recorder.flush();
  expect((await recorder.getMessageGroups()).groups).toHaveLength(3);
  expect(failure).not.toHaveBeenCalled();
});

// 【補足】全ユーザーメッセージを削除しても、「最後に使ったターン番号」（ここでは 42）を記録から復元できること。
// プロンプト ID は '<sessionId>########<ターン番号>' 形式で、再開時に次の番号を採番する。
// 番号の目印（watermark）まで消えると、再開後に番号が 1 から振り直され、ID が重複してしまう。
it('retains a turn watermark after all originals are physically removed', async () => {
  const { recorder, transcriptPath } = await fixture();
  recorder.recordUserMessage(
    'last turn',
    undefined,
    undefined,
    'session########42',
    'daemon-last',
  );
  const before = await recorder.getMessageGroups();
  await recorder.deleteMessageGroups({
    snapshot: before.snapshot,
    groupIds: before.groups.map((group) => group.id),
  });
  const records = parseMessageGroupTranscript(
    await fs.readFile(transcriptPath, 'utf8'),
  );
  expect(computeInitialTurnFromHistory(records, 'session')).toBe(42);
  expect(records.some((record) => record.type === 'user')).toBe(false);
});
