// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionAgentsApi } from './session-agents-api';

// 【補足】このファイルの役割: ./useAgentChatEntry.ts のテスト。
// useAgentChatEntry はチャット入力欄（ChatEditor）の送信処理を横取りし、本文に `@エージェント名` /
// `@小隊名` が含まれていればデーモンの mention ルート（SessionAgentsApi.mention）へ投稿、
// そうでなければ通常のチャット送信（onSubmit）へ委譲するフック。client/App.tsx から使われる。
// 検証内容:
// 1. メンション文字列の解析（mentionTokens / resolveMentionedAgents / resolveMentionedSquads）。
// 2. 送信ルーティング（メンション投稿 or 通常送信、新規チャットでのセッション作成、別ワークスペース）。
// 3. 記録待ち（deferred）メンションの保留表示、添付拒否・エラー報告・再送時の冪等キー（clientMessageId）。
// 4. 小隊（squad）の @ピッカー表示と投稿。

// 【補足】名簿（エージェント一覧・小隊一覧）を取得する threads-api をモジュールごとモックに差し替える。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、そのファクトリから
// 参照する変数も vi.hoisted() で同じく先に作っておく必要がある（普通の const だと未初期化エラー）。
// 各テストは createThreadsHttpApi.mockReturnValue({ listAgents, listSquads }) で名簿の中身を決める。
const createThreadsHttpApi = vi.hoisted(() => vi.fn());
vi.mock('./threads-api', () => ({ createThreadsHttpApi }));

// 【補足】モック登録後にテスト対象を動的 import（トップレベル await）で読み込む。
// 静的 import でも vi.mock は効くが、こう書くと「モックが先に適用される」順序が読み手に明確になる。
const {
  isPendingMentionRecorded,
  mentionTokens,
  recordedAgentMentionTexts,
  resolveMentionedAgents,
  resolveMentionedSquads,
  SQUAD_PICKER_ICON,
  useAgentChatEntry,
} = await import('./useAgentChatEntry');

// 【補足】React に「テスト環境なので act() で状態更新を包む」ことを知らせるフラグ（無いと act 警告が出る）。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】Probe が描画のたびにフックの最新戻り値（submit / providers / pending / pendingMentions）を保存する。
// mounted は afterEach でアンマウントするために記録しておく React ルート一覧。
let latestEntry: ReturnType<typeof useAgentChatEntry>;
const mounted: Array<{
  root: ReturnType<typeof createRoot>;
  node: HTMLElement;
}> = [];

// 【補足】名簿に載るエージェント 1 件を作るヘルパー（既定は有効・未引退・待機中）。
// `as never` は「どんな型にも代入できる」型にして、テストで不要なフィールドの型エラーを避けるための手抜きキャスト。
const agent = (name: string, over: Record<string, unknown> = {}) =>
  ({
    id: `id-${name}`,
    name,
    enabled: true,
    retiredAt: null,
    status: 'idle',
    ...over,
  }) as never;

// 【補足】偽の SessionAgentsApi（セッション内エージェント操作の HTTP クライアント）。
// mention は既定で「記録 r1 を即時作成、起動した実行なし」に成功する。戻り値型の `&` は交差型（intersection）で、
// mention を vi.fn 型として扱えるようにし、テスト内で mockResolvedValue などを呼べるようにしている。
function sessionApi(): SessionAgentsApi & {
  mention: ReturnType<typeof vi.fn>;
} {
  return {
    listRuns: vi.fn(),
    mention: vi.fn().mockResolvedValue({ recordId: 'r1', runs: [] }),
    cancelRun: vi.fn(),
    retryRun: vi.fn(),
    stopAll: vi.fn(),
    respondToPermission: vi.fn(),
    subscribe: vi.fn(() => () => {}),
  };
}

