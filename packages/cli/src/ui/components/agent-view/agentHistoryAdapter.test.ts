/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agentHistoryAdapter.ts の agentMessagesToHistoryItems() のテスト。
// この関数は、エージェント（サブエージェント/チームメイト）の AgentCore が持つメッセージ列（AgentMessage[]）を、
// メイン会話と同じ描画部品（HistoryItemDisplay）で表示できる履歴アイテム（HistoryItem）に変換する。
// 主な変換ルール:
//   1. role ごとの種類の対応（user → user、assistant → gemini / gemini_thought / error、info → info/warning/success/error）
//   2. 連続する tool_call / tool_result を callId で突き合わせ、1 つの tool_group にまとめる
//   3. ツールの状態判定（承認待ち Confirming > 実行中 Executing、結果ありなら Success / Error）
//   4. 実行中ツールへのライブ出力・シェル PID・実行開始時刻の上乗せ（overlay）
//   5. 安定した連番 ID の採番（メッセージ追加で既存の ID が変わらない）
// 呼び出し元: AgentChatContent.tsx（エージェントタブの会話表示）。
import { describe, it, expect } from 'vitest';
import { agentMessagesToHistoryItems } from './agentHistoryAdapter.js';
import type {
  AgentMessage,
  ToolCallConfirmationDetails,
} from '@qwen-code/qwen-code-core';
import { ToolCallStatus } from '../../types.js';

// ─── Helpers ────────────────────────────────────────────────
// 訳: ヘルパー関数

// 【補足】任意の role・本文を持つ AgentMessage を作る。extra で thought や metadata を追加できる。
function msg(
  role: AgentMessage['role'],
  content: string,
  extra?: Partial<AgentMessage>,
): AgentMessage {
  return { role, content, timestamp: 0, ...extra };
}

// 【補足】承認待ちツールが 1 つも無いことを表す空の Map（第 2 引数の既定値として使う）。
const noApprovals = new Map<string, ToolCallConfirmationDetails>();

// 【補足】ツール呼び出し（tool_call）メッセージを作る。metadata.callId が tool_result との突き合わせキーになる。
// args は指定されたときだけ metadata に含める（スプレッド構文 ...(条件 ? {...} : {}) による条件付きプロパティ）。
function toolCallMsg(
  callId: string,
  toolName: string,
  opts?: {
    description?: string;
    renderOutputAsMarkdown?: boolean;
    args?: Record<string, unknown>;
  },
): AgentMessage {
  return msg('tool_call', `Tool call: ${toolName}`, {
    metadata: {
      callId,
      toolName,
      description: opts?.description ?? '',
      renderOutputAsMarkdown: opts?.renderOutputAsMarkdown,
      ...(opts?.args ? { args: opts.args } : {}),
    },
  });
}

// 【補足】ツール実行結果（tool_result）メッセージを作る。success の既定は true。
function toolResultMsg(
  callId: string,
  toolName: string,
  opts?: {
    success?: boolean;
    resultDisplay?: string;
    outputFile?: string;
  },
): AgentMessage {
  return msg('tool_result', `Tool ${toolName}`, {
    metadata: {
      callId,
      toolName,
      success: opts?.success ?? true,
      resultDisplay: opts?.resultDisplay,
      outputFile: opts?.outputFile,
    },
  });
}

// ─── Role mapping ────────────────────────────────────────────
// 訳: role（メッセージの役割）の対応付け

