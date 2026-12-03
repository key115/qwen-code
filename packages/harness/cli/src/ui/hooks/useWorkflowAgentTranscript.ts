/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { useEffect, useState } from 'react';
import {
  readSubagentTranscript,
  TranscriptRepository,
  type Message,
  type WorkflowUnifiedTask,
} from '@qwen-code/core';
import type { WorkflowAgentView } from '../workflows/workflowPanelSelectors.js';
import { useConfig } from '../contexts/ConfigContext.js';

// 【補足】このファイルの役割: ワークフロー（複数のエージェントを段階的に動かすスクリプト）の実行パネルで、
// 選択中のエージェント 1 体の会話記録（transcript）をファイルから読み込んで返すフック。
// 呼び出し元: ui/components/WorkflowPanel.tsx（エージェント詳細の表示部分）。
// transcript の場所は情報の揃い具合によって 3 通りの方法で探す（下の loadWorkflowAgentTranscript を参照）。

// 【補足】フックの戻り値。messages: 読み込んだメッセージ、loading: 読み込み中か、error: 失敗時のメッセージ、
// source: どの方法で見つけたか（transcriptPath / agentId / manifest / none）。
export interface WorkflowAgentTranscriptState {
  messages: Message[];
  loading: boolean;
  error?: string;
  source?: 'transcriptPath' | 'agentId' | 'manifest' | 'none';
}

// 【補足】内部で保持する状態。transcriptKey は「どのエージェントの記録か」を表すキーで、
// 選択が切り替わった直後に前のエージェントの記録を誤って表示しないための照合に使う。
interface StoredWorkflowAgentTranscriptState
  extends WorkflowAgentTranscriptState {
  transcriptKey: string;
}

// 【補足】ワークフローの transcript ディレクトリにある manifest.json の型（必要な部分だけ）。
// agents 配列に、各エージェントの番号（index）と transcript の場所などが記録されている。
interface WorkflowManifestAgentIndex {
  index: number;
  transcriptPath?: string;
  agentId?: string;
}

interface WorkflowManifestWithAgents {
  agents?: WorkflowManifestAgentIndex[];
}

export function useWorkflowAgentTranscript(params: {
  task: WorkflowUnifiedTask;
  agent: WorkflowAgentView | undefined;
}): WorkflowAgentTranscriptState {
  const { task, agent } = params;
  const config = useConfig();
  const sessionId = config.getSessionId();
  const sessionTranscriptPath = config.getActiveSessionTranscriptPath();
  const transcriptDir = task.transcriptDir;
  const agentIndex = agent?.index;
  const agentId = agent?.agentId;
  const transcriptPath = agent?.transcriptPath;
  // 【補足】記録の特定に関わる値をすべて ':' でつないだ文字列をキーにする。どれか 1 つでも変われば読み直す。
  const transcriptKey = [
    sessionId,
    sessionTranscriptPath,
    transcriptDir,
    agentIndex ?? 'none',
    agentId ?? '',
    transcriptPath ?? '',
  ].join(':');
  const [state, setState] = useState<StoredWorkflowAgentTranscriptState>({
    messages: [],
    loading: false,
    source: 'none',
    transcriptKey,
  });

  useEffect(() => {
    if (agentIndex === undefined) {
      setState({
        messages: [],
        loading: false,
        source: 'none',
        transcriptKey,
      });
      return;
    }

    // 【補足】cancelled フラグは、非同期の読み込み中に選択が変わったりアンマウントされたりした場合に、
    // 古い読み込み結果で状態を上書きしないためのもの（クリーンアップ関数で true にする）。
    // Java の Future.cancel() のように処理自体を止めるのではなく、結果を捨てるだけの簡易的な方法。
    // 同じキーの再読み込みなら表示中のメッセージを残したまま loading だけを true にし、ちらつきを防ぐ。
    let cancelled = false;
    setState((previous) =>
      previous.transcriptKey === transcriptKey
        ? { ...previous, loading: true, error: undefined }
        : {
            messages: [],
            loading: true,
            source: 'none',
            transcriptKey,
          },
    );

    void loadWorkflowAgentTranscript({
      sessionId,
      sessionTranscriptPath,
      transcriptDir,
      agentIndex,
      agentId,
      transcriptPath,
    })
      .then((next) => {
        if (cancelled) return;
        setState({ ...next, transcriptKey });
      })
      .catch((error) => {
        if (cancelled) return;
        setState({
          messages: [],
          loading: false,
          error: error instanceof Error ? error.message : String(error),
          source: 'none',
          transcriptKey,
        });
      });

    return () => {
      cancelled = true;
    };
  }, [
    agentId,
    agentIndex,
    sessionId,
    sessionTranscriptPath,
    transcriptDir,
    transcriptKey,
    transcriptPath,
  ]);

  // 【補足】effect が動く前の描画（選択が変わった直後）では state がまだ前のキーのままなので、
  // キーが一致しなければ空の状態を返す。こうしないと一瞬だけ別エージェントの記録が表示される。
  return state.transcriptKey === transcriptKey
    ? state
    : {
        messages: [],
        loading: agentIndex !== undefined,
        source: 'none',
      };
}

