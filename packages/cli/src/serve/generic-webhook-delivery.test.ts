/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  runChannelDaemonWorker,
  type ChannelDaemonWorkerHandle,
} from '../commands/channel/daemon-worker.js';
import { resetHomeEnvBootstrapForTesting } from '../config/settings.js';
import { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';
import type { ChannelWorkerManager } from './channel-worker-manager.js';
import { createBoundChannelDeliveryHandler } from './run-qwen-serve.js';

// 【補足】このファイルの役割: チャネル配信（channel delivery）の結合テスト。エージェントの結果
// （スケジュールタスクの出力・プロンプト結果・通知）が、
//   ./run-qwen-serve.ts の createBoundChannelDeliveryHandler()（認可チェック付きの配信ハンドラー）
//   → ChannelWorkerManager.deliverChannelMessage()
//   → ../commands/channel/daemon-worker.ts の runChannelDaemonWorker()（チャネルワーカー）
//   → 汎用 Webhook チャネル（packages/channels/generic-webhook）
// を経由して、ローカルに立てた本物の HTTP サーバー（受信側）へ POST されるまでを通しで確認する。
// 認可されていない宛先には一切送られないこと、配信がエージェントセッションを起動しないことも検証する。
//
// 【補足】拡張機能（extension）からのチャネル読み込みを無効化する部分モック。
// importOriginal で本物のモジュールを取り込み、loadChannelsFromExtensions だけを「0 件読み込んだ」に差し替える。
// テスト実行環境にインストール済みの拡張機能の影響を受けないようにするため。
vi.mock('../commands/channel/runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../commands/channel/runtime.js')>()),
  loadChannelsFromExtensions: async () => 0,
}));

// 【補足】テストで差し替えた環境変数を戻し、QWEN_HOME 由来の設定読み込みキャッシュをリセットする。
afterEach(() => {
  vi.unstubAllEnvs();
  resetHomeEnvBootstrapForTesting();
});

