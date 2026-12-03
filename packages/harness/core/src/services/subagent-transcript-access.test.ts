/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: subagent-transcript.ts の「ファイルアクセス失敗時の扱い」の単体テスト。
// サブエージェント（親エージェントから委任されて動く子エージェント）の会話履歴は
// <セッション>/subagents/agent-<id>.jsonl と .meta.json に保存される（agents/run-agent.ts などから利用）。
// 方針: OS による権限拒否（EPERM / EACCES）は「保存先が使えない」として警告ログを出して静かに諦める（null や空配列を返す）。
// それ以外のエラー（EIO など本当の I/O 障害）は隠さず例外として呼び出し元へ伝える。
// これにより、読み取り専用ディレクトリ等でもエージェント実行自体は止まらず、本当の故障は見逃さない。
// node:fs/promises と runLogger はモック化し、実ファイルには触れない。
import { getSessionTranscriptPath } from './transcript-paths.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import {
  createSubagentTranscriptRecorder,
  loadAllSubagentTranscripts,
  readSubagentTranscript,
  readSubagentMetadata,
} from './subagent-transcript.js';
import type { Config } from '../config/config.js';
import type { TranscriptRepository } from './transcript/repository.js';
import type { TranscriptWriterHandle } from './transcript/writer-handle.js';

const warnMock = vi.hoisted(() => vi.fn());

