/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import stripAnsi from 'strip-ansi';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  TestRig,
  type,
  applyContainerSandboxNoProxy,
  fakeServerHostOptions,
} from '../test-helper.js';

// 【補足】このファイルの役割:
// モデルの応答の先頭に、本来は内部処理用のタグ（<analysis> / <summary>。会話圧縮などのプロンプトで使う形式）が
// 漏れ出した「プロトコルタグ漏洩（protocol tag leak）」を CLI が検出し、ユーザーに見せずにリクエストを
// 再試行することを、対話モードで確認する E2E テスト。
// 検出と再試行は packages/core/src/core/llm-chat.ts（LeadingProtocolTagLeakDetector、
// INVALID_STREAM_RETRY_CONFIG.protocolTagLeakMaxRetries = 2）が担う。
// 偽の OpenAI 互換サーバー（../fake-openai-server.ts）で、1 回目は漏洩の途中で SSE 接続を切断、
// 2 回目は漏洩したまま正常に完了、3 回目で正しい応答を返す台本にしている。

describe('Interactive protocol tag retry guard', () => {
  let fakeServer: FakeOpenAIServer | undefined;
  let rig: TestRig;
  let restoreNoProxy: () => void;

  beforeEach(() => {
    rig = new TestRig();
    restoreNoProxy = applyContainerSandboxNoProxy();
  });

  afterEach(async () => {
    await fakeServer?.close();
    fakeServer = undefined;
    restoreNoProxy();
    await rig.cleanup();
  });

  it.skipIf(process.platform === 'win32')(
    'retries protocol leaks across SSE disconnect and completed streams',
    async () => {
      // 【補足】台本:
      // 0: <analysis> で始まる内容を 1 チャンク送った直後に接続を切る（SSE の途中切断）
      // 1: タグをわざとチャンクの途中で分割して送り（'<ana' + 'lysis>...'）、最後まで正常に完了させる。
      //    分割されていても先頭のタグ漏洩として検出できることを確かめる。
      // 2: 正しい応答（目印の文字列）とトークン使用量を返す
      fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
        if (requestIndex === 0) {
          return {
            contentChunks: [
              '<analysis>hidden before disconnect',
              '</analysis><summary>WRONG_FIRST_ATTEMPT</summary>',
            ],
            disconnectAfterContentChunks: 1,
          };
        }

        if (requestIndex === 1) {
          return {
            contentChunks: [
              '<ana',
              'lysis>hidden completed attempt</analysis>',
              '<sum',
              'mary>WRONG_COMPLETED_SUMMARY</summary>',
            ],
          };
        }

        return {
          contentChunks: ['VISIBLE_TMUX_RETRY_RESPONSE_DONE'],
          usage: {
            prompt_tokens: 20,
            completion_tokens: 8,
            total_tokens: 28,
          },
        };
      }, fakeServerHostOptions());

      await rig.setup('interactive-protocol-tag-filtering-http-retry', {
        settings: {
          memory: {
            enableManagedAutoMemory: false,
            enableManagedAutoDream: false,
          },
          security: {
            auth: {
              selectedType: 'openai',
            },
          },
        },
      });

      const { ptyProcess, promise } = rig.runInteractive(
        '--auth-type',
        'openai',
        '--openai-api-key',
        'fake-key',
        '--openai-base-url',
        fakeServer.baseUrl,
        '--model',
        'fake-model',
      );

      try {
        // 【補足】起動完了の判定。runInteractive は --yolo 付きで起動するので、フッターの承認モード表示
        // 「YOLO mode」（中国語 UI なら「YOLO 模式」）が出たら準備完了とみなす（UI 言語に依存しないため）。
        const isReady = await rig.poll(
          () => /YOLO (模式|mode)/i.test(stripAnsi(rig._interactiveOutput)),
          30000,
          200,
        );
        expect(isReady, 'CLI did not start up in interactive mode').toBe(true);

        await type(ptyProcess, 'Return the deterministic retry response.');
        await type(ptyProcess, '\r');

        const sawVisibleSummary = await rig.waitForText(
          'VISIBLE_TMUX_RETRY_RESPONSE_DONE',
          15000,
        );
        expect(
          sawVisibleSummary,
          'Expected visible summary marker after HTTP retries',
        ).toBe(true);
        // 【補足】リクエストはちょうど 3 回（初回 + 再試行 2 回）で、再試行は初回とまったく同じ本文で送られる
        // （失敗した応答を履歴に混ぜずに、同じ問い合わせをやり直している）。
        expect(fakeServer.requests).toHaveLength(3);
        expect(fakeServer.requests[1]!.body).toEqual(
          fakeServer.requests[0]!.body,
        );
        expect(fakeServer.requests[2]!.body).toEqual(
          fakeServer.requests[0]!.body,
        );

        // 【補足】画面への出力全体に、漏洩したタグや失敗した試行の内容が一度も表示されていないこと。
        // ストリーミング中に一瞬でも表示されれば rawOutput に残るので、ここで検出できる。
        const renderedOutput = stripAnsi(rig._interactiveOutput);
        expect(renderedOutput).toContain('VISIBLE_TMUX_RETRY_RESPONSE_DONE');
        expect(renderedOutput).not.toContain('<analysis>');
        expect(renderedOutput).not.toContain('</analysis>');
        expect(renderedOutput).not.toContain('<summary>');
        expect(renderedOutput).not.toContain('</summary>');
        expect(renderedOutput).not.toContain('hidden before disconnect');
        expect(renderedOutput).not.toContain('hidden completed attempt');
        expect(renderedOutput).not.toContain('WRONG_FIRST_ATTEMPT');
        expect(renderedOutput).not.toContain('WRONG_COMPLETED_SUMMARY');
      } finally {
        ptyProcess.kill();
        await promise;
      }
    },
  );
});