// 【補足】useAgentChatEntry を呼ぶだけの検査用コンポーネント（何も描画しない）。
// cwd は '/repo'、翻訳関数 t はキーをそのまま返す恒等関数にしてあるので、エラーメッセージは
// 'collab.mention.noAttachments' のような i18n キーのまま検証できる。
function Probe({
  enabled = true,
  onSubmit,
  onError,
  ensureSession,
  api,
  sessionApiFor,
  sessionId,
  recordedMentionTexts,
}: {
  enabled?: boolean;
  onSubmit: (...args: unknown[]) => boolean | void;
  onError: (message: string) => void;
  ensureSession: () => Promise<
    { sessionId: string; workspaceCwd?: string } | string | undefined
  >;
  api?: SessionAgentsApi;
  sessionApiFor?: (workspaceCwd: string) => SessionAgentsApi;
  sessionId?: string;
  recordedMentionTexts?: readonly string[];
}) {
  latestEntry = useAgentChatEntry({
    enabled,
    cwd: '/repo',
    baseUrl: 'http://daemon',
    sessionApi: api,
    sessionApiFor,
    ensureSession,
    onSubmit: onSubmit as never,
    onError,
    sessionId,
    recordedMentionTexts,
    t: ((key: string) => key) as never,
  });
  return null;
}

// 【補足】Probe をマウントし、props を差し替えて再描画する関数（rerender）を返す。
function mount(props: Parameters<typeof Probe>[0]) {
  const node = document.createElement('div');
  const root = createRoot(node);
  mounted.push({ root, node });
  act(() => root.render(<Probe {...props} />));
  return (next: Parameters<typeof Probe>[0]) =>
    act(() => root.render(<Probe {...next} />));
}

// 【補足】マイクロタスク（解決済み Promise の then）を 5 段分消化させるヘルパー。
// submit() 内部の非同期処理（名簿取得 → ensureSession → mention 投稿 → 状態更新）は複数の await を
// 連ねるため、1 回の Promise.resolve() では終わらない。act で包んで React の状態更新も反映させる。
async function settle() {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
}

// 【補足】各テスト後に全ルートをアンマウントし、threads-api モックの設定・呼び出し履歴を消す（テスト間の干渉防止）。
afterEach(() => {
  for (const { root, node } of mounted) {
    act(() => root.unmount());
    node.remove();
  }
  mounted.length = 0;
  createThreadsHttpApi.mockReset();
});

// 【補足】メンション文字列の解析（純粋関数）のテスト。
describe('mention parsing', () => {
  // 【補足】mentionTokens がコア側（packages/core）の @メンション規則と同じに動くことを確認する。
  // - `请@迁移助手`: @ の直前が漢字（英数字ではない）なので有効 → '迁移助手'。
  // - `a@b.dev`: @ の直前が英数字なのでメールアドレスとみなし除外。
  // - `@Lead/x`: 直後にパス（/）が続くのでファイル参照とみなし除外。
  // - `@Rev`: 小文字化されて 'rev'。
  it('follows core: no word character before @, no path after', () => {
    expect(
      mentionTokens('请@迁移助手 看一下, mail a@b.dev, @Lead/x, @Rev'),
    ).toEqual(['迁移助手', 'rev']);
  });

  // 【補足】resolveMentionedAgents の検証:
  // - `@maría` は 'mar' で始まるが、直後がラテン文字（í）なので 'mar' への誤マッチにはならない。
  // - `@迁移助手看一下` のように名前の後に空白なしで本文が続く中国語でも、最長の名前で解決できる。
  // - 無効化（enabled:false）されたエージェント 'paused' は解決しない。
  // - 同じ 'alice' を 2 回書いても結果は 1 件（重複排除）。
  it('resolves the longest name a token starts with, and skips paused agents', () => {
    const agents = [
      agent('mar'),
      agent('迁移助手'),
      agent('alice'),
      agent('paused', { enabled: false }),
    ];
    expect(
      resolveMentionedAgents(
        mentionTokens('@maría @迁移助手看一下 @alice @paused @alice'),
        agents,
      ).map((entry) => (entry as { name: string }).name),
    ).toEqual(['迁移助手', 'alice']);
  });
});

