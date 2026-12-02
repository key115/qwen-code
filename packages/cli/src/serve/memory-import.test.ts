/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: デーモン（qwen serve）のメモリインポート HTTP ルート
// （packages/cli/src/serve/memory-import.ts の mountMemoryImportRoutes()）の結合テスト。
// express アプリに実際にルートを登録し、supertest で HTTP 要求を送って検証する。
// 主な観点:
//   1. 選択ワークスペース（secondary）のモデル・保存先だけを使い、プライマリへフォールバックしないこと
//   2. 起動時リカバリ（MemoryImportService.recover()）の失敗・再試行・共有の挙動
//   3. ランタイムの drain（世代クローズ）や信頼解除時に 503 を返し、内容を漏らさないこと
//   4. 入力検証（400）・未発見（404）・保存エラー（500）の区別
// 実処理は packages/cli/src/memory-import/service.ts の MemoryImportService が担う。
// モデル呼び出しは bridge.invokeWorkspaceCommand のモック（vi.fn）で置き換え、LLM には接続しない。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { MemoryImportService } from '../memory-import/service.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import { mountMemoryImportRoutes } from './memory-import.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getAutoMemoryRoot } from '@qwen-code/qwen-code-core/memory/paths.js';
import { previewSource } from '../memory-import/source.js';
// 【補足】クライアントから送られる取り込み元データ（Codex の MEMORY.md 相当）。サーバー側のファイルは読まず、
// この内容だけが取り込み対象になる（cwd 行はクライアント側のパスでサーバーでは使われない想定）。
const source = {
  version: 1,
  source: 'codex',
  files: [
    {
      path: 'MEMORY.md',
      content:
        '# Remote client source\ncwd: /client-only/project\nValidate rollback paths.',
    },
  ],
};
// 【補足】モデルが返す想定の取り込み結果ドキュメント（frontmatter 付きの Markdown メモリファイル）。
const document =
  '---\nname: Rollback checks\ndescription: Validate rollback paths\ntype: project\ncategory: testing_standard\nkeywords: [schema rollback, migration tests]\nusage_scenarios: [Reviewing schema changes]\n---\nValidate rollback paths.\n';
// 【補足】各テストごとの一時ディレクトリ。ワークスペースや runtime 保存先はすべてこの下に作る。
// beforeEach ではメモリ関連の環境変数を undefined にスタブし、実行環境の設定がテストに混入しないようにする。
let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'import-http-'));
  for (const key of [
    'QWEN_CODE_MEMORY_BASE_DIR',
    'QWEN_CODE_MEMORY_LOCAL',
    'QWEN_CODE_MEMORY_PROJECT_SCOPE',
  ])
    vi.stubEnv(key, undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});