// 【補足】AgentMessage の role / thought / metadata に応じて、適切な HistoryItem の type に変換されることを検証する。
describe('agentMessagesToHistoryItems — role mapping', () => {
  // 【補足】ユーザーメッセージは type 'user' になる。
  it('maps user message', () => {
    const items = agentMessagesToHistoryItems(
      [msg('user', 'hello')],
      noApprovals,
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: 'user', text: 'hello' });
  });

  // 【補足】通常のアシスタント応答は type 'gemini'（メイン会話のモデル応答と同じ種類名。Gemini CLI 由来の名残）になる。
  it('maps plain assistant message', () => {
    const items = agentMessagesToHistoryItems(
      [msg('assistant', 'response')],
      noApprovals,
    );
    expect(items[0]).toMatchObject({ type: 'gemini', text: 'response' });
  });

  // 【補足】thought: true のアシスタントメッセージ（モデルの思考過程）は type 'gemini_thought' になる。
  it('maps thought assistant message', () => {
    const items = agentMessagesToHistoryItems(
      [msg('assistant', 'thinking...', { thought: true })],
      noApprovals,
    );
    expect(items[0]).toMatchObject({
      type: 'gemini_thought',
      text: 'thinking...',
    });
  });

  // 【補足】metadata.error が付いたアシスタントメッセージはエラー表示（type 'error'）になる。
  it('maps assistant message with error metadata', () => {
    const items = agentMessagesToHistoryItems(
      [msg('assistant', 'oops', { metadata: { error: true } })],
      noApprovals,
    );
    expect(items[0]).toMatchObject({ type: 'error', text: 'oops' });
  });

  // 【補足】level 指定の無い info メッセージは type 'info' になる。
  it('maps info message with no level → type info', () => {
    const items = agentMessagesToHistoryItems(
      [msg('info', 'note')],
      noApprovals,
    );
    expect(items[0]).toMatchObject({ type: 'info', text: 'note' });
  });

  // 【補足】info の level（warning / success / error）がそのまま type になることを表形式で確認。
  it.each([
    ['warning', 'warning'],
    ['success', 'success'],
    ['error', 'error'],
  ] as const)('maps info message with level=%s', (level, expectedType) => {
    const items = agentMessagesToHistoryItems(
      [msg('info', 'text', { metadata: { level } })],
      noApprovals,
    );
    expect(items[0]).toMatchObject({ type: expectedType });
  });

  // 【補足】未知の level（'verbose' など）は安全側の 'info' にフォールバックする。
  it('maps unknown info level → type info', () => {
    const items = agentMessagesToHistoryItems(
      [msg('info', 'x', { metadata: { level: 'verbose' } })],
      noApprovals,
    );
    expect(items[0]).toMatchObject({ type: 'info' });
  });

  // 【補足】未知の role のメッセージは例外を投げずに読み飛ばし、前後のメッセージは変換されることを確認。
  it('skips unknown roles without crashing', () => {
    const items = agentMessagesToHistoryItems(
      [
        msg('user', 'before'),
        // force an unknown role
        // 訳: 未知の role を（型を偽って）強制的に入れる
        { role: 'unknown' as AgentMessage['role'], content: 'x', timestamp: 0 },
        msg('user', 'after'),
      ],
      noApprovals,
    );
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ type: 'user', text: 'before' });
    expect(items[1]).toMatchObject({ type: 'user', text: 'after' });
  });
});

// ─── Tool grouping ───────────────────────────────────────────
// 訳: ツールのグループ化

// 【補足】tool_call と tool_result を callId で突き合わせ、まとめて 1 つの tool_group にする規則を検証する。
describe('agentMessagesToHistoryItems — tool grouping', () => {
  // 【補足】1 組の呼び出し+結果が 1 つの tool_group になることを確認。
  // Extract<Union, { type: 'tool_group' }> はユニオン型から type が 'tool_group' のメンバーだけを取り出す型ユーティリティ。
  it('merges a tool_call + tool_result pair into one tool_group', () => {
    const items = agentMessagesToHistoryItems(
      [toolCallMsg('c1', 'read_file'), toolResultMsg('c1', 'read_file')],
      noApprovals,
    );
    expect(items).toHaveLength(1);
    expect(items[0]!.type).toBe('tool_group');
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools).toHaveLength(1);
    expect(group.tools[0]!.name).toBe('read_file');
  });

  // 【補足】並列に発行された複数のツール呼び出しが 1 つの tool_group にまとまることを確認。
  it('merges multiple parallel tool calls into one tool_group', () => {
    const items = agentMessagesToHistoryItems(
      [
        toolCallMsg('c1', 'read_file'),
        toolCallMsg('c2', 'write_file'),
        toolResultMsg('c1', 'read_file'),
        toolResultMsg('c2', 'write_file'),
      ],
      noApprovals,
    );
    expect(items).toHaveLength(1);
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools).toHaveLength(2);
    expect(group.tools[0]!.name).toBe('read_file');
    expect(group.tools[1]!.name).toBe('write_file');
  });

  // 【補足】グループ内のツールの順序は、結果の到着順ではなく呼び出しが最初に現れた順になることを確認。
  it('preserves tool call order by first appearance', () => {
    const items = agentMessagesToHistoryItems(
      [
        toolCallMsg('c2', 'second'),
        toolCallMsg('c1', 'first'),
        toolResultMsg('c1', 'first'),
        toolResultMsg('c2', 'second'),
      ],
      noApprovals,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.name).toBe('second');
    expect(group.tools[1]!.name).toBe('first');
  });

  // 【補足】途中にツール以外のメッセージ（アシスタントの発言）が挟まると、tool_group が分割されることを確認。
  it('breaks tool groups at non-tool messages', () => {
    const items = agentMessagesToHistoryItems(
      [
        toolCallMsg('c1', 'tool_a'),
        toolResultMsg('c1', 'tool_a'),
        msg('assistant', 'between'),
        toolCallMsg('c2', 'tool_b'),
        toolResultMsg('c2', 'tool_b'),
      ],
      noApprovals,
    );
    expect(items).toHaveLength(3);
    expect(items[0]!.type).toBe('tool_group');
    expect(items[1]!.type).toBe('gemini');
    expect(items[2]!.type).toBe('tool_group');
  });

  // 【補足】対応する tool_call が無い tool_result（孤立した結果）でも例外にせず、単独の tool_group として表示することを確認。
  it('handles tool_result arriving without a prior tool_call gracefully', () => {
    const items = agentMessagesToHistoryItems(
      [
        toolResultMsg('c1', 'orphan', {
          success: true,
          resultDisplay: 'output',
        }),
      ],
      noApprovals,
    );
    expect(items).toHaveLength(1);
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.callId).toBe('c1');
    expect(group.tools[0]!.status).toBe(ToolCallStatus.Success);
  });
});

