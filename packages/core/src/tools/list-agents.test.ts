/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ListAgentsTool（list-agents.ts、LLM 向けツール `list_agents`）の単体テスト。
// このツールは「send_message で話しかけられる相手」を一覧化する:
//   1. このセッション内のバックグラウンドサブエージェント（BackgroundTaskRegistry、agents/background-tasks.ts）
//   2. 同じマシン上の他の Qwen Code セッション（ピア。ipc/peer-directory.ts の listMessageablePeers で発見）
// ピア関連の IPC（プロセス間通信）関数はモックし、各ピアに「一意に指名できる宛先（to）」が付くか、
// 自分自身を除外するか、チームメイト名との衝突時に ref を付けるか、などを検証する。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { BackgroundTaskRegistry } from '../agents/background-tasks.js';
import { SHARED_RECORD_SLOT } from '../services/session-registry.js';

// 【補足】モック関数を先に作り、vi.mock のファクトリから `(...args) => getOwnPeerIdentity(...args)` の形で参照する。
// ファクトリは import より前に実行されるため、直接参照ではなく呼び出し時に解決させる形にしている。
// peer-directory.js は importActual で本物を残し、listMessageablePeers だけを差し替える（resolvePeerTarget 等は本物を使う）。
const getOwnPeerIdentity = vi.fn();
const listMessageablePeers = vi.fn();
vi.mock('../ipc/peer-send.js', () => ({
  getOwnPeerIdentity: (...args: unknown[]) => getOwnPeerIdentity(...args),
}));
vi.mock('../ipc/peer-directory.js', async () => {
  const actual = await vi.importActual<
    typeof import('../ipc/peer-directory.js')
  >('../ipc/peer-directory.js');
  return {
    ...actual,
    listMessageablePeers: (...args: unknown[]) => listMessageablePeers(...args),
  };
});

// 【補足】vi.mock より後に import することで、ListAgentsTool がモック済みのモジュールを使うことを明示している
// （vi.mock は巻き上げられるので順序に関わらず効くが、読みやすさのため）。
import { ListAgentsTool } from './list-agents.js';
import { resolvePeerTarget } from '../ipc/peer-directory.js';

// 【補足】ピアセッション 1 件分のテストデータを作る。over で一部の項目だけ上書きできる（スプレッド構文 `...over`）。
// ref はセッションを区別する短い識別子、ipcPath はそのセッションの受信箱（inbox）となるソケットのパス。
function peerRow(over: Record<string, unknown> = {}) {
  return {
    sessionId: 's1',
    name: 'docs-cd',
    ref: 'abc123',
    cwd: '/w/docs',
    pid: 200,
    kind: 'tui',
    ipcPath: '/tmp/s1.sock',
    startedAt: 1_700_000_000_000,
    ...over,
  };
}

// 【補足】ListAgentsTool を最小の Config モックで作る。teammates を渡すと Agent Team が有効な状態
// （TeamManager がチームファイルを返す）を再現する。slot はセッションレジストリ上の自分の記録の位置。
function toolWith(
  registry = new BackgroundTaskRegistry(),
  teammates: string[] = [],
  slot = SHARED_RECORD_SLOT,
) {
  return new ListAgentsTool({
    getBackgroundTaskRegistry: () => registry,
    getSessionRegistrySlot: () => slot,
    getTeamManager: () =>
      teammates.length === 0
        ? null
        : {
            getTeamFile: () => ({
              leadAgentId: 'lead-1',
              members: teammates.map((name) => ({ name })),
            }),
          },
  } as unknown as Config);
}

// 【補足】パラメータ検証→build→execute を一括で行うヘルパー（引数なしツールなので空オブジェクトを渡す）。
async function run(tool = toolWith()) {
  return tool.validateBuildAndExecute({}, new AbortController().signal);
}