// 【補足】協調機能が無効（enabled:false）のときは何もしない: @ピッカー候補は空、名簿も取得せず、
// @ を含む文でも通常の onSubmit にそのまま渡し、その戻り値（true）を返す。
it('is inert and delegates ordinary chat when collaboration is disabled', () => {
  const onSubmit = vi.fn(() => true);
  mount({
    enabled: false,
    onSubmit,
    onError: vi.fn(),
    ensureSession: vi.fn(),
    api: sessionApi(),
  });

  expect(latestEntry.providers).toEqual([]);
  expect(latestEntry.pending).toBe(false);
  expect(latestEntry.submit('@alice keep this as ordinary chat')).toBe(true);
  expect(createThreadsHttpApi).not.toHaveBeenCalled();
  expect(onSubmit).toHaveBeenCalledWith(
    '@alice keep this as ordinary chat',
    undefined,
    undefined,
    undefined,
    undefined,
  );
});

// 【補足】名簿にある reviewer へのメンションの正常系:
// 1. submit は同期的に false を返す（入力欄はまだクリアしない。成功時に commit で確定する設計）。
// 2. ensureSession でセッションを確保し、mention('session-1', { text, clientMessageId }) を投稿。
//    clientMessageId はデーモンが受け付ける形式（英数字と _.:- の 1〜128 文字）であること。
// 3. 成功後に commit が 1 回呼ばれ、通常の onSubmit（メインモデルへの送信）は呼ばれない
//    （「no local echo」= 送信文をローカルで仮表示しない）。エラーも無く pending は解除される。
it('posts a resolvable @-mention to the current session, with no thread and no local echo', async () => {
  createThreadsHttpApi.mockReturnValue({
    listAgents: vi.fn().mockResolvedValue({ agents: [agent('reviewer')] }),
  });
  const api = sessionApi();
  const onSubmit = vi.fn();
  const onError = vi.fn();
  const ensureSession = vi.fn().mockResolvedValue('session-1');
  const commit = vi.fn();
  mount({ onSubmit, onError, ensureSession, api });
  await settle();

  act(() => {
    expect(
      latestEntry.submit('@reviewer check this', [], [], commit, undefined),
    ).toBe(false);
  });
  await settle();

  expect(ensureSession).toHaveBeenCalledTimes(1);
  expect(api.mention).toHaveBeenCalledWith('session-1', {
    text: '@reviewer check this',
    clientMessageId: expect.stringMatching(/^[A-Za-z0-9_.:-]{1,128}$/),
  });
  expect(commit).toHaveBeenCalledTimes(1);
  expect(onSubmit).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
  expect(latestEntry.pending).toBe(false);
});