// ─── Tool status ─────────────────────────────────────────────
// 訳: ツールの状態

// 【補足】各ツールの表示状態（ToolCallStatus）の判定規則を検証する。
describe('agentMessagesToHistoryItems — tool status', () => {
  // 【補足】結果がまだ無い呼び出しは実行中（Executing）。
  it('Executing: tool_call with no result yet', () => {
    const items = agentMessagesToHistoryItems(
      [toolCallMsg('c1', 'shell')],
      noApprovals,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.status).toBe(ToolCallStatus.Executing);
  });

  // 【補足】success=true の結果があれば成功（Success）。
  it('Success: tool_result with success=true', () => {
    const items = agentMessagesToHistoryItems(
      [
        toolCallMsg('c1', 'read'),
        toolResultMsg('c1', 'read', { success: true }),
      ],
      noApprovals,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.status).toBe(ToolCallStatus.Success);
  });

  // 【補足】success=false の結果があればエラー（Error）。
  it('Error: tool_result with success=false', () => {
    const items = agentMessagesToHistoryItems(
      [
        toolCallMsg('c1', 'write'),
        toolResultMsg('c1', 'write', { success: false }),
      ],
      noApprovals,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.status).toBe(ToolCallStatus.Error);
  });

  // 【補足】pendingApprovals（ユーザーの承認待ち）に callId があれば確認中（Confirming）になり、確認ダイアログ用の詳細も渡されることを確認。
  it('Confirming: tool_call present in pendingApprovals', () => {
    const fakeApproval = {} as ToolCallConfirmationDetails;
    const approvals = new Map([['c1', fakeApproval]]);
    const items = agentMessagesToHistoryItems(
      [toolCallMsg('c1', 'shell')],
      approvals,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.status).toBe(ToolCallStatus.Confirming);
    expect(group.tools[0]!.confirmationDetails).toBe(fakeApproval);
  });

  // 【補足】承認待ちかつ結果未着の場合、Executing より Confirming が優先されることを確認（確認ダイアログを出すため）。
  it('Confirming takes priority over Executing', () => {
    // pending approval AND no result yet → Confirming, not Executing
    // 訳: 承認待ちで、かつ結果もまだ無い → Executing ではなく Confirming
    const approvals = new Map([['c1', {} as ToolCallConfirmationDetails]]);
    const items = agentMessagesToHistoryItems(
      [toolCallMsg('c1', 'shell')],
      approvals,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.status).toBe(ToolCallStatus.Confirming);
  });
});

// ─── Tool metadata ───────────────────────────────────────────
// 訳: ツールのメタデータ

