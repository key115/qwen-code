/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SettingsService } from '@qwen-code/resource';
import { ENV_CONFIG_DIR } from '../../config/brand.js';
import { Storage } from '../../config/storage.js';
import { _resetConfigHomeDirCache } from '../../utils/paths.js';
import { CustomProviderManager } from '../custom/customProviderManager.js';
import type { ModelSelectContext } from '../model/modelSelectContext.js';
import { ChatCompletionsTransport } from '../transport/impl/chatCompletionsTransport.js';
import { MessagesTransport } from '../transport/impl/messagesTransport.js';
import { ResponsesTransport } from '../transport/impl/responsesTransport.js';
import { ModelTransportManager } from '../transport/modelTransportManager.js';
import { createCustomModelProvidersFromSettingsTexts } from './customModelProviderFactory.js';
import { ModelProviderManager } from './modelProviderManager.js';

// 【補足】このファイルの役割:
// カスタムプロバイダー（ユーザーが settings.json に登録した OpenAI 互換ゲートウェイ等）経由で
// LLM にリクエストするとき、「最大出力トークン数（max output tokens）」がどの値に決まるかを
// 実際の HTTP サーバーを立てて end-to-end で検証する統合テスト。
// 優先順位は概ね次のとおり（強い順）:
//   1. 呼び出し側の上書き（overrideSelection.config / adjustment / selectionPolicy）＝「business overrides」
//   2. 永続化されたユーザー設定（settings.json の model.preferences.<key>.maxTokens）
//   3. プロバイダー定義のモデル既定値（providers.<id>.models[].maxOutputTokens）
//   4. それも無ければ DEFAULT_CUSTOM_PROVIDER_MAX_OUTPUT_TOKENS（32000, ../custom/builtins.ts）
// 関連: modelProviderManager.ts（select/inference の入口）、customModelProviderFactory.ts（設定文字列から
// プロバイダー生成）、../transport/impl/*Transport.ts（プロトコル別のリクエスト組み立て）。

// 【補足】3 種類の通信プロトコルごとの期待値テーブル。
// - path: そのプロトコルでリクエストが送られる URL パス
// - field: 最大出力トークン数を載せるリクエストボディのフィールド名（API ごとに名前が違う）
// - frames: テストサーバーが SSE（Server-Sent Events）で返すストリーミング応答の各チャンク。
//   どのプロトコルでも最終的にテキスト "answer" が 1 ブロック得られるよう作ってある。
// `as const` は TypeScript で値をリテラル型として固定する指定（Java の final より強く、
// 'openai' などの文字列そのものが型になる）。it.each で protocol を正確な型で渡すために使う。
const protocols = [
  {
    protocol: 'openai',
    path: '/v1/chat/completions',
    field: 'max_tokens',
    frames: [
      {
        id: 'a',
        model: 'm',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: 'answer' },
            finish_reason: null,
          },
        ],
      },
      {
        id: 'a',
        model: 'm',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      },
    ],
  },
  {
    protocol: 'openai-responses',
    path: '/v1/responses',
    field: 'max_output_tokens',
    frames: [
      { type: 'response.created', response: { id: 'a', model: 'm' } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'answer' },
      { type: 'response.completed', response: {} },
    ],
  },
  {
    protocol: 'anthropic',
    path: '/v1/messages',
    field: 'max_tokens',
    frames: [
      { type: 'message_start', message: { id: 'a', model: 'm' } },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: 'answer' },
      },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ],
  },
] as const;