vi.mock('../utils/runLogger.js', () => ({
  runLogger: {
    warn: warnMock,
    log: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn(async () => undefined),
  writeFile: vi.fn(async () => undefined),
  readFile: vi.fn(async () => '{}'),
  readdir: vi.fn(async () => []),
  rm: vi.fn(async () => undefined),
}));

// 【補足】Node.js のファイル系エラー（code プロパティ付き Error）を作るヘルパー。Object.assign で Error に code を足している。
function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: file access failed`), { code });
}

describe('subagent transcript access failures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】メタデータ（.meta.json）の読み込みが EPERM で拒否されたら null を返し、操作名とパスを含む警告ログを出す。
  // vi.mocked() はモック関数を型安全に扱うためのラッパー（実行時は何もしない）。
  it('treats metadata denied by the operating system as unavailable', async () => {
    vi.mocked(fs.readFile).mockRejectedValueOnce(errnoError('EPERM'));

    await expect(
      readSubagentMetadata('/workspace/project', 'session-1', 'agent-1'),
    ).resolves.toBeNull();
    expect(warnMock).toHaveBeenCalledWith(
      '[SubagentRun] persistence unavailable',
      'operation=read-metadata',
      expect.stringContaining('agent-agent-1.meta.json'),
      expect.objectContaining({ code: 'EPERM' }),
    );
  });

  // 【補足】subagents ディレクトリの一覧取得が EACCES で拒否されたら、履歴なし（空配列）として扱う。
  it('returns no history when the transcript directory cannot be listed', async () => {
    vi.mocked(fs.readdir).mockRejectedValueOnce(errnoError('EACCES'));

    await expect(
      loadAllSubagentTranscripts('/workspace/project', 'session-1'),
    ).resolves.toEqual([]);
    expect(warnMock).toHaveBeenCalledWith(
      '[SubagentRun] persistence unavailable',
      'operation=list',
      expect.stringContaining('subagents'),
      expect.objectContaining({ code: 'EACCES' }),
    );
  });

  // 【補足】権限以外のエラー（EIO）は握りつぶさず reject する。
  it('does not hide unrelated metadata read failures', async () => {
    vi.mocked(fs.readFile).mockRejectedValueOnce(errnoError('EIO'));

    await expect(
      readSubagentMetadata('/workspace/project', 'session-1', 'agent-1'),
    ).rejects.toThrow('EIO');
  });

  // 【補足】トランスクリプト本体（.jsonl）の読み込みで、リポジトリの resolveSession が EPERM を投げた場合も null と警告ログ。
  it('treats a denied transcript file as unavailable', async () => {
    const repository = {
      resolveSession: vi.fn(async () => {
        throw errnoError('EPERM');
      }),
    } as unknown as TranscriptRepository;

    await expect(
      readSubagentTranscript(
        '/workspace/project',
        'session-1',
        'agent-1',
        repository,
      ),
    ).resolves.toBeNull();
    expect(warnMock).toHaveBeenCalledWith(
      '[SubagentRun] persistence unavailable',
      'operation=read',
      expect.stringContaining('agent-agent-1.jsonl'),
      expect.objectContaining({ code: 'EPERM' }),
    );
  });

  // 【補足】トランスクリプト読み込みでも EIO は reject として伝える。
  it('does not hide unrelated transcript read failures', async () => {
    const repository = {
      resolveSession: vi.fn(async () => {
        throw errnoError('EIO');
      }),
    } as unknown as TranscriptRepository;

    await expect(
      readSubagentTranscript(
        '/workspace/project',
        'session-1',
        'agent-1',
        repository,
      ),
    ).rejects.toThrow('EIO');
  });

  // 【補足】書き込みで一度アクセス拒否（EACCES）が起きたら、レコーダーは「利用不可」状態になり、以降の書き込みは
  // 下位の writer を呼ばずにスキップする（2 回目は writer が呼ばれない）。onUnavailable 通知は 1 回だけ。
  // 戻り値は渡された親 UUID のヒント（'parent-1'）で、呼び出し側は失敗を意識せず処理を続けられる。
  // Config モックの getActiveSessionTranscriptPath は `this: Config` で this の型を宣言した通常メソッド
  // （アロー関数では this が束縛されないため）。
  it('disables delayed transcript writes after an access failure', async () => {
    const rawWriter = {
      filePath: '/workspace/project/session-1/subagents/agent-agent-1.jsonl',
      recordSidechainMessages: vi
        .fn()
        .mockRejectedValueOnce(errnoError('EACCES')),
      close: vi.fn(async () => undefined),
    } as unknown as TranscriptWriterHandle;
    const onUnavailable = vi.fn();
    const config = {
      getTranscriptStore: () => ({
        acquireSubagentWriter: vi.fn(async () => rawWriter),
      }),
      getProjectRoot: () => '/workspace/project',
      getSessionArtifactProjectRoot: () => '/workspace/project',
      getActiveSessionTranscriptPath(this: Config): string {
        return getSessionTranscriptPath(
          this.getSessionArtifactProjectRoot(),
          this.getSessionId(),
        );
      },
      getSessionId: () => 'session-1',
      getTargetDir: () => '/workspace/project',
    } as unknown as Config;
    const recorder = await createSubagentTranscriptRecorder(
      config,
      'agent-1',
      'task-1',
      onUnavailable,
    );

    await expect(
      recorder.recordSidechainMessages([], 'agent-1', 'parent-1'),
    ).resolves.toBe('parent-1');
    await expect(
      recorder.recordSidechainMessages([], 'agent-1', 'parent-1'),
    ).resolves.toBe('parent-1');

    expect(rawWriter.recordSidechainMessages).toHaveBeenCalledOnce();
    expect(onUnavailable).toHaveBeenCalledOnce();
  });

  // 【補足】書き込み・close での EIO は利用不可扱いにせず、そのまま例外として呼び出し元へ伝える。
  it('surfaces unrelated delayed write and close failures', async () => {
    const rawWriter = {
      filePath: '/workspace/project/session-1/subagents/agent-agent-1.jsonl',
      recordSidechainMessages: vi.fn().mockRejectedValue(errnoError('EIO')),
      close: vi.fn().mockRejectedValue(errnoError('EIO')),
    } as unknown as TranscriptWriterHandle;
    const config = {
      getTranscriptStore: () => ({
        acquireSubagentWriter: vi.fn(async () => rawWriter),
      }),
      getProjectRoot: () => '/workspace/project',
      getSessionArtifactProjectRoot: () => '/workspace/project',
      getActiveSessionTranscriptPath(this: Config): string {
        return getSessionTranscriptPath(
          this.getSessionArtifactProjectRoot(),
          this.getSessionId(),
        );
      },
      getSessionId: () => 'session-1',
      getTargetDir: () => '/workspace/project',
    } as unknown as Config;
    const recorder = await createSubagentTranscriptRecorder(
      config,
      'agent-1',
      'task-1',
      vi.fn(),
    );

    await expect(
      recorder.recordSidechainMessages([], 'agent-1'),
    ).rejects.toThrow('EIO');
    await expect(recorder.close()).rejects.toThrow('EIO');
  });
});
