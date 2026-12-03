/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  applyContainerSandboxNoProxy,
  fakeServerHostOptions,
  TestRig,
} from '../test-helper.js';
import {
  ABOUT_FIELD,
  InteractiveSession,
  sendAboutUntilRendered,
} from './interactive-session.js';

// 【補足】このファイルの役割:
// スラッシュコマンド（ここでは /about）の結果が、対話画面のトランスクリプト（会話履歴の表示欄）に
// 実際に表示されることを E2E で確認するテスト。
// - CLI は InteractiveSession（./interactive-session.ts）で疑似端末上に起動する。
// - LLM の代わりに偽の OpenAI 互換サーバー（../fake-openai-server.ts）を立て、モデルへの
//   リクエストが 1 件も飛ばないこと（＝表示がモデル応答ではなくコマンド自身の出力であること）も確かめる。
// - TestRig（../test-helper.ts）がテスト用の一時ディレクトリと .qwen/settings.json を用意する。

// Per-case ceiling with slack over the self-hosted docker leg's worst case:
// the 180s ready-prompt budget plus the ~110s /about window (its 90s deadline
// is checked only after a trailing 20s waitForScreen) sums to 290s of the
// 300s default testTimeout, so a boot stall would otherwise surface as a bare
// vitest timeout instead of the wait that overran.
//
// 日本語
// テストケースごとの上限時間。最も遅い self-hosted docker 環境の最悪値に余裕を持たせている。
// 起動待ち（ready-prompt）180 秒 + /about の再試行枠 約 110 秒（90 秒の期限は、最後の 20 秒の
// waitForScreen が終わった後にしか判定されない）= 290 秒で、既定の testTimeout 300 秒ぎりぎりになる。
// そのままだと起動の詰まりが「どの待ちが超過したか」ではなく、ただの vitest タイムアウトとして
// 報告されてしまうため、360 秒に広げている。
const CASE_OPTS = { timeout: 360_000 };

describe('Command output visibility', () => {
  let rig: TestRig;
  let server: FakeOpenAIServer | undefined;
  let session: InteractiveSession | undefined;
  let restoreNoProxy: () => void;

  // 【補足】コンテナサンドボックス内の CLI からホスト側の偽サーバーへ届くよう NO_PROXY を設定する
  // （サンドボックス外では何もしない）。戻り値の関数で元の値に戻す。
  beforeEach(() => {
    rig = new TestRig();
    restoreNoProxy = applyContainerSandboxNoProxy();
  });

  // 【補足】try/finally で、セッションの close が失敗しても偽サーバー停止・環境変数復元・
  // 一時ディレクトリ削除を必ず行い、次のテストに状態を持ち越さないようにしている。
  afterEach(async () => {
    try {
      await session?.close();
    } finally {
      session = undefined;
      await server?.close();
      server = undefined;
      restoreNoProxy();
      await rig.cleanup();
    }
  });

  // 【補足】/about の実行結果が画面に出ることを確認する。設定では自動メモリ・フォローアップ提案を切り、
  // 起動中にモデルへの余計なリクエストが発生しないようにしている（最後の requests 0 件の検査のため）。
  it('puts a slash command transcript row on screen', CASE_OPTS, async () => {
    await rig.setup('command-output-visibility', {
      settings: {
        memory: {
          enableManagedAutoMemory: false,
          enableManagedAutoDream: false,
        },
        ui: {
          enableFollowupSuggestions: false,
        },
        security: {
          auth: {
            selectedType: 'openai',
          },
        },
      },
    });
    // 【補足】偽サーバーは呼ばれないはずなので、呼ばれたら分かる目印の文字列を返すだけにしている。
    server = await startFakeOpenAIServer(
      () => ({ content: 'VISIBILITY_UNEXPECTED_REQUEST' }),
      fakeServerHostOptions(),
    );
    session = await InteractiveSession.start({
      cwd: rig.testDir!,
      // The readiness string and the field label below are English UI strings,
      // and the session spawns from `process.env` with no per-run override.
      // 起動完了の目印や下の項目名は英語の UI 文字列であり、セッションは `process.env` を引き継いで
      // 起動するため（実行ごとの上書きがない）、言語を英語に固定する。
      env: { QWEN_CODE_LANG: 'en' },
      args: [
        '--auth-type',
        'openai',
        '--openai-api-key',
        'fake-key',
        '--openai-base-url',
        server.baseUrl,
        '--model',
        'fake-model',
      ],
    });

    // Differential half: without it the wait below could be satisfied by boot
    // output and would prove nothing about the command.
    // 差分を取るための前半部分。これが無いと、下の待ちが起動時の出力だけで満たされてしまい、
    // コマンドについて何も証明できない（「コマンド実行前には出ていなかった」ことを先に確認しておく）。
    expect(await session.screen()).not.toContain(ABOUT_FIELD);

    await sendAboutUntilRendered(session);

    // The row came from the command, not from a model turn echoing it.
    // 表示された行はコマンド自身の出力であり、モデルの応答がそれを真似たものではない
    // （モデルへのリクエストが 0 件であることで確認する）。
    expect(server.requests).toHaveLength(0);
  });
});