// 【補足】バックグラウンドエージェント一覧と、ピア機能が無効なときの説明文を検証する describe。
describe('ListAgentsTool', () => {
  let registry: BackgroundTaskRegistry;
  let tool: ListAgentsTool;

  beforeEach(() => {
    getOwnPeerIdentity.mockReset();
    listMessageablePeers.mockReset();
    // Cross-session messaging off unless a test turns it on.
    // セッション間メッセージングは、テストが有効にしない限りオフ。
    // 【補足】getOwnPeerIdentity が null ＝このセッションは受信箱（inbox）を公開していない状態。
    getOwnPeerIdentity.mockResolvedValue(null);
    listMessageablePeers.mockResolvedValue([]);
    registry = new BackgroundTaskRegistry();
    tool = toolWith(registry);
  });

  // 【補足】セーフモード（--safe-mode / QWEN_CODE_SAFE_MODE）ではピア探索が抑止されることを、
  // 受信箱が無くても LLM に説明として伝える（なぜ他セッションが見えないのか LLM が誤解しないように）。
  it('explains safe-mode suppression even when no peer inbox exists', async () => {
    const safeTool = new ListAgentsTool({
      getBackgroundTaskRegistry: () => registry,
      getSessionRegistrySlot: () => SHARED_RECORD_SLOT,
      getTeamManager: () => null,
      isSafeMode: () => true,
    } as unknown as Config);
    const result = await run(safeTool);
    expect(result.llmContent).toContain('--safe-mode');
    expect(result.llmContent).toContain('QWEN_CODE_SAFE_MODE');
    expect(result.llmContent).toContain(
      'agents.crossSessionMessaging may also be off',
    );
    expect(result.llmContent).toContain(
      'Other Qwen Code sessions cannot be discovered from this session',
    );
    expect(result.llmContent).not.toContain('no other Qwen Code session');
  });

  // 【補足】誰もいないときの固定文言。チームメイトの結果は自動で届くので list_agents で待たないよう明示している。
  it('reports an empty roster', async () => {
    const result = await run(tool);

    expect(tool.name).toBe('list_agents');
    expect(result.llmContent).toBe(
      'No ordinary background subagents are available in this session. ' +
        'Other Qwen Code sessions cannot be discovered from this session (this session publishes no peer inbox address). ' +
        'Named Agent Team teammates are not listed here; their results are ' +
        'delivered automatically through team messaging, so do not use ' +
        'list_agents to wait for a teammate.',
    );
  });

  it('reads its own identity from the record this session registered under', async () => {
    // A daemon-hosted session owns a minted record and no `<pid>.json`;
    // reading the shared path would return null and silently empty the
    // listing for exactly the sessions this path exists to serve.
    //
    // 日本語
    // デーモンが抱えるセッションは発行された（minted）記録を持ち、`<pid>.json` は持たない。
    // 共有パスを読むと null が返り、まさにこの経路が対象とするセッションの一覧が黙って空になってしまう。
    // 【補足】そのため getOwnPeerIdentity には自分が登録したスロット名（'a1b2c3d4'）を渡す必要がある。
    await run(toolWith(registry, [], 'a1b2c3d4'));

    expect(getOwnPeerIdentity).toHaveBeenCalledWith('a1b2c3d4');
  });

  // 【補足】ツール説明文（LLM が読む）に Agent Team のチームメイトは対象外であることが書かれているか確認する。
  it('states the Agent Team boundary in the tool description', () => {
    expect(tool.description).toContain(
      'Named Agent Team teammates are NOT listed here',
    );
    expect(tool.description).toContain(
      'deliver their final reports automatically',
    );
    expect(tool.description).toContain(
      'do not use list_agents (or poll task_list) to wait for a teammate',
    );
  });

  // 【補足】バックグラウンド実行のエージェントだけを列挙する（フォアグラウンド実行中の agent-foreground は除外）。
  // 再開がブロックされている（resumeBlockedReason / messagesBlockedReason）エージェントは can_message=false と理由を返す。
  // JSON のキーは snake_case（task_id 等）で、LLM が send_message にそのまま使える安定した形式。
  it('lists only background agents with stable continuation fields', async () => {
    registry.register({
      agentId: 'agent-running',
      subagentType: 'explore',
      description: 'Inspect runtime',
      isBackgrounded: true,
      status: 'running',
      startTime: 1,
      abortController: new AbortController(),
      outputFile: '/tmp/agent-running.jsonl',
    });
    registry.register({
      agentId: 'agent-foreground',
      description: 'Inline work',
      isBackgrounded: false,
      status: 'running',
      startTime: 2,
      abortController: new AbortController(),
      outputFile: '/tmp/agent-foreground.jsonl',
    });
    registry.register({
      agentId: 'agent-blocked',
      description: 'Unsafe restore',
      isBackgrounded: true,
      status: 'completed',
      startTime: 3,
      endTime: 4,
      abortController: new AbortController(),
      outputFile: '/tmp/agent-blocked.jsonl',
      resumeBlockedReason: 'Transcript does not match.',
    });
    registry.register({
      agentId: 'agent-fix',
      description: 'autofix-pr o/r#7 round',
      isBackgrounded: true,
      status: 'running',
      startTime: 5,
      abortController: new AbortController(),
      outputFile: '/tmp/agent-fix.jsonl',
      messagesBlockedReason: 'A background fix is never continued.',
    });

    const result = await run(tool);

    expect(JSON.parse(String(result.llmContent))).toEqual({
      agents: [
        {
          task_id: 'agent-running',
          subagent_type: 'explore',
          description: 'Inspect runtime',
          status: 'running',
          can_message: true,
        },
        {
          task_id: 'agent-blocked',
          description: 'Unsafe restore',
          status: 'completed',
          can_message: false,
          resume_blocked_reason: 'Transcript does not match.',
        },
        {
          task_id: 'agent-fix',
          description: 'autofix-pr o/r#7 round',
          status: 'running',
          can_message: false,
          resume_blocked_reason: 'A background fix is never continued.',
        },
      ],
    });
  });
});

