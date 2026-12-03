/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: realtime-startup-context.ts の単体テスト。
// Live（リアルタイム音声会話）開始時に Realtime モデルへ渡す「起動時コンテキスト」文字列
// （buildRealtimeStartupContext）と、トークン予算による切り詰め（truncateRealtimeTextToTokenBudget）を検証する。
// 本物のセッション保存領域を読まないよう、core の SessionService をモッククラスに差し替え、
// セッション内容・一覧はテストごとに Map へ詰めて返す。ディレクトリツリーは一時ディレクトリに実物を作って確認する。
// 本体の呼び出し元は packages/cli/src/serve/live/live-session-coordinator.ts。
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRecord } from '@qwen-code/qwen-code-core';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  buildRealtimeStartupContext,
  truncateRealtimeTextToTokenBudget,
} from './realtime-startup-context.js';

// 【補足】vi.mock() のファクトリはファイル読み込み時（テスト実行前）に巻き上げ（hoist）て評価されるため、
// そこから参照する共有状態は vi.hoisted() で先に作っておく必要がある。
// sessionData: sessionId → loadSession() が返す内容、sessionLists: cwd → listSessions() の結果（Error なら reject）、
// sessionServiceConstructions: SessionService がどの cwd / runtimeBaseDir で生成されたかの記録。
const sessionData = vi.hoisted(() => new Map<string, unknown>());
const sessionLists = vi.hoisted(() => new Map<string, unknown>());
const sessionServiceConstructions = vi.hoisted(
  () => [] as Array<{ cwd: string; runtimeBaseDir?: string }>,
);

// 【補足】core パッケージは本物を読み込み（importOriginal）、SessionService だけを差し替える部分モック。
// これで実ファイルシステム上のセッション JSONL を読まずに、テストで用意した履歴・一覧を返せる。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    SessionService: class {
      constructor(
        private readonly cwd: string,
        options?: { runtimeBaseDir?: string },
      ) {
        sessionServiceConstructions.push({
          cwd,
          ...(options?.runtimeBaseDir
            ? { runtimeBaseDir: options.runtimeBaseDir }
            : {}),
        });
      }

      loadSession(sessionId: string) {
        return Promise.resolve(sessionData.get(sessionId));
      }

      listSessions() {
        const result = sessionLists.get(this.cwd);
        if (result instanceof Error) return Promise.reject(result);
        return Promise.resolve(result ?? { items: [], hasMore: false });
      }
    },
  };
});

const temporaryDirectories: string[] = [];

// 【補足】テスト用の一時ディレクトリを作り、afterEach で確実に消せるよう配列に記録する。
function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'qwen-live-context-'));
  temporaryDirectories.push(directory);
  return directory;
}

// 【補足】ChatRecord（セッション記録 1 件）を最小限のフィールドで作るヘルパー。
// uuid/parentUuid を index で連鎖させ、user は provenance='real_user'（実ユーザー発言）にする。
// 本体は real_user で始まるものだけを「ターン」と数えるため、この値が重要。
function record(
  type: 'user' | 'assistant',
  text: string,
  index: number,
  cwd: string,
): ChatRecord {
  return {
    uuid: `record-${index}`,
    parentUuid: index === 0 ? null : `record-${index - 1}`,
    sessionId: 'live-session',
    timestamp: `2026-07-30T00:00:0${index}.000Z`,
    type,
    provenance: type === 'user' ? 'real_user' : 'assistant_output',
    cwd,
    version: 'test',
    message: {
      role: type === 'user' ? 'user' : 'model',
      parts: [{ text }],
    },
  };
}

