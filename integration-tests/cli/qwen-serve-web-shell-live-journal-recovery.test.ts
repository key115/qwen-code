/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DaemonEvent, DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import {
  makeTempWorkspace,
  spawnDaemon,
  type SpawnedDaemon,
} from './_daemon-harness.js';

// 【補足】このファイルの役割: Web Shell の React SDK（@qwen-code/web-shell/daemon-react-sdk の
// DaemonSessionProvider / useTranscriptBlocks）が、daemon の「ライブジャーナル」（実行中ターンのイベントを
// 保持するメモリ上のバッファ）の切り詰め（history_truncated）を検出したとき、ターン終了後に 1 回だけ
// 履歴を再ロードして欠けたチャンクを補修（repair）することを、実 daemon 相手に検証する統合テスト。
// - モデルの代わりにモック ACP エージェント（integration-tests/fixtures/mock-acp-child/agent.mjs）を
//   QWEN_CLI_ENTRY で差し込み、chunk-0〜chunk-19 の 20 チャンクを出させる。
// - ブラウザ環境は JSDOM で globalThis.window / document / navigator を差し替えて模擬する。
// - 補修判定ロジックは packages/web-shell/client/daemon/session/live-journal-repair.ts。

// 【補足】ESM では CommonJS の __dirname が存在しないため、import.meta.url から自前で求める定番の書き方。
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT_PATH = path.resolve(
  __dirname,
  '../fixtures/mock-acp-child/agent.mjs',
);

// 【補足】テスト間で共有する状態。React の createRoot や Web Shell SDK は JSDOM でグローバルを差し替えた後に
// 動的 import する必要があるため、`typeof import('...')` 型の変数として宣言だけしておく。
let activeDaemon: SpawnedDaemon | undefined;
let root: Root | undefined;
let dom: JSDOM;
let createRoot: typeof import('react-dom/client').createRoot;
let DaemonSessionProvider: typeof import('@qwen-code/web-shell/daemon-react-sdk').DaemonSessionProvider;
let useTranscriptBlocks: typeof import('@qwen-code/web-shell/daemon-react-sdk').useTranscriptBlocks;
// 【補足】差し替え前のグローバルプロパティ記述子（property descriptor）を保存し、afterAll で元に戻す。
// IS_REACT_ACT_ENVIRONMENT は React に「act() でテストしている」と知らせるフラグ。
const originalGlobalDescriptors = new Map(
  ['window', 'document', 'navigator', 'IS_REACT_ACT_ENVIRONMENT'].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  ),
);

beforeAll(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost',
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: dom.window,
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: dom.window.document,
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: dom.window.navigator,
  });
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    configurable: true,
    value: true,
  });
  ({ createRoot } = await import('react-dom/client'));
  ({ DaemonSessionProvider, useTranscriptBlocks } = await import(
    '@qwen-code/web-shell/daemon-react-sdk'
  ));
});

afterAll(() => {
  dom.window.close();
  for (const [key, descriptor] of originalGlobalDescriptors) {
    if (descriptor) {
      Object.defineProperty(globalThis, key, descriptor);
    } else {
      Reflect.deleteProperty(globalThis, key);
    }
  }
});

// 【補足】各テスト後に React ルートのアンマウントと daemon 停止を行う（テスト本体の finally と二重でも安全）。
afterEach(async () => {
  if (root) {
    await act(async () => root?.unmount());
    root = undefined;
  }
  await activeDaemon?.dispose();
  activeDaemon = undefined;
});

// 【補足】session_update イベントからテキスト（update.content.text）を取り出す。該当しなければ undefined。
function eventText(event: DaemonEvent): string | undefined {
  if (event.type !== 'session_update' || !event.data) return undefined;
  return (event.data as { update?: { content?: { text?: string } } }).update
    ?.content?.text;
}

// 【補足】条件が真になるまで 20ms 間隔でポーリングする。待機を act() で包むのは、
// その間に起きる React の状態更新を確実に反映させるため。期限切れなら description 付きで例外を投げる。
async function waitFor(
  condition: () => boolean,
  description: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  throw new Error(`Timed out waiting for ${description}`);
}