// 【補足】記録が後回し（deferred）になったメンションのテスト群。メインモデルの応答中などはデーモンが
// メンションの記録をすぐ書かず deferred:true を返すので、その間は入力欄側で「送信待ち」として表示し、
// トランスクリプトに記録が現れたら消す必要がある。
describe('a deferred @-mention', () => {
  // 【補足】トランスクリプトの user ブロックで、meta に agent_mention の印が付いたもの（＝記録済みメンション）を作る。
  const mentionBlock = (text: string, kind = 'agent_mention') =>
    ({
      kind: 'user',
      id: `block-${text}`,
      text,
      meta: { qwenAgentMessage: { kind, mentionedAgentIds: [] } },
    }) as never;

  // 【補足】recordedAgentMentionTexts は meta 付きブロックのテキストだけを集め、同文の重複も数に残す。
  // isPendingMentionRecorded は「送信前に同じ文が recordedBefore 件あった → 今それより多ければ記録済み」と判定する。
  // 記録には clientMessageId が無いので、テキスト（前後空白は無視）の件数で照合するしかないため。
  it('reads recorded mentions from the transcript, and counts repeats', () => {
    const texts = recordedAgentMentionTexts([
      mentionBlock('@reviewer hi'),
      { kind: 'user', id: 'plain', text: '@reviewer hi' } as never,
      mentionBlock('@reviewer hi'),
    ]);
    expect(texts).toEqual(['@reviewer hi', '@reviewer hi']);
    const pending = {
      id: 'm1',
      sessionId: 's1',
      text: '@reviewer hi',
      recordedBefore: 2,
    };
    expect(isPendingMentionRecorded(pending, texts)).toBe(false);
    expect(isPendingMentionRecorded(pending, [...texts, '@reviewer hi '])).toBe(
      true,
    );
  });

  // 【補足】deferred 応答の後の保留表示の流れ:
  // 1. 送信前は pendingMentions が空。送信して deferred が返ると、session-1 の保留として 1 件載る
  //    （id は投稿に使った clientMessageId）。
  // 2. 別セッション（session-2）を表示中は見えない。
  // 3. 以前からあった同文の記録 1 件だけでは確定しない。同文の記録が 2 件（＝新たに 1 件増えた）になると消える。
  it('is shown as pending until its record lands', async () => {
    createThreadsHttpApi.mockReturnValue({
      listAgents: vi.fn().mockResolvedValue({ agents: [agent('reviewer')] }),
    });
    const api = sessionApi();
    api.mention.mockResolvedValue({ recordId: '', deferred: true, runs: [] });
    const props = {
      onSubmit: vi.fn(),
      onError: vi.fn(),
      ensureSession: vi.fn().mockResolvedValue('session-1'),
      api,
      sessionId: 'session-1',
      // The same text was mentioned before: that record must not settle it.
      // 同じ文面が以前にもメンションされている: その記録でこのメッセージを確定させてはならない。
      recordedMentionTexts: ['@reviewer hi'],
    };
    const rerender = mount(props);
    await settle();
    expect(latestEntry.pendingMentions).toEqual([]);

    act(() => {
      latestEntry.submit('@reviewer hi');
    });
    await settle();
    expect(latestEntry.pendingMentions).toEqual([
      expect.objectContaining({
        sessionId: 'session-1',
        text: '@reviewer hi',
        id: api.mention.mock.calls[0][1].clientMessageId,
      }),
    ]);

    // Another session shows none of it.
    // 別のセッションでは何も表示しない。
    rerender({ ...props, sessionId: 'session-2', recordedMentionTexts: [] });
    expect(latestEntry.pendingMentions).toEqual([]);

    rerender({ ...props, recordedMentionTexts: ['@reviewer hi'] });
    expect(latestEntry.pendingMentions).toHaveLength(1);
    rerender({
      ...props,
      recordedMentionTexts: ['@reviewer hi', '@reviewer hi'],
    });
    expect(latestEntry.pendingMentions).toEqual([]);
  });

  // 【補足】デーモンが記録を即時に書いた（deferred でない）場合は、保留表示を出さない（二重表示を防ぐ）。
  it('is not echoed when the record was written at once', async () => {
    createThreadsHttpApi.mockReturnValue({
      listAgents: vi.fn().mockResolvedValue({ agents: [agent('reviewer')] }),
    });
    mount({
      onSubmit: vi.fn(),
      onError: vi.fn(),
      ensureSession: vi.fn().mockResolvedValue('session-1'),
      api: sessionApi(),
      sessionId: 'session-1',
    });
    await settle();
    act(() => {
      latestEntry.submit('@reviewer hi');
    });
    await settle();
    expect(latestEntry.pendingMentions).toEqual([]);
  });
});

// 【補足】新規チャット（まだセッションが無い）でメンションした場合、まず ensureSession でセッションを作り、
// 作られたセッション ID 宛てに投稿することを確認する（エージェントはそのセッション内で返信するため）。
it('creates the session first in a new chat', async () => {
  createThreadsHttpApi.mockReturnValue({
    listAgents: vi.fn().mockResolvedValue({ agents: [agent('reviewer')] }),
  });
  const api = sessionApi();
  let created: string | undefined;
  const ensureSession = vi.fn(async () => {
    created = 'new-session';
    return created;
  });
  mount({ onSubmit: vi.fn(), onError: vi.fn(), ensureSession, api });
  await settle();

  act(() => {
    latestEntry.submit('@reviewer hi');
  });
  await settle();

  expect(created).toBe('new-session');
  expect(api.mention).toHaveBeenCalledWith(
    'new-session',
    expect.objectContaining({ text: '@reviewer hi' }),
  );
});

