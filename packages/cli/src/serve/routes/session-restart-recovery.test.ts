/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `POST /sessions/recovery`（./session.ts の registerSessionRoutes 内で定義）の単体テスト。
// このルートは「デーモン再起動（クラッシュ・シャットダウン）で中断されたセッション」を、指定ワークスペース群から
// 探して返す読み取り専用のバッチ API。判定の中心は ../restart-recovery-scan.ts の scanRestartRecoveries() で、
// 各セッションのプロンプト台帳（prompt ledger: 受付 in_flight と終端 terminal を追記する JSONL）の最新状態から
// 「in_flight のまま」や「daemon_shutdown 等のライフサイクル起因のエラー終了」を中断と見なす。
// その上でルートは次を行い、ここで検証している:
//  - 機械所有（sourceType: 'agent' / 'agent-host'）のセッションを除外する。出自（source）が判定できない
//    （トランスクリプト末尾が壊れている等）ものも安全側に倒して除外する
//  - 除外の後で上限（200 件）を適用し、truncated を付ける。メタデータ読み込みは最大 4 並列
//  - 実行中プロンプトがある、アーカイブ済み、期間外（既定 24 時間・上限 30 日）のセッションを除外する
//  - ワークスペースごとのエラー（未登録 404 / ランタイム利用不可 503 / 非信頼 403 / 読み込み失敗 500）を
//    応答全体は 200 のまま、メンバー単位のエラーとして返す。プライマリへのフォールバックはしない
// SessionService とファイルは一時ディレクトリ上の本物、ACP ブリッジは getSessionSummary だけのスタブ。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionService, type ChatRecord } from '@qwen-code/qwen-code-core';
import { parseLineTolerantWithIntegrity } from '@qwen-code/qwen-code-core/utils/jsonl-utils.js';
import {
  appendPromptLedgerRecord,
  type PromptLedgerRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import { registerSessionRoutes } from './session.js';

// 【補足】各テストで作った一時ディレクトリを記録し、afterEach でまとめて削除する。
// vi.restoreAllMocks() は vi.spyOn で差し替えたプロトタイプメソッドを元に戻す。
// `roots.splice(0)` は配列を空にしつつ取り出した要素を返すイディオム。
const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

interface Fixture {
  runtime: WorkspaceRuntime;
  primaryRuntime?: WorkspaceRuntime;
  primaryBridge?: AcpSessionBridge;
  app: express.Express;
  registry: ReturnType<typeof createWorkspaceRegistry>;
  sessionService: SessionService;
  seed(
    sessionId: string,
    records: readonly PromptLedgerRecord[],
    cwd?: string,
    recordSessionId?: string,
    sourceType?: string,
  ): void;
}

// 【補足】テスト環境を構築する:
//  - 一時ディレクトリ下にワークスペースとランタイム基点ディレクトリを作る
//  - 対象ランタイムのブリッジは getSessionSummary が SessionNotFoundError を投げる（＝生存セッションなし、
//    コールド状態）スタブ
//  - primary=false のときは別のプライマリランタイム（そのブリッジは channel 由来の生存セッションを返す）も登録し、
//    「セカンダリが使えないときにプライマリへ誤ってフォールバックしないか」を検証できるようにする
//  - seed(): トランスクリプト（任意で session_source レコード + ユーザー発話 1 件）と台帳レコードを書き込む。
//    recordSessionId でレコード内のセッション ID をファイル名と変えられ、sourceType で出自を指定できる
function makeFixture(trusted = true, primary = true): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), 'session-restart-recovery-'));
  roots.push(root);
  const workspaceDir = path.join(root, 'workspace');
  const runtimeBaseDir = path.join(root, 'runtime');
  mkdirSync(workspaceDir, { recursive: true });
  const runtime = {
    workspaceId: randomUUID(),
    workspaceCwd: workspaceDir,
    sessionRuntimeBaseDir: runtimeBaseDir,
    primary,
    trusted,
    bridge: {
      getSessionSummary: vi.fn(() => {
        throw new SessionNotFoundError('cold');
      }),
    } as unknown as AcpSessionBridge,
    routeFileSystemFactory: {
      forRequest: vi.fn(),
      assertCanWrite: vi.fn(),
    } as WorkspaceFileSystemFactory,
  } as WorkspaceRuntime;
  const sessionService = new SessionService(workspaceDir, { runtimeBaseDir });
  const app = express();
  const primaryBridge = {
    getSessionSummary: vi.fn(() => ({
      sourceType: 'channel',
      hasActivePrompt: false,
      pendingPromptCount: 0,
    })),
  } as unknown as AcpSessionBridge;
  const primaryRuntime = {
    ...runtime,
    workspaceId: randomUUID(),
    workspaceCwd: path.join(root, 'primary'),
    primary: true as const,
    bridge: primaryBridge,
  };
  const registry = createWorkspaceRegistry(
    primary ? [runtime] : [primaryRuntime, runtime],
  );
  app.use(express.json());
  registerSessionRoutes(app, {
    boundWorkspace: workspaceDir,
    bridge: runtime.bridge,
    workspaceRegistry: registry,
    archiveCoordinator: {
      runSharedMany: async (_sessionIds, fn) => await fn(),
    } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
    mutate: () => (_req, _res, next) => next(),
    sendBridgeError: (res: Response, err: unknown) => {
      res.status(500).json({
        error: 'test bridge error',
        detail:
          err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      });
    },
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });
  return {
    runtime,
    ...(primary ? {} : { primaryRuntime, primaryBridge }),
    app,
    registry,
    sessionService,
    seed(
      sessionId,
      records,
      cwd = workspaceDir,
      recordSessionId = sessionId,
      sourceType,
    ) {
      const transcriptPath = path.join(
        path.dirname(sessionService.getPromptLedgerPath(sessionId)),
        `${sessionId}.jsonl`,
      );
      mkdirSync(path.dirname(transcriptPath), { recursive: true });
      if (sourceType !== undefined) {
        writeFileSync(
          transcriptPath,
          `${JSON.stringify({
            uuid: 'source-1',
            parentUuid: null,
            sessionId,
            timestamp: new Date().toISOString(),
            type: 'system',
            subtype: 'session_source',
            systemPayload: { sourceType },
            cwd,
            version: '1.0.0',
          })}\n`,
          'utf8',
        );
      }
      const record: ChatRecord = {
        uuid: 'u1',
        parentUuid: null,
        sessionId: recordSessionId,
        timestamp: new Date().toISOString(),
        type: 'user',
        provenance: 'real_user',
        cwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'hello' }] },
      };
      writeFileSync(transcriptPath, `${JSON.stringify(record)}\n`, {
        encoding: 'utf8',
        flag: 'a',
      });
      const ledgerPath = sessionService.getPromptLedgerPath(sessionId);
      for (const ledgerRecord of records) {
        appendPromptLedgerRecord(ledgerPath, ledgerRecord);
      }
    },
  };
}