describe('qwen serve Web Shell live journal recovery', () => {
  // 【補足】検証の流れ:
  // 1. fetch をラップして全リクエストのパスを記録する（/load と /prompt の回数を後で数えるため）。
  // 2. --max-journal-events 3 / --max-journal-bytes 300 でジャーナルを極小にして daemon を起動し、
  //    20 チャンク出力後に 1.5 秒待ってからターンが終わるモックエージェントを使う。
  // 3. SSE 購読で chunk-19 を観測した（＝ジャーナルが確実に切り詰められた）後、ターン終了前に Web Shell を接続する。
  // 4. 接続直後は切り詰めマーカー（source: 'history_truncated'）のブロックが見えることを確認。
  // 5. ターン終了後、chunk-0〜chunk-19 が揃いマーカーが消える＝補修が一括で（atomically）行われたことを確認。
  // 6. /load は 2 回（初回接続 + 補修 1 回）、/prompt は 1 回だけ（補修でモデルへ再要求しない）、
  //    chunk-0 は重複せず 1 回だけ現れることを検証する。
  it('repairs once after terminal without another model request', async () => {
    const workspace = makeTempWorkspace('web-shell-live-journal-recovery');
    const originalFetch = globalThis.fetch;
    const requestPaths: string[] = [];
    try {
      globalThis.fetch = async (input, init) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        requestPaths.push(new URL(url, 'http://localhost').pathname);
        return await originalFetch(input, init);
      };
      activeDaemon = await spawnDaemon({
        workspaceCwd: workspace,
        extraArgs: ['--max-journal-events', '3', '--max-journal-bytes', '300'],
        env: {
          QWEN_CLI_ENTRY: MOCK_AGENT_PATH,
          MOCK_ACP_MODE: 'echo',
          MOCK_ACP_EMIT_CHUNKS: '20',
          MOCK_ACP_PROMPT_DELAY_MS: '1500',
        },
      });
      const created = await activeDaemon.client.createOrAttachSession({
        sessionScope: 'thread',
      });
      // 【補足】AbortController は購読ループを外部から止めるための仕組み（Java の Future.cancel に近い）。
      // for await で SSE イベントを非同期イテレートし、chunk-19 を見たら抜ける。
      const observerAbort = new AbortController();
      const sawLastChunk = (async () => {
        for await (const event of activeDaemon!.client.subscribeEvents(
          created.sessionId,
          { signal: observerAbort.signal },
        )) {
          if (eventText(event) === 'chunk-19') return;
        }
      })();
      // 【補足】prompt は await せず Promise のまま保持する（ターンを走らせたまま Web Shell を接続するため）。
      const prompt = activeDaemon.client.prompt(created.sessionId, {
        prompt: [{ type: 'text', text: 'repair this turn in Web Shell' }],
      });
      await sawLastChunk;
      observerAbort.abort();

      // 【補足】Harness は何も描画せず、フックの戻り値（トランスクリプトのブロック列）を外側の変数へ書き出すだけの
      // テスト用コンポーネント。これで React の内部状態をテストから観察できる。
      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        blocks = useTranscriptBlocks();
        return null;
      }
      const container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root?.render(
          // `children` is the one required prop on DaemonSessionProviderProps,
          // and a trailing createElement argument does not satisfy it — the
          // call only type checks with children in the props object. The lint
          // rule guards JSX readability, which does not apply in this .ts file
          // where createElement is already being called by hand.
          //
          // 日本語
          // `children` は DaemonSessionProviderProps で唯一の必須プロパティであり、createElement の末尾引数として
          // 渡しても型上はそれを満たさない — props オブジェクトに children を入れたときだけ型チェックが通る。
          // この lint ルールは JSX の可読性を守るためのもので、createElement を手で呼んでいるこの .ts ファイルには当てはまらない。
          // eslint-disable-next-line react/no-children-prop
          createElement(DaemonSessionProvider, {
            autoConnect: true,
            baseUrl: activeDaemon!.base,
            token: activeDaemon!.token,
            sessionId: created.sessionId,
            children: createElement(Harness),
          }),
        );
      });

      await waitFor(
        () =>
          blocks.some(
            (block) =>
              'source' in block && block.source === 'history_truncated',
          ),
        'visible live journal marker',
      );
      await act(async () => {
        await prompt;
      });
      await waitFor(
        () =>
          JSON.stringify(blocks).includes('chunk-0') &&
          JSON.stringify(blocks).includes('chunk-19') &&
          !blocks.some(
            (block) =>
              'source' in block && block.source === 'history_truncated',
          ),
        'atomically repaired complete turn',
      );

      expect(
        requestPaths.filter((pathname) => pathname.endsWith('/load')),
      ).toHaveLength(2);
      expect(
        requestPaths.filter((pathname) => pathname.endsWith('/prompt')),
      ).toHaveLength(1);
      expect(JSON.stringify(blocks).match(/chunk-0/g)).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
      if (root) {
        await act(async () => root?.unmount());
        root = undefined;
      }
      await activeDaemon?.dispose();
      activeDaemon = undefined;
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  }, 30_000);
});
