/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import * as path from 'node:path';
import type { Config } from '../config/config.js';
import type { Message } from '../protocol/transcript/message.js';
import type {
  SidechainTranscriptRecorder,
  TranscriptWriterHandle,
} from './transcript/writer-handle.js';
import { TranscriptRepository } from './transcript/repository.js';
import type { TranscriptStore } from './transcript/store.js';
import {
  isMessageInAgentScope,
  subagentResumeLeafPolicy,
} from './transcript/graph-resolver.js';
import { getTranscriptProjectDir } from './transcript-paths.js';
import { getVersion } from '../utils/version.js';
import {
  isFileAccessDeniedError,
  isNodeError,
  warnFileAccessDegraded,
} from '../utils/errors.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: サブエージェント（メインエージェントが Agent/Task ツール等で起動する
// 子エージェント）の会話ログ（トランスクリプト）とメタデータを、ディスク上で作成・読み込み・削除する。
// 保存先のレイアウト:
//   <プロジェクトのトランスクリプトディレクトリ>/<sessionId>/subagents/agent-<agentId>.jsonl
//   <同上>/agent-<agentId>.meta.json   （種別・説明・worktree 情報などのメタデータ）
// 主な呼び出し元: agents/run-agent.ts、agents/local-agent-runner.ts（記録）、
// agents/subagent-tool.ts、agents/agent-task-runtime.ts（再開時の読み込み）、
// utils/sessionOperations.ts（セッション削除時の後始末）など。
// ファイルアクセスが拒否される環境（権限不足など）でも本体の処理を止めず、警告を出して
// 「記録なし」として続行する（degraded mode）のが特徴。

// 【補足】サブエージェントのメタデータ（.meta.json に保存される内容）。
// agentType はエージェント種別、isolation/worktree* は git worktree で隔離実行した場合の情報。
export interface SubagentMetadata {
  agentType: string;
  toolUseId?: string;
  description?: string;
  invocationName?: string;
  teamName?: string;
  isolation?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  /** A later observation, never the branch used to create an isolated worktree. （後から観測したブランチ情報。隔離用 worktree の作成に使ったブランチではない） */
  gitBranchObservation?: { branch: string; cwd: string; observedAt: string };
  color?: string;
}

// 【補足】読み込んだサブエージェントのトランスクリプト。leafUuid は会話ツリーの末端メッセージ ID で、
// 再開（resume）時にどこから続けるかを示す。metadata はファイルが無ければ null。
export interface LoadedSubagentTranscript {
  agentId: string;
  messages: Message[];
  leafUuid: string;
  metadata: SubagentMetadata | null;
}

// 【補足】ファイルアクセス劣化時の警告ログに付けるスコープ名。
const SUBAGENT_LOG_SCOPE = 'SubagentRun';

/** 新会话使用项目 bucket；历史副本使用 Resolver/Writer 已确定的精确路径。 */
// （上の中国語 JSDoc の訳）新しいセッションはプロジェクト単位の bucket（保存領域）を使い、
// 過去セッションの複製は Resolver/Writer が既に確定した正確なパスを使う。
// 【補足】ユニオン型で 2 通りの指定を許す:
// - string: プロジェクトルートのパス → getTranscriptProjectDir() で保存ディレクトリを算出
// - { sessionTranscriptPath }: 親セッションのトランスクリプトファイルのパス → その親ディレクトリを使う
export type SubagentArtifactContext =
  | string
  | { sessionTranscriptPath: string };

// 【補足】現在アクティブなセッションのトランスクリプトパスを基準にしたコンテキストを返す。
// 戻り値の型注釈は省略されており、TypeScript が { sessionTranscriptPath: string } と推論する。
export function getSubagentArtifactContext(config: Config) {
  return { sessionTranscriptPath: config.getActiveSessionTranscriptPath() };
}

