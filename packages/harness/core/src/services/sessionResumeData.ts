/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FileHistorySnapshot } from '../file-history/file-history.js';
import { SYNTHETIC_MODEL } from '../protocol/provider/request-converter.js';
import type { Message } from '../protocol/transcript/message.js';
import type { LlmGenerationConfig } from '../config/generation-config.js';
import type {
  Entry,
  TranscriptWorktreeSession,
} from '../protocol/transcript/entry.js';
import { assertResumeDropsTurn } from './resumeSessionAt.js';
import { filterUnresolvedToolUses } from './transcript/resume-projector.js';
import type { ProjectedTranscriptSession } from './transcript/resume-projector.js';
import { selectHistoricalLineage } from './transcript/historical-lineage.js';
import type { TranscriptResumeReadState, ResumeTranscriptResult } from './transcript/repository.js';
import type { AcquireSessionWriterOptions } from './transcript/store.js';
import { ResumeReadError, type ResumeReadAttempt } from './transcript/resume-read-budget.js';
import { SessionStateStore } from './session-state-store.js';
import {
  getLegacyWorktreeState,
  projectLegacyWorktreeState,
} from './legacyWorktreeSessionState.js';
import * as path from 'node:path';

// 【補足】このファイルの役割: 既存セッションを再開（resume）または分岐（fork）するときに必要な
// 実行時データ（SessionResumeData）の型定義と、その周辺ヘルパーをまとめる。
// - createSessionResumeWriterBinding(): 再開中にトランスクリプト（会話記録 JSONL）が別プロセスで
//   更新された場合に、読み直した最新版で再開データを差し替えるための「Writer への紐付け」を作る。
// - selectSessionResumePoint() / selectHistoricalSessionResumePoint(): `--resume-session-at` で
//   指定された過去のメッセージ時点までで会話を切り詰める。
// - 主な呼び出し元: packages/harness/cli/src/ui/hooks/useSessionResume.ts（TUI の /resume）、
//   packages/harness/cli/src/thread-manager/thread-session/threadSession.ts、
//   packages/harness/cli/src/utils/resumeSessionData.ts。

/**
 * Runtime data required to resume or fork an existing session.
 *
 * 日本語
 * 既存セッションを再開（resume）または分岐（fork）するために必要な実行時データ。
 */
export interface SessionResumeData {
  sessionId: string;
  messages: Message[];
  directories?: string[];
  fileHistorySnapshots?: FileHistorySnapshot[];
  sourceSessionId?: string;
  /** Fork 的源 Transcript 精确路径，只用于本次恢复历史产物，不持久化。 */
  // Fork 元トランスクリプトの正確なパス。今回の再開で過去の成果物を復元するためだけに使い、永続化はしない。
  sourceSessionPath?: string;
  /** Target transcript created before the headless mirror observer is installed. */
  // ヘッドレス用のミラー監視（mirror observer）を設置する前に作成された、Fork 先のトランスクリプト。
  forkTranscriptPath?: string;
  forkTranscriptEntries?: readonly Entry[];
  /** Fail Fork initialization when any required checkpoint blob cannot copy. */
  // 必要なチェックポイントのデータ（blob）を 1 つでもコピーできなければ Fork の初期化を失敗させる。
  strictFileHistoryRestore?: boolean;
  /** Model used by the last real assistant response in the resumed transcript. */
  // 再開するトランスクリプト内で、最後の実際の assistant 応答に使われたモデル。
  model?: string;
  /** Reasoning effort selected by the resumed session runtime config. */
  // 再開するセッションの実行時設定で選ばれていた推論の強さ（reasoning effort）。
  reasoningEffort?: string | null;
  /** Context window selected by the resumed session runtime config; null means explicitly cleared. */
  // 再開するセッションの実行時設定で選ばれていたコンテキストウィンドウ。null は明示的に解除されたことを表す。
  contextWindow?: number | null;
  /** Generation config selected by the resumed session; null means explicitly cleared. */
  // 再開するセッションで選ばれていた生成設定（generation config）。null は明示的に解除されたことを表す。
  generation?: LlmGenerationConfig | null;
  /** Writer 要绑定的 Transcript 路径；Fork 时为新会话文件，不能代替 sourceSessionPath。 */
  // Writer（書き込み担当）を紐付けるトランスクリプトのパス。Fork 時は新しいセッションのファイルであり、sourceSessionPath の代わりにはならない。
  sessionPath?: string;
  /** The project root that owns the source transcript bucket (for writer/state rebinding). */
  // 元トランスクリプトの保存区画（bucket）を所有するプロジェクトルート（Writer や状態ストアを紐付け直すため）。
  transcriptProjectRoot?: string;
  /** 从历史记录推导的逻辑项目根，仅用于本次恢复，不新增持久化字段。 */
  // 履歴から導いた論理的なプロジェクトルート。今回の再開にだけ使い、永続化するフィールドは増やさない。
  originalCwd?: string;
  /** Latest worktree state folded from the source transcript. */
  // 元トランスクリプトから畳み込んで（fold）得た最新の worktree 状態。
  worktreeSession?: TranscriptWorktreeSession | null;
  /** Stored custom title of the resumed session, when it has one. */
  // 再開するセッションに保存されているカスタムタイトル（ある場合）。
  customTitle?: string;
  /** 精确恢复读取的临时初始化数据；恢复结束后释放，不写入 JSONL。 */
  // 正確な再開のために読み込んだ一時的な初期化データ。再開完了後に解放し、JSONL には書き込まない。
  transcriptReadState?: TranscriptResumeReadState;
  /** 冷恢复临时 owner 字段；绑定失效仍保留，由编排层在 finally 结束。 */
  // コールド再開（cold resume）の一時的な所有者（owner）フィールド。紐付けが無効になっても保持し、編成層（orchestration）が finally で終了させる。
  readonly resumeAttempt?: ResumeReadAttempt;
  /** 同进程入口向 ThreadManager 转交候选，避免重复读取与嵌套准入。 */
  // 同じプロセス内の入口から ThreadManager に候補を引き渡し、二重の読み込みや入れ子の受け入れ処理を避ける。
  readonly resumeCandidate?: ResumeTranscriptResult;
}