// 【補足】テスト間で状態が漏れないよう、モックの共有状態と一時ディレクトリを毎回片付ける。
afterEach(() => {
  sessionData.clear();
  sessionLists.clear();
  sessionServiceConstructions.length = 0;
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('buildRealtimeStartupContext', () => {
  // 【補足】正常系: 4 セクション（Current Thread / Recent Work / Machine・Workspace Map / Notes）が
  // すべて出力されることを確認する。".git" を置いたディレクトリを Git ルートとして認識させ、
  // 最新ターンが「Latest turn」、1 つ前が「Previous turn 1」になる（新しい順）ことも検証している。
  // （"Codex" はこの形式の手本となった OpenAI Codex の起動時コンテキストを指すと思われる【推測】）
  it('copies the Codex current-thread, recent-work, workspace, and notes sections', async () => {
    const root = temporaryDirectory();
    const repo = join(root, 'repo');
    const currentCwd = join(repo, 'conversation');
    const home = join(root, 'home');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(currentCwd, 'artifacts'), { recursive: true });
    mkdirSync(join(home, 'code'), { recursive: true });
    writeFileSync(join(repo, 'README.md'), 'hello');

    sessionData.set('live-session', {
      conversation: {
        messages: [
          record('user', 'first request', 0, currentCwd),
          record('assistant', 'first response', 1, currentCwd),
          record('user', 'latest request', 2, currentCwd),
          record('assistant', 'latest response', 3, currentCwd),
        ],
      },
    });
    sessionLists.set(repo, {
      items: [
        {
          cwd: currentCwd,
          mtime: Date.parse('2026-07-30T01:00:00.000Z'),
          prompt: 'Inspect the current repository',
          gitBranch: 'main',
        },
      ],
      hasMore: false,
    });
    const runtime = { workspaceCwd: repo } as WorkspaceRuntime;
    const workspaceRegistry = {
      list: () => [runtime],
      listAll: () => [runtime],
    } as unknown as WorkspaceRegistry;

    const context = await buildRealtimeStartupContext({
      runtime,
      workspaceRegistry,
      sessionId: 'live-session',
      currentCwd,
      userRoot: home,
    });

    expect(context).toContain('<startup_context>');
    expect(context).toContain('## Current Thread');
    expect(context).toContain('### Latest turn\nUser:\nlatest request');
    expect(context).toContain('### Previous turn 1\nUser:\nfirst request');
    expect(context).toContain('## Recent Work');
    expect(context).toContain(`### Git repo: ${repo}`);
    expect(context).toContain('Latest branch: main');
    expect(context).toContain('## Machine / Workspace Map');
    expect(context).toContain('- artifacts/');
    expect(context).toContain('User root tree:');
    expect(context).toContain('## Notes');
    expect(context).toContain('This excludes repo memory instructions');
    expect(context).toMatch(/<\/startup_context>$/);
  });

  // 【補足】履歴なし・一覧なし・空ディレクトリのように材料が何もなければ undefined を返し、
  // 呼び出し側が空の <startup_context> をモデルに送らないことを確認する。
  it('omits startup context when every Codex source is empty', async () => {
    const root = temporaryDirectory();
    const currentCwd = join(root, 'current');
    const home = join(root, 'home');
    mkdirSync(currentCwd);
    mkdirSync(home);
    const runtime = { workspaceCwd: root } as WorkspaceRuntime;
    const workspaceRegistry = {
      list: () => [runtime],
      listAll: () => [runtime],
    } as unknown as WorkspaceRegistry;

    await expect(
      buildRealtimeStartupContext({
        runtime,
        workspaceRegistry,
        sessionId: 'missing',
        currentCwd,
        userRoot: home,
      }),
    ).resolves.toBeUndefined();
  });

  // 【補足】セッション一覧（task catalog）の取得が失敗しても例外で Live 開始を止めず、
  // Recent Work セクションだけ省いて他のセクションを返すこと（劣化動作）を確認する。
  it('keeps Live startup available when the task catalog cannot be read', async () => {
    const root = temporaryDirectory();
    const currentCwd = join(root, 'current');
    const home = join(root, 'home');
    mkdirSync(currentCwd);
    mkdirSync(home);
    writeFileSync(join(currentCwd, 'README.md'), 'available workspace');
    sessionLists.set(root, new Error('catalog unavailable'));
    const runtime = { workspaceCwd: root } as WorkspaceRuntime;
    const workspaceRegistry = {
      list: () => [runtime],
      listAll: () => [runtime],
    } as unknown as WorkspaceRegistry;

    const context = await buildRealtimeStartupContext({
      runtime,
      workspaceRegistry,
      sessionId: 'missing',
      currentCwd,
      userRoot: home,
    });

    expect(context).toContain('## Machine / Workspace Map');
    expect(context).not.toContain('## Recent Work');
  });

  // 【補足】ワークスペースごとにセッション保存先（sessionRuntimeBaseDir）が異なる場合、
  // 現在の runtime（Live 会話用の内部ワークスペース）と他のワークスペースのそれぞれについて、
  // 正しい cwd と runtimeBaseDir の組で SessionService を生成していることを確認する。
  // これが崩れると、別の保存領域を読んでしまい履歴・最近の作業が欠落する。
  it('reads the current and recent catalogs from each runtime base', async () => {
    const root = temporaryDirectory();
    const currentCwd = join(root, 'current');
    const home = join(root, 'home');
    mkdirSync(currentCwd);
    mkdirSync(home);
    writeFileSync(join(currentCwd, 'README.md'), 'available workspace');
    const primary = {
      workspaceCwd: join(root, 'primary'),
      sessionRuntimeBaseDir: join(root, 'primary-runtime'),
    } as WorkspaceRuntime;
    const internal = {
      workspaceCwd: join(root, 'conversations'),
      sessionRuntimeBaseDir: join(root, 'conversation-runtime'),
      provenance: 'live-conversation',
    } as WorkspaceRuntime;
    const workspaceRegistry = {
      listAll: () => [primary, internal],
    } as unknown as WorkspaceRegistry;

    await buildRealtimeStartupContext({
      runtime: internal,
      workspaceRegistry,
      sessionId: 'missing',
      currentCwd,
      userRoot: home,
    });

    expect(sessionServiceConstructions).toEqual(
      expect.arrayContaining([
        {
          cwd: internal.workspaceCwd,
          runtimeBaseDir: internal.sessionRuntimeBaseDir,
        },
        {
          cwd: primary.workspaceCwd,
          runtimeBaseDir: primary.sessionRuntimeBaseDir,
        },
      ]),
    );
  });

  // 【補足】予算超過のテキストは中央を省略し、先頭と末尾と「…tokens truncated…」マーカーを残す。
  // 本体は「4 バイト ≒ 1 トークン」で近似するので、100 トークンなら 400 バイト以下に収まるはず。
  it('preserves the start and end of an over-budget turn', () => {
    const text = `turn-start ${'middle '.repeat(1_000)} turn-end`;
    const truncated = truncateRealtimeTextToTokenBudget(text, 100);

    expect(truncated).toContain('turn-start');
    expect(truncated).toContain('turn-end');
    expect(truncated).toContain('tokens truncated');
    expect(Buffer.byteLength(truncated, 'utf8')).toBeLessThanOrEqual(400);
  });
});