// 【補足】アクセス拒否に耐えるトランスクリプト記録器（デコレーターパターン）。
// 本物のライター（TranscriptWriterHandle）を包み、書き込み／クローズでファイルアクセス拒否
// エラーが出たら「利用不可」状態に切り替えて以降の記録を黙ってスキップする。
// アクセス拒否以外のエラーはそのまま投げ直す。利用不可になった最初の 1 回だけ onUnavailable を呼び、
// 警告ログを出す。これが無いと、書き込み権限のない環境でサブエージェント自体が失敗してしまう。
class AccessTolerantSubagentTranscriptRecorder
  implements SidechainTranscriptRecorder
{
  private unavailable = false;

  constructor(
    private readonly writer: TranscriptWriterHandle,
    private readonly agentId: string,
    private readonly taskId: string,
    private readonly onUnavailable: () => void,
  ) {}

  // 【補足】サイドチェーン（メイン会話から分岐したサブエージェントの会話）のメッセージを記録し、
  // 記録後の末端 UUID を返す。利用不可なら記録せず、渡された親 UUID のヒントをそのまま返す
  // （呼び出し側が親子関係の連鎖を保てるように）。
  async recordSidechainMessages(
    messages: readonly Message[],
    agentId?: string,
    startingParentUuidHint?: string | null,
  ): Promise<string | null> {
    if (this.unavailable) {
      return startingParentUuidHint ?? null;
    }
    try {
      return await this.writer.recordSidechainMessages(
        messages,
        agentId,
        startingParentUuidHint,
      );
    } catch (error) {
      if (!isFileAccessDeniedError(error)) {
        throw error;
      }
      this.markUnavailable('record', error);
      return startingParentUuidHint ?? null;
    }
  }

  /** Always releases the lease; `TranscriptWriterHandle.close()` is idempotent. （常にリース（ライターの占有）を解放する。`TranscriptWriterHandle.close()` は冪等＝何度呼んでも安全） */
  async close(): Promise<void> {
    try {
      await this.writer.close();
    } catch (error) {
      if (!isFileAccessDeniedError(error)) {
        throw error;
      }
      this.markUnavailable('close', error);
    }
  }

  private markUnavailable(operation: string, error: unknown): void {
    if (this.unavailable) {
      return;
    }
    this.unavailable = true;
    this.onUnavailable();
    warnFileAccessDegraded(
      SUBAGENT_LOG_SCOPE,
      operation,
      this.writer.filePath,
      error,
      `agentId=${this.agentId}`,
      `taskId=${this.taskId}`,
    );
  }
}

// 【補足】読み込み系の操作でアクセス拒否が起きたときの警告ログ出力ヘルパー。
function warnTranscriptUnavailable(
  operation: string,
  targetPath: string,
  error: unknown,
): void {
  warnFileAccessDegraded(SUBAGENT_LOG_SCOPE, operation, targetPath, error);
}

// 【補足】サブエージェントのトランスクリプトを置くディレクトリ（.../<sessionId>/subagents）を返す。
export function getSubagentTranscriptDir(
  projectRoot: SubagentArtifactContext,
  sessionId: string,
): string {
  return path.join(
    typeof projectRoot === 'string'
      ? getTranscriptProjectDir(projectRoot)
      : path.dirname(projectRoot.sessionTranscriptPath),
    sessionId,
    'subagents',
  );
}

// 【補足】サブエージェント 1 体分のトランスクリプトファイル（agent-<agentId>.jsonl）のパス。
// JSONL は 1 行 1 JSON の追記型ログ形式。
export function getSubagentTranscriptPath(
  projectRoot: SubagentArtifactContext,
  sessionId: string,
  agentId: string,
): string {
  return path.join(
    getSubagentTranscriptDir(projectRoot, sessionId),
    `agent-${agentId}.jsonl`,
  );
}

// 【補足】メタデータファイルのパス（.jsonl を .meta.json に置き換えたもの）。
export function getSubagentMetadataPath(
  projectRoot: SubagentArtifactContext,
  sessionId: string,
  agentId: string,
): string {
  return getSubagentTranscriptPath(projectRoot, sessionId, agentId).replace(
    /\.jsonl$/,
    '.meta.json',
  );
}

