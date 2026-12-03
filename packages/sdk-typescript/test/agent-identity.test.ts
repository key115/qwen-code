import { describe, expect, it } from 'vitest';
import { normalizeDaemonEvent } from '../src/daemon/ui/normalizer.js';
import {
  createDaemonTranscriptState,
  reduceDaemonTranscriptEvents,
} from '../src/daemon/ui/transcript.js';

// 【補足】このファイルの役割: daemon が ACP の session_update フレームに付ける「発信元エージェントの識別情報」
// （_meta.agent = { agentName, depth, kind }）が、UI 層まで正しく運ばれるかを検証するテスト。
// - normalizer.ts の normalizeDaemonEvent(): 生フレーム → UI イベント（assistant.text.delta 等）に agent を写す
// - transcript.ts の reduceDaemonTranscriptEvents(): UI イベントを会話履歴ブロックに畳み込む際に agent を保持する
// クライアント（web-shell や CLI の attach）は agentName をキーに「どのサブエージェントの発言か」を表示したり
// 自動承認ポリシーを切り替えたりするため、識別情報の欠落・捏造はセキュリティ上も問題になる。
// 【補足】SECURITY は「ルート直下（depth 1）のサブエージェント /root/security」を表すテスト用の識別情報。
// as const はリテラル型（'subagent' など）のまま固定し、readonly にする TypeScript の指定（Java の final より強く、型自体が値に絞られる）。
const SECURITY = {
  agentName: '/root/security',
  depth: 1,
  kind: 'subagent',
} as const;

// 【補足】daemon の SSE フレーム（session_update）を組み立てる補助関数。meta を渡したときだけ _meta を付ける
// （...(cond ? {...} : {}) はオブジェクトスプレッドで条件付きにプロパティを足す TypeScript/JS の定番の書き方）。
const frame = (
  sessionUpdate: string,
  extra: Record<string, unknown>,
  meta?: Record<string, unknown>,
) => ({
  id: 1,
  v: 1,
  type: 'session_update',
  data: {
    update: {
      sessionUpdate,
      ...extra,
      ...(meta ? { _meta: meta } : {}),
    },
  },
});

// 【補足】アシスタントの返答テキスト断片（agent_message_chunk）のフレームを作る補助関数。
const text = (t: string, meta?: Record<string, unknown>) =>
  frame('agent_message_chunk', { content: { type: 'text', text: t } }, meta);