// 【補足】検証の流れ:
//   1. 一時ディレクトリに workspace と QWEN_HOME を作り、プロキシ環境変数を消す（ローカル受信サーバーへ直接届くように）。
//   2. 受信リクエストを記録して 204 を返す HTTP サーバーを空きポートで起動する。
//   3. settings.json に generic-webhook チャネル 'reports' を定義する（URL とトークンは環境変数参照 `$VAR`）。
//   4. チャネルワーカーを起動し、配信ハンドラーを組み立てる。
//   5. 認可済み/未認可の配信をそれぞれ送り、受信サーバーに届いた内容を検証する。
it('delivers authorized results through the generic webhook worker to a real receiver', async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'generic-webhook-delivery-')),
  );
  const workspace = path.join(root, 'workspace');
  const qwenHome = path.join(root, 'home');
  fs.mkdirSync(workspace);
  fs.mkdirSync(qwenHome);
  // 【補足】プロキシ設定が残っていると 127.0.0.1 宛ての POST がプロキシ経由になり得るので無効化する。
  // QWEN_HOME とシステム設定パスも一時ディレクトリに向け、開発者の実環境の設定を読まないようにする。
  for (const key of [
    'HTTP_PROXY',
    'http_proxy',
    'HTTPS_PROXY',
    'https_proxy',
    'NO_PROXY',
    'no_proxy',
  ]) {
    vi.stubEnv(key, undefined);
  }
  vi.stubEnv('QWEN_HOME', qwenHome);
  vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', path.join(root, 'system.json'));
  vi.stubEnv(
    'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
    path.join(root, 'defaults.json'),
  );
  resetHomeEnvBootstrapForTesting();

  const requests: Array<{
    method?: string;
    url?: string;
    authorization?: string;
    contentType?: string;
    body: string;
  }> = [];
  // 【補足】Webhook の受信側として振る舞う本物の HTTP サーバー。ボディを全部読み終えてから記録する。
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        contentType: request.headers['content-type'],
        body: Buffer.concat(chunks).toString('utf8'),
      });
      response.writeHead(204);
      response.end();
    });
  });
  let worker: ChannelDaemonWorkerHandle | undefined;
  try {
    // 【補足】ポート 0 は OS に空きポートを割り当てさせる指定。once() で 'listening' イベントを Promise として待つ。
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    vi.stubEnv(
      'TEST_GENERIC_WEBHOOK_URL',
      `http://127.0.0.1:${address.port}/receive?key=url-secret`,
    );
    vi.stubEnv('TEST_GENERIC_WEBHOOK_TOKEN', 'test-bearer-token');
    // 【補足】allowPrivateNetwork: true は、SSRF 対策で通常は拒否されるローカル/プライベートアドレス宛ての送信を
    // このテストのために許可する設定。URL のクエリにある秘密値やトークンは環境変数から展開される。
    fs.writeFileSync(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        channels: {
          reports: {
            type: 'generic-webhook',
            webhookUrl: '$TEST_GENERIC_WEBHOOK_URL',
            bearerToken: '$TEST_GENERIC_WEBHOOK_TOKEN',
            allowPrivateNetwork: true,
          },
        },
      }),
    );
    // 【補足】デーモン SDK のスタブ。配信はエージェントセッションを作ったりセッション API を呼んだりしては
    // いけないので、呼ばれたら例外を投げる関数にしておき、最後に「呼ばれていない」ことを確認する。
    const createSession = vi.fn(async () => {
      throw new Error('Delivery must not start an agent session');
    });
    worker = await runChannelDaemonWorker({
      daemonUrl: 'http://127.0.0.1:4170',
      workspace,
      selection: { mode: 'names', names: ['reports'] },
      loadDaemonSdk: async () => ({
        DaemonClient: class {
          async capabilities() {
            return { features: [], workspaceCwd: workspace };
          }
          async requestRest(): Promise<never> {
            throw new Error('Delivery must not call session APIs');
          }
        },
        DaemonSessionClient: {
          createOrAttach: createSession,
          resume: createSession,
          resetWorktree: createSession,
        },
      }),
    });
    expect(worker.channels).toEqual(['reports']);
    expect(requests).toEqual([]);
    // 【補足】ChannelWorkerManager の代わりの最小実装。deliverChannelMessage だけを持ち、起動済みワーカーへ直接渡す。
    // `satisfies` は「この値が型に合っているか」をコンパイル時に検査しつつ、値自体の推論型は保つ TypeScript の構文。
    const runningWorker = worker;
    const manager = {
      async deliverChannelMessage(cwd, request) {
        expect(cwd).toBe(workspace);
        await runningWorker.deliverChannelMessage(request);
        return { delivered: true as const };
      },
    } satisfies Pick<ChannelWorkerManager, 'deliverChannelMessage'>;
    // 【補足】配信先の認可ストア。登録された（セッション, 宛先）の組み合わせへの配信だけを許可する。
    const authorizations = new ChannelDeliveryAuthorizationStore();
    const handler = createBoundChannelDeliveryHandler(
      workspace,
      () => manager as ChannelWorkerManager,
      authorizations,
    );
    const target = {
      channelName: 'reports',
      type: 'chat' as const,
      id: 'default',
    };
    const scheduled = {
      sessionId: 'persistent-session',
      taskId: 'daily-report',
      firedAt: 100,
      deliveryId: 'daily-report:100',
      source: 'scheduled' as const,
      target,
      text: '# Scheduled report\n\n**完成** ✅',
    };
    // 【補足】(a) スケジュールタスク配信: タスクを宛先 target で登録する。
    // 登録と異なる宛先（id: 'other'）への配信は 'channel_delivery_invalid' で失敗し、受信サーバーには何も届かない。
    // 登録どおりの宛先なら 'delivered'。
    authorizations.registerScheduledTask(workspace, {
      sessionId: scheduled.sessionId,
      taskId: scheduled.taskId,
      target,
      recurring: true,
    });
    await expect(
      handler({ ...scheduled, target: { ...target, id: 'other' } }),
    ).resolves.toMatchObject({
      status: 'failed',
      code: 'channel_delivery_invalid',
    });
    expect(requests).toEqual([]);
    await expect(handler(scheduled)).resolves.toEqual({ status: 'delivered' });

    // 【補足】(b) プロンプト結果の配信: deliveryId 単位のワンショット認可を登録してから配信する。
    authorizations.authorizePrompt(workspace, {
      sessionId: scheduled.sessionId,
      deliveryId: 'prompt-1',
      target,
    });
    await expect(
      handler({
        sessionId: scheduled.sessionId,
        deliveryId: 'prompt-1',
        promptId: 'prompt-1',
        source: 'prompt',
        target,
        text: 'Prompt result',
      }),
    ).resolves.toEqual({ status: 'delivered' });
    // 【補足】(c) ワーカーへの直接通知。設定済みの宛先（id: 'default'）なら送られ、
    // 未知の宛先は再試行しても無駄な「恒久的（permanent）」エラーで拒否される。
    // 最後に、受信サーバーに届いたのは許可された 3 件だけで、すべて同じ形式
    // （POST、URL のクエリ保持、Bearer トークン、JSON ボディ {version:1, text}）であることを確認する。
    await runningWorker.deliverChannelMessage({
      deliveryId: 'notify-1',
      channelName: 'reports',
      target: { type: 'chat', id: 'default' },
      text: 'Notification',
    });
    await expect(
      runningWorker.deliverChannelMessage({
        deliveryId: 'invalid-notify',
        channelName: 'reports',
        target: { type: 'chat', id: 'other' },
        text: 'Must not be sent',
      }),
    ).rejects.toMatchObject({ disposition: 'permanent' });
    expect(createSession).not.toHaveBeenCalled();
    expect(requests).toEqual(
      [scheduled.text, 'Prompt result', 'Notification'].map((text) => ({
        method: 'POST',
        url: '/receive?key=url-secret',
        authorization: 'Bearer test-bearer-token',
        contentType: 'application/json',
        body: JSON.stringify({ version: 1, text }),
      })),
    );
  } finally {
    // 【補足】途中で失敗しても、ワーカー停止 → サーバー停止 → 一時ディレクトリ削除を必ず順に行う
    // （ネストした try/finally で、前段の後片付けが失敗しても後段を実行する）。
    try {
      await worker?.close();
    } finally {
      try {
        if (server.listening) {
          await new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
          });
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  }
});