// 【補足】サブエージェント用の記録器を作る。TranscriptStore からサブエージェント用ライターを取得し
// （ファイルパス・セッション ID・作業ディレクトリ・CLI バージョン・git ブランチを記録）、
// アクセス拒否耐性のあるラッパーで包んで返す。
// onUnavailable: 記録できなくなったときに呼び出し元へ知らせるコールバック。
export async function createSubagentTranscriptRecorder(
  config: Config,
  agentId: string,
  taskId: string,
  onUnavailable: () => void,
  options: { cwd?: string; gitBranch?: string } = {},
): Promise<SidechainTranscriptRecorder> {
  const artifactContext = getSubagentArtifactContext(config);
  const writer = await config.getTranscriptStore().acquireSubagentWriter({
    filePath: getSubagentTranscriptPath(
      artifactContext,
      config.getSessionId(),
      agentId,
    ),
    sessionId: config.getSessionId(),
    cwd: options.cwd ?? config.getTargetDir(),
    entrypoint: 'cli',
    version: await getVersion(),
    ...(options.gitBranch ? { gitBranch: options.gitBranch } : {}),
  });
  return new AccessTolerantSubagentTranscriptRecorder(
    writer,
    agentId,
    taskId,
    onUnavailable,
  );
}

// 【補足】メタデータを .meta.json に書き込み、さらにトランスクリプトにも agent_metadata エントリとして
// 公開する。書き込みは「一時ファイルに書いて rename」というアトミック書き込み手法を使う。
// rename は同一ファイルシステム内なら原子的なので、途中でクラッシュしても中途半端な JSON が残らない。
// finally の rm は、rename 失敗時に一時ファイルを掃除するため（成功時は既に存在しないので force で無視）。
export async function writeSubagentMetadata(
  config: Config,
  agentId: string,
  metadata: SubagentMetadata,
): Promise<void> {
  const projectRoot = getSubagentArtifactContext(config);
  const sessionId = config.getSessionId();
  const metadataPath = getSubagentMetadataPath(projectRoot, sessionId, agentId);
  await fs.mkdir(path.dirname(metadataPath), { recursive: true });
  const temporaryPath = `${metadataPath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporaryPath, JSON.stringify(metadata), 'utf8');
    await fs.rename(temporaryPath, metadataPath);
  } finally {
    await fs.rm(temporaryPath, { force: true }).catch(() => {});
  }
  await config.getTranscriptStore().publishCommittedEntries(
    getSubagentTranscriptPath(projectRoot, sessionId, agentId),
    [
      {
        type: 'agent_metadata',
        ...metadata,
      },
    ],
  );
}

// 【補足】メタデータを読む。ファイルが無い（ENOENT）・アクセス拒否なら null、それ以外のエラーは投げる。
// `JSON.parse(raw) as SubagentMetadata` の as は型アサーションで、実行時の検証は行わない点に注意
// （Java のキャストと違い、形が違っても例外にならない）。
export async function readSubagentMetadata(
  projectRoot: SubagentArtifactContext,
  sessionId: string,
  agentId: string,
): Promise<SubagentMetadata | null> {
  const metadataPath = getSubagentMetadataPath(projectRoot, sessionId, agentId);
  try {
    const raw = await fs.readFile(metadataPath, 'utf8');
    return JSON.parse(raw) as SubagentMetadata;
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return null;
    }
    if (isFileAccessDeniedError(error)) {
      warnTranscriptUnavailable('read-metadata', metadataPath, error);
      return null;
    }
    throw error;
  }
}

// 【補足】サブエージェントのトランスクリプトとメタデータを並行して削除する。
export async function deleteSubagentTranscriptArtifacts(
  store: TranscriptStore,
  projectRoot: SubagentArtifactContext,
  sessionId: string,
  agentId: string,
): Promise<void> {
  const transcriptPath = getSubagentTranscriptPath(
    projectRoot,
    sessionId,
    agentId,
  );
  const metadataPath = getSubagentMetadataPath(projectRoot, sessionId, agentId);

  await Promise.all([
    store.deleteTranscript(transcriptPath),
    fs.rm(metadataPath, { force: true }),
  ]);
}

export async function readSubagentTranscript(
  projectRoot: SubagentArtifactContext,
  sessionId: string,
  agentId: string,
  repository: TranscriptRepository = new TranscriptRepository(),
): Promise<LoadedSubagentTranscript | null> {
  const transcriptPath = getSubagentTranscriptPath(
    projectRoot,
    sessionId,
    agentId,
  );
  // Read transcript and metadata concurrently — they are independent I/O.
  // トランスクリプトとメタデータを並行して読む — 互いに独立した I/O なので。
  // 【補足】Promise.all は全 Promise の完了を待ち、結果を配列で返す（分割代入で受け取る）。
  // subagentResumeLeafPolicy(agentId) は、このエージェントに属する末端メッセージを再開位置として
  // 選ぶためのポリシー。アクセス拒否時は null 扱いにして「トランスクリプト無し」とする。
  const [resolved, metadata] = await Promise.all([
    repository
      .resolveSession(transcriptPath, {
        leafPolicy: subagentResumeLeafPolicy(agentId),
      })
      .catch((error: unknown) => {
        if (isFileAccessDeniedError(error)) {
          warnTranscriptUnavailable('read', transcriptPath, error);
          return null;
        }
        throw error;
      }),
    readSubagentMetadata(projectRoot, sessionId, agentId),
  ]);

  const messages = [...(resolved?.messages ?? [])];

  if (messages.length === 0 || !resolved?.leafUuid) {
    return null;
  }

  // 【補足】整合性チェック: このエージェントに属する user/assistant メッセージのうち、親を持たない
  // （parentUuid === null）ルートが複数あれば、会話の連鎖が途中で切れていることを意味するので
  // 警告ログを出す（処理は続行）。
  let rootCount = 0;
  for (const message of resolved.compatible.messagesByUuid.values()) {
    if (
      message.parentUuid === null &&
      (message.type === 'user' || message.type === 'assistant') &&
      isMessageInAgentScope(message, agentId)
    ) {
      rootCount += 1;
    }
  }
  if (rootCount > 1) {
    runLogger.warn(
      'subagent.transcript.unchained',
      `session=${sessionId}`,
      `agent=${agentId}`,
      `roots=${rootCount}`,
    );
  }

  return {
    agentId,
    messages,
    leafUuid: resolved.leafUuid,
    metadata,
  };
}

// 【補足】セッション内の全サブエージェントのトランスクリプトを読み込む。
// subagents ディレクトリから agent-*.jsonl を列挙して agentId を取り出し、並行して読み込み、
// null（空・読めない）を除いて返す。ディレクトリが無い・アクセス拒否なら空配列。
// 最後の filter の `(t): t is LoadedSubagentTranscript => ...` は型ガードで、
// 戻り値の配列型から null を取り除くために必要。
export async function loadAllSubagentTranscripts(
  projectRoot: SubagentArtifactContext,
  sessionId: string,
): Promise<LoadedSubagentTranscript[]> {
  const dir = getSubagentTranscriptDir(projectRoot, sessionId);
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return [];
    }
    if (isFileAccessDeniedError(error)) {
      warnTranscriptUnavailable('list', dir, error);
      return [];
    }
    throw error;
  }

  const agentIds = entries
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.startsWith('agent-') &&
        entry.name.endsWith('.jsonl'),
    )
    .map((entry) => entry.name.slice('agent-'.length, -'.jsonl'.length));

  const transcripts = await Promise.all(
    agentIds.map((agentId) =>
      readSubagentTranscript(projectRoot, sessionId, agentId),
    ),
  );

  return transcripts.filter(
    (transcript): transcript is LoadedSubagentTranscript => transcript !== null,
  );
}