// 【補足】tool_call / tool_result の metadata が、表示用のツール情報へ正しく引き継がれることを検証する。
describe('agentMessagesToHistoryItems — tool metadata', () => {
  // 【補足】結果の表示内容（resultDisplay）は tool_result から引き継ぐ。
  it('forwards resultDisplay from tool_result', () => {
    const items = agentMessagesToHistoryItems(
      [
        toolCallMsg('c1', 'read'),
        toolResultMsg('c1', 'read', {
          success: true,
          resultDisplay: 'file contents',
        }),
      ],
      noApprovals,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.resultDisplay).toBe('file contents');
  });

  // 【補足】出力を Markdown として描画するかどうか（renderOutputAsMarkdown）は tool_call から引き継ぐ。
  it('forwards renderOutputAsMarkdown from tool_call', () => {
    const items = agentMessagesToHistoryItems(
      [
        toolCallMsg('c1', 'web_fetch', { renderOutputAsMarkdown: true }),
        toolResultMsg('c1', 'web_fetch', { success: true }),
      ],
      noApprovals,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.renderOutputAsMarkdown).toBe(true);
  });

  // 【補足】ツール引数（args）を tool_call から引き継ぎ、ui.showToolCallArgs 設定がエージェントビューでも効くことを確認。
  it('forwards args from tool_call so ui.showToolCallArgs works in the agent view', () => {
    // Without this the setting half-applies: the same call shows its args in
    // the main transcript but silently never does inside the agent view.
    //
    // 日本語
    // これが無いと設定が中途半端にしか効かない: 同じ呼び出しでも、メインのトランスクリプトでは引数が表示されるのに、
    // エージェントビューの中では黙って一切表示されない。
    const args = { file_path: 'src/a.ts', old_string: 'x', new_string: 'y' };
    const items = agentMessagesToHistoryItems(
      [toolCallMsg('c1', 'replace', { args })],
      noApprovals,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.args).toEqual(args);
  });

  // 【補足】ツールの説明文（description）は tool_call から引き継ぐ。
  it('forwards description from tool_call', () => {
    const items = agentMessagesToHistoryItems(
      [toolCallMsg('c1', 'read', { description: 'reading src/index.ts' })],
      noApprovals,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.description).toBe('reading src/index.ts');
  });
});

// ─── liveOutputs overlay ─────────────────────────────────────
// 訳: liveOutputs（実行中ツールのリアルタイム出力）の上乗せ

// 【補足】第 3 引数 liveOutputs（callId → 実行中のシェル出力など）が、実行中のツールにだけ反映されることを検証する。
describe('agentMessagesToHistoryItems — liveOutputs', () => {
  // 【補足】実行中のツールでは、ライブ出力を resultDisplay として表示する。
  it('uses liveOutput as resultDisplay for Executing tools', () => {
    const liveOutputs = new Map([['c1', 'live stdout so far']]);
    const items = agentMessagesToHistoryItems(
      [toolCallMsg('c1', 'shell')],
      noApprovals,
      liveOutputs,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.resultDisplay).toBe('live stdout so far');
  });

  // 【補足】完了済みのツールでは、古いライブ出力ではなく最終結果を表示する。
  it('ignores liveOutput for completed tools', () => {
    const liveOutputs = new Map([['c1', 'stale live output']]);
    const items = agentMessagesToHistoryItems(
      [
        toolCallMsg('c1', 'shell'),
        toolResultMsg('c1', 'shell', {
          success: true,
          resultDisplay: 'final output',
        }),
      ],
      noApprovals,
      liveOutputs,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.resultDisplay).toBe('final output');
  });

  // 【補足】その callId のライブ出力が無ければ、元の resultDisplay（ここでは未設定）のままになる。
  it('falls back to entry resultDisplay when no liveOutput for callId', () => {
    const liveOutputs = new Map([['other-id', 'unrelated']]);
    const items = agentMessagesToHistoryItems(
      [toolCallMsg('c1', 'shell')],
      noApprovals,
      liveOutputs,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.resultDisplay).toBeUndefined();
  });
});

// ─── shellPids overlay ───────────────────────────────────────
// 訳: shellPids（シェルのプロセス ID）の上乗せ

// 【補足】第 4 引数 shellPids（callId → シェルの PID）が実行中のツールの ptyId に反映されることを検証する。
// ptyId があると、ユーザーが実行中のシェルにフォーカスして入力を送れる（埋め込みシェル）。
describe('agentMessagesToHistoryItems — shellPids', () => {
  // 【補足】既知の PID がある実行中ツールには ptyId が設定される。
  it('sets ptyId for Executing tools with a known PID', () => {
    const shellPids = new Map([['c1', 12345]]);
    const items = agentMessagesToHistoryItems(
      [toolCallMsg('c1', 'shell')],
      noApprovals,
      undefined,
      shellPids,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.ptyId).toBe(12345);
  });

  // 【補足】完了済みのツールには ptyId を設定しない（終了したプロセスに入力を送らせないため）。
  it('does not set ptyId for completed tools', () => {
    const shellPids = new Map([['c1', 12345]]);
    const items = agentMessagesToHistoryItems(
      [
        toolCallMsg('c1', 'shell'),
        toolResultMsg('c1', 'shell', { success: true }),
      ],
      noApprovals,
      undefined,
      shellPids,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.ptyId).toBeUndefined();
  });

  // 【補足】shellPids が渡されなければ ptyId は設定されない。
  it('does not set ptyId when shellPids is not provided', () => {
    const items = agentMessagesToHistoryItems(
      [toolCallMsg('c1', 'shell')],
      noApprovals,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.ptyId).toBeUndefined();
  });
});