// 【補足】ワークスペース選択で別の場所（/other）が選ばれていた新規チャットでは、セッションはそのワークスペースに
// 作られる。その場合はフック既定のルート（api、/repo 用）ではなく sessionApiFor('/other') が返す
// ルートで投稿しなければ、デーモンがセッションを見つけられない。それを検証する。
it("posts to the new session's own workspace when the picker chose another one", async () => {
  createThreadsHttpApi.mockReturnValue({
    listAgents: vi.fn().mockResolvedValue({ agents: [agent('reviewer')] }),
  });
  const api = sessionApi();
  const other = sessionApi();
  const sessionApiFor = vi.fn(() => other);
  const commit = vi.fn();
  mount({
    onSubmit: vi.fn(),
    onError: vi.fn(),
    ensureSession: vi
      .fn()
      .mockResolvedValue({ sessionId: 'new-session', workspaceCwd: '/other' }),
    api,
    sessionApiFor,
  });
  await settle();

  act(() => {
    latestEntry.submit('@reviewer hi', undefined, undefined, commit);
  });
  await settle();

  expect(sessionApiFor).toHaveBeenCalledWith('/other');
  expect(other.mention).toHaveBeenCalledWith(
    'new-session',
    expect.objectContaining({ text: '@reviewer hi' }),
  );
  expect(api.mention).not.toHaveBeenCalled();
  expect(commit).toHaveBeenCalledTimes(1);
});

// 【補足】上の対になるケース: セッションのワークスペースがフックの cwd（/repo）と同じなら
// sessionApiFor は呼ばず、既定の api をそのまま使う。
it("keeps the hook's routes when the session lives in the same workspace", async () => {
  createThreadsHttpApi.mockReturnValue({
    listAgents: vi.fn().mockResolvedValue({ agents: [agent('reviewer')] }),
  });
  const api = sessionApi();
  const sessionApiFor = vi.fn(() => sessionApi());
  mount({
    onSubmit: vi.fn(),
    onError: vi.fn(),
    ensureSession: vi
      .fn()
      .mockResolvedValue({ sessionId: 'session-1', workspaceCwd: '/repo' }),
    api,
    sessionApiFor,
  });
  await settle();

  act(() => {
    latestEntry.submit('@reviewer hi');
  });
  await settle();

  expect(sessionApiFor).not.toHaveBeenCalled();
  expect(api.mention).toHaveBeenCalledWith(
    'session-1',
    expect.objectContaining({ text: '@reviewer hi' }),
  );
});

// 【補足】@ はあるが名簿のどのエージェントにも一致しない（@someone）場合は通常のプロンプトとして onSubmit に渡す。
// このとき onSubmit には元の commit ではなくラップした関数（expect.any(Function)）が渡され、
// onSubmit が受理（true）したのに commit を呼ばなかった場合でも、フック側で commit を 1 回呼んで下書きを確定する。
// セッション作成やメンション投稿は行わない。
it('sends a message whose @ names no agent as an ordinary prompt', async () => {
  createThreadsHttpApi.mockReturnValue({
    listAgents: vi.fn().mockResolvedValue({ agents: [agent('reviewer')] }),
  });
  const api = sessionApi();
  const onSubmit = vi.fn(() => true);
  const commit = vi.fn();
  const ensureSession = vi.fn();
  mount({ onSubmit, onError: vi.fn(), ensureSession, api });
  await settle();

  act(() => {
    latestEntry.submit('@someone else', undefined, undefined, commit);
  });
  await settle();

  expect(onSubmit).toHaveBeenCalledWith(
    '@someone else',
    undefined,
    undefined,
    expect.any(Function),
    undefined,
  );
  expect(commit).toHaveBeenCalledTimes(1);
  expect(api.mention).not.toHaveBeenCalled();
  expect(ensureSession).not.toHaveBeenCalled();
});

// 【補足】メンションのルートはテキストしか運べないため、画像などの添付付きメンションはエラー
// （'collab.mention.noAttachments'）にし、投稿せず、commit も呼ばずに入力欄の下書きを残す。
it('refuses attachments on an @-mention and keeps the draft', async () => {
  createThreadsHttpApi.mockReturnValue({
    listAgents: vi.fn().mockResolvedValue({ agents: [agent('reviewer')] }),
  });
  const api = sessionApi();
  const onError = vi.fn();
  const commit = vi.fn();
  mount({ onSubmit: vi.fn(), onError, ensureSession: vi.fn(), api });
  await settle();

  act(() => {
    latestEntry.submit(
      '@reviewer look at this',
      [{ data: 'x', mimeType: 'image/png' }] as never,
      undefined,
      commit,
    );
  });
  await settle();

  expect(onError).toHaveBeenCalledWith('collab.mention.noAttachments');
  expect(api.mention).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
});