/** 将 Writer 的快照失效重读同步回本次恢复数据，保持消息与持久化链来自同一版本。 */
// Writer のスナップショットが無効になって読み直した結果を今回の再開データへ同期し、
// メッセージと永続化チェーンが同じ版から来るようにする。
// 【補足】背景: 再開処理は「トランスクリプトを読む → Writer（追記担当）を取得する」の順に進むが、
// その間に別プロセスがファイルに追記すると、読んだ内容と Writer が前提とする末尾がずれる。
// この関数は Writer 取得時に呼ばれるコールバック（onRefresh）を用意し、最新版を読み直した場合は
// data（再開データ）の中身を新しい版に差し替える。
// 手順:
// 1. 読み込み状態（transcriptReadState）が今回の再開データと整合しているか確認。不整合なら紐付けを作らない
//    （resumeAttempt 付きのコールド再開なら安全でないので ResumeReadError('unsafe') を投げる）
// 2. onRefresh では、ワークスペースの範囲・プロジェクトが変わっていないか、トランスクリプトが
//    消されていないかを検査し、変わっていればエラー（ユーザーに選び直してもらう）
// 3. 新しい値を計算しておき、実際の書き換えは返す関数（コミット関数）の中で同期的に行う
// 戻り値の型 `AcquireSessionWriterOptions['resume']` は「インデックスアクセス型」で、別の型の 1 プロパティの型を取り出す書き方。
export function createSessionResumeWriterBinding(
  data: SessionResumeData,
  projectRoot: string,
): AcquireSessionWriterOptions['resume'] {
  const state = data.transcriptReadState;
  if (
    !state ||
    (data.resumeAttempt &&
      state.attempt &&
      data.resumeAttempt !== state.attempt) ||
    state.sessionId !== data.sessionId ||
    (data.sessionPath &&
      path.resolve(data.sessionPath) !== path.resolve(state.filePath)) ||
    (data.sourceSessionId && data.sourceSessionId !== data.sessionId) ||
    (data.messages.at(-1)?.uuid ?? null) !== state.runtimeTailUuid
  ) {
    if (data.resumeAttempt) throw new ResumeReadError('unsafe');
    return undefined;
  }
  const originalRoot =
    data.worktreeSession?.originalCwd ?? data.originalCwd ?? projectRoot;
  return {
    state,
    finishOnAccept: data.resumeAttempt !== undefined,
    onRefresh: async (fresh, nextState) => {
      // Config 已按首次选择加载，不能在接管 Writer 时悄悄扩大或更换工作区边界。
      // Config は最初に選んだ内容で読み込み済みなので、Writer を引き継ぐ際にワークスペースの範囲を
      // こっそり広げたり差し替えたりしてはならない。
      if (
        JSON.stringify(state.writerState.workspaceDirectories ?? []) !==
        JSON.stringify(nextState.writerState.workspaceDirectories ?? [])
      ) {
        throw new Error(
          'Workspace directories changed during resume. Please select the session again.',
        );
      }
      const metadata = fresh.metadata;
      const activeLeaf = metadata.activeLeaves.get(data.sessionId);
      const explicitlyEmpty =
        activeLeaf?.explicit && activeLeaf.leafUuid === null;
      if (
        fresh.messages.length === 0 &&
        !metadata.worktreeSessions.get(data.sessionId) &&
        !explicitlyEmpty
      ) {
        throw new Error(
          'The transcript was cleared during resume. Please select the session again.',
        );
      }
      // 【補足】トランスクリプトに worktree 状態が無ければ、旧形式（セッション状態ファイル側）から補う。
      let worktreeSession = metadata.worktreeSessions.get(data.sessionId);
      if (worktreeSession === undefined) {
        const legacy = await getLegacyWorktreeState(
          new SessionStateStore({
            projectRoot: originalRoot,
            sessionId: data.sessionId,
          }),
        );
        worktreeSession = legacy
          ? projectLegacyWorktreeState(legacy)
          : undefined;
      }
      const nextOriginalRoot =
        worktreeSession?.originalCwd ??
        nextState.worktreeStates[0]?.originalCwd;
      if (
        nextOriginalRoot &&
        path.resolve(nextOriginalRoot) !== path.resolve(originalRoot)
      ) {
        throw new Error(
          'The session project changed during resume. Please select the session again.',
        );
      }
      const messages = fresh.messages;
      const fileHistorySnapshots = [...fresh.fileHistorySnapshots];
      const originalCwd = nextOriginalRoot ?? data.originalCwd;
      const customTitle = metadata.customTitles.get(data.sessionId);
      const runtime = metadata.runtimeConfigs.get(data.sessionId);
      const model =
        runtime?.model ?? extractLastAssistantModelFromTranscript(messages);
      const reasoningEffort = runtime?.reasoningEffort;
      const contextWindow = runtime?.contextWindow;
      const generation = runtime?.generation;
      // 准备完成不发布；只有最终快照校验后的同步提交才能修改已接线数据。
      // 準備が終わっても公開はしない。最終スナップショットの検証後に行う同期的なコミットだけが、
      // 既に配線済みのデータを変更できる。
      // 【補足】ここまでの await の途中で失敗しても data が半端に書き換わらないよう、変更を関数に閉じ込めて返す。
      return () => {
        // 保持消息数组身份，不使用大数组参数展开。
        // メッセージ配列の同一性（同じ配列オブジェクト）を保つ。大きな配列を引数展開（push(...arr)）では渡さない。
        // 【補足】他所が data.messages の参照を保持しているため、新しい配列に置き換えず中身だけ入れ替える。
        // push(...messages) は要素数が多いと引数の上限を超えてスタックエラーになりうるのでループで追加する。
        data.messages.length = 0;
        for (const message of messages) data.messages.push(message);
        data.fileHistorySnapshots = fileHistorySnapshots;
        data.worktreeSession = worktreeSession;
        data.originalCwd = originalCwd;
        data.customTitle = customTitle;
        data.model = model;
        data.reasoningEffort = reasoningEffort;
        data.contextWindow = contextWindow;
        data.generation = generation;
        data.transcriptReadState = nextState;
      };
    },
  };
}

