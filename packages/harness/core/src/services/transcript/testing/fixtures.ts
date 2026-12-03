/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テスト専用のヘルパー（fixture）。
// TranscriptStore（会話ログ = transcript の JSONL ファイル書き込みを管理する仕組み）を
// 1 つ作り、そこからセッション用の書き込みハンドル（TranscriptWriterHandle）を取得して返す。
// session-writer.test.ts、transcriptSessionService.test.ts、worktree-discovery.test.ts、
// core/agent-loop.test.ts などのテストから呼ばれ、本番コードからは使われない。
// 【補足】store も一緒に返すのは、テスト側で store.close() などの後片付けや
// 同じファイルへの 2 つ目の writer 取得を試せるようにするため。
import { TranscriptStore } from '../store.js';
import type { TranscriptWriterHandle } from '../writer-handle.js';

// 【補足】テストから渡すオプション。必須項目（filePath / sessionId / cwd / entrypoint）は
// transcript の各行に記録されるメタデータになる。省略可能な項目は未指定ならそもそも渡さない。
export interface TestTranscriptWriterOptions {
  filePath: string;
  sessionId: string;
  cwd: string;
  entrypoint: string;
  userType?: string;
  version?: string;
  gitBranch?: string;
  flushIntervalMs?: number;
  initialWorkspaceDirectories?: readonly string[];
}

export async function createTestTranscriptWriter(
  options: TestTranscriptWriterOptions,
): Promise<{ writer: TranscriptWriterHandle; store: TranscriptStore }> {
  // 【補足】`...(cond ? { key: value } : {})` は「条件を満たすときだけプロパティを足す」
  // TypeScript/JavaScript の定番イディオム（スプレッド構文）。undefined のキーを
  // 明示的に入れてしまうと exactOptionalPropertyTypes 等で型エラーや挙動差が出るため、
  // キー自体を付けないようにしている。flushIntervalMs を短くするとテストでの
  // バッファ書き出し（flush）を早められる。
  const store = new TranscriptStore({
    coordinatorOptions: {
      ...(options.flushIntervalMs !== undefined
        ? { flushIntervalMs: options.flushIntervalMs }
        : {}),
    },
  });
  const writer = await store.acquireSessionWriter({
    filePath: options.filePath,
    sessionId: options.sessionId,
    cwd: options.cwd,
    entrypoint: options.entrypoint,
    ...(options.userType ? { userType: options.userType } : {}),
    ...(options.version ? { version: options.version } : {}),
    ...(options.gitBranch ? { gitBranch: options.gitBranch } : {}),
    ...(options.initialWorkspaceDirectories
      ? { initialWorkspaceDirectories: options.initialWorkspaceDirectories }
      : {}),
  });
  return { writer, store };
}
