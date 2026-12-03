/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENV_FEATURE_PREFIX } from '../config/brand.js';
import type { Config } from '../config/config.js';
import type { ToolUseContext } from '../tools/tool-types.js';
import { LIST_AGENTS_TOOL_NAME } from '../tools/tool-names.js';
import { CROSS_SESSION_FEATURE_NAME } from './cross-session-feature.js';
import { ListAgentsTool } from './list-agents-tool.js';
import { peerHandle, type PeerEntry } from './peer-listing.js';

// 【補足】このファイルの役割: list-agents-tool.ts の ListAgentsTool（モデルが SendMessage の宛先を探すためのツール）を検証する。
// このツールは (a) プロセス内で動くエージェント（チームメイト・バックグラウンドのサブエージェント）と
// (b) 同じマシン・同じユーザーで動く他の Qwen Code セッション（ピア）を 1 つの一覧にまとめてモデルに返す。
// 登録は config/config.ts の registerTool(new ListAgentsTool(this))。

// 【補足】peer-listing.js のうち listAllPeers()（実際にソケットやレジストリを調べてピアを列挙する関数）だけをモックに差し替え、
// それ以外（peerHandle や整形関数）は本物を使う。importOriginal で元のモジュールを読み込み、スプレッドで上書きする定番パターン。
// これで実際のファイルシステムやソケットに触れずに「ピアが何件見つかったか」をテストごとに決められる。
const listAllPeersMock = vi.hoisted(() => vi.fn());
vi.mock('./peer-listing.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./peer-listing.js')>();
  return { ...actual, listAllPeers: listAllPeersMock };
});

// 【補足】セッション間メッセージ機能（CROSS_SESSION）を有効化する環境変数名。機能フラグは環境変数で開けられる。
const FEATURE_ENV = `${ENV_FEATURE_PREFIX}${CROSS_SESSION_FEATURE_NAME}`;

// 【補足】ツールが参照する Config の最小スタブ。taskRegistry.all() がプロセス内のタスク（エージェント等）一覧を返す。
function makeConfig(tasks: unknown[] = []): Config {
  return {
    taskRegistry: { all: () => tasks },
  } as unknown as Config;
}

// 【補足】listAllPeers() が返すピア 1 件分のテストデータを作る。session はセッションレジストリに書かれる情報
// （pid・作業ディレクトリ・ソケットパス・状態など）を模したもの。
function peerEntry(name: string, socketPath: string): PeerEntry {
  return {
    transport: 'uds',
    address: `uds:${socketPath}`,
    baseName: name,
    displayName: name,
    handle: peerHandle(socketPath),
    ref: 'abc123',
    session: {
      pid: 7,
      procStart: 0,
      startedAt: Date.now() - 30_000,
      cwd: '/tmp/other',
      messagingSocketPath: socketPath,
      peerProtocol: 1,
      kind: 'interactive',
      status: 'idle',
    },
  };
}

// 【補足】ツールを組み立てて実行するヘルパー。build({}) で引数なしの呼び出しを作り、executeWithContext() を実行する。
// `as never` は「どんな型にも代入できる」型でのキャストで、引数の型チェックを黙らせるためのテスト専用の書き方。
// `!` は executeWithContext が必ず定義されていると型チェッカーに伝える非 null アサーション。
async function run(config: Config) {
  const tool = new ListAgentsTool(config);
  return tool.build({} as never).executeWithContext!({
    signal: new AbortController().signal,
    callId: 'call-1',
  } as ToolUseContext);
}

describe('ListAgents', () => {
  let previous: string | undefined;

  // 【補足】各テスト前に機能フラグを有効化し（元の値は退避）、モックを初期化して既定で「ピア 0 件」を返すようにする。
  // afterEach で環境変数を元に戻し、他のテストファイルへ影響を残さない。
  beforeEach(() => {
    previous = process.env[FEATURE_ENV];
    process.env[FEATURE_ENV] = '1';
    listAllPeersMock.mockReset();
    listAllPeersMock.mockResolvedValue([]);
  });

  afterEach(() => {
    if (previous === undefined) delete process.env[FEATURE_ENV];
    else process.env[FEATURE_ENV] = previous;
  });

  it('is named ListAgents', () => {
    expect(new ListAgentsTool(makeConfig()).name).toBe(LIST_AGENTS_TOOL_NAME);
  });

  // 【補足】ピアもエージェントも無いとき、空の結果ではなく「到達可能なものはない（none reachable）」とモデルに伝えること。
  it('reports an empty listing when nothing is reachable', async () => {
    const result = await run(makeConfig());
    expect(result.llmContent).toContain('none reachable');
  });

  // 【補足】ピアが見つかれば名前がモデル向けテキスト（llmContent）に入り、UI/テレメトリ向けの toolUseResult に件数が入る。
  it('lists reachable peers', async () => {
    listAllPeersMock.mockResolvedValue([peerEntry('api', '/tmp/a.sock')]);
    const result = await run(makeConfig());
    expect(result.llmContent).toContain('api');
    expect(result.toolUseResult).toMatchObject({ peerCount: 1 });
  });

  // 【補足】プロセス内エージェントは実行中（running）のものだけを列挙し、完了済み（completed）は宛先にならないので除外する。
  it('lists running in-process agents', async () => {
    const result = await run(
      makeConfig([
        { type: 'local_agent', status: 'running', agentName: 'Reviewer' },
        { type: 'local_agent', status: 'completed', agentName: 'Finished' },
      ]),
    );
    expect(result.llmContent).toContain('Reviewer');
    expect(result.llmContent).not.toContain('Finished');
  });

  // 【補足】bash などエージェント以外のタスクは SendMessage で宛先にできないので一覧に出さない。
  it('ignores task types that SendMessage cannot address', async () => {
    const result = await run(
      makeConfig([{ type: 'bash', status: 'running', agentName: 'Shell' }]),
    );
    expect(result.llmContent).not.toContain('Shell');
  });

  // 【補足】taskRegistry を持たない Config でも例外にならず、何らかのテキストを返すこと（防御的な実装の確認）。
  it('tolerates a session with no task registry', async () => {
    const result = await run({} as Config);
    expect(result.llmContent).toBeTruthy();
  });
});
