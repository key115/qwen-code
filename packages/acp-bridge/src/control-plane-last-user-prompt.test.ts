/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { makeBridge, makeChannel } from './internal/testUtils.js';

// 【補足】このファイルの役割: セッション制御プレーン（session-control-plane.ts）が
// 「最後にユーザーがプロンプトを送った時刻（last user prompt time）」のキャッシュを
// 正しく更新・破棄するかを検証する統合寄りの単体テスト。
// - 子プロセス（エージェント）からの `qwen/notify/session/last-user-prompt` 通知は
//   bridgeClient.ts の通知ハンドラーで受け取られ、session-control-plane.ts のコールバック経由で
//   SessionService.setLastUserPromptAt()（packages/core/src/services/sessionService.ts）に保存される。
// - セッション登録時には setLastUserPromptAt(id, undefined) で古い（warm な）キャッシュを捨てる。
// 実ファイルシステム上の一時ディレクトリにトランスクリプト（.jsonl）を書き、本物の SessionService で読み返す。

// 【補足】テストで使う固定のセッション ID と、プロンプト時刻（ISO 8601 文字列）。
// FIRST: トランスクリプトに最初から書かれている時刻 / NOTIFIED: 通知で届く時刻 /
// SECOND: セッション登録後にトランスクリプトへ追記する時刻。
const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';
const FIRST_PROMPT = '2026-01-01T00:00:00.000Z';
const NOTIFIED_PROMPT = '2026-02-02T00:00:00.000Z';
const SECOND_PROMPT = '2026-03-03T00:00:00.000Z';

describe('session control plane last user prompt memory', () => {
  let runtimeBaseDir: string;
  let workspaceCwd: string;
  let transcriptPath: string;

  // 【補足】各テストごとに一時ディレクトリを作り、Storage.getProjectDir() が返すプロジェクト
  // ディレクトリ配下の chats/<sessionId>.jsonl をトランスクリプトの置き場所とする
  // （本番の SessionService が読みにいくのと同じパス）。
  beforeEach(async () => {
    runtimeBaseDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-control-plane-prompt-'),
    );
    workspaceCwd = path.join(runtimeBaseDir, 'workspace');
    await fs.mkdir(workspaceCwd, { recursive: true });
    transcriptPath = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
      `${SESSION_ID}.jsonl`,
    );
    await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(runtimeBaseDir, { recursive: true, force: true });
  });

  // 【補足】トランスクリプトの 1 行（JSON Lines 形式）を作る。type: 'user' かつ
  // provenance: 'real_user' の行が「実際のユーザープロンプト」として最終時刻の算出対象になる。
  function record(uuid: string, timestamp: string): string {
    return `${JSON.stringify({
      uuid,
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp,
      type: 'user',
      provenance: 'real_user',
      cwd: workspaceCwd,
      message: { role: 'user', parts: [{ text: uuid }] },
    })}\n`;
  }

  async function writeFirstPrompt(): Promise<void> {
    await fs.writeFile(transcriptPath, record('u1', FIRST_PROMPT));
  }

  // 【補足】偽のエージェント接続（makeChannel）と、それを使うブリッジ（makeBridge）を作る。
  // newSessionImpl は _meta['qwen-code/sessionId'] をそのまま sessionId として返すので、
  // spawnOrAttach() で指定した SESSION_ID がそのまま使われる。
  // handle.agentConnection を使うと、エージェント側から通知を送る動作を再現できる。
  function bridgeForSession() {
    const handle = makeChannel({
      newSessionImpl: (request) => ({
        sessionId: String(request._meta?.['qwen-code/sessionId']),
      }),
    });
    const bridge = makeBridge({
      boundWorkspace: workspaceCwd,
      artifactSnapshotRuntimeBaseDir: runtimeBaseDir,
      channelFactory: async () => handle.channel,
    });
    return { bridge, handle };
  }

  // 【補足】呼ぶたびに新しい SessionService を作る。インスタンス内の状態ではなく、
  // プロセス間で共有されるキャッシュ（shared prompt-time cache）を読んでいることを確かめるため。
  function service(): SessionService {
    return new SessionService(workspaceCwd, { runtimeBaseDir });
  }

  // 【補足】検証内容: エージェント（子プロセス）から last-user-prompt 通知が届くと、デーモン側が
  // その時刻を共有キャッシュへ書き込むこと。preferCache: true で読むと、トランスクリプトの
  // 内容（FIRST_PROMPT）ではなく通知の時刻（NOTIFIED_PROMPT）が返るはず。
  it('persists a child notification into the shared prompt-time cache', async () => {
    await writeFirstPrompt();
    const { bridge, handle } = bridgeForSession();
    try {
      const session = await bridge.spawnOrAttach({
        workspaceCwd,
        sessionId: SESSION_ID,
      });
      expect(session.sessionId).toBe(SESSION_ID);
      expect(await service().getLastUserPromptAt(SESSION_ID)).toBe(
        FIRST_PROMPT,
      );

      await handle.agentConnection.extNotification(
        'qwen/notify/session/last-user-prompt',
        { v: 1, sessionId: SESSION_ID, timestamp: NOTIFIED_PROMPT },
      );

      // The notification is one-way, so wait for the daemon-side write to
      // land in the shared cache before reading it back.
      //
      // 日本語
      // 通知は一方向（応答を返さない）なので、デーモン側の書き込みが共有キャッシュに反映されるのを
      // 待ってから読み返す。
      // 【補足】vi.waitFor() はコールバックが例外を投げなくなるまで一定間隔で再試行する。
      await vi.waitFor(async () => {
        expect(
          await service().getLastUserPromptAt(SESSION_ID, 'active', {
            preferCache: true,
          }),
        ).toBe(NOTIFIED_PROMPT);
      });
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】検証内容: セッション ID がブリッジに登録されると、それ以前に温まっていた（warm な）
  // キャッシュ値が破棄されること。登録後にトランスクリプトへ追記した SECOND_PROMPT が
  // preferCache: true でも返る＝古い FIRST_PROMPT のキャッシュが残っていないことを確認する。
  // 破棄されないと、制御プレーン経由で再開したセッションの最終プロンプト時刻が古いまま表示される。
  it('drops a warm prompt time when the session id is registered', async () => {
    await writeFirstPrompt();
    expect(await service().getLastUserPromptAt(SESSION_ID)).toBe(FIRST_PROMPT);

    const { bridge } = bridgeForSession();
    try {
      await bridge.spawnOrAttach({ workspaceCwd, sessionId: SESSION_ID });
      await fs.appendFile(transcriptPath, record('u2', SECOND_PROMPT));
      expect(
        await service().getLastUserPromptAt(SESSION_ID, 'active', {
          preferCache: true,
        }),
      ).toBe(SECOND_PROMPT);
    } finally {
      await bridge.shutdown();
    }
  });
});
