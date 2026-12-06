/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_FIXED_ENV_PREFIX, parseSdkInputBlock } from '@qwen-code/core';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SDKMessage } from '@qwen-code/core';
import {
  HeadlessSession,
  type HeadlessSessionParams,
} from './headlessSession.js';
import type { ThreadHost } from '../thread-manager/thread-session/contract/hostContext.js';

// 【補足】このファイルの役割: ./headlessSession.ts の HeadlessSession（-p / stream-json 実行の本体）の
// 単体テスト。(1) stream-json 入力のユーザーメッセージ（テキスト・画像などの構造化コンテンツ）が
// 壊されずにスレッドマネージャー（ThreadManager）へ渡るか、(2) 終了時のバックグラウンドタスク待機
// ポリシー（./backgroundWindDownPolicy.ts）が正しく適用されるか、を検証する。

// 【補足】最小構成の HeadlessSession を作るヘルパー。submitMessage のモックは呼ばれると即座に
// private メソッド resolveTurn で結果（success）を返し、1 ターンを完了させる。
// `session['resolveTurn']` のようなブラケット記法は、TypeScript の private メンバーに
// テストからアクセスするための抜け道（コンパイル時の private チェックを回避できる）。
// openedSessionId / host を直接設定し、セッションを開いた後の状態を作っている。
function createSession() {
  const result = { type: 'result', subtype: 'success' } as SDKMessage;
  const manager = {
    requireSession: () => ({ signal: new AbortController().signal }),
    submitMessage: vi.fn(async (..._args: unknown[]) =>
      session['resolveTurn'](result),
    ),
  };
  const session = new HeadlessSession({
    settings: { merged: {} },
    cliArgs: {},
    threadManager: manager,
    workspaceRoot: '/workspace',
  } as unknown as HeadlessSessionParams);
  session['openedSessionId'] = 'test-session';
  session['host'] = {} as ThreadHost;
  return { session, manager, result };
}

describe('headless stream-json user content', () => {
  const image = {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' },
  };

  // 【補足】画像のみ / テキスト・画像・テキストの混在 / URL 参照の画像、の 3 パターンで、
  // パース結果が ThreadManager.submitMessage の第 3 引数（ユーザーメッセージ）にそのまま入ることを確認する。
  // 構造化コンテンツが文字列に潰されると画像などが LLM に届かなくなるため。
  it.each(
    [
      [image],
      [{ type: 'text', text: 'first' }, image, { type: 'text', text: 'last' }],
      [
        {
          type: 'image',
          source: { type: 'url', url: 'https://example.com/a.png' },
        },
      ],
    ].map((content) => ({ content })),
  )(
    'passes structured content intact to ThreadManager: %j',
    async ({ content: blocks }) => {
      const { session, manager, result } = createSession();
      const parsed = session['tryParseUserPrompt']({
        message: { content: blocks.map(block => parseSdkInputBlock(block)) },
      });
      await expect(session['submitTurn'](parsed!)).resolves.toBe(result);
      expect(manager.submitMessage.mock.calls[0]?.[2]).toMatchObject({
        type: 'user',
        message: { role: 'user', content: blocks.map(block => parseSdkInputBlock(block)) },
      });
    },
  );

  // 【補足】後方互換: 文字列のプロンプトはテキストブロックに変換され、content が文字列なら
  // 文字列のまま、配列内の文字列要素はテキストブロックとして扱われる。
  it('keeps plain prompts and legacy string entries working', async () => {
    const { session, manager } = createSession();
    await session['submitTurn']('hello');
    expect(manager.submitMessage.mock.calls[0]?.[2]).toMatchObject({
      message: { content: [{ type: 'text', text: 'hello' }] },
    });
    expect(session['tryParseUserPrompt']({ message: { content: 'hello' } })).toBe(
      'hello',
    );
    expect(
      session['tryParseUserPrompt']({ message: { content: ['hello', image] } }),
    ).toEqual([{ type: 'text', text: 'hello' }, parseSdkInputBlock(image)]);
  });

  // 【補足】null 要素や text が数値のブロックなど不正な content は例外にする（黙って捨てない）。
  it.each(
    [
      [null],
      [{ type: 'text', text: 1 }],
    ].map((content) => ({ content })),
  )('rejects invalid or empty content: %j', ({ content }) => {
    const { session } = createSession();
    expect(() =>
      session['tryParseUserPrompt']({ message: { content } }),
    ).toThrow();
  });
});

// 【補足】終了時のバックグラウンドタスク待機ポリシーの検証。環境変数を未設定（undefined）に
// stubEnv してから各テストを行い、afterEach で元に戻す。
describe('headless background wind-down policy', () => {
  const envName = `${BRAND_FIXED_ENV_PREFIX.replace(/_$/, '')}CLI_PRINT_BG_WAIT_CEILING_MS`;

  beforeEach(() => vi.stubEnv(envName, undefined));
  afterEach(() => vi.unstubAllEnvs());

  it('hard-bounds shutdown so a running background task cannot hang -p', () => {
    // A foreground process has no external host to wind it down, so the
    // daemon's 10s bound must apply to -p too; otherwise a background task
    // that never exits keeps the CLI alive for the full 600s wait ceiling.
    // フォアグラウンドのプロセスには外から終了させるホストがないため、
    // -p にもデーモンと同じ 10 秒の上限を適用する。適用しないと、
    // 終了しないバックグラウンドタスクのために CLI が最大 600 秒間残る。
    const { session } = createSession();
    expect(session['backgroundWindDownPolicy']()).toEqual({
      waitCeilingMs: 600_000,
      boundMs: 10_000,
    });
  });

  // 【補足】待機時間を明示した場合はその値だけを使い、10 秒のハード上限は付けない（0 は無期限）。
  it.each([
    ['30000', 30_000],
    ['0', 0],
  ])('honors explicit wait %s without a hard bound', (raw, expected) => {
    vi.stubEnv(envName, raw);
    const { session } = createSession();
    expect(session['backgroundWindDownPolicy']()).toEqual({
      waitCeilingMs: expected,
    });
  });
});
