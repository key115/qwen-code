/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';
import { SessionAttachmentStore } from './sessionAttachments.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';

// 【補足】このファイルの役割: セッションの「ソース」（参照資料として紐付ける URL・添付ファイル等。
// core の services/session-sources.ts で定義）に関するブリッジ側の振る舞いの単体テスト。
// ブリッジ（packages/acp-bridge/src/session-control-plane.ts の getSessionSources / upsertSessionSource /
// removeSessionSource / branchSession）は、クライアント ID・添付の所有権・入力形式を自分で検証してから
// 子プロセス（エージェント）へ ACP 拡張メソッド `qwen/session/sources/*` を転送する。
// 検証点: スタンドアロンセッションの未有効化時の拒否、フォーク時のソースコピー（1 回だけ）と警告の扱い、
// 非同期の存在確認中にセッションが差し替わった場合の安全性、エラーの対応付け、子からの通知の検証。
// makeChannel() は偽のエージェント（handle.agent が呼び出しを記録）を持つインメモリのチャネルを作る。

// 【補足】テストで使う URL 型ソースの入力。`'url' as const` でリテラル型に固定している。
const link = {
  title: 'Requirements',
  locator: { type: 'url' as const, url: 'https://example.com/spec#part' },
};

describe('session source bridge', () => {
  // 【補足】スタンドアロンセッション（作成元 'standalone'）は、作業ディレクトリのバインドが解放
  // （有効化）されるまで、ソースの取得・追加・削除のすべてを working_directory_missing で拒否し、
  // 子プロセスには 1 件も転送しないことを検証する。Promise.allSettled は全 Promise の成否を待って
  // 結果の配列を返す（1 つが失敗しても他を待つ点が Promise.all と異なる）。
  it('blocks all source operations before standalone workspace activation', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const sessionId = 'standalone-sources';
    try {
      await bridge.restoreStandaloneSession('resume', {
        sessionId,
        workspaceCwd: WS_A,
      });
      const results = await Promise.allSettled([
        bridge.getSessionSources(sessionId),
        bridge.upsertSessionSource(sessionId, link, {}),
        bridge.removeSessionSource(sessionId, 'source-id', {}),
      ]);
      for (const result of results) {
        expect(result).toMatchObject({
          status: 'rejected',
          reason: { data: { errorKind: 'working_directory_missing' } },
        });
      }
      expect(
        handle.agent.extMethodCalls.filter(({ method }) =>
          method.startsWith('qwen/session/sources/'),
        ),
      ).toEqual([]);
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】セッションのフォーク（branchSession）時に、ソースのコピー要求 `qwen/session/sources/copy` が
  // ちょうど 1 回だけ送られることを 4 通りの組み合わせで検証する:
  // - persistedOnly: atRecordId 指定のフォーク。永続化だけでライブセッションとして復元しない（loadSession 0 回）
  // - attachmentRoot: 添付をディスクに保存する設定（sessionAttachmentsRoot）があるか
  // 添付 ID がコピー対象に含まれるのは、添付が新セッションへコピーされる（ディスク保存あり）か、
  // ライブ復元されるフォークの場合。永続化専用かつ保存先なしでは空配列になる。
  // 子が返した warnings はそのまま fork.sourceWarnings に載る。
  it.each([
    { persistedOnly: false, attachmentRoot: false },
    { persistedOnly: false, attachmentRoot: true },
    { persistedOnly: true, attachmentRoot: false },
    { persistedOnly: true, attachmentRoot: true },
  ])(
    'copies sources once for fork $persistedOnly / attachment storage $attachmentRoot',
    async ({ persistedOnly, attachmentRoot }) => {
      const root = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-source-fork-'),
      );
      const handle = makeChannel({
        extMethodImpl: (method) => {
          if (method === SERVE_CONTROL_EXT_METHODS.sessionBranch)
            return { newSessionId: 'fork-1', title: 'Fork' };
          if (method === 'qwen/session/sources/copy')
            return { warnings: ['One reference was omitted'] };
          return {};
        },
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        ...(attachmentRoot ? { sessionAttachmentsRoot: root } : {}),
      });
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        const attachment = await bridge.storeSessionAttachment(
          session.sessionId,
          Buffer.from('reference'),
          'text/plain',
          { clientId: session.clientId },
          'reference.txt',
        );
        const fork = await bridge.branchSession(session.sessionId, {
          ...(persistedOnly
            ? { atRecordId: '11111111-1111-4111-8111-111111111111' }
            : {}),
        });
        const copies = handle.agent.extMethodCalls.filter(
          ({ method }) => method === 'qwen/session/sources/copy',
        );
        expect(copies).toEqual([
          {
            method: 'qwen/session/sources/copy',
            params: {
              sessionId: session.sessionId,
              targetSessionId: 'fork-1',
              targetCwd: WS_A,
              attachmentIds:
                attachmentRoot || !persistedOnly
                  ? [attachment.attachmentId]
                  : [],
            },
          },
        ]);
        expect(fork.sourceWarnings).toEqual(['One reference was omitted']);
        expect(handle.agent.loadSessionCalls).toHaveLength(
          persistedOnly ? 0 : 1,
        );
      } finally {
        await bridge.shutdown();
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  // 【補足】ソースコピーの結果と警告の対応を検証する: 警告なしの成功なら sourceWarnings プロパティ自体を
  // 付けない。sourceError が返った場合は、エラーの種類にかかわらず内部詳細を出さない汎用メッセージ
  // 'Session sources could not be copied.' 1 件に置き換える（フォーク自体は成功扱い）。
  it.each([
    { result: { warnings: [] }, warning: false },
    {
      result: { sourceError: { code: 'source_persistence_unavailable' } },
      warning: true,
    },
    { result: { sourceError: { code: 'invalid_source' } }, warning: true },
  ])(
    'preserves fork source-copy warning semantics for $result',
    async ({ result, warning }) => {
      const handle = makeChannel({
        extMethodImpl: (method) => {
          if (method === SERVE_CONTROL_EXT_METHODS.sessionBranch)
            return { newSessionId: 'fork-1', title: 'Fork' };
          if (method === 'qwen/session/sources/copy') return result;
          return {};
        },
      });
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        const fork = await bridge.branchSession(session.sessionId, {
          atRecordId: '11111111-1111-4111-8111-111111111111',
        });
        if (warning)
          expect(fork.sourceWarnings).toEqual([
            'Session sources could not be copied.',
          ]);
        else expect(fork).not.toHaveProperty('sourceWarnings');
      } finally {
        await bridge.shutdown();
      }
    },
  );

  // 【補足】競合状態（race condition）のテスト。添付型ソースの upsert は添付一覧（SessionAttachmentStore.list）を
  // 非同期に確認するが、その待機中にセッションが閉じられ、同じ ID で新しいセッション（別のチャネル）に
  // 差し替わった場合、古い要求を新しい所有者へ送ってはならない。手順:
  // 1. list をスパイして、呼ばれたら started() で通知し、release を呼ぶまで保留する Promise を返す。
  // 2. 保留中に closeSession → 同じワークスペースで spawnOrAttach（同じ sessionId が再利用される）。
  // 3. release で一覧を返すと、ブリッジは byId のエントリが入れ替わったことを検出して SessionNotFoundError。
  // 4. どのチャネルにも `qwen/session/sources/upsert` が送られていないことを確認する。
  // 【補足】`mutation.catch(...)` を先に付けておくのは、reject が未処理（unhandled rejection）扱いになるのを防ぐため。
  it('never sends an attachment mutation to a replaced owner after the existence check', async () => {
    const handles: Array<ReturnType<typeof makeChannel>> = [];
    const bridge = makeBridge({
      channelFactory: async () => {
        const handle = makeChannel();
        handles.push(handle);
        return handle.channel;
      },
    });
    const original = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    let release!: (
      value: Awaited<ReturnType<SessionAttachmentStore['list']>>,
    ) => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    const list = vi
      .spyOn(SessionAttachmentStore.prototype, 'list')
      .mockImplementationOnce(() => {
        started();
        return new Promise((resolve) => {
          release = resolve;
        });
      });
    try {
      const mutation = bridge.upsertSessionSource(
        original.sessionId,
        {
          title: 'Old attachment',
          locator: { type: 'attachment', attachmentId: 'original.txt' },
        },
        { clientId: original.clientId },
      );
      const rejected = mutation.catch((error: unknown) => error);
      await waiting;
      await bridge.closeSession(original.sessionId, {
        clientId: original.clientId,
      });
      const replacement = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(replacement.sessionId).toBe(original.sessionId);
      release([
        {
          type: 'resource',
          attachmentId: 'original.txt',
          mimeType: 'text/plain',
          size: 1,
        },
      ]);
      expect(await rejected).toMatchObject({ name: 'SessionNotFoundError' });
      expect(
        handles.some((handle) =>
          handle.agent.extMethodCalls.some(
            (call) => call.method === 'qwen/session/sources/upsert',
          ),
        ),
      ).toBe(false);
    } finally {
      list.mockRestore();
      await bridge.shutdown();
    }
  });

  // 【補足】子プロセスが JSON-RPC のエラー応答ではなく、正常応答の中に `sourceError`（code と message）を
  // 入れて返した場合でも、ブリッジがそれを code / message を持つ例外に変換して reject することを検証する。
  it('maps private source errors without requiring raw-payload RPC errors', async () => {
    const handle = makeChannel({
      extMethodImpl: () => ({
        sourceError: {
          code: 'source_persistence_unavailable',
          message: 'Source metadata could not be persisted',
        },
      }),
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    try {
      await expect(
        bridge.upsertSessionSource(session.sessionId, link, {
          clientId: session.clientId,
        }),
      ).rejects.toMatchObject({
        code: 'source_persistence_unavailable',
        message: 'Source metadata could not be persisted',
      });
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】正常系では list / upsert / remove が対応する拡張メソッドとして、正しい sessionId 付きで
  // 子へ転送されることを確認する。続いてブリッジ側の事前検証で弾かれるケースを確認する:
  // 他クライアントの ID → InvalidClientIdError、クライアント ID なし → client_id_required、
  // 存在しない添付 → source_attachment_not_found、余計なフィールド付きの入力 → invalid_source。
  // 最後に、拒否された要求は子へ 1 件も転送されていない（転送は正常系の 3 件のみ）ことを確認する。
  // 【補足】`as typeof link` は型アサーション（Java のキャストに近いが実行時の検査は無い）で、
  // 不正な入力をわざと型チェックを通して渡すために使っている。
  it('forwards to the bound child and validates clients and attachment ownership first', async () => {
    const handle = makeChannel({
      extMethodImpl: (_method, params) => ({
        revision: 3,
        sources: [],
        input: params['input'],
      }),
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const context = { clientId: session.clientId };
    try {
      await expect(
        bridge.getSessionSources(session.sessionId, context),
      ).resolves.toMatchObject({ revision: 3 });
      await expect(
        bridge.upsertSessionSource(session.sessionId, link, context),
      ).resolves.toMatchObject({ input: link });
      await expect(
        bridge.removeSessionSource(session.sessionId, 'source-1', context),
      ).resolves.toMatchObject({ revision: 3 });
      const methods = handle.agent.extMethodCalls.filter((call) =>
        call.method.startsWith('qwen/session/sources/'),
      );
      expect(methods.map((call) => call.method)).toEqual([
        'qwen/session/sources/list',
        'qwen/session/sources/upsert',
        'qwen/session/sources/remove',
      ]);
      expect(
        methods.every((call) => call.params['sessionId'] === session.sessionId),
      ).toBe(true);
      await expect(
        bridge.upsertSessionSource(session.sessionId, link, {
          clientId: 'foreign',
        }),
      ).rejects.toMatchObject({ name: 'InvalidClientIdError' });
      await expect(
        bridge.upsertSessionSource(session.sessionId, link, {}),
      ).rejects.toMatchObject({ data: { errorKind: 'client_id_required' } });
      await expect(
        bridge.upsertSessionSource(
          session.sessionId,
          {
            title: 'Unknown',
            locator: { type: 'attachment', attachmentId: 'unknown.txt' },
          },
          context,
        ),
      ).rejects.toMatchObject({
        data: { errorKind: 'source_attachment_not_found' },
      });
      await expect(
        bridge.upsertSessionSource(
          session.sessionId,
          { ...link, extra: true } as typeof link,
          context,
        ),
      ).rejects.toMatchObject({ code: 'invalid_source' });
      expect(
        handle.agent.extMethodCalls.filter((call) =>
          call.method.startsWith('qwen/session/sources/'),
        ),
      ).toHaveLength(3);
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】同じセッションに保存済みの添付を参照するソースは受け入れて子へ転送するが、ブリッジは
  // 添付の中身を読まず、メタデータ（attachmentId）だけを渡すことを検証する。その副作用として
  // セッションの成果物（artifacts）が作られていないことも確認する。
  it('forwards accepted same-session attachment metadata without reading its contents', async () => {
    const handle = makeChannel({
      extMethodImpl: (_method, params) => ({
        revision: 1,
        input: params['input'],
      }),
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const context = { clientId: session.clientId };
    try {
      const attachment = await bridge.storeSessionAttachment(
        session.sessionId,
        Buffer.from('reference'),
        'text/plain',
        context,
        'reference.txt',
      );
      const input = {
        title: 'Reference',
        locator: {
          type: 'attachment' as const,
          attachmentId: attachment.attachmentId,
        },
      };
      await expect(
        bridge.upsertSessionSource(session.sessionId, input, context),
      ).resolves.toMatchObject({ input });
      expect(
        (await bridge.getSessionArtifacts(session.sessionId)).artifacts,
      ).toEqual([]);
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】子からの通知 `qwen/notify/session/sources-changed` のうち、別セッション宛て（foreign）や
  // 不正な revision（負数）は捨て、正しいものだけをセッションのイベント（source_changed）として
  // ライブジャーナルに発行することを検証する。クライアントはこのイベントを受けてソース一覧を取り直す。
  // 通知の処理は bridgeClient.ts の extNotification が担う。
  it('drops foreign and malformed child notifications and publishes a metadata invalidation', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    try {
      await handle.agentConnection.extNotification(
        'qwen/notify/session/sources-changed',
        { sessionId: 'foreign', revision: 1 },
      );
      await handle.agentConnection.extNotification(
        'qwen/notify/session/sources-changed',
        { sessionId: session.sessionId, revision: -1 },
      );
      await handle.agentConnection.extNotification(
        'qwen/notify/session/sources-changed',
        { sessionId: session.sessionId, revision: 2 },
      );
      // The following RPC waits behind the notifications on the same transport.
      // 次の RPC は同じ通信路上で通知の後ろに並ぶので、これを待てば通知がすべて処理済みになる。
      await bridge.getSessionSources(session.sessionId);
      const sources = bridge
        .getSessionReplaySnapshot(session.sessionId)
        ?.liveJournal.filter((event) => event.type === 'source_changed');
      expect(sources).toHaveLength(1);
      expect(sources?.[0]?.data).toEqual({
        sessionId: session.sessionId,
        revision: 2,
      });
    } finally {
      await bridge.shutdown();
    }
  });
});