/** 视频恢复复用已读历史，并补入 sidecar 状态及运行时恢复/进入后确定的目录。 */
// 再開時に既に読んだ履歴を再利用し、サイドカー（sidecar）の状態と、実行時に復元/進入した後に確定したディレクトリを補う。
// 【注意: 実装との差異】原文の「视频（動画）」は文脈に合わず、「再開」等の誤記と思われる【推測】。
// 【補足】戻り値は「セッション成果物の worktree 状態」一覧（./sessionArtifactRoots.ts の worktreeStates 引数に渡る）。
// 読み込み状態が今回のセッションと整合しなければ undefined を返し、呼び出し側はトランスクリプトを読み直す。
export function getResumeArtifactWorktreeStates(
  data: SessionResumeData,
  runtimeWorktreeStates: ReadonlyArray<
    TranscriptWorktreeSession | null | undefined
  > = [],
): readonly TranscriptWorktreeSession[] | undefined {
  const state = data.transcriptReadState;
  if (
    !state ||
    state.sessionId !== data.sessionId ||
    (data.sessionPath &&
      path.resolve(data.sessionPath) !== path.resolve(state.filePath))
  )
    return undefined;
  return [
    ...state.worktreeStates,
    ...[data.worktreeSession, ...runtimeWorktreeStates].filter(
      (worktree): worktree is TranscriptWorktreeSession => !!worktree,
    ),
  ];
}

