/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 送信専用（outbound-only）の Webhook チャネル（DingTalk / Feishu / WeCom）
// への「結果配信」を、デーモン側ハンドラーからチャネルワーカーまで通しで検証する結合テスト。
// - デーモン側: run-qwen-serve.ts の createBoundChannelDeliveryHandler() と、配信可否を管理する
//   channel-delivery-authorization.ts の ChannelDeliveryAuthorizationStore
// - ワーカー側: commands/channel/daemon-worker.ts の runChannelDaemonWorker()
// 本物のプロセス間通信（ChannelWorkerManager）だけをインメモリの代替に置き換え、外部への HTTP は
// fetch をスタブしてローカルの HTTP サーバーへ転送する。各プラットフォームの送信ボディ形式も確認する。
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { getPlugin } from '../commands/channel/channel-registry.js';
import {
  runChannelDaemonWorker,
  type ChannelDaemonWorkerHandle,
} from '../commands/channel/daemon-worker.js';
import { resetHomeEnvBootstrapForTesting } from '../config/settings.js';
import { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';
import type { ChannelWorkerManager } from './channel-worker-manager.js';
import { createBoundChannelDeliveryHandler } from './run-qwen-serve.js';

// 【補足】拡張機能（extension）由来のチャネル読み込みを無効化し、組み込みプラグインだけで動かす
// （テスト環境の拡張機能に結果が左右されないようにするため）。他の export は本物のまま使う。
vi.mock('../commands/channel/runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../commands/channel/runtime.js')>()),
  loadChannelsFromExtensions: async () => 0,
}));

// 【補足】stubGlobal（fetch）・stubEnv（環境変数）を元に戻し、QWEN_HOME 由来のホーム設定の
// 初期化状態もリセットして、次のテストに設定が持ち越されないようにする。
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetHomeEnvBootstrapForTesting();
});