// 【補足】デーモンがメンションを拒否（mention が reject）した場合、そのメッセージを onError で表示し、
// 下書きは残し（commit しない）、pending を解除してユーザーが修正・再送できる状態に戻す。
it('reports a rejected mention through onError and keeps the draft', async () => {
  createThreadsHttpApi.mockReturnValue({
    listAgents: vi.fn().mockResolvedValue({ agents: [agent('reviewer')] }),
  });
  const api = sessionApi();
  api.mention.mockRejectedValue(
    new Error('The message does not @-mention any available agent.'),
  );
  const onError = vi.fn();
  const commit = vi.fn();
  mount({
    onSubmit: vi.fn(),
    onError,
    ensureSession: vi.fn().mockResolvedValue('session-1'),
    api,
  });
  await settle();

  act(() => {
    latestEntry.submit('@reviewer go', undefined, undefined, commit);
  });
  await settle();

  expect(onError).toHaveBeenCalledWith(
    'The message does not @-mention any available agent.',
  );
  expect(commit).not.toHaveBeenCalled();
  expect(latestEntry.pending).toBe(false);
});

// 【補足】冪等キー（clientMessageId）の再利用を検証する:
// 1 回目は 502 で失敗（サーバーに届いたかどうか不明）→ 同じ文の再送は同じ ID を使う
// （デーモン側で重複実行せず既存の記録を返せるように）→ 成功後の別メッセージは新しい ID になる。
it('retries a failed mention with the same clientMessageId', async () => {
  createThreadsHttpApi.mockReturnValue({
    listAgents: vi.fn().mockResolvedValue({ agents: [agent('reviewer')] }),
  });
  const api = sessionApi();
  api.mention.mockRejectedValueOnce(new Error('502 Bad Gateway'));
  mount({
    onSubmit: vi.fn(),
    onError: vi.fn(),
    ensureSession: vi.fn().mockResolvedValue('session-1'),
    api,
  });
  await settle();

  act(() => {
    latestEntry.submit('@reviewer go', undefined, undefined, vi.fn());
  });
  await settle();
  act(() => {
    latestEntry.submit('@reviewer go', undefined, undefined, vi.fn());
  });
  await settle();
  act(() => {
    latestEntry.submit('@reviewer next', undefined, undefined, vi.fn());
  });
  await settle();

  const ids = api.mention.mock.calls.map(
    (call: unknown[]) =>
      (call[1] as { clientMessageId: string }).clientMessageId,
  );
  expect(ids).toHaveLength(3);
  // The retry replays the post whose outcome was unknown...
  // 再送は、結果が不明だった投稿をそのまま再生する……
  expect(ids[1]).toBe(ids[0]);
  // ...and a different message after a success gets its own id.
  // ……そして成功後の別メッセージには独自の ID が付く。
  expect(ids[2]).not.toBe(ids[1]);
});