// 【補足】テスト用の環境を組み立てるヘルパー。
//   - primary / secondary の 2 つの WorkspaceRuntime を作り、ワークスペースレジストリに登録する
//   - 各ランタイムの bridge.invokeWorkspaceCommand は「全ソースを new として document を返す」モデルのモック
//   - mutate ミドルウェアは x-confirm: yes ヘッダーが無いと 403 を返す簡易版（本番の変更系認可の代用）
// nested=true の場合、secondary を root/repository（.git あり）配下に作り、親リポジトリとの
// メモリ範囲の分離を検証できるようにする。
// `as unknown as WorkspaceRuntime` は、必要なフィールドだけ持つオブジェクトを型チェックを迂回して
// 本物の型として扱うためのキャスト（Java の強制キャストに近いが、実行時チェックは無い）。
async function setup(nested = false) {
  if (nested) {
    await fs.mkdir(path.join(root, 'repository'));
    await fs.mkdir(path.join(root, 'repository', '.git'));
  }
  const create = async (id: string, primary: boolean) => {
    const cwd =
      nested && !primary
        ? path.join(root, 'repository', id)
        : path.join(root, id);
    await fs.mkdir(cwd);
    const invoke = vi.fn(
      async (_method: string, input: { sources: Array<{ id: string }> }) => ({
        items: input.sources.map(({ id }) => ({
          id,
          decision: 'new',
          reason: 'durable',
          documents: [document],
        })),
      }),
    );
    return {
      workspaceId: id,
      workspaceCwd: cwd,
      sessionRuntimeBaseDir: path.join(root, `${id}-runtime`),
      primary,
      trusted: true,
      env: {
        mode: 'parent-process',
        overlayKeys: [],
        effectiveEnv: {},
      },
      bridge: {
        invokeWorkspaceCommand: invoke,
        isWorkspaceMemoryRememberAvailable: vi.fn(async () => true),
      },
      routeFileSystemFactory: {},
      generationGuard: createWorkspaceGenerationGuard(),
    } as unknown as WorkspaceRuntime;
  };
  const primary = await create('primary', true);
  const secondary = await create('secondary', false);
  const registry = createWorkspaceRegistry([primary]);
  registry.add(secondary);
  const app = express();
  app.use(express.json());
  mountMemoryImportRoutes(app, {
    workspaceRegistry: registry,
    mutate: () => (req, res, next) => {
      if (req.header('x-confirm') !== 'yes') {
        res.status(403).json({ error: 'mutation authorization required' });
        return;
      }
      next();
    },
  });
  return { app, primary, secondary, registry };
}
// 【補足】取り込むセクションの選択。previewSource() でセクション ID を算出し、最初のセクションを project スコープで選ぶ。
const selection = () => [
  { id: previewSource(source).sections[0].id, scope: 'project' },
];
// 【補足】バッチが終端状態（completed / partial / cancelled）になるまで GET でポーリングし、最終状態を返す。
// 取り込みは 202 受付後に非同期で進むため、vi.waitFor() で最大 5 秒、20ms 間隔で再試行する。
async function terminal(app: express.Application, base: string, id: string) {
  let value: Record<string, unknown> | undefined;
  await vi.waitFor(
    async () => {
      const response = await request(app).get(`${base}/batches/${id}`);
      expect(response.status).toBe(200);
      value = response.body;
      expect(['completed', 'partial', 'cancelled']).toContain(
        response.body.status,
      );
    },
    { timeout: 5000, interval: 20 },
  );
  return value!;
}
describe('selected-workspace memory import HTTP', () => {
  // 【補足】プレビューはクライアント送信内容だけで完結し、モデル呼び出しも runtime 保存先の作成も起きないことを検証。
  it('previews client contents with no local source access or model call', async () => {
    const h = await setup();
    const response = await request(h.app)
      .post('/workspaces/secondary/memory/import/preview')
      .set('x-confirm', 'yes')
      .send(source);
    expect(response.status).toBe(200);
    expect(response.body.kind).toBe('preview');
    expect(h.secondary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
    await expect(
      fs.stat(h.secondary.sessionRuntimeBaseDir),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
  // 【補足】起動時リカバリが失敗しても、次の要求でリカバリが再試行され、queued のタスクが再開されることを検証。
  // 手順:
  //   1. 最初のモデル呼び出しを失敗させてバッチを partial で終わらせる
  //   2. ディスク上の task.json を書き換え、プロセス停止前の「queued / pending」状態を再現する
  //   3. recover() をスパイし、サービスインスタンスごとに初回だけ EIO で失敗させる
  //   4. 新しい app にルートを登録し直す（＝デーモン再起動の模擬）。起動時に primary/secondary で 2 回失敗
  //   5. GET で 3 回目のリカバリが成功し、タスクが completed まで進む。以後は再リカバリしない
  it('retries failed startup recovery and resumes a queued task', async () => {
    const h = await setup();
    const invoke = vi.mocked(h.secondary.bridge.invokeWorkspaceCommand);
    const originalModel = invoke.getMockImplementation()!;
    invoke.mockRejectedValueOnce(new Error('Synthetic model interruption'));
    const base = '/workspaces/secondary/memory/import';
    const submitted = await request(h.app)
      .post(`${base}/batches`)
      .set('x-confirm', 'yes')
      .send({ source, selection: selection(), idempotencyKey: 'restart' });
    expect((await terminal(h.app, base, submitted.body.id))['status']).toBe(
      'partial',
    );
    // 【補足】バッチ保存先のオーナーディレクトリ名は、ワークスペースの絶対パスの sha256（service.ts と同じ規則）。
    const owner = createHash('sha256')
      .update(path.resolve(h.secondary.workspaceCwd))
      .digest('hex');
    const taskPath = path.join(
      h.secondary.sessionRuntimeBaseDir,
      'memory-import',
      'batches',
      owner,
      submitted.body.id,
      'task.json',
    );
    const task = JSON.parse(await fs.readFile(taskPath, 'utf8'));
    task.status = 'queued';
    task.items[0].status = 'pending';
    await fs.writeFile(taskPath, JSON.stringify(task));
    invoke.mockImplementation(originalModel);
    invoke.mockClear();
    const originalRecover = MemoryImportService.prototype.recover;
    const attempted = new Set<MemoryImportService>();
    const recover = vi
      .spyOn(MemoryImportService.prototype, 'recover')
      .mockImplementation(async function (this: MemoryImportService) {
        if (!attempted.has(this)) {
          attempted.add(this);
          throw Object.assign(new Error('Synthetic root I/O failure'), {
            code: 'EIO',
          });
        }
        return originalRecover.call(this);
      });
    const app = express();
    app.use(express.json());
    mountMemoryImportRoutes(app, {
      workspaceRegistry: h.registry,
      mutate: () => (_req, _res, next) => next(),
    });
    await vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(2));
    expect((await terminal(app, base, submitted.body.id))['status']).toBe(
      'completed',
    );
    expect(invoke).toHaveBeenCalledOnce();
    expect(recover).toHaveBeenCalledTimes(3);
    await request(app).get(`${base}/batches`);
    expect(recover).toHaveBeenCalledTimes(3);
    expect(h.primary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
  });
  // 【補足】リカバリが失敗し続ける場合、一覧・取得は 503（Retry-After: 1、memory_import_recovery_unavailable）を返し、
  // 古い状態（status）を返さないことを検証。プレビューはリカバリに依存しないため 200 のまま。
  // recover の呼び出し回数: 起動時 2 回（primary/secondary）＋ 失敗時はキャッシュが破棄されるので GET ごとに 1 回。
  it('reports recovery failure without returning stale status or affecting preview', async () => {
    const recover = vi
      .spyOn(MemoryImportService.prototype, 'recover')
      .mockRejectedValue(
        Object.assign(new Error('Synthetic recovery I/O failure'), {
          code: 'EIO',
        }),
      );
    const h = await setup();
    await vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(2));
    const base = '/workspaces/secondary/memory/import';
    const preview = await request(h.app)
      .post(`${base}/preview`)
      .set('x-confirm', 'yes')
      .send(source);
    expect(preview.status).toBe(200);
    expect(recover).toHaveBeenCalledTimes(2);
    for (const suffix of ['/batches', `/batches/${'a'.repeat(64)}`]) {
      const response = await request(h.app).get(base + suffix);
      expect(response.status).toBe(503);
      expect(response.headers['retry-after']).toBe('1');
      expect(response.body.code).toBe('memory_import_recovery_unavailable');
      expect(response.body).not.toHaveProperty('status');
    }
    expect(recover).toHaveBeenCalledTimes(4);
    expect(h.secondary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
    await expect(
      fs.stat(h.secondary.sessionRuntimeBaseDir),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
  // 【補足】リカバリ実行中の同時要求は同じリカバリ Promise を待ち合わせ（新たな recover() を起動しない）、
  // 完了後は再スキャンしないことを検証。gate は手動で解決する Promise で、release() するまで recover を保留させる。
  it('shares an in-flight recovery and does not rescan after success', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const recover = vi
      .spyOn(MemoryImportService.prototype, 'recover')
      .mockReturnValue(gate);
    const h = await setup();
    const list = vi.spyOn(MemoryImportService.prototype, 'list');
    let completed = 0;
    const requests = [0, 1].map(() =>
      request(h.app)
        .get('/workspaces/secondary/memory/import/batches')
        .then((response) => {
          completed++;
          return response;
        }),
    );
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(completed).toBe(0);
      expect(list).not.toHaveBeenCalled();
      expect(recover).toHaveBeenCalledTimes(2);
    } finally {
      release();
    }
    expect(
      (await Promise.all(requests)).map((response) => response.status),
    ).toEqual([200, 200]);
    await request(h.app).get('/workspaces/secondary/memory/import/batches');
    expect(recover).toHaveBeenCalledTimes(2);
  });
  // 【補足】ワークスペースの世代ガード（generationGuard）が閉じていると、503 + workspace_runtime_unavailable を返すことを検証。
  it('reports a closed generation as retryable runtime unavailability', async () => {
    const h = await setup();
    h.secondary.generationGuard!.close();
    const response = await request(h.app).get(
      '/workspaces/secondary/memory/import/batches',
    );
    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('1');
    expect(response.body.code).toBe('workspace_runtime_unavailable');
    expect(h.secondary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
  });
  // 【補足】一覧取得時の保存先エラーは 500（memory_import_failed）とし、内部のエラーメッセージを応答に含めないことを検証。
  // ENOENT であっても「バッチ未発見（404）」と混同しないことが重要。
  it.each(['EIO', 'ENOENT'])(
    'reports collection storage %s as server failure',
    async (code) => {
      const h = await setup();
      vi.spyOn(MemoryImportService.prototype, 'list').mockRejectedValue(
        Object.assign(new Error('Private storage details'), { code }),
      );
      const response = await request(h.app).get(
        '/workspaces/secondary/memory/import/batches',
      );
      expect(response.status).toBe(500);
      expect(response.body.code).toBe('memory_import_failed');
      expect(JSON.stringify(response.body)).not.toContain(
        'Private storage details',
      );
    },
  );
  // 【補足】不正な入力（空の source / 空の selection / 不正な ID 形式）は 400、
  // 形式は正しいが存在しないバッチ ID（64 桁の16進）は 404 と区別されることを検証。
  it('keeps client validation separate from an explicitly missing batch', async () => {
    const h = await setup();
    const base = '/workspaces/secondary/memory/import';
    for (const body of [
      { source: {}, selection: selection(), idempotencyKey: 'invalid-source' },
      { source, selection: [], idempotencyKey: 'invalid-selection' },
    ]) {
      const response = await request(h.app)
        .post(`${base}/batches`)
        .set('x-confirm', 'yes')
        .send(body);
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('memory_import_rejected');
    }
    const missing = await request(h.app).get(
      `${base}/batches/${'a'.repeat(64)}`,
    );
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('memory_import_not_found');
    expect((await request(h.app).get(`${base}/batches/invalid`)).status).toBe(
      400,
    );
    expect(h.secondary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
  });
  // 【補足】ブリッジ側でマネージドメモリへの書き込み（isWorkspaceMemoryRememberAvailable）が使えない間は、
  // 新規バッチの受付と retry の両方を 400 で拒否し、モデル呼び出しも増えないことを検証。
  it('refuses admission and retry while managed memory is unavailable', async () => {
    const h = await setup();
    const base = '/workspaces/secondary/memory/import';
    const submitted = await request(h.app)
      .post(`${base}/batches`)
      .set('x-confirm', 'yes')
      .send({ source, selection: selection(), idempotencyKey: 'available' });
    expect(submitted.status).toBe(202);
    expect((await terminal(h.app, base, submitted.body.id))['status']).toBe(
      'completed',
    );
    expect(h.secondary.bridge.invokeWorkspaceCommand).toHaveBeenCalledTimes(1);

    vi.mocked(
      h.secondary.bridge.isWorkspaceMemoryRememberAvailable,
    ).mockResolvedValue(false);
    const refused = await request(h.app)
      .post(`${base}/batches`)
      .set('x-confirm', 'yes')
      .send({ source, selection: selection(), idempotencyKey: 'refused' });
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('memory_import_rejected');
    expect(refused.body.error).toContain('unavailable');
    const retried = await request(h.app)
      .post(`${base}/batches/${submitted.body.id}/retry`)
      .set('x-confirm', 'yes')
      .send({});
    expect(retried.status).toBe(400);
    expect(retried.body.code).toBe('memory_import_rejected');
    expect(h.secondary.bridge.invokeWorkspaceCommand).toHaveBeenCalledTimes(1);
  });
  // 【補足】受付（submit / retry）が永続化された直後にランタイムが drain された場合でも、202 とタスク ID を返すことを検証。
  // （受付済みの領収書を隠すとクライアントが再送して重複しうるため。memory-import.ts の handle() の status !== 202 分岐）
  // サービスのメソッドをスパイし、本来の処理の後に registry.beginDrain() を呼んで drain を発生させる。
  // その後のバックグラウンド処理（idle()）は「unavailable」で失敗し、何も added にならないことも確認する。
  it.each(['submit', 'retry'] as const)(
    'returns the durable %s receipt if the runtime drains after admission',
    async (method) => {
      const h = await setup();
      const base = '/workspaces/secondary/memory/import';
      const original = MemoryImportService.prototype[method];
      const owner = createHash('sha256')
        .update(path.resolve(h.secondary.workspaceCwd))
        .digest('hex');
      const batchRoot = path.join(
        h.secondary.sessionRuntimeBaseDir,
        'memory-import',
        'batches',
        owner,
      );
      let id: string | undefined;
      if (method === 'retry') {
        vi.mocked(
          h.secondary.bridge.invokeWorkspaceCommand,
        ).mockRejectedValueOnce(new Error('Synthetic model failure'));
        const seed = await request(h.app)
          .post(`${base}/batches`)
          .set('x-confirm', 'yes')
          .send({
            source,
            selection: selection(),
            idempotencyKey: 'durable-receipt',
          });
        id = seed.body.id;
        expect((await terminal(h.app, base, id!))['status']).toBe('partial');
      }
      let admitted!: Awaited<ReturnType<MemoryImportService['submit']>>;
      let settle!: () => Promise<unknown>;
      vi.spyOn(MemoryImportService.prototype, method).mockImplementation(
        async function (
          this: MemoryImportService,
          ...args:
            | Parameters<MemoryImportService['submit']>
            | Parameters<MemoryImportService['retry']>
        ) {
          const task =
            method === 'submit'
              ? await (original as MemoryImportService['submit']).apply(
                  this,
                  args as Parameters<MemoryImportService['submit']>,
                )
              : await (original as MemoryImportService['retry']).apply(
                  this,
                  args as Parameters<MemoryImportService['retry']>,
                );
          admitted = task;
          settle = this.idle.bind(this, task.id);
          h.registry.beginDrain(h.secondary);
          return task;
        },
      );
      const response = await request(h.app)
        .post(id ? `${base}/batches/${id}/retry` : `${base}/batches`)
        .set('x-confirm', 'yes')
        .send(
          id
            ? {}
            : {
                source,
                selection: selection(),
                idempotencyKey: 'durable-receipt',
              },
        );
      expect(response.status).toBe(202);
      expect(response.body.id).toBe(admitted.id);
      await expect(settle()).rejects.toThrow(
        'Workspace memory import is unavailable.',
      );
      const saved = JSON.parse(
        await fs.readFile(
          path.join(batchRoot, admitted.id, 'task.json'),
          'utf8',
        ),
      );
      expect(saved.id).toBe(admitted.id);
      expect(
        saved.items.some((item: { status: string }) => item.status === 'added'),
      ).toBe(false);
      expect(h.primary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
    },
  );
  // 【補足】保持済みソースの取得中に世代クローズまたは信頼解除が起きたら、503 を返し内容を応答に含めないことを検証。
  // source() の実行後に状態を変えることで、「読み取り後の再確認（active()）」が効いているかを確かめる。
  it.each(['close', 'untrust'] as const)(
    'does not return retained source after runtime %s',
    async (change) => {
      const h = await setup();
      const base = '/workspaces/secondary/memory/import';
      const submitted = await request(h.app)
        .post(`${base}/batches`)
        .set('x-confirm', 'yes')
        .send({
          source,
          selection: selection(),
          idempotencyKey: 'protected-source',
        });
      await terminal(h.app, base, submitted.body.id);
      const original = MemoryImportService.prototype.source;
      vi.spyOn(MemoryImportService.prototype, 'source').mockImplementation(
        async function (this: MemoryImportService, ...args) {
          const retained = await original.apply(this, args);
          if (change === 'close') h.secondary.generationGuard!.close();
          else Object.assign(h.secondary, { trusted: false });
          return retained;
        },
      );
      const response = await request(h.app).get(
        `${base}/batches/${submitted.body.id}/sources/${selection()[0].id}`,
      );
      expect(response.status).toBe(503);
      expect(response.body).not.toHaveProperty('content');
      expect(JSON.stringify(response.body)).not.toContain(
        'Validate rollback paths',
      );
    },
  );
  // 【補足】secondary への取り込みは secondary のモデル・保存先だけを使い、primary 側には何も作られず、
  // primary の URL からは同じバッチが見えない（404）ことを検証。ワークスペース間の分離の確認。
  it('uses secondary model/storage and exposes only selected retained sources', async () => {
    const h = await setup();
    const base = '/workspaces/secondary/memory/import';
    const response = await request(h.app)
      .post(`${base}/batches`)
      .set('x-confirm', 'yes')
      .send({ source, selection: selection(), idempotencyKey: 'client-batch' });
    expect(response.status).toBe(202);
    const result = await terminal(h.app, base, response.body.id);
    expect(result['status']).toBe('completed');
    expect(h.secondary.bridge.invokeWorkspaceCommand).toHaveBeenCalledOnce();
    expect(h.primary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
    await expect(
      fs.stat(h.primary.sessionRuntimeBaseDir),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    const retained = await request(h.app).get(
      `${base}/batches/${response.body.id}/sources/${selection()[0].id}`,
    );
    expect(retained.body.content).toContain('rollback');
    expect(
      (
        await request(h.app).get(
          `/workspaces/primary/memory/import/batches/${response.body.id}`,
        )
      ).status,
    ).toBe(404);
  });
  // 【補足】QWEN_CODE_MEMORY_PROJECT_SCOPE=git-root でも、選択ワークスペース自身のメモリだけをモデル入力に含め、
  // 親リポジトリ（git ルート）のメモリを読まないことを検証。Storage.runWithResolvedRuntimeBaseDir() で
  // secondary の runtime 保存先を有効にして、両方のメモリファイルを事前に配置している。
  it('reads the selected workspace without reading its parent repository memory', async () => {
    const h = await setup(true);
    vi.stubEnv('QWEN_CODE_MEMORY_PROJECT_SCOPE', 'git-root');
    await Storage.runWithResolvedRuntimeBaseDir(
      h.secondary.sessionRuntimeBaseDir,
      async () => {
        for (const [cwd, content] of [
          [h.secondary.workspaceCwd, 'SELECTED_WORKSPACE_ONLY'],
          [path.dirname(h.secondary.workspaceCwd), 'PARENT_REPOSITORY'],
        ] as const) {
          const directory = getAutoMemoryRoot(cwd);
          await fs.mkdir(directory, { recursive: true });
          await fs.writeFile(
            path.join(directory, 'existing.md'),
            document.replace('Validate rollback paths.', content),
          );
        }
      },
    );
    const base = '/workspaces/secondary/memory/import';
    const response = await request(h.app)
      .post(`${base}/batches`)
      .set('x-confirm', 'yes')
      .send({ source, selection: selection(), idempotencyKey: 'scope' });
    expect(response.status).toBe(202);
    await terminal(h.app, base, response.body.id);
    const input = vi.mocked(h.secondary.bridge.invokeWorkspaceCommand).mock
      .calls[0][1];
    expect(JSON.stringify(input)).toContain('SELECTED_WORKSPACE_ONLY');
    expect(JSON.stringify(input)).not.toContain('PARENT_REPOSITORY');
  });
  // 【補足】レガシーなプロセス全体の上書き環境変数が設定されていれば、ランタイムのオーバーレイで空文字に
  // されていても取り込みを 400 で拒否し、どの保存先にも書き込まないことを検証（memory-import.ts の active()）。
  // 【補足】`?? process.env[key]` は空文字を「未設定」と見なさないため、オーバーレイの '' が値として残り拒否される。
  it.each(['QWEN_CODE_MEMORY_BASE_DIR', 'QWEN_CODE_MEMORY_LOCAL'])(
    'rejects legacy process override %s even when the runtime overlay clears it',
    async (key) => {
      const h = await setup();
      vi.stubEnv(
        key,
        key === 'QWEN_CODE_MEMORY_LOCAL'
          ? '1'
          : path.join(root, 'other-runtime'),
      );
      Object.assign(h.secondary.env, {
        effectiveEnv: {
          [key]: '',
          QWEN_CODE_MEMORY_PROJECT_SCOPE: 'workspace',
        },
      });
      const response = await request(h.app)
        .post('/workspaces/secondary/memory/import/batches')
        .set('x-confirm', 'yes')
        .send({
          source,
          selection: selection(),
          idempotencyKey: 'legacy-override',
        });
      expect(response.status).toBe(400);
      expect(h.secondary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
      await expect(
        fs.stat(h.secondary.sessionRuntimeBaseDir),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(
        fs.stat(path.join(root, 'other-runtime')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );
  // 【補足】変更系の認可（x-confirm なしは 403）が維持され、存在しないワークスペースは 400、
  // 信頼されていないワークスペースは 403 となり、いずれも primary へフォールバックしないことを検証。
  it('preserves mutation protection and rejects missing or untrusted workspace without fallback', async () => {
    const h = await setup();
    expect(
      (
        await request(h.app)
          .post('/workspaces/secondary/memory/import/preview')
          .send(source)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(h.app)
          .post('/workspaces/missing/memory/import/preview')
          .set('x-confirm', 'yes')
          .send(source)
      ).status,
    ).toBe(400);
    Object.assign(h.secondary, { trusted: false });
    expect(
      (
        await request(h.app)
          .post('/workspaces/secondary/memory/import/preview')
          .set('x-confirm', 'yes')
          .send(source)
      ).status,
    ).toBe(403);
    expect(h.primary.bridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
  });
  // 【補足】モデル処理の最中にワークスペースが drain されたら、結果を公開（メモリファイルへ書き込み）せず、
  // タスクを partial で終えることを検証。gate でモデル応答を保留し、その間に beginDrain() する。
  it('stops publication when the selected generation closes during model work', async () => {
    const h = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    vi.mocked(h.secondary.bridge.invokeWorkspaceCommand).mockImplementation(
      async () => {
        await gate;
        return {
          decision: 'new',
          reason: 'new',
          documents: [document],
        } as never;
      },
    );
    const base = '/workspaces/secondary/memory/import';
    const response = await request(h.app)
      .post(`${base}/batches`)
      .set('x-confirm', 'yes')
      .send({ source, selection: selection(), idempotencyKey: 'drain' });
    await vi.waitFor(() =>
      expect(h.secondary.bridge.invokeWorkspaceCommand).toHaveBeenCalled(),
    );
    h.registry.beginDrain(h.secondary);
    release();
    expect(
      (await request(h.app).get(`${base}/batches/${response.body.id}`)).status,
    ).toBe(503);
    await vi.waitFor(async () => {
      const batchRoot = path.join(
        h.secondary.sessionRuntimeBaseDir,
        'memory-import',
        'batches',
      );
      const owners = await fs.readdir(batchRoot);
      const task = JSON.parse(
        await fs.readFile(
          path.join(batchRoot, owners[0], response.body.id, 'task.json'),
          'utf8',
        ),
      );
      expect(task.status).toBe('partial');
    });
    await expect(
      fs.stat(
        path.join(h.secondary.sessionRuntimeBaseDir, 'imported-project-memory'),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