// 【補足】エージェントの transcript を次の優先順で探して読み込む。
// 1. transcriptPath が分かっていれば、そのファイルを直接読む（source: 'transcriptPath'）。
// 2. agentId が分かっていれば、現在のセッションのサブエージェント記録から探す（source: 'agentId'）。
// 3. どちらも無ければ manifest.json からエージェント番号で探し、そこに書かれたパスか agentId で読む（source: 'manifest'）。
// どれでも見つからなければ空のメッセージを返す（source: 'none'）。
async function loadWorkflowAgentTranscript(params: {
  sessionId: string;
  sessionTranscriptPath: string;
  transcriptDir: string;
  agentIndex: number;
  agentId?: string;
  transcriptPath?: string;
}): Promise<WorkflowAgentTranscriptState> {
  if (params.transcriptPath) {
    return {
      messages: await readTranscriptPath(params.transcriptPath),
      loading: false,
      source: 'transcriptPath',
    };
  }

  if (params.agentId) {
    const transcript = await readSubagentTranscript(
      { sessionTranscriptPath: params.sessionTranscriptPath },
      params.sessionId,
      params.agentId,
    );
    return {
      messages: transcript?.messages ?? [],
      loading: false,
      source: 'agentId',
    };
  }

  const manifestAgent = await readManifestAgent(
    params.transcriptDir,
    params.agentIndex,
  );
  if (manifestAgent?.transcriptPath) {
    return {
      messages: await readTranscriptPath(manifestAgent.transcriptPath),
      loading: false,
      source: 'manifest',
    };
  }
  if (manifestAgent?.agentId) {
    const transcript = await readSubagentTranscript(
      { sessionTranscriptPath: params.sessionTranscriptPath },
      params.sessionId,
      manifestAgent.agentId,
    );
    return {
      messages: transcript?.messages ?? [],
      loading: false,
      source: 'manifest',
    };
  }

  return { messages: [], loading: false, source: 'none' };
}

// 【補足】manifest.json が存在しなければ（まだ書かれていない等）undefined を返し、それ以外の読み込みエラーは投げ直す。
async function readManifestAgent(
  transcriptDir: string,
  agentIndex: number,
): Promise<WorkflowManifestAgentIndex | undefined> {
  const manifestPath = path.join(transcriptDir, 'manifest.json');
  let raw: string;
  try {
    raw = await readFile(manifestPath, 'utf8');
  } catch (error) {
    if (isFileNotFoundError(error)) return undefined;
    throw error;
  }
  const manifest = JSON.parse(raw) as WorkflowManifestWithAgents;
  return manifest.agents?.find((agent) => agent.index === agentIndex);
}

// 【補足】transcript ファイル（JSONL 形式の会話記録）を TranscriptRepository で解析してメッセージ配列を返す。
// [...配列] はコピーを作るスプレッド構文で、読み取り専用の配列を通常の配列として返すため。
async function readTranscriptPath(filePath: string): Promise<Message[]> {
  const session = await new TranscriptRepository().resolveSession(filePath);
  return [...(session?.messages ?? [])];
}

// 【補足】Node.js のファイル操作エラーで code が 'ENOENT'（ファイルやディレクトリが存在しない）かを判定する。
// error は unknown 型なので、オブジェクトであることを確認してから code を読む（型ガードの代わり）。
function isFileNotFoundError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}