// 【補足】台帳レコードのヘルパー。inFlight は「受付済み・未完了」、terminal は終端
// （completed / error / interrupted、error の場合は code に daemon_shutdown 等の理由）を表す。
function inFlight(promptId: string, at: number): PromptLedgerRecord {
  return { v: 1, promptId, state: 'in_flight', at };
}

function terminal(
  promptId: string,
  at: number,
  outcome: 'completed' | 'error' | 'interrupted',
  code?: string,
): PromptLedgerRecord {
  return {
    v: 1,
    promptId,
    terminal: outcome,
    ...(code === undefined ? {} : { code }),
    at,
  };
}

describe('POST /sessions/recovery', () => {
  // 【補足】機械所有の出自（agent / agent-host）を持つセッションは中断していても一覧から除外し、
  // 通常（channel）のセッションは残すことを検証する。出自は先頭のメタデータから判定できるので、
  // 重い getSessionListItem（一覧項目の構築）は呼ばないことも確認する。
  it.each(['agent', 'agent-host'])(
    'omits hidden %s sessions but retains an ordinary session',
    async (sourceType) => {
      const sessionListItemSpy = vi.spyOn(
        SessionService.prototype,
        'getSessionListItem',
      );
      const fixture = makeFixture();
      const ordinary = randomUUID();
      fixture.seed(
        ordinary,
        [inFlight('p1', Date.now() - 1)],
        undefined,
        undefined,
        'channel',
      );
      fixture.seed(
        randomUUID(),
        [inFlight('p1', Date.now())],
        undefined,
        undefined,
        sourceType,
      );

      const response = await request(fixture.app)
        .post('/sessions/recovery')
        .send({ workspaces: [fixture.runtime.workspaceId] });

      expect(response.status).toBe(200);
      expect(
        response.body.workspaces[0].items.map(
          (item: { sessionId: string }) => item.sessionId,
        ),
      ).toEqual([ordinary]);
      expect(sessionListItemSpy).not.toHaveBeenCalled();
    },
  );

  // 【補足】永続化された出自（'default'）が通常でも、ブリッジ上の生存セッションの出自が 'agent' なら除外する。
  // 永続側と生存側の出自を独立に確認し、どちらかが非表示対象なら除外することを検証する。
  it('checks the live source independently of the persisted source', async () => {
    const fixture = makeFixture();
    const ordinary = randomUUID();
    const hidden = randomUUID();
    fixture.seed(
      ordinary,
      [inFlight('p1', Date.now() - 1)],
      undefined,
      undefined,
      'default',
    );
    fixture.seed(
      hidden,
      [inFlight('p1', Date.now())],
      undefined,
      undefined,
      'default',
    );
    vi.mocked(fixture.runtime.bridge.getSessionSummary).mockImplementation(
      (sessionId) =>
        ({
          sessionId,
          sourceType: sessionId === hidden ? 'agent' : 'channel',
          hasActivePrompt: false,
          pendingPromptCount: 0,
        }) as ReturnType<AcpSessionBridge['getSessionSummary']>,
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([
      expect.objectContaining({ sessionId: ordinary }),
    ]);
  });

  // 【補足】トランスクリプト末尾に壊れた JSON 行がある（出自を確定できない）場合は、安全側に倒して除外することを検証する。
  it('omits a session when the persisted source is indeterminate', async () => {
    const fixture = makeFixture();
    const hidden = randomUUID();
    fixture.seed(
      hidden,
      [inFlight('p1', Date.now())],
      undefined,
      undefined,
      'agent',
    );
    writeFileSync(
      path.join(
        path.dirname(fixture.sessionService.getPromptLedgerPath(hidden)),
        `${hidden}.jsonl`,
      ),
      '{torn-json\n',
      { encoding: 'utf8', flag: 'a' },
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([]);
  });

  // 【補足】先頭のメタデータ部分の後ろ（9 件の履歴の後）に途中で切れた session_source レコードがある場合も、
  // 末尾の整合性チェックで出自不明と判定し除外することを検証する。
  it('omits a session with a torn source record after the metadata head', async () => {
    const fixture = makeFixture();
    const hidden = randomUUID();
    fixture.seed(hidden, [inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(fixture.sessionService.getPromptLedgerPath(hidden)),
      `${hidden}.jsonl`,
    );
    const history = Array.from({ length: 9 }, (_, index) =>
      JSON.stringify({
        uuid: `history-${index}`,
        parentUuid: null,
        sessionId: hidden,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: fixture.runtime.workspaceCwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'history' }] },
      }),
    ).join('\n');
    writeFileSync(
      transcriptPath,
      `${history}\n{"type":"system","subtype":"session_source","systemPayload":{"sourceType":"agent"\n`,
      { encoding: 'utf8', flag: 'a' },
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([]);
  });

  // 【補足】レコードが subtype の途中（"subtype":"se）で切れていて種類すら判別できない場合も除外する。
  it('omits a session whose source record is torn before its subtype', async () => {
    const fixture = makeFixture();
    const hidden = randomUUID();
    fixture.seed(hidden, [inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(fixture.sessionService.getPromptLedgerPath(hidden)),
      `${hidden}.jsonl`,
    );
    const history = Array.from({ length: 9 }, (_, index) =>
      JSON.stringify({
        uuid: `history-${index}`,
        parentUuid: null,
        sessionId: hidden,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: fixture.runtime.workspaceCwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'history' }] },
      }),
    ).join('\n');
    writeFileSync(
      transcriptPath,
      `${history}\n{"type":"system","subtype":"se`,
      {
        encoding: 'utf8',
        flag: 'a',
      },
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([]);
  });

  // 【補足】改行なしで 2 つの完全なレコードが連結された行（glued line）は、寛容なパーサー
  // （parseLineTolerantWithIntegrity）で完全に解析できるので「壊れていない」と扱い、セッションを残すことを検証する。
  // テスト内で先にパーサーの結果（complete: true、2 件）を確認し、前提が成り立っていることを保証している。
  it('keeps a source-less session with canonical glued tail records', async () => {
    const fixture = makeFixture();
    const ordinary = randomUUID();
    fixture.seed(ordinary, [inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(fixture.sessionService.getPromptLedgerPath(ordinary)),
      `${ordinary}.jsonl`,
    );
    const serialized = [0, 1].map((index) =>
      JSON.stringify({
        uuid: `canonical-glued-${index}`,
        parentUuid: null,
        sessionId: ordinary,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: fixture.runtime.workspaceCwd,
        version: '1.0.0',
        message: {
          role: 'user',
          parts: [{ text: `canonical glued history ${index}` }],
        },
      }),
    );
    const gluedLine = serialized.join('');
    const parsed = parseLineTolerantWithIntegrity(gluedLine, transcriptPath);
    expect(parsed.complete).toBe(true);
    expect(parsed.records).toHaveLength(2);
    writeFileSync(transcriptPath, `${gluedLine}\n`, {
      encoding: 'utf8',
      flag: 'a',
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([
      expect.objectContaining({ sessionId: ordinary }),
    ]);
  });

  // 【補足】途中で切れたレコードが末尾チェック用のウィンドウ（64 KiB）全体にまたがる（70 KiB）場合、
  // 1 つ手前のウィンドウでレコード境界を探して検証し、不完全なので除外することを検証する。
  it('omits a session when a torn record spans the whole tail window', async () => {
    const fixture = makeFixture();
    const hidden = randomUUID();
    fixture.seed(hidden, [inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(fixture.sessionService.getPromptLedgerPath(hidden)),
      `${hidden}.jsonl`,
    );
    const history = Array.from({ length: 12 }, (_, index) =>
      JSON.stringify({
        uuid: `history-${index}`,
        parentUuid: null,
        sessionId: hidden,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: fixture.runtime.workspaceCwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'history' }] },
      }),
    ).join('\n');
    const tornTail = '{"type":"system","subtype":"se' + 'x'.repeat(70 * 1024);
    expect(Buffer.byteLength(tornTail)).toBeGreaterThan(64 * 1024);
    writeFileSync(transcriptPath, `${history}\n${tornTail}`, {
      encoding: 'utf8',
      flag: 'a',
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([]);
  });

  // 【補足】上と同様だが末尾に改行がある形。先頭の切れた部分を捨てた後に完全なレコードが残らない場合も、
  // 手前のウィンドウで境界を探して不完全と判定し除外する。
  it('omits a session when a clipped tail leaves no complete record', async () => {
    const fixture = makeFixture();
    const torn = randomUUID();
    fixture.seed(torn, [inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(fixture.sessionService.getPromptLedgerPath(torn)),
      `${torn}.jsonl`,
    );
    const history = Array.from({ length: 12 }, (_, index) =>
      JSON.stringify({
        uuid: `history-${index}`,
        parentUuid: null,
        sessionId: torn,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: fixture.runtime.workspaceCwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'history' }] },
      }),
    ).join('\n');
    const tornTail = '{"type":"system","subtype":"se' + 'x'.repeat(70 * 1024);
    expect(Buffer.byteLength(tornTail)).toBeGreaterThan(64 * 1024);
    // Keep a trailing empty line after the clipped prefix's shift.
    // 途中で切れた先頭部分を捨てた（shift した）後に、末尾の空行が残るようにする。
    writeFileSync(transcriptPath, `${history}\n${tornTail}\n`, {
      encoding: 'utf8',
      flag: 'a',
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([]);
  });

  // 【補足】64 KiB を超える大きな最終レコードでも、完全で改行で終わっていれば、手前のウィンドウで
  // 境界を見つけて完全と判定し、セッションを残すことを検証する（大きいだけで誤って除外しない）。
  it('keeps a complete large final record followed by a newline', async () => {
    const fixture = makeFixture();
    const ordinary = randomUUID();
    fixture.seed(ordinary, [inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(fixture.sessionService.getPromptLedgerPath(ordinary)),
      `${ordinary}.jsonl`,
    );
    const largeRecord = JSON.stringify({
      uuid: 'complete-large-record',
      parentUuid: null,
      sessionId: ordinary,
      timestamp: new Date().toISOString(),
      type: 'user',
      cwd: fixture.runtime.workspaceCwd,
      version: '1.0.0',
      message: {
        role: 'user',
        parts: [{ text: 'complete-' + 'y'.repeat(70 * 1024) }],
      },
    });
    expect(Buffer.byteLength(largeRecord)).toBeGreaterThan(64 * 1024);
    expect(JSON.parse(largeRecord).uuid).toBe('complete-large-record');
    writeFileSync(transcriptPath, `${largeRecord}\n`, {
      encoding: 'utf8',
      flag: 'a',
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([
      expect.objectContaining({ sessionId: ordinary }),
    ]);
  });

  // 【補足】128 KiB を超える 1 レコードは、末尾ウィンドウ + 手前 1 ウィンドウ（合計 128 KiB）の範囲に
  // レコードの開始位置が無いので境界を確認できない。読み込み量を有界に保つため、確認できないものは出自不明として除外する。
  it('rejects a record whose start is beyond the bounded boundary probe', async () => {
    const fixture = makeFixture();
    const unknown = randomUUID();
    fixture.seed(unknown, [inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(fixture.sessionService.getPromptLedgerPath(unknown)),
      `${unknown}.jsonl`,
    );
    const largeRecord = JSON.stringify({
      uuid: 'outside-boundary-evidence',
      parentUuid: null,
      sessionId: unknown,
      timestamp: new Date().toISOString(),
      type: 'user',
      cwd: fixture.runtime.workspaceCwd,
      version: '1.0.0',
      message: {
        role: 'user',
        parts: [{ text: 'z'.repeat(128 * 1024) }],
      },
    });
    expect(Buffer.byteLength(largeRecord)).toBeGreaterThan(128 * 1024);
    writeFileSync(transcriptPath, `${largeRecord}\n`, {
      encoding: 'utf8',
      flag: 'a',
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([]);
  });

  // 【補足】出自メタデータの読み込み（readCreationMetadataIfReadable）は、中断している候補（ordinary, hidden）に対してだけ行い、
  // 正常終了済み（settled）のセッションには行わないことを検証する（不要な I/O を避ける）。
  it('reads source metadata only for recovery candidates', async () => {
    const metadataRead = vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    );
    const fixture = makeFixture();
    const now = Date.now();
    const ordinary = randomUUID();
    const hidden = randomUUID();
    const settled = randomUUID();
    fixture.seed(
      ordinary,
      [inFlight('p1', now - 2)],
      undefined,
      undefined,
      'channel',
    );
    fixture.seed(
      hidden,
      [inFlight('p1', now - 1)],
      undefined,
      undefined,
      'agent',
    );
    fixture.seed(settled, [
      inFlight('p1', now - 4),
      terminal('p1', now - 3, 'completed'),
    ]);

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([
      expect.objectContaining({ sessionId: ordinary }),
    ]);
    const inspected = metadataRead.mock.calls.map(([sessionId]) => sessionId);
    expect(inspected.sort()).toEqual([ordinary, hidden].sort());
  });

  // 【補足】非表示（agent）の候補 200 件 + 通常 1 件の場合:
  //  1. 非表示の候補を除外してから上限（200 件）を適用するので、通常の 1 件が返り truncated: false になる。
  //  2. メタデータ読み込みは並列だが同時実行数は最大 4（maxActive が 2〜4）であることを検証する。
  // spy の中で setImmediate を待つのは、並列実行が重なる時間を作って同時実行数を観測するため。
  it('filters hidden candidates before the visible cap with bounded concurrency', async () => {
    const originalRead =
      SessionService.prototype.readCreationMetadataIfReadable;
    let active = 0;
    let maxActive = 0;
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    ).mockImplementation(async (...args) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return await originalRead.apply(fixture.sessionService, args);
      } finally {
        active -= 1;
      }
    });
    const fixture = makeFixture();
    const now = Date.now();
    for (let index = 0; index < 200; index += 1) {
      fixture.seed(
        randomUUID(),
        [inFlight('p1', now + index)],
        undefined,
        undefined,
        'agent',
      );
    }
    const ordinary = randomUUID();
    fixture.seed(
      ordinary,
      [inFlight('p1', now - 1)],
      undefined,
      undefined,
      'channel',
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toEqual([
      {
        sessionId: ordinary,
        interruption: 'in_flight',
        lastActivityAt: new Date(now - 1).toISOString(),
      },
    ]);
    expect(response.body.workspaces[0].truncated).toBe(false);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(4);
  });

  // 【補足】表示対象が 201 件なら 200 件に切り詰めて truncated: true。1 件消して 200 件ちょうどなら truncated: false
  // （上限ちょうどは切り詰めではない）ことを検証する。
  it('truncates only after filtering visible candidates', async () => {
    const fixture = makeFixture();
    const now = Date.now();
    const sessionIds = Array.from({ length: 201 }, () => randomUUID());
    for (const [index, sessionId] of sessionIds.entries()) {
      fixture.seed(
        sessionId,
        [inFlight('p1', now + index)],
        undefined,
        undefined,
        'channel',
      );
    }

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0].items).toHaveLength(200);
    expect(response.body.workspaces[0].truncated).toBe(true);

    rmSync(fixture.sessionService.getPromptLedgerPath(sessionIds[0]!), {
      force: true,
    });
    const atCap = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });
    expect(atCap.body.workspaces[0].items).toHaveLength(200);
    expect(atCap.body.workspaces[0].truncated).toBe(false);
  });

  // 【補足】クライアントが切断したら、以降のメタデータ読み込みバッチ（4 件ずつ）を開始しないことを検証する:
  //  1. 6 件の候補を用意し、メタデータ読み込みを firstBatch が解決するまで止める。
  //  2. 最初のバッチの 4 件が呼ばれたらリクエストを中断（abort）し、サーバー側の応答が close するのを待つ。
  //  3. firstBatch を解放しても、2 バッチ目（残り 2 件）は呼ばれず合計 4 回のままであること。
  // supertest を実サーバー（listen(0) で空きポート）に対して使い、finally で確実にサーバーを閉じる。
  it('stops further metadata batches after the client disconnects', async () => {
    const fixture = makeFixture();
    for (let index = 0; index < 6; index += 1) {
      fixture.seed(randomUUID(), [inFlight('p1', Date.now())]);
    }
    let release: () => void = () => {};
    const firstBatch = new Promise<void>((resolve) => {
      release = resolve;
    });
    const metadataRead = vi
      .spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
      .mockImplementation(async () => {
        await firstBatch;
        return { sourceType: 'channel' };
      });
    const server = fixture.app.listen(0);
    const closed = new Promise<void>((resolve) => {
      server.once('request', (_req: Request, res: Response) => {
        res.once('close', () => resolve());
      });
    });
    const pending = request(server)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });
    pending.end(() => {});
    try {
      await vi.waitFor(() => expect(metadataRead).toHaveBeenCalledTimes(4));
      pending.abort();
      await closed;
      release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(metadataRead).toHaveBeenCalledTimes(4);
    } finally {
      release();
      pending.abort();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  // 【補足】最新プロンプトが中断されたセッションだけを返すことを検証する:
  // crashed（in_flight のまま）と shutdown（error / daemon_shutdown）は返り、settled（completed）は返らない。
  // 並びは最終活動時刻の新しい順で、interruption には中断の種類（daemon_shutdown / in_flight）が入る。
  it('lists only sessions whose newest prompt is interrupted', async () => {
    const fixture = makeFixture();
    const now = Date.now();
    const crashed = randomUUID();
    const shutdown = randomUUID();
    const settled = randomUUID();
    fixture.seed(crashed, [inFlight('p1', now - 2000)]);
    fixture.seed(shutdown, [
      inFlight('p1', now - 3000),
      terminal('p1', now - 1000, 'error', 'daemon_shutdown'),
    ]);
    fixture.seed(settled, [
      inFlight('p1', now - 4000),
      terminal('p1', now - 500, 'completed'),
    ]);

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.status).toBe(200);
    const member = response.body.workspaces[0];
    expect(member).toMatchObject({
      workspace: fixture.runtime.workspaceId,
      workspaceId: fixture.runtime.workspaceId,
      cwd: fixture.runtime.workspaceCwd,
      v: 1,
      truncated: false,
    });
    expect(
      member.items.map((item: { sessionId: string }) => item.sessionId),
    ).toEqual([shutdown, crashed]);
    expect(
      member.items.map((item: { interruption: string }) => item.interruption),
    ).toEqual(['daemon_shutdown', 'in_flight']);
  });

  // 【補足】台帳上は in_flight でも、ブリッジ上でプロンプトが実行中（hasActivePrompt）なら中断ではないので除外する。
  it('omits a session whose live prompt is still running', async () => {
    const fixture = makeFixture();
    fixture.seed(randomUUID(), [inFlight('p1', Date.now())]);
    Object.assign(fixture.runtime.bridge, {
      getSessionSummary: (() => ({
        hasActivePrompt: true,
      })) as unknown as AcpSessionBridge['getSessionSummary'],
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.status).toBe(200);
    expect(response.body.workspaces[0].items).toEqual([]);
  });

  // 【補足】セッション一覧はファイル名ではなくトランスクリプト先頭レコードの sessionId から作られる。その ID が
  // セッションファイル ID の形式（16 進とハイフンの 32〜36 文字。./session.ts の SESSION_FILE_ID_PATTERN）でなければ、
  // その ID 名の台帳があっても対象外にすることを検証する（不正な ID でファイルパスを組み立てないため）。
  it('drops a transcript whose record id is not a persisted session id', async () => {
    const fixture = makeFixture();
    const fileId = randomUUID();
    const invalidRecordId = 'not-a-persisted-session-id';
    fixture.seed(
      fileId,
      [inFlight('p1', Date.now())],
      undefined,
      invalidRecordId,
    );
    appendPromptLedgerRecord(
      fixture.sessionService.getPromptLedgerPath(invalidRecordId),
      inFlight('p1', Date.now()),
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.status).toBe(200);
    expect(response.body.workspaces[0].items).toEqual([]);
  });

  // 【補足】アーカイブ済みのセッションは対象外にすることを検証する。
  it('omits sessions moved to the archive', async () => {
    const fixture = makeFixture();
    const archived = randomUUID();
    fixture.seed(archived, [inFlight('p1', Date.now())]);
    await fixture.sessionService.archiveSessions([archived]);

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.status).toBe(200);
    expect(response.body.workspaces[0].items).toEqual([]);
  });

  // 【補足】ワークスペースの指定は ID だけでなく絶対パス（cwd）でも受け付けることを検証する。
  it('accepts an absolute workspace path', async () => {
    const fixture = makeFixture();
    fixture.seed(randomUUID(), [inFlight('p1', Date.now())]);

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceCwd] });

    expect(response.status).toBe(200);
    expect(response.body.workspaces[0].items).toHaveLength(1);
  });

  // 【補足】走査期間: 2 日前の中断は既定（24 時間）では返らず、sinceMs に 3 日を指定すると返ることを検証する。
  it('honours the requested window', async () => {
    const fixture = makeFixture();
    const day = 24 * 60 * 60 * 1000;
    fixture.seed(randomUUID(), [inFlight('p1', Date.now() - 2 * day)]);

    const withinDefault = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });
    expect(withinDefault.body.workspaces[0].items).toEqual([]);

    const withinThreeDays = await request(fixture.app)
      .post('/sessions/recovery')
      .send({
        workspaces: [fixture.runtime.workspaceId],
        sinceMs: 3 * day,
      });
    expect(withinThreeDays.body.workspaces[0].items).toHaveLength(1);
  });

  // 【補足】sinceMs に 60 日を指定しても上限の 30 日に丸められ、40 日前の中断は返らないことを検証する。
  it('clamps the requested window to 30 days', async () => {
    const fixture = makeFixture();
    const day = 24 * 60 * 60 * 1000;
    fixture.seed(randomUUID(), [inFlight('p1', Date.now() - 40 * day)]);

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({
        workspaces: [fixture.runtime.workspaceId],
        sinceMs: 60 * day,
      });

    expect(response.status).toBe(200);
    expect(response.body.workspaces[0].items).toEqual([]);
  });

  // 【補足】未登録のワークスペースは、応答全体は 200 のままメンバー単位のエラー（workspace_not_found / 404）として返す。
  it('reports an unknown workspace as a member error', async () => {
    const fixture = makeFixture();
    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: ['/no/such/workspace'] });

    expect(response.status).toBe(200);
    expect(response.body.workspaces[0]).toMatchObject({
      workspace: '/no/such/workspace',
      error: { code: 'workspace_not_found', status: 404 },
    });
  });

  // 【補足】セカンダリのランタイムが使えない（世代ガードを close した）とき、正常なプライマリ側の中断セッションを
  // 代わりに返したりせず、503 workspace_runtime_unavailable のメンバーエラーを返すことを検証する。
  // プライマリのブリッジが一度も呼ばれないことで、フォールバックしていないことを確認する。
  it('never reads recoveries from a healthy primary for an unavailable secondary', async () => {
    const fixture = makeFixture(true, false);
    const primaryRuntime = fixture.primaryRuntime!;
    const primaryBridge = fixture.primaryBridge!;
    const primaryService = new SessionService(primaryRuntime.workspaceCwd, {
      runtimeBaseDir: fixture.runtime.sessionRuntimeBaseDir,
    });
    const primarySession = randomUUID();
    const ledgerDirectory = path.dirname(
      primaryService.getPromptLedgerPath(primarySession),
    );
    mkdirSync(ledgerDirectory, { recursive: true });
    writeFileSync(
      path.join(ledgerDirectory, `${primarySession}.jsonl`),
      `${JSON.stringify({
        uuid: 'user-1',
        parentUuid: null,
        sessionId: primarySession,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: primaryRuntime.workspaceCwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'primary' }] },
      })}\n`,
      'utf8',
    );
    appendPromptLedgerRecord(
      primaryService.getPromptLedgerPath(primarySession),
      inFlight('p1', Date.now()),
    );
    const entry = fixture.registry.getEntryByWorkspaceId(
      fixture.runtime.workspaceId,
    );
    entry!.current!.guard.close();

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0]).toMatchObject({
      workspace: fixture.runtime.workspaceId,
      error: { code: 'workspace_runtime_unavailable', status: 503 },
    });
    expect(primaryBridge.getSessionSummary).not.toHaveBeenCalled();
  });

  // 【補足】単一（プライマリ）ワークスペースでも、世代ガードが閉じていれば 503 のメンバーエラーを返す。
  it('reports an unavailable runtime without falling back to primary', async () => {
    const fixture = makeFixture();
    const entry = fixture.registry.getEntryByWorkspaceId(
      fixture.runtime.workspaceId,
    );
    expect(entry?.current).toBeDefined();
    entry!.current!.guard.close();

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.body.workspaces[0]).toMatchObject({
      workspace: fixture.runtime.workspaceId,
      error: { code: 'workspace_runtime_unavailable', status: 503 },
    });
  });

  // 【補足】信頼されていないワークスペースは 403 untrusted_workspace のメンバーエラーにする。
  it('rejects an untrusted workspace', async () => {
    const fixture = makeFixture(false);
    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.status).toBe(200);
    expect(response.body.workspaces[0]).toMatchObject({
      workspace: fixture.runtime.workspaceId,
      error: { code: 'untrusted_workspace', status: 403 },
    });
  });

  // 【補足】セッション一覧の読み込みが失敗したら、500 restart_recovery_failed のメンバーエラーにする（mockRejectedValueOnce で 1 回だけ失敗させる）。
  it('reports a member read failure as restart_recovery_failed', async () => {
    const fixture = makeFixture();
    vi.spyOn(
      SessionService.prototype,
      'listAllProjectSessionIds',
    ).mockRejectedValueOnce(new Error('storage read failed'));

    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({ workspaces: [fixture.runtime.workspaceId] });

    expect(response.status).toBe(200);
    expect(response.body.workspaces[0]).toMatchObject({
      workspace: fixture.runtime.workspaceId,
      error: { code: 'restart_recovery_failed', status: 500 },
    });
  });

  // 【補足】1 リクエストのワークスペース数が上限（20）を超えたら、リクエスト全体を 400 で拒否する。
  it('rejects an over-limit workspace batch', async () => {
    const fixture = makeFixture();
    const response = await request(fixture.app)
      .post('/sessions/recovery')
      .send({
        workspaces: Array.from(
          { length: 21 },
          () => fixture.runtime.workspaceId,
        ),
      });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid_restart_recovery_batch_request');
  });

  // 【補足】本文の検証（zod の strict スキーマ）: workspaces が無い・空、sinceMs が 0（正の整数でない）、
  // 未知のフィールドがある場合はすべて 400 invalid_restart_recovery_batch_request。
  it('rejects an invalid batch body', async () => {
    const fixture = makeFixture();
    for (const body of [
      {},
      { workspaces: [] },
      { workspaces: [fixture.runtime.workspaceId], sinceMs: 0 },
      { workspaces: [fixture.runtime.workspaceId], extra: true },
    ]) {
      const response = await request(fixture.app)
        .post('/sessions/recovery')
        .send(body);
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('invalid_restart_recovery_batch_request');
    }
  });
});