// 【補足】3 つの Webhook プラットフォームそれぞれで同じシナリオを実行する（$type はテスト名に展開される）。
// response は各プラットフォームの「成功」応答ボディ。
it.each([
  {
    type: 'dingtalk-webhook',
    url: 'https://oapi.dingtalk.com/robot/send?access_token=test-token',
    response: '{"errcode":0}',
  },
  {
    type: 'feishu-webhook',
    url: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-token',
    response: '{"code":0}',
  },
  {
    type: 'wecom-webhook',
    url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test-token',
    response: '{"errcode":0}',
  },
])('delivers authorized results through the $type worker', async (platform) => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `${platform.type}-delivery-`)),
  );
  const workspace = path.join(root, 'workspace');
  const qwenHome = path.join(root, 'home');
  fs.mkdirSync(workspace);
  fs.mkdirSync(qwenHome);
  // 【補足】準備: プロキシ環境変数を消し（ローカルサーバーへの直接接続を保証）、QWEN_HOME と
  // システム設定パスを一時ディレクトリに向けて、ユーザー設定に reports チャネルを定義する。
  for (const key of [
    'HTTP_PROXY',
    'http_proxy',
    'HTTPS_PROXY',
    'https_proxy',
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
  fs.writeFileSync(
    path.join(qwenHome, 'settings.json'),
    JSON.stringify({
      channels: {
        reports: {
          type: platform.type,
          webhookUrl: platform.url,
        },
      },
    }),
  );

  // 【補足】Webhook 受信側の代役となるローカル HTTP サーバー。受け取ったリクエストを記録し、
  // プラットフォームの成功応答を返す。
  const requests: Array<{ method?: string; url?: string; body: unknown }> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({
        method: request.method,
        url: request.url,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(platform.response);
    });
  });
  let worker: ChannelDaemonWorkerHandle | undefined;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    // 【補足】グローバル fetch を差し替え、プラットフォームの本物の URL 宛てだけをローカルサーバーへ
    // 転送する（パスとクエリは保持）。それ以外の宛先は例外にして、想定外の外部通信を検出する。
    const realFetch = globalThis.fetch;
    const transport = vi.fn<typeof fetch>((input, init) => {
      const url = new URL(String(input));
      if (url.origin !== new URL(platform.url).origin) {
        throw new Error('Unexpected network request');
      }
      return realFetch(
        `http://127.0.0.1:${address.port}${url.pathname}${url.search}`,
        init,
      );
    });
    vi.stubGlobal('fetch', transport);
    // 【補足】配信はエージェントのセッションを一切開始しないはず。偽の Daemon SDK のセッション系 API は
    // すべて例外を投げ、最後に createSession が呼ばれていないことも確認する。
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
    // 【補足】ワーカーが reports チャネルを起動し、そのプラグインが送信専用で既定の配信先
    // （chat/default）を持つことを確認する。
    expect(worker.channels).toEqual(['reports']);
    expect(await getPlugin(platform.type)).toMatchObject({
      channelType: platform.type,
      outboundOnly: true,
      defaultDeliveryTarget: { type: 'chat', id: 'default' },
    });
    const runningWorker = worker;
    // Replace process transport only; the daemon and worker do their own mapping.
    // プロセス間の転送部分だけを置き換える。デーモンとワーカーはそれぞれ本来の変換処理を行う。
    // 【補足】`satisfies` は値の型を広げずに型チェックだけ行う構文（Java には無い）。ここでは
    // ChannelWorkerManager の deliverChannelMessage だけを実装した部分オブジェクトであることを保証している。
    const manager = {
      async deliverChannelMessage(cwd, request) {
        expect(cwd).toBe(workspace);
        await runningWorker.deliverChannelMessage(request);
        return { delivered: true as const };
      },
    } satisfies Pick<ChannelWorkerManager, 'deliverChannelMessage'>;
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
      text: '# Scheduled report\n\n**Complete**',
    };
    // 【補足】検証シナリオ:
    // 1. スケジュールタスクを配信先 reports/chat/default で登録 → 登録と異なる宛先（id: other）は
    //    channel_delivery_invalid で拒否され、外部送信も発生しない
    // 2. 登録どおりの宛先なら delivered
    // 3. プロンプト結果の配信は authorizePrompt() で許可した deliveryId に限り delivered
    // 4. ワーカーに直接通知を配信できるが、既定以外の宛先は恒久的失敗（permanent）で拒否
    // 5. 外部送信はちょうど 3 回で、各プラットフォーム固有の Markdown ボディ形式になっている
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
    expect(transport).not.toHaveBeenCalled();
    await expect(handler(scheduled)).resolves.toEqual({ status: 'delivered' });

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
    expect(transport).toHaveBeenCalledTimes(3);
    expect(createSession).not.toHaveBeenCalled();
    // 【補足】期待する送信ボディ: タイトルは Markdown の先頭見出しから作られる（見出しの無い
    // 'Prompt result' / 'Notification' は本文がそのままタイトルになっている）。
    // DingTalk は msgtype=markdown、WeCom は markdown_v2、Feishu は interactive カード（schema 2.0）。
    expect(requests).toEqual(
      [
        { title: 'Scheduled report', text: scheduled.text },
        { title: 'Prompt result', text: 'Prompt result' },
        { title: 'Notification', text: 'Notification' },
      ].map((markdown) => ({
        method: 'POST',
        url: new URL(platform.url).pathname + new URL(platform.url).search,
        body:
          platform.type === 'dingtalk-webhook'
            ? { msgtype: 'markdown', markdown }
            : platform.type === 'wecom-webhook'
              ? {
                  msgtype: 'markdown_v2',
                  markdown_v2: { content: markdown.text },
                }
              : {
                  msg_type: 'interactive',
                  card: {
                    schema: '2.0',
                    body: {
                      elements: [{ tag: 'markdown', content: markdown.text }],
                    },
                  },
                },
      })),
    );
  } finally {
    // 【補足】後片付けは入れ子の try/finally で、途中が失敗しても
    // ワーカー停止 → サーバー停止 → 一時ディレクトリ削除 を必ず順に試みる。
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
