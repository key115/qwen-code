/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect } from 'vitest';
import { reply } from './helpers/fake-model.js';
import { pending } from './helpers/pending.js';
import { FAKE_MODEL, runQwen } from './helpers/run-qwen.js';

// 【補足】このファイルの役割: 旧 CLI（0.28）の認証の指定方法が新しい CLI（packages/qwen）でも
// 使えるかを確認するヘッドレス互換テスト。
// 【補足】E2E テストの共通事項（e2e/README.md 参照）:
// - runQwen()（helpers/run-qwen.ts）がビルド済み CLI（dist/main.js）を一時 HOME・偽モデル・
//   ブラックホールプロキシ付きの隔離環境で起動し、終了コード・stdout・stderr・モデルへのリクエストを返す。
// - model: [...] は偽モデル（helpers/fake-model.ts）の台本。reply('hi') なら 'hi' とだけ答える。
// - pending(名前, 今日の失敗パターン, 契約) は「未実装の互換項目」。契約が今日と同じ失敗をする間だけ通り、
//   実装されて契約が成立したら赤になる（そのとき it に書き換える）。第 2 引数の正規表現は現在の失敗理由。
// - 名前先頭の [H-...] は互換性台帳（ledger）の項目 ID。
describe('auth', () => {
  // 【補足】OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL の環境変数だけ（設定ファイル無し）で
  // 認証できること。現状はプロバイダー未設定エラー（A session ModelProvider is required）で失敗する。
  // モデルへのリクエストに FAKE_MODEL が使われたことも確認する。
  pending(
    '[H-AUTH-env] OPENAI_* environment variables alone are enough',
    [/A session ModelProvider is required/],
    async () => {
      const r = await runQwen({
        args: ['-p', 'say hi'],
        auth: 'openai-env',
        model: [reply('hi')],
      });
      expect(r.exitCode, 'exit code').toBe(0);
      expect(r.stdout).toBe('hi\n');
      expect(r.model.requests[0]?.model).toBe(FAKE_MODEL);
    },
  );

  // 【補足】旧 CLI の --auth-type openai オプションが受け付けられること。現状は未知のオプション扱い。
  pending(
    '[H-ARG-auth-type] --auth-type openai is accepted',
    [/unknown option '--auth-type'/],
    async () => {
      const r = await runQwen({
        args: ['--auth-type', 'openai', '-p', 'say hi'],
        model: [reply('hi')],
      });
      expect(r.exitCode, 'exit code').toBe(0);
      expect(r.stdout).toBe('hi\n');
    },
  );
});
