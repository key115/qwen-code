/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SessionImpl（session/session-impl.ts。1 つの会話セッション全体を
// 表すドメインオブジェクト）の単体テスト。factory/session-factory.ts の buildSession() で生成し、
// 識別・場所情報のゲッター、メッセージ追加時のターン（turn）へのまとめ方、
// 一覧表示用メタデータ、表示名のフォールバック順を検証する。
import { describe, expect, it } from 'vitest';
import { buildSession } from '../../../factory/session-factory.js';
import { buildMessage } from '../../../factory/message-factory.js';

describe('SessionImpl', () => {
  // 【補足】スタンプに渡した ID・リモート ID・起動元（entrypoint）・バージョン・パス・cwd・Git ブランチが
  // そのままゲッターで取り出せること。
  it('exposes identity and location fields', () => {
    const session = buildSession({
      sessionId: 's1',
      remoteId: 'remote-1',
      entrypoint: 'cli',
      version: '1.0.0',
      userType: 'external',
      projectDir: '/project',
      sessionPath: '/project/.qwen/s1.jsonl',
      cwd: '/project',
      gitBranch: 'main',
    });

    expect(session.getSessionId()).toBe('s1');
    expect(session.getRemoteId()).toBe('remote-1');
    expect(session.getEntrypoint()).toBe('cli');
    expect(session.getVersion()).toBe('1.0.0');
    expect(session.getUserType()).toBe('external');
    expect(session.getProjectDir()).toBe('/project');
    expect(session.getSessionPath()).toBe('/project/.qwen/s1.jsonl');
    expect(session.getCwd()).toBe('/project');
    expect(session.getGitBranch()).toBe('main');
  });

  // 【補足】addMessage() は同じ promptId を持つメッセージを 1 つのターン（ユーザーの 1 回の入力と
  // それに対する応答のまとまり）にまとめる。p1 の 2 件で 1 ターン、p2 の 1 件で 1 ターンの計 2 ターン。
  it('groups added messages into turns', () => {
    const session = buildSession({ sessionId: 's1' });

    session.addMessage(buildMessage({
      uuid: 'u1',
      role: 'user',
      promptId: 'p1',
      payload: { content: 'first' },
    }));
    session.addMessage(buildMessage({
      uuid: 'a1',
      role: 'assistant',
      promptId: 'p1',
      payload: { content: 'ok' },
    }));
    session.addMessage(buildMessage({
      uuid: 'u2',
      role: 'user',
      promptId: 'p2',
      payload: { content: 'second' },
    }));

    expect(session.getMessages()).toHaveLength(3);
    expect(session.getTurns()).toHaveLength(2);
    expect(session.getMessageCount()).toBe(3);
    expect(session.getTurns()[0].getMessages()).toHaveLength(2);
    expect(session.getTurns()[1].getMessages()).toHaveLength(1);
  });

  // 【補足】一覧表示に使うメタデータ（最後のプロンプト・要約・ワークスペースのディレクトリ）がスタンプから取れること。
  it('exposes catalog metadata from the stamp', () => {
    const session = buildSession({
      sessionId: 's1',
      lastPrompt: 'hello',
      summary: 'a summary',
      directories: ['/a', '/b'],
    });

    expect(session.getLastPrompt()).toBe('hello');
    expect(session.getSummary()).toBe('a summary');
    expect(session.getWorkspaceDirectories()).toEqual(['/a', '/b']);
  });

  // 【補足】表示名は customTitle → aiTitle → lastPrompt → summary → 最初のユーザーメッセージ →
  // 'Empty conversation' の順でフォールバックする。ここでは何も無い場合と summary だけある場合を確認。
  it('computes display name fallback chain', () => {
    const session = buildSession({ sessionId: 's1' });
    expect(session.getDisplayName()).toBe('Empty conversation');

    const titled = buildSession({ sessionId: 's2', summary: 'summary title' });
    expect(titled.getDisplayName()).toBe('summary title');
  });
});