// 【補足】他の Qwen Code セッション（ピア）の一覧化を検証する describe。既定で自分は受信箱（SELF）を持つ状態にする。
describe('ListAgentsTool — peer sessions', () => {
  const SELF = {
    ipcPath: '/tmp/self.sock',
    name: 'self-00',
    sessionId: 'self',
    ref: 'se1f00',
  };

  /** Lists `peers` (with `teammates` in an active team) and parses the JSON. （`peers` を、`teammates` がいるアクティブなチーム状態で一覧化し、JSON を解析して返す） */
  async function listPeers(
    peers: Array<ReturnType<typeof peerRow>>,
    teammates: string[] = [],
  ) {
    listMessageablePeers.mockResolvedValue(peers);
    const result = await run(toolWith(undefined, teammates));
    return JSON.parse(String(result.llmContent));
  }

  // 【補足】各セッションの宛先（to）だけを取り出すヘルパー。
  const addresses = (parsed: { sessions: Array<{ to: string }> }) =>
    parsed.sessions.map((session) => session.to);

  /** A registry holding one running background agent. （実行中のバックグラウンドエージェントを 1 つ持つレジストリ） */
  function registryWithOneAgent() {
    const registry = new BackgroundTaskRegistry();
    registry.register({
      agentId: 'a1',
      description: 'do a thing',
      status: 'running',
      isBackgrounded: true,
      startTime: 1,
      abortController: new AbortController(),
      outputFile: '/tmp/a1.jsonl',
    });
    return registry;
  }

  beforeEach(() => {
    getOwnPeerIdentity.mockReset();
    listMessageablePeers.mockReset();
    getOwnPeerIdentity.mockResolvedValue(SELF);
    listMessageablePeers.mockResolvedValue([]);
  });

  // 【補足】自分が受信箱を持たないなら（返信を受け取れないので）ピア探索自体を行わない。
  it('does not look for peers when this session has no inbox', async () => {
    getOwnPeerIdentity.mockResolvedValue(null);
    const result = await run();
    expect(listMessageablePeers).not.toHaveBeenCalled();
    expect(result.llmContent).toContain(
      'this session publishes no peer inbox address',
    );
    expect(result.llmContent).not.toContain('no peer inbox is bound');
    expect(result.llmContent).toContain(
      'Other Qwen Code sessions cannot be discovered from this session',
    );
    expect(result.llmContent).not.toContain('no other Qwen Code session');
  });

  // 【補足】メッセージングは有効だが他セッションがいない場合の文言を確認する。
  it('says so when messaging is on but no other session is reachable', async () => {
    const result = await run();
    expect(result.llmContent).toContain('no other Qwen Code session');
    expect(result.llmContent).toContain('Named Agent Team teammates');
    // The description promises the session's own name; the empty case
    // must keep that promise too.
    //
    // 日本語
    // ツール説明は「このセッション自身の名前」を伝えると約束しているので、空の場合もその約束を守らなければならない。
    expect(result.llmContent).toContain('This session is named "self-00"');
    expect(result.llmContent).not.toContain(
      'cannot be discovered from this session',
    );
    expect(result.llmContent).not.toContain('publishes no peer inbox address');
    expect(result.llmContent).not.toContain('--safe-mode');
  });

  it('appends the ref when a teammate shadows the bare name', async () => {
    // send_message tries teammates first with a sanitized lookup, so a
    // peer whose name sanitizes to a teammate's is unreachable bare.
    //
    // 日本語
    // send_message はまず正規化（sanitize）した名前でチームメイトを探すので、名前を正規化するとチームメイト名と
    // 一致してしまうピアは、素の名前では届かない。
    // 【補足】そのため 'Docs-CD' には ref を付けて 'Docs-CD [aaa111]' と案内する。
    const parsed = await listPeers(
      [
        peerRow({ sessionId: 's1', name: 'Docs-CD', ref: 'aaa111' }),
        peerRow({ sessionId: 's2', name: 'other-ef', ref: 'bbb222' }),
      ],
      ['docs-cd'],
    );
    expect(addresses(parsed)).toEqual(['Docs-CD [aaa111]', 'other-ef']);
  });

  // 【補足】衝突が無ければ素の名前がそのまま宛先になり、自分の名前（self）も返す。started_at は ISO 8601 文字列に変換される。
  it('lists a peer with a bare name as its address, and names itself', async () => {
    const parsed = await listPeers([peerRow()]);
    expect(parsed).toEqual({
      agents: [],
      self: { name: 'self-00', ref: 'se1f00' },
      sessions: [
        {
          to: 'docs-cd',
          name: 'docs-cd',
          ref: 'abc123',
          cwd: '/w/docs',
          kind: 'tui',
          started_at: new Date(1_700_000_000_000).toISOString(),
        },
      ],
    });
  });

  // 【補足】セッション種別（tui / serve / external など）をそのまま LLM に伝える。
  it("passes each session's kind through to the model", async () => {
    const parsed = await listPeers([
      peerRow({ sessionId: 's1', ref: 'aaa111', kind: 'serve' }),
      peerRow({
        sessionId: 's2',
        ref: 'bbb222',
        cwd: '/w/other',
        kind: 'external',
      }),
    ]);
    expect(parsed.sessions.map((s: { kind: string }) => s.kind)).toEqual([
      'serve',
      'external',
    ]);
  });

  // 【補足】同名のセッションが 2 つあるときだけ、両方に ref を付けて区別する。
  it('appends the ref only when two sessions share a name', async () => {
    const parsed = await listPeers([
      peerRow({ sessionId: 's1', ref: 'aaa111' }),
      peerRow({ sessionId: 's2', ref: 'bbb222', cwd: '/w/other' }),
    ]);
    expect(addresses(parsed)).toEqual(['docs-cd [aaa111]', 'docs-cd [bbb222]']);
  });

  // 【補足】角括弧を含む名前（'notes [draft]'）が正規化でチームメイト名と衝突する場合も ref を付ける。
  it('appends the ref when a bracketed name is shadowed by a teammate', async () => {
    const parsed = await listPeers(
      [peerRow({ sessionId: 's1', name: 'notes [draft]', ref: 'aaa111' })],
      ['notes-draft'],
    );
    expect(parsed.sessions[0].to).toBe('notes [draft] [aaa111]');
  });

  // 【補足】名前そのものが「名前 [ref]」の形を真似ている場合でも、表示される宛先が互いに異なり、
  // それぞれ resolvePeerTarget（宛先文字列→ピアの解決、send_message 側と同じ文法）で正しい 1 件に解決できることを確認する。
  it('keeps printed addresses distinct when a literal name mimics one', async () => {
    const peers = [
      peerRow({ sessionId: 's1', name: 'docs-cd', ref: 'aaa111' }),
      peerRow({
        sessionId: 's2',
        name: 'docs-cd [aaa111]',
        ref: 'bbb222',
        ipcPath: '/tmp/s2.sock',
      }),
    ];
    const printed = addresses(await listPeers(peers, ['docs-cd']));
    expect(new Set(printed).size).toBe(2);
    expect(printed).toEqual(['[aaa111]', 'docs-cd [aaa111] [bbb222]']);
    for (const [index, address] of printed.entries()) {
      expect(resolvePeerTarget(peers, address)).toEqual({
        kind: 'one',
        peer: peers[index],
      });
    }
  });

  // 【補足】チーム有効時は 'leader' やリーダーの agentId（'lead-1'）がチームルーティングに横取りされるので、ref を付ける。
  it('appends the ref for leader handles intercepted by team routing', async () => {
    const parsed = await listPeers(
      [
        peerRow({ sessionId: 's1', name: 'leader', ref: 'aaa111' }),
        peerRow({
          sessionId: 's2',
          name: 'lead-1',
          ref: 'bbb222',
          ipcPath: '/tmp/s2.sock',
        }),
      ],
      ['worker'],
    );
    expect(addresses(parsed)).toEqual(['leader [aaa111]', 'lead-1 [bbb222]']);
  });

  // 【補足】開始時刻が Date で表せる範囲外なら（不正値）、started_at を省略する（例外を出さない）。
  it('omits started_at when the registry timestamp is outside Date range', async () => {
    const parsed = await listPeers([
      peerRow({ sessionId: 's1', startedAt: 9e15 }),
    ]);
    expect(parsed.sessions[0]).not.toHaveProperty('started_at');
  });

  // 【補足】自分自身（同じ sessionId）は一覧から除く。
  it('excludes this session from its own listing', async () => {
    const parsed = await listPeers([
      peerRow({
        sessionId: 'self',
        ref: 'se1f00',
        name: 'self-00',
        ipcPath: '/tmp/self.sock',
      }),
      peerRow({ sessionId: 's2', ref: 'bbb222' }),
    ]);
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.sessions[0].name).toBe('docs-cd');
  });

  it("keeps a session that merely shares this one's inbox", async () => {
    // A multi-session process binds one inbox for all, so a sibling's reply
    // address is this session's own. It is still a different session (own
    // id, work and model); hiding it would leave co-hosted sessions unable
    // to see each other at all.
    //
    // 日本語
    // 複数セッションを抱えるプロセスは全セッションで 1 つの受信箱を共有するので、兄弟セッションの返信先は
    // このセッション自身のものと同じになる。それでも別セッション（固有の ID・作業・モデル）であり、
    // 隠すと同居するセッション同士が互いをまったく見られなくなる。
    const parsed = await listPeers([
      peerRow({
        sessionId: 'sibling',
        ref: 'bbb222',
        name: 'app-11',
        ipcPath: '/tmp/self.sock',
      }),
    ]);
    expect(parsed.sessions).toEqual([
      expect.objectContaining({ name: 'app-11', ref: 'bbb222' }),
    ]);
  });

  it('excludes this session when its record carries a freshly patched id', async () => {
    // A /clear re-id patches this session's record in place; landing between
    // the two reads, the stale id filter misses it. The reply address does
    // not move on a re-id, so the entry is re-read before being advertised.
    //
    // 日本語
    // /clear による ID 振り直し（re-id）は、このセッションの記録をその場で書き換える。2 回の読み取りの間にそれが起きると、
    // 古い ID によるフィルタでは自分を見逃す。返信先アドレスは re-id で変わらないので、公開前にエントリを読み直す。
    // 【補足】mockResolvedValueOnce で 1 回目は旧 ID、2 回目以降は新 ID（'s2'）を返し、この競合状態を再現している。
    getOwnPeerIdentity
      .mockResolvedValueOnce(SELF)
      .mockResolvedValue({ ...SELF, sessionId: 's2' });
    listMessageablePeers.mockResolvedValue([
      peerRow({
        sessionId: 's2',
        ref: 'bbb222',
        name: 'self-00',
        ipcPath: '/tmp/self.sock',
      }),
    ]);
    // No peers left: the roster falls back to the plain-text empty case.
    // ピアが残らない: 一覧はプレーンテキストの空ケースにフォールバックする。
    const result = await run();
    expect(result.llmContent).toContain('no other Qwen Code session');
  });

  it('excludes a differently named twin of this session', async () => {
    // `qwen --resume <id>` from another directory: same session id under
    // a second process. sendToPeer refuses it as self, so advertising it
    // would hand the model a dead address.
    //
    // 日本語
    // 別ディレクトリからの `qwen --resume <id>`: 同じセッション ID が 2 つ目のプロセスで動いている。
    // sendToPeer はそれを自分自身として拒否するので、公開すればモデルに死んだ宛先を渡すことになる。
    const parsed = await listPeers([
      peerRow({
        sessionId: 'self',
        ref: 'se1f00',
        name: 'self-old',
        cwd: '/w/old',
        ipcPath: '/tmp/old.sock',
      }),
      peerRow({ sessionId: 's2', ref: 'bbb222' }),
    ]);
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.sessions[0].name).toBe('docs-cd');
  });

  // 【補足】名前が同じだけで sessionId が異なるピアは別セッションなので残す。
  it("keeps a peer that merely shares this session's name", async () => {
    const parsed = await listPeers([
      peerRow({
        sessionId: 'self',
        ref: 'se1f00',
        name: 'self-00',
        ipcPath: '/tmp/self.sock',
      }),
      peerRow({
        sessionId: 's2',
        ref: 'bbb222',
        name: 'self-00',
        cwd: '/w/twin',
        ipcPath: '/tmp/s2.sock',
      }),
    ]);
    expect(parsed.sessions).toEqual([
      expect.objectContaining({
        name: 'self-00',
        ref: 'bbb222',
        cwd: '/w/twin',
      }),
    ]);
  });

  // 【補足】'*' は送信先の「全員へブロードキャスト」キーワードなので、ピアの宛先として素のまま出してはならない（ref を付ける）。
  it('never advertises the broadcast keyword as a peer address', async () => {
    const parsed = await listPeers([
      peerRow({ sessionId: 's1', name: '*', ref: 'aaa111' }),
    ]);
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.sessions[0].to).not.toBe('*');
    expect(parsed.sessions[0].to).toContain('aaa111');
  });

  // 【補足】'leader' の横取り（ref 付与）はチームが有効なときだけ行う。
  it('intercepts the leader handle only while a team is active', async () => {
    const peers = [peerRow({ sessionId: 's1', name: 'leader', ref: 'aaa111' })];
    const noTeam = await listPeers(peers);
    expect(noTeam.sessions[0].to).toBe('leader');
    const withTeam = await listPeers(peers, ['alice']);
    expect(withTeam.sessions[0].to).toBe('leader [aaa111]');
  });

  it('omits a peer that no address in the grammar can single out', async () => {
    // Same name and the same ref: every candidate is ambiguous for both.
    // 名前も ref も同じ: どの候補も両者にとって曖昧になる。
    // 【補足】一意に指名できない宛先は案内しても届かないので、そのピアは一覧から省く。
    const parsed = await listPeers([
      peerRow({ sessionId: 's1', name: 'docs-cd', ref: 'aaa111' }),
      peerRow({ sessionId: 's2', name: 'docs-cd', ref: 'aaa111', cwd: '/w/2' }),
      peerRow({ sessionId: 's3', name: 'other-ef', ref: 'bbb222' }),
    ]);
    expect(addresses(parsed)).toEqual(['other-ef']);
  });

  // 【補足】UI 表示用の要約行（returnDisplay）にエージェント数とセッション数の両方が数えられる。
  it('counts both kinds in the display line', async () => {
    listMessageablePeers.mockResolvedValue([peerRow()]);
    const result = await run(toolWith(registryWithOneAgent()));
    expect(result.returnDisplay).toBe(
      'Listed 1 background agent and 1 other session.',
    );
  });

  // 【補足】ピアが 0 件なら JSON に sessions キー自体を出さない（self と agents だけ）。
  it('omits the sessions key entirely when there are none', async () => {
    const result = await run(toolWith(registryWithOneAgent()));
    const parsed = JSON.parse(String(result.llmContent));
    expect(parsed.sessions).toBeUndefined();
    expect(parsed.self).toEqual({ name: 'self-00', ref: 'se1f00' });
    expect(parsed.agents).toHaveLength(1);
  });
});