// ─── executionStartTimes overlay ─────────────────────────────
// 訳: executionStartTimes（実行開始時刻）の上乗せ

// 【補足】第 5 引数 executionStartTimes（callId → 開始時刻のミリ秒）が実行中ツールの経過時間表示用に反映されることを検証する。
describe('agentMessagesToHistoryItems — executionStartTimes', () => {
  // 【補足】開始時刻が分かっている実行中ツールには executionStartTime が設定される。
  it('sets executionStartTime for Executing tools with a known start time', () => {
    const starts = new Map([['c1', 1_700_000_000_000]]);
    const items = agentMessagesToHistoryItems(
      [toolCallMsg('c1', 'shell')],
      noApprovals,
      undefined,
      undefined,
      starts,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.executionStartTime).toBe(1_700_000_000_000);
  });

  // 【補足】完了済みのツールには設定しない。
  it('does not set executionStartTime for completed tools', () => {
    const starts = new Map([['c1', 1_700_000_000_000]]);
    const items = agentMessagesToHistoryItems(
      [
        toolCallMsg('c1', 'shell'),
        toolResultMsg('c1', 'shell', { success: true }),
      ],
      noApprovals,
      undefined,
      undefined,
      starts,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.executionStartTime).toBeUndefined();
  });

  // 【補足】Map が渡されなければ設定しない。
  it('does not set executionStartTime when map is not provided', () => {
    const items = agentMessagesToHistoryItems(
      [toolCallMsg('c1', 'shell')],
      noApprovals,
    );
    const group = items[0] as Extract<
      (typeof items)[0],
      { type: 'tool_group' }
    >;
    expect(group.tools[0]!.executionStartTime).toBeUndefined();
  });
});

// ─── ID stability ────────────────────────────────────────────
// 訳: ID の安定性

// 【補足】履歴アイテムの ID 採番を検証する。ID は React の key や <Static> の再描画判定に使われるので、
// メッセージが増えても既存アイテムの ID が変わらないことが重要（変わると表示済みの行が重複・再描画される）。
describe('agentMessagesToHistoryItems — ID stability', () => {
  // 【補足】ID は 0 から単調増加で振られることを確認（tool_call + tool_result は 1 つの tool_group なので ID は 4 つ）。
  it('assigns monotonically increasing IDs', () => {
    const items = agentMessagesToHistoryItems(
      [
        msg('user', 'u1'),
        msg('assistant', 'a1'),
        msg('info', 'i1'),
        toolCallMsg('c1', 'tool'),
        toolResultMsg('c1', 'tool'),
      ],
      noApprovals,
    );
    const ids = items.map((i) => i.id);
    expect(ids).toEqual([0, 1, 2, 3]);
  });

  // 【補足】tool_group はいくつのツール呼び出しを含んでいても ID を 1 つしか消費しないことを確認。
  it('tool_group consumes one ID regardless of how many calls it contains', () => {
    const items = agentMessagesToHistoryItems(
      [
        msg('user', 'go'),
        toolCallMsg('c1', 'tool_a'),
        toolCallMsg('c2', 'tool_b'),
        toolResultMsg('c1', 'tool_a'),
        toolResultMsg('c2', 'tool_b'),
        msg('assistant', 'done'),
      ],
      noApprovals,
    );
    // user=0, tool_group=1, assistant=2
    // 訳: user が 0、tool_group が 1、assistant が 2 になる
    expect(items.map((i) => i.id)).toEqual([0, 1, 2]);
  });

  // 【補足】メッセージ列の末尾に追加しても、既存部分（接頭辞）の ID は変わらないことを確認。
  it('IDs from a prefix of messages are stable when more messages are appended', () => {
    const base: AgentMessage[] = [msg('user', 'u'), msg('assistant', 'a')];

    const before = agentMessagesToHistoryItems(base, noApprovals);
    const after = agentMessagesToHistoryItems(
      [...base, msg('info', 'i')],
      noApprovals,
    );

    expect(after[0]!.id).toBe(before[0]!.id);
    expect(after[1]!.id).toBe(before[1]!.id);
    expect(after[2]!.id).toBe(2);
  });
});
