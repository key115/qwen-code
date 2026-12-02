/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./live-setup.ts の registerLiveSetupRoutes() が登録する
// POST /live/setup（Live Voice 機能の設定更新 API）の入力検証テスト。
// model / voice / endpoint の各フィールドについて、正しい値はそのまま LiveSetupController.update() に
// 渡り、不正な値は 400 で弾かれてコントローラーまで届かないことを確認する。
// 本番では packages/cli/src/serve/server.ts から registerLiveSetupRoutes() が呼ばれる。
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { LiveSetupController } from '../live/live-setup-controller.js';
import { registerLiveSetupRoutes } from './live-setup.js';

// 【補足】テスト用アプリを作る。controller は update() だけを持つモック（vi.fn）で、
// 受け取った値をそのまま echo する。mutate は本番では auth.ts の createMutationGate() が作る
// 変更系ゲート（トークン未設定時などに変更系リクエストを制限するミドルウェア）を返すが、
// ここでは何もせず next() する passthrough に差し替えて、
// ルートの入力検証ロジックだけを分離して検証できるようにしている。
function createApp() {
  const update = vi.fn(async (value: unknown) => ({ v: 1, echoed: value }));
  const controller = { update } as unknown as LiveSetupController;
  const app = express();
  app.use(express.json());
  const passthrough: RequestHandler = (_req, _res, next) => next();
  registerLiveSetupRoutes(app, { controller, mutate: () => passthrough });
  return { app, update };
}

describe('POST /live/setup', () => {
  // 【補足】正常系: model と voice を指定すると 200 を返し、両方がそのまま update() に渡ること。
  it('forwards a model and voice selection to the controller', async () => {
    const { app, update } = createApp();
    const response = await request(app)
      .post('/live/setup')
      .send({ model: 'openai:qwen3.5-omni-plus-realtime', voice: 'Ethan' });

    expect(response.status).toBe(200);
    expect(update).toHaveBeenCalledWith({
      model: 'openai:qwen3.5-omni-plus-realtime',
      voice: 'Ethan',
    });
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // 文字列以外（7）、空白のみ（'   '）、空文字（''）、256 文字超（257 文字）は
  // いずれも invalid_live_model で 400 になり、update() が呼ばれないことを検証する。
  // テスト名の %s には各行の最初の要素（フィールド名）が埋め込まれる。
  it.each([
    ['model', 7],
    ['model', '   '],
    ['voice', ''],
    ['voice', 'x'.repeat(257)],
  ])(
    'rejects an invalid %s before reaching the controller',
    async (field, value) => {
      const { app, update } = createApp();
      const response = await request(app)
        .post('/live/setup')
        .send({ [field]: value });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('invalid_live_model');
      expect(update).not.toHaveBeenCalled();
    },
  );

  // 【補足】正常系: endpoint（OpenAI 互換 API のベース URL）が update() にそのまま渡ること。
  it('forwards an endpoint to the controller', async () => {
    const { app, update } = createApp();
    const response = await request(app).post('/live/setup').send({
      endpoint: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    });

    expect(response.status).toBe(200);
    expect(update).toHaveBeenCalledWith({
      endpoint: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    });
  });

  // 【補足】空文字の endpoint は「既定値に戻す」意味なので、エラーにせず update() に渡ること。
  // model/voice と違い endpoint は空文字が有効値である点がポイント。
  it('forwards an empty endpoint, which restores the default', async () => {
    const { app, update } = createApp();
    const response = await request(app)
      .post('/live/setup')
      .send({ endpoint: '' });

    expect(response.status).toBe(200);
    expect(update).toHaveBeenCalledWith({ endpoint: '' });
  });

  // 【補足】文字列以外（7、null）や 2048 文字超の endpoint は invalid_live_endpoint で 400 になり、
  // update() が呼ばれないことを検証する。%j は値を JSON 形式でテスト名に埋め込む書式指定子。
  it.each([7, null, 'x'.repeat(2049)])(
    'rejects an invalid endpoint %j before reaching the controller',
    async (value) => {
      const { app, update } = createApp();
      const response = await request(app)
        .post('/live/setup')
        .send({ endpoint: value });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('invalid_live_endpoint');
      expect(update).not.toHaveBeenCalled();
    },
  );
});
