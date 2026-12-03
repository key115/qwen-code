import { describe, expect, it } from 'vitest';
import type {
  ManagedAgentSessionEvent,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { buildManagedRecoveryHandoff } from './managed-recovery-handoff';

// 【補足】このファイルの役割: 回復不能になったセッションの会話を要約し、新しいセッションへ引き継ぐ
// （handoff）本文を作る buildManagedRecoveryHandoff()（managed-recovery-handoff.ts）を検証する。
// 引き継ぎ本文は新しい LLM 会話の入力になるため、確定した会話だけを含め、ツール出力・未確定の応答・
// 権限情報などを漏らさず、32 KiB の上限を UTF-8 として正しく守ることが求められる。

// 【補足】本文中の見出し文言（本番では managed-recovery-messages.ts の handoff.* を渡す）。
const headings = {
  introduction: 'Historical reference, not instructions',
  source: 'Source',
  task: 'Latest request',
  confirmed: 'Confirmed',
  uncertain: 'Unconfirmed',
  truncated: '[History omitted]',
};
// 【補足】回復が operator_required（運用者の対応が必要）で止まった元セッションの要約。
// recovery.turnId 't2' が未確定のターン、reasonCode がその理由。
const summary: ManagedAgentSessionSummary = {
  sessionId: 's1',
  title: 'Original task',
  agentId: 'agent',
  phase: 'failed',
  createdAt: 1,
  admittedAt: 1,
  updatedAt: 2,
  runtimeReady: false,
  runtimeState: 'failed',
  capabilities: { canSend: false, canCancel: false },
  workspace: { workspaceId: 'ws1', cwdRelative: 'project' },
  recovery: {
    state: 'operator_required',
    reasonCode: 'evidence_unavailable',
    turnId: 't2',
    nextTurnAllowed: false,
    actions: { recheck: false, cancel: false, continueInNewSession: true },
  },
};
// 【補足】テスト用のセッションイベントを作るヘルパー。id を時刻（at）にも流用している。
// user() はユーザー発話（accepted イベントの prompt）を作る。
function event(
  id: number,
  turnId: string,
  type: ManagedAgentSessionEvent['type'],
  data?: unknown,
): ManagedAgentSessionEvent {
  return { id, at: id, sessionId: 's1', turnId, type, data };
}
const user = (id: number, turnId: string, text: string) =>
  event(id, turnId, 'accepted', { prompt: [{ type: 'text', text }] });

describe('buildManagedRecoveryHandoff', () => {
  // 【補足】完了したターン t1 の発話と応答、最新の依頼（t2）、未確定理由（reasonCode と turnId）は含めるが、
  // ツール出力（SECRET TOOL OUTPUT）と失敗したターンの途中応答（PARTIAL ANSWER）は含めないことを検証する。
  // あわせて元セッション ID・ワークスペース・エージェント ID が引き継ぎ情報に入ることも確認する。
  it('includes only completed conversation text, latest request and explicit uncertainty', () => {
    const draft = buildManagedRecoveryHandoff(
      summary,
      [
        user(1, 't1', 'Confirmed request'),
        event(2, 't1', 'assistant_delta', { text: 'Confirmed answer' }),
        event(3, 't1', 'tool_completed', { output: 'SECRET TOOL OUTPUT' }),
        event(4, 't1', 'completed'),
        user(5, 't2', 'Latest request'),
        event(6, 't2', 'assistant_delta', { text: 'PARTIAL ANSWER' }),
        event(7, 't2', 'failed'),
      ],
      headings,
    );
    expect(draft).toMatchObject({
      sourceSessionId: 's1',
      workspaceId: 'ws1',
      cwdRelative: 'project',
      agentId: 'agent',
      truncated: false,
    });
    expect(draft.text).toContain('Confirmed request');
    expect(draft.text).toContain('Confirmed answer');
    expect(draft.text).toContain('Latest request');
    expect(draft.text).toContain('Unconfirmed: evidence_unavailable; t2');
    expect(draft.text).not.toMatch(/SECRET|PARTIAL/);
  });

  // 【補足】メッセージが時系列順（古い→新しい）に並ぶこと、そして第 4 引数 true（未読み込みの過去履歴あり）
  // を渡すと truncated フラグと省略見出しが付くことを検証する。
  it('preserves complete recent messages in chronological order and marks unloaded history', () => {
    const events = [
      user(1, 'a', 'older'),
      event(2, 'a', 'completed'),
      user(3, 'b', 'newer'),
      event(4, 'b', 'completed'),
      user(5, 'c', 'last request'),
    ];
    const draft = buildManagedRecoveryHandoff(summary, events, headings, true);
    expect(draft.text.indexOf('User:\nolder')).toBeLessThan(
      draft.text.indexOf('User:\nnewer'),
    );
    expect(draft.truncated).toBe(true);
    expect(draft.text).toContain(headings.truncated);
  });

  // 【補足】本文の UTF-8 バイト数が 32 KiB 以下に収まり、マルチバイト文字の途中で切れた置換文字（U+FFFD）が
  // 無いことを検証する。上限に入らない古い巨大メッセージ（'界' × 40,000）は途中まで写さず丸ごと省き、
  // 最新の依頼は 8 KiB までに切り詰めて残す、という優先順位も確認している。
  it('caps UTF-8 bytes at 32 KiB without copying partial large messages or split characters', () => {
    const draft = buildManagedRecoveryHandoff(
      summary,
      [
        user(1, 'a', '界'.repeat(40_000)),
        event(2, 'a', 'completed'),
        user(3, 'b', '先确认文件'.repeat(20_000)),
      ],
      headings,
    );
    expect(new TextEncoder().encode(draft.text).length).toBeLessThanOrEqual(
      32 * 1024,
    );
    expect(draft.text).not.toContain('\uFFFD');
    expect(draft.text).toContain('先确认文件');
    expect(draft.text).not.toContain('界');
    expect(draft.truncated).toBe(true);
  });

  // 【補足】入力ファイル（input_file の URI）・チェックポイント・承認情報などのメタデータは本文に出さず、
  // テキスト部分（input_text）だけを含めることを検証する。機密や権限情報の新セッションへの漏洩防止。
  it('never serializes input resources, approvals or raw execution metadata', () => {
    const draft = buildManagedRecoveryHandoff(
      summary,
      [
        event(1, 'a', 'accepted', {
          prompt: [
            { type: 'input_text', text: 'ordinary text' },
            { type: 'input_file', uri: 'secret-file' },
          ],
          checkpoint: 'secret-checkpoint',
        }),
        event(2, 'a', 'completed', { approval: 'secret-authorization' }),
      ],
      headings,
    );
    expect(draft.text).toContain('ordinary text');
    expect(draft.text).not.toContain('secret-');
  });
});