// 【補足】小隊（squad: リーダー 1 人＋メンバーから成るエージェントのグループ）へのメンションのテスト群。
describe('squads', () => {
  // 【補足】小隊 1 件を作るヘルパー。既定はリーダー lead、メンバー alice/bob の稼働可能な小隊。
  const squad = (name: string, over: Record<string, unknown> = {}) =>
    ({
      id: `sq-${name}`,
      name,
      leaderAgentId: 'id-lead',
      leaderName: 'lead',
      members: [
        { agentId: 'id-a', name: 'alice' },
        { agentId: 'id-b', name: 'bob' },
      ],
      createdAt: 1,
      updatedAt: 1,
      ...over,
    }) as never;

  // 【補足】仕事を受けられる小隊だけが解決されることを確認する。引退済み（retiredAt あり）や
  // リーダーに問題がある（leaderIssue）小隊は除外し、`@crewmate` は 'crew' の接頭辞一致として誤解決しない。
  it('resolves only squads that can take work', () => {
    const squads = [
      squad('crew'),
      squad('old', { retiredAt: 2 }),
      squad('headless', { leaderIssue: 'retired' }),
    ];
    expect(
      resolveMentionedSquads(
        mentionTokens('@crew @old @headless @crewmate'),
        squads,
      ).map((entry) => (entry as { name: string }).name),
    ).toEqual(['crew']);
  });

  // 【補足】入力欄の @ピッカー（候補一覧）に小隊が出ることを確認する。
  // - claimsTypedQuery('cr'): 入力中の文字が既知の小隊名の接頭辞なら、検索前にこのプロバイダーが候補を担当すると宣言する。
  // - search() の結果で、エージェント alice はアイコン無し、小隊 crew は専用アイコン（data URI の PNG を
  //   mask モードでテーマ色に塗る）・概要・説明・挿入テキスト '@crew ' を持つ。
  // - 引退済みの小隊 old は候補に出ない。
  it('lists squads in the picker with their own icon, leader and member count', async () => {
    createThreadsHttpApi.mockReturnValue({
      listAgents: vi.fn().mockResolvedValue({ agents: [agent('alice')] }),
      listSquads: vi.fn().mockResolvedValue({
        squads: [squad('crew'), squad('old', { retiredAt: 2 })],
      }),
    });
    mount({
      onSubmit: vi.fn(),
      onError: vi.fn(),
      ensureSession: vi.fn(),
      api: sessionApi(),
    });
    await settle();

    const provider = latestEntry.providers[0]!;
    // The typed query claims a squad name before any search.
    // 入力中のクエリは、検索を始める前から小隊名として確保される。
    expect(provider.claimsTypedQuery?.('cr')).toBe(true);
    const items = await provider.search({
      query: '',
      signal: new AbortController().signal,
    });
    const alice = items.find((item) => item.label === 'alice')!;
    const crew = items.find((item) => item.label === 'crew')!;
    expect(alice.icon).toBeUndefined();
    expect(crew).toMatchObject({
      id: 'squad:sq-crew',
      icon: SQUAD_PICKER_ICON,
      iconMode: 'mask',
      subtitle: 'collab.squad.summary',
      description: 'collab.mention.squad',
      insertText: '@crew ',
    });
    expect(SQUAD_PICKER_ICON).toMatch(/^data:image\/png;base64,/);
    expect(items.some((item) => item.label === 'old')).toBe(false);
  });

  // 【補足】エージェント名を含まず小隊だけを宛先にしたメッセージも、通常送信ではなくメンションのルートへ投稿される。
  it('posts a message that addresses only a squad to the agents route', async () => {
    createThreadsHttpApi.mockReturnValue({
      listAgents: vi.fn().mockResolvedValue({ agents: [agent('alice')] }),
      listSquads: vi.fn().mockResolvedValue({ squads: [squad('crew')] }),
    });
    const api = sessionApi();
    const onSubmit = vi.fn();
    mount({
      onSubmit,
      onError: vi.fn(),
      ensureSession: vi.fn().mockResolvedValue('session-1'),
      api,
    });
    await settle();

    act(() => {
      latestEntry.submit('@crew fix the build');
    });
    await settle();

    expect(api.mention).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ text: '@crew fix the build' }),
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // 【補足】小隊とエージェントを同時に宛先にし、デーモンがエージェントは起動したが小隊は起動できなかった
  // （応答に squadError あり）場合: 投稿自体は成功なので commit で下書きを確定しつつ、squadError は onError で表示する。
  it('reports a squad the daemon could not start beside agents it did', async () => {
    createThreadsHttpApi.mockReturnValue({
      listAgents: vi.fn().mockResolvedValue({ agents: [agent('alice')] }),
      listSquads: vi.fn().mockResolvedValue({ squads: [squad('crew')] }),
    });
    const api = sessionApi();
    api.mention.mockResolvedValue({
      recordId: 'r1',
      runs: [],
      squadError: 'Squad @crew was not started: its leader is paused.',
    });
    const onError = vi.fn();
    const commit = vi.fn();
    mount({
      onSubmit: vi.fn(),
      onError,
      ensureSession: vi.fn().mockResolvedValue('session-1'),
      api,
    });
    await settle();

    act(() => {
      latestEntry.submit('@crew and @alice go', [], [], commit);
    });
    await settle();

    expect(commit).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      'Squad @crew was not started: its leader is paused.',
    );
  });
});
