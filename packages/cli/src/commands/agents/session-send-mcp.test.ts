/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 非公開コマンド `qwen agents session-send-mcp`（./session-send-mcp.ts）の単体テスト。
// このコマンドはデーモン（qwen serve）がセッションエージェント（Claude Code / Codex 等）に渡す
// stdio MCP サーバーで、唯一のツール session_send がデーモンの実行ごとのエンドポイントへ POST する。
// ここでは軽量モジュール側の振る舞い（コマンドが非表示であること、POST の組み立てとエラー変換、
// トークン必須チェック、MCP SDK の遅延読み込み、../../cli.ts の高速経路用 URL 解析）を検証する。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  postSessionSend,
  readSessionSendMcpUrl,
  sessionSendMcpCommand,
} from './session-send-mcp.js';

// 【補足】重い MCP サーバー本体（./session-send-mcp-server.ts）をモックに差し替える。
// vi.mock のファクトリはファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// そこで参照するモック関数は vi.hoisted() で同じく先に作っておく必要がある（AGENTS.md の Test gotchas 参照）。
const { runSessionSendMcp } = vi.hoisted(() => ({
  runSessionSendMcp: vi.fn(async (_url: string) => {}),
}));
vi.mock('./session-send-mcp-server.js', () => ({ runSessionSendMcp }));

// 【補足】指定のステータスと JSON 本文を返す偽 fetch。呼び出された URL と RequestInit を calls に記録し、
// メソッド・ヘッダー・本文が正しく組み立てられたかを後から検証できるようにする。
function fakeFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe('session-send-mcp', () => {
  // 【補足】describe: false は yargs でヘルプ一覧に表示しない指定。利用者が直接打つコマンドではないため。
  it('is a hidden command', () => {
    expect(sessionSendMcpCommand.command).toBe('session-send-mcp');
    expect(sessionSendMcpCommand.describe).toBe(false);
  });

  // 【補足】正常系: POST メソッド・Bearer トークン・{ text } の JSON 本文で送り、成功時にツールの答え 'sent' を返す。
  it('posts the text with the run token and answers "sent"', async () => {
    const { impl, calls } = fakeFetch(200, { sent: true });
    await expect(
      postSessionSend(
        'http://127.0.0.1:4170/x/send',
        'tok',
        '@Bob please review',
        impl,
      ),
    ).resolves.toBe('sent');
    expect(calls[0]!.url).toBe('http://127.0.0.1:4170/x/send');
    expect(calls[0]!.init.method).toBe('POST');
    expect(
      (calls[0]!.init.headers as Record<string, string>)['Authorization'],
    ).toBe('Bearer tok');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      text: '@Bob please review',
    });
  });

  // 【補足】デーモンが 409 などで拒否したら、ステータスと message を含むエラーで reject する。
  // このエラー文は MCP のツール結果としてモデルに返り、モデルが状況を理解できるようにする。
  it('reports the daemon refusal to the model', async () => {
    const { impl } = fakeFetch(409, {
      error: 'run_not_running',
      message: 'The run is not running.',
    });
    await expect(
      postSessionSend('http://127.0.0.1:1/s', 'tok', 'hi', impl),
    ).rejects.toThrow('HTTP 409: The run is not running.');
  });

  // 【補足】トークン（QWEN_SESSION_SEND_TOKEN）が無ければ通信自体を行わずにエラーにする。
  it('refuses without a token', async () => {
    const { impl, calls } = fakeFetch(200, {});
    await expect(
      postSessionSend('http://127.0.0.1:1/s', undefined, 'hi', impl),
    ).rejects.toThrow('QWEN_SESSION_SEND_TOKEN');
    expect(calls).toHaveLength(0);
  });

  // 【補足】ソースファイルを文字列として読み、MCP SDK や zod を静的 import していないことを確かめる。
  // 静的 import があると qwen の起動ごとに重い依存が読み込まれ、起動が遅くなるため。
  // さらにハンドラー実行時に（モック化した）runSessionSendMcp が URL 付きで呼ばれる＝動的 import されることを確認する。
  it('loads the MCP server only when the command runs', async () => {
    // config.ts registers this command on every `qwen` start.
    // config.ts は qwen の起動ごとにこのコマンドを登録する。
    const source = readFileSync(
      path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        'session-send-mcp.ts',
      ),
      'utf8',
    );
    expect(source).not.toMatch(/from '@modelcontextprotocol\//);
    expect(source).not.toMatch(/from 'zod'/);

    await (
      sessionSendMcpCommand.handler as (argv: { url: string }) => Promise<void>
    )({ url: 'http://127.0.0.1:1/send' });
    expect(runSessionSendMcp).toHaveBeenCalledWith('http://127.0.0.1:1/send');
  });

  // 【補足】cli.ts の高速経路で使う引数解析。`--url X` と `--url=X` の両形式を受け付け、
  // 値が欠けている・空・余計な引数（--debug など）がある場合は undefined を返して通常経路に任せる。
  it('reads the endpoint the daemon passes, and nothing else', () => {
    expect(readSessionSendMcpUrl(['--url', 'http://127.0.0.1:1/s'])).toBe(
      'http://127.0.0.1:1/s',
    );
    expect(readSessionSendMcpUrl(['--url=http://127.0.0.1:1/s'])).toBe(
      'http://127.0.0.1:1/s',
    );
    expect(readSessionSendMcpUrl([])).toBeUndefined();
    expect(readSessionSendMcpUrl(['--url'])).toBeUndefined();
    expect(readSessionSendMcpUrl(['--url='])).toBeUndefined();
    expect(
      readSessionSendMcpUrl(['--url', 'http://127.0.0.1:1/s', '--debug']),
    ).toBeUndefined();
  });
});