// 【補足】正規化（normalizeDaemonEvent）段階で、各種フレームの _meta.agent が UI イベントの agent に写る（projection）ことを検証する。
// テスト内の `as never` は、簡略化したテスト用オブジェクトを厳密な引数型に通すための型アサーション（実行時の効果はない）。
describe('agent identity projection', () => {
  // 【補足】返答テキストが、それを生成したサブエージェントに帰属する（agent が付く）ことを確認する。
  it('attributes an assistant message to the agent that produced it', () => {
    const events = normalizeDaemonEvent(
      text('found an injection', { agent: SECURITY }) as never,
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'assistant.text.delta',
      text: 'found an injection',
      agent: SECURITY,
    });
  });

  // 【補足】思考（reasoning）テキストの断片にも同じように agent が付くことを確認する。
  it('attributes thought frames the same way', () => {
    const events = normalizeDaemonEvent(
      frame(
        'agent_thought_chunk',
        { content: { type: 'text', text: 'scanning deps' } },
        { agent: SECURITY },
      ) as never,
    );
    expect(events[0]).toMatchObject({
      type: 'thought.text.delta',
      agent: SECURITY,
    });
  });

  // 【補足】サブエージェント内のツール呼び出し（tool.update）にも agent と subagentType が付くことを確認する。
  it('attributes tool calls made inside a subagent', () => {
    const events = normalizeDaemonEvent(
      frame(
        'tool_call',
        { toolCallId: 'c1', title: 'Grep', status: 'in_progress' },
        { agent: SECURITY, subagentType: 'security' },
      ) as never,
    );
    const tool = events.find((e) => e.type === 'tool.update');
    expect(tool).toMatchObject({ agent: SECURITY, subagentType: 'security' });
  });

  // 【補足】_meta.agent が無いフレーム（ルートエージェントの発言）には agent を付けない。
  // 勝手に "/root" を補うと、帰属なしで表示するという呼び出し側の約束が崩れるため。
  it('leaves root-agent frames unattributed rather than inventing /root', () => {
    const events = normalizeDaemonEvent(text('plain answer') as never);
    expect(events[0]).not.toHaveProperty('agent');
  });

  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。%s に各行の先頭要素（ラベル）が入る。
  // 識別情報の一部が欠けている・不正な場合（depth 欠落、kind 欠落/未知、空の名前、負の depth）は、agent を丸ごと付けないことを確認する。
  it.each([
    ['a missing depth', { agentName: '/root/security', kind: 'subagent' }],
    ['a missing kind', { agentName: '/root/security', depth: 1 }],
    ['an unknown kind', { agentName: '/root/x', depth: 1, kind: 'bogus' }],
    ['an empty name', { agentName: '', depth: 1, kind: 'subagent' }],
    ['a negative depth', { agentName: '/root/x', depth: -1, kind: 'subagent' }],
  ])('rejects a half-populated identity: %s', (_label, agent) => {
    // A client keys rendering and auto-approval policy on agentName, so a
    // partial identity must project to nothing rather than to a plausible
    // looking name whose depth/kind disagree with it.
    //
    // 日本語
    // クライアントは agentName をキーに描画や自動承認ポリシーを決めるため、不完全な識別情報は
    // 「もっともらしい名前だが depth/kind と食い違う」状態にするのではなく、何も写さない（agent なし）にしなければならない。
    const events = normalizeDaemonEvent(text('x', { agent }) as never);
    expect(events[0]).not.toHaveProperty('agent');
  });

  // 【補足】2 階層下（/root/security/deps、depth 2）の入れ子サブエージェントでも識別情報がそのまま運ばれることを確認する。
  it('survives a nested path two levels deep', () => {
    const deep = {
      agentName: '/root/security/deps',
      depth: 2,
      kind: 'subagent',
    };
    const events = normalizeDaemonEvent(text('x', { agent: deep }) as never);
    expect(events[0]).toMatchObject({ agent: deep });
  });
});

// 【補足】会話履歴（transcript）への畳み込み段階での agent の扱いを検証する。
// raw() は data 直下に sessionUpdate を置く簡略形のフレームを作る（toolCallId は 'agent-1' 固定で同じツール呼び出しを指す）。
describe('agent identity transcript reduction', () => {
  const raw = (
    id: number,
    sessionUpdate: string,
    extra: Record<string, unknown>,
  ) => ({
    id,
    v: 1 as const,
    type: 'session_update' as const,
    data: {
      sessionUpdate,
      toolCallId: 'agent-1',
      content: [],
      ...extra,
    },
  });

  // 【補足】終了フレームだけが識別情報を持つ場合でも、ツールブロックに識別情報が後から補完されることを確認する。
  it('backfills the identity when only the closing result frame carries it', () => {
    // Persistence keeps the identity only on the task_execution result, so a
    // replayed Agent call sees the start frame unattributed; the update path
    // must still adopt the identity.
    //
    // 日本語
    // 永続化された記録では識別情報が task_execution の結果（終了フレーム）にしか残らないため、
    // 再生（replay）された Agent ツール呼び出しでは開始フレームに帰属情報が無い。
    // それでも更新処理の経路で識別情報を取り込まなければならない。
    // 【補足】手順: (1) agent 無しの tool_call（pending）を畳み込む → (2) agent 付きの tool_call_update（completed）を
    // 畳み込む → (3) 結果のツールブロックに agent が後から補完（backfill）されていることを確認する。
    // retainSubagentBlocks: true はサブエージェントのブロックを履歴に残す設定。
    let state = createDaemonTranscriptState({
      retainSubagentBlocks: true,
    });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent(
        raw(1, 'tool_call', {
          status: 'pending',
          _meta: { toolName: 'agent' },
        }) as never,
      ),
    );
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent(
        raw(2, 'tool_call_update', {
          status: 'completed',
          _meta: { toolName: 'agent', agent: SECURITY },
        }) as never,
      ),
    );
    const tool = state.blocks.find((b) => b.kind === 'tool');
    expect(tool).toMatchObject({ agent: SECURITY });
  });
});