// 【補足】it.each でプロトコルごとに同じシナリオを実行する。'$protocol' はテスト名に値を埋め込む書式。
// シナリオ全体で 1 本の長いテストになっており、設定を順に変えながら毎回リクエストボディの値を確かめる。
it.each(protocols)(
  '$protocol applies business overrides, persisted preferences, then provider defaults',
  async ({ protocol, path, field, frames }) => {
    // 【補足】一時ディレクトリを設定ホームとして使う。ENV_CONFIG_DIR を差し替え、paths.ts の
    // キャッシュをリセットしないと、実ユーザーの ~/.qwen 等の設定を読み書きしてしまう。
    const dir = await mkdtemp(join(tmpdir(), 'custom-output-tokens-'));
    vi.stubEnv(ENV_CONFIG_DIR, join(dir, 'config'));
    _resetConfigHomeDirCache();
    const settingsService = new SettingsService();
    const requests: Array<{
      path: string | undefined;
      body: Record<string, unknown>;
    }> = [];
    // 【補足】ローカルに偽の LLM API サーバーを立てる。受け取ったリクエスト（パスと JSON ボディ）を
    // requests に記録し、protocols の frames を SSE 形式（"data: ...\n\n"）でまとめて返す。
    // `for await (const chunk of req)` は Node.js のストリームを非同期イテレーターとして読む書き方。
    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      requests.push({ path: req.url, body: JSON.parse(raw) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''),
      );
    });
    let manager: ModelProviderManager | undefined;
    try {
      // 【補足】ポート 0 を指定すると OS が空きポートを割り当てる（並行テストでも衝突しない）。
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const source = settingsService.getUserSettingsSource(
        Storage.getGlobalSettingsPath(),
      );
      // 【補足】CustomProviderManager で settings.json に "gateway" プロバイダーを登録する。
      // モデル m のプロバイダー既定値は maxOutputTokens=8192。
      const configs = new CustomProviderManager(settingsService);
      await configs.create({
        providerId: 'gateway',
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        apiKey: 'test-only-key',
        protocol,
        models: [{ model: 'm', maxOutputTokens: 8192 }],
      });
      const transports = new ModelTransportManager([
        new ChatCompletionsTransport(),
        new ResponsesTransport(),
        new MessagesTransport(),
      ]);
      // 【補足】設定ファイルの文字列からカスタムプロバイダーを生成し、ModelProviderManager を起動する。
      // setMainModel でメインモデルを gateway/m にする（第 2 引数 false は【推測】永続化しない指定）。
      manager = new ModelProviderManager({
        userProviders: createCustomModelProvidersFromSettingsTexts(
          [source.read()],
          transports,
          settingsService,
          'user',
        ),
        modelTransportManager: transports,
        settingsService,
        projectPath: dir,
      });
      await manager.start();
      manager.setMainModel((await manager.getModel('gateway/m'))!, false);

      // 【補足】共通の検証ヘルパー:
      // 1. manager.select(input) でモデルと設定を解決（resolution）する
      // 2. その resolution で inference（推論リクエスト）を実行し、応答テキストが "answer" か確認
      // 3. 最後に偽サーバーへ届いたリクエストのボディで、model と最大出力トークン数（field）が期待値か確認
      async function assertRequestLimit(
        input: ModelSelectContext,
        expected: number,
        expectedModel = 'm',
      ) {
        const resolution = await manager!.select(input);
        const response = await manager!.inference({
          resolution,
          prompt: { messages: [{ role: 'user', content: 'hello' }] },
        });
        expect((await response.completed).blocks).toEqual([
          expect.objectContaining({ type: 'text', text: 'answer' }),
        ]);
        expect(requests.at(-1)).toEqual({
          path,
          body: expect.objectContaining({ model: expectedModel, [field]: expected }),
        });
      }

      // 【補足】(a) 何も上書きが無ければプロバイダー既定値 8192 が使われる。
      await assertRequestLimit({ purpose: 'main' }, 8192);
      // 【補足】(b) プロバイダー定義を更新（m=12288、helper=6144 を追加）し、summary 用途の
      // ルーティング先を helper に設定。replaceCustomProviders で稼働中の manager に反映させる。
      await configs.update({
        providerId: 'gateway',
        models: [
          { model: 'm', maxOutputTokens: 12288 },
          { model: 'helper', maxOutputTokens: 6144 },
        ],
      });
      const saved = JSON.parse(source.read()!);
      saved.providers.gateway.routing = { summary: 'helper' };
      source.mutate((settings) => {
        settings['providers'] = saved.providers;
        return true;
      });
      await manager.replaceCustomProviders(saved.providers, {});
      await assertRequestLimit({ purpose: 'main' }, 12288);

      // 【補足】(c) 永続化されたユーザー設定 model.preferences.<key>.maxTokens はプロバイダー既定値より
      // 優先される。既定値より小さい値（4096）でも大きい値（16384）でも採用されることを確かめる。
      // 設定ファイルの変更は stop/start で再読み込みさせる。title や、key 指定の summary も同じ値になる。
      for (const maxTokens of [4096, 16384]) {
        source.mutate((settings) => {
          settings['model'] = {
            preferences: {
              'gateway/m': { maxTokens },
              'gateway/helper': { maxTokens: 24576 },
            },
          };
          return true;
        });
        await manager.stop();
        await manager.start();
        manager.setMainModel((await manager.getModel('gateway/m'))!, false);
        await assertRequestLimit({ purpose: 'main' }, maxTokens);
        await assertRequestLimit({ purpose: 'title' }, maxTokens);
        await assertRequestLimit(
          {
            purpose: 'summary',
            overrideSelection: { key: 'gateway/m' },
          },
          maxTokens,
        );
      }
      // 【補足】(d) 呼び出し側の overrideSelection.config は永続化設定（16384）より優先される。
      await assertRequestLimit(
        {
          purpose: 'title',
          overrideSelection: {
            config: { context: { maxOutputTokens: 2048 } },
          },
        },
        2048,
      );
      await assertRequestLimit(
        {
          purpose: 'main',
          overrideSelection: {
            config: { context: { maxOutputTokens: 32768 } },
          },
        },
        32768,
      );
      // 【補足】(e) ルーティング設定の無い各種用途はメインモデル m に流れ、永続化設定 16384 が使われる。
      for (const purpose of [
        'hook_prompt', 'plan', 'auto_permission', 'insights', 'suggestion',
        'generate', 'web_fetch', 'side_question', 'fork',
      ] as const) {
        await assertRequestLimit({ purpose }, 16384);
      }
      // 【補足】(f) summary は routing で helper に向くので helper 側の永続化設定 24576 が使われる。
      // key で helper を明示した場合も同じ。config 上書きがあればそちら（40960）が優先。
      await assertRequestLimit({ purpose: 'summary' }, 24576, 'helper');
      await assertRequestLimit({
        purpose: 'main',
        overrideSelection: { key: 'gateway/helper' },
      }, 24576, 'helper');
      await assertRequestLimit({
        purpose: 'summary',
        overrideSelection: { config: { context: { maxOutputTokens: 40960 } } },
      }, 40960, 'helper');
      // 【補足】(g) parentSelection（親エージェントの選択結果）を引き継ぐケース。サブエージェント（task）や
      // compact（会話圧縮）などは親の上限 24576 をそのまま継承し、同じモデルに対する config 上書きが
      // あればそちら（40960）が優先される。suggestion で config が空なら親の値のまま。
      const parentSelection = await manager.select({
        purpose: 'main',
        overrideSelection: { config: { context: { maxOutputTokens: 24576 } } },
      });
      for (const purpose of ['main', 'hook_prompt', 'task', 'compact'] as const) {
        await assertRequestLimit({ purpose, parentSelection }, 24576);
        await assertRequestLimit({
          purpose,
          parentSelection,
          overrideSelection: {
            model: parentSelection.model,
            config: { context: { maxOutputTokens: 40960 } },
          },
        }, 40960);
      }
      await assertRequestLimit({
        purpose: 'suggestion',
        parentSelection,
        overrideSelection: { model: parentSelection.model, config: {} },
      }, 24576);
      for (const purpose of ['fork', 'side_question'] as const) {
        await assertRequestLimit({ purpose, parentSelection }, 24576);
      }
      // 【補足】(h) adjustment.kind='output-limit' は、既に解決済みの modelResolution に対して出力上限だけを
      // 差し替える指定（【推測】出力が上限で切れたときの再試行などで使う）。指定値 49152 がそのまま使われる。
      for (const purpose of ['main', 'fork'] as const) {
        await assertRequestLimit({
          purpose,
          modelResolution: parentSelection,
          adjustment: { kind: 'output-limit', maxOutputTokens: 49152 },
        }, 49152);
      }
      // 【補足】(i) selectionPolicy（manager 全体に差し込むモデル選択フック）は request 付きの選択で働き、
      // 呼び出し側の overrideSelection（1024）よりも優先される。key を返せばモデル自体も切り替わる。
      manager.setSelectionPolicy(async () => ({
        config: { context: { maxOutputTokens: 57344 } },
      }));
      await assertRequestLimit({
        purpose: 'main',
        request: { sessionId: 'test', turnIndex: 1 },
        overrideSelection: { config: { context: { maxOutputTokens: 1024 } } },
      }, 57344);
      manager.setSelectionPolicy(async () => ({ key: 'gateway/helper' }));
      await assertRequestLimit({
        purpose: 'main',
        request: { sessionId: 'test', turnIndex: 2 },
      }, 24576, 'helper');
      // 【補足】(j) ポリシーと永続化設定を消すとプロバイダー既定値（m=12288、helper=6144）に戻る。
      manager.setSelectionPolicy(undefined);
      source.mutate((settings) => {
        delete settings['model'];
        return true;
      });
      await manager.stop();
      await manager.start();
      manager.setMainModel((await manager.getModel('gateway/m'))!, false);
      await assertRequestLimit({ purpose: 'main' }, 12288);
      await assertRequestLimit({ purpose: 'summary' }, 6144, 'helper');
      // 【補足】(k) モデル定義から maxOutputTokens を外すと、組み込み既定値 32000 が使われる。
      // 最後に、送信されたリクエスト総数が想定どおり 40 件であること（余計な/欠けた呼び出しが無いこと）を確認。
      await configs.update({
        providerId: 'gateway',
        models: [{ model: 'm' }, { model: 'helper', maxOutputTokens: 6144 }],
      });
      await manager.replaceCustomProviders(JSON.parse(source.read()!).providers, {});
      await assertRequestLimit({ purpose: 'main' }, 32000);
      expect(requests).toHaveLength(40);
    } finally {
      // 【補足】後片付け: manager とファイル監視の停止、HTTP サーバーの接続を強制切断してから close、
      // 環境変数の差し替えを戻し、一時ディレクトリを削除する。これを怠ると他テストに状態が漏れる。
      await manager?.stop();
      await settingsService.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      vi.unstubAllEnvs();
      _resetConfigHomeDirCache();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