/** Selects a historical resume point from an already projected conversation. （既に投影済みの会話から、過去の再開時点を選ぶ） */
// 【補足】resumeSessionAt（メッセージ UUID）が無ければ全メッセージのコピーを返す。指定があれば
// そのメッセージまでで切り、捨てる部分を assertResumeDropsTurn で検証し、結果が無いままの
// tool_use（filterUnresolvedToolUses）を除去する。tool_use に対応する tool_result が無いと
// LLM API がエラーを返すため。
export function selectSessionResumePoint(
  messages: readonly Message[],
  fileHistorySnapshots: readonly FileHistorySnapshot[] | undefined,
  resumeSessionAt: string | undefined,
  resumeDropsTurn?: string,
): {
  messages: Message[];
  fileHistorySnapshots: FileHistorySnapshot[] | undefined;
} {
  if (!resumeSessionAt) {
    return {
      messages: [...messages],
      fileHistorySnapshots: fileHistorySnapshots
        ? [...fileHistorySnapshots]
        : undefined,
    };
  }
  const cutoff = messages.findIndex(
    (message) => message.uuid === resumeSessionAt,
  );
  if (cutoff < 0) {
    throw new Error(`Resume point "${resumeSessionAt}" was not found.`);
  }
  assertResumeDropsTurn(messages.slice(cutoff + 1), resumeDropsTurn);
  const selectedMessages = messages.slice(0, cutoff + 1);
  return {
    messages: [...filterUnresolvedToolUses(selectedMessages)],
    fileHistorySnapshots: fileHistorySnapshots
      ? [...fileHistorySnapshots]
      : undefined,
  };
}

/** Selects a cold-resume point from the complete historical lineage. （完全な履歴系譜（lineage）から、コールド再開の時点を選ぶ） */
// 【補足】会話は分岐（巻き戻し・fork）しうる木構造なので、selectHistoricalLineage で目的のメッセージに
// 至る系譜を選び、その後ろ（discardedChain）を検証してから切り捨てる。
export function selectHistoricalSessionResumePoint(
  session: ProjectedTranscriptSession,
  resumeSessionAt: string,
  resumeDropsTurn?: string,
): {
  messages: Message[];
  fileHistorySnapshots: FileHistorySnapshot[];
} {
  const selection = selectHistoricalLineage(
    session.chain,
    resumeSessionAt,
    'through-target',
  );
  if (!selection) {
    throw new Error(`Resume point "${resumeSessionAt}" was not found.`);
  }
  assertResumeDropsTurn(selection.discardedChain, resumeDropsTurn);
  return {
    messages: [...selection.runtimeMessages],
    fileHistorySnapshots: [...session.fileHistorySnapshots],
  };
}

// 【補足】トランスクリプトを末尾から走査し、最後の「本物の」assistant 応答で使われたモデル名を返す。
// メタ情報・圧縮サマリー・API エラーのメッセージや、内部生成の合成モデル（SYNTHETIC_MODEL）は除外する。
// 再開時に前回と同じモデルを選ぶために使う。
export function extractLastAssistantModelFromTranscript(
  messages: readonly Message[],
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.type !== 'assistant') {
      continue;
    }
    if (
      message.isMeta ||
      message.isCompactSummary ||
      message.isApiErrorMessage
    ) {
      continue;
    }

    const rawModel = message.message.model;
    const model = typeof rawModel === 'string' ? rawModel.trim() : '';
    if (!model || model === SYNTHETIC_MODEL) {
      continue;
    }

    return model;
  }

  return undefined;
}

export type { Message };
