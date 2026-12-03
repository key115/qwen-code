/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prCommand } from './pr-command.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

// 【補足】このファイルの役割: `/pr` スラッシュコマンド（pr-command.ts）の単体テスト。
// `/pr` は現在のセッションに GitHub の PR を手動で紐付ける（bind）コマンドで、
//   - 引数なし: 紐付け済み PR の一覧表示
//   - 番号 / `#番号` / URL: gh CLI で PR を解決し、サイドカー（sidecar: セッション本体の
//     隣に置く `<sessionId>.<active|archived>.pr.json` という付属ファイル）に記録
// を行う。主な検証観点:
//   1. 入力の正規化と安全性（/files 付き URL の正規化、URL 内の認証情報の除去、不正形式の拒否）
//   2. gh 失敗時の振る舞い（URL なら状態なしで縮退して記録、番号だけならエラー）
//   3. セッションがアクティブかアーカイブ済みかで書き込み先サイドカーを切り替えること
//   4. 読み込み失敗・破損・場所不明を「紐付けなし」と誤報告しないこと
//   5. カタログ通知（emitSessionPrBound: 接続中の UI に PR バッジ更新を知らせる）の有無

// 【補足】永続化サービス（session-pr-service）と gh 呼び出しをスパイにする。
// vi.mock のファクトリから参照するため vi.hoisted() で先に作っておく。
const mocks = vi.hoisted(() => ({
  readSessionPrsDetailed: vi.fn(),
  upsertSessionPrs: vi.fn(),
  isValidSessionPrUrl: vi.fn(),
  fetchPullRequestByReference: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core/services/session-pr-service.js', () => ({
  readSessionPrsDetailed: mocks.readSessionPrsDetailed,
  upsertSessionPrs: mocks.upsertSessionPrs,
  isValidSessionPrUrl: mocks.isValidSessionPrUrl,
}));

// Keep the producer's own pullRequestViewUrl rather than a hand-copy that
// could drift from it; only the gh round trip is mocked.
// 本物の pullRequestViewUrl（PR の正規 URL を作る関数）はそのまま使い、手書きの複製は作らない
// （複製だと本物と食い違っていく恐れがあるため）。モックにするのは gh とのやり取りだけ。
// 【補足】importOriginal() で本物のモジュールを読み込み、スプレッド構文 `...actual` で全エクスポートを
// コピーしたうえで fetchPullRequestByReference だけを差し替える「部分モック」の定番パターン。
vi.mock(
  '@qwen-code/qwen-code-core/utils/github-prs.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
      >();
    return {
      ...actual,
      fetchPullRequestByReference: mocks.fetchPullRequestByReference,
    };
  },
);

const SESSION_ID = 'sess-pr-1';
const PR_PATH = `/tmp/chats/${SESSION_ID}.active.pr.json`;
const ARCHIVED_PR_PATH = `/tmp/chats/${SESSION_ID}.archived.pr.json`;

// 【補足】`/pr` 用の CommandContext と、検証に使う sessionService モックを返すヘルパー。
// 既定ではセッションは「アクティブ」（getSessionLocation → 'active'）、作業ディレクトリは '/repo'。
// 個々のテストで sessionService の戻り値を差し替えてアーカイブ状態などを再現する。
function createContext() {
  const sessionService = {
    // Echo the id so a regression deriving the path from another session
    // is visible to the toHaveBeenCalledWith assertions.
    // 渡された ID をそのままパスに埋め込んで返す。別セッションの ID からパスを作ってしまう
    // 退行（regression）があれば、toHaveBeenCalledWith の検証で検出できるようにするため。
    getPrSessionPathForArchiveState: vi
      .fn()
      .mockImplementation(
        (id: string, state: string) => `/tmp/chats/${id}.${state}.pr.json`,
      ),
    getSessionLocation: vi.fn().mockResolvedValue('active'),
    emitSessionPrBound: vi.fn(),
  };
  const context = createMockCommandContext({
    services: {
      config: {
        getSessionService: vi.fn().mockReturnValue(sessionService),
        getSessionId: vi.fn().mockReturnValue(SESSION_ID),
        getTargetDir: vi.fn().mockReturnValue('/repo'),
      },
    },
  });
  return { context, sessionService };
}

// 【補足】gh で解決できた PR の情報（番号・正規 URL・状態）。`as const` で 'open' を
// 単なる string ではなくリテラル型 'open' として扱い、状態のユニオン型に代入できるようにしている。
const RESOLVED = {
  number: 16865,
  url: 'https://github.com/QwenLM/qwen-code/pull/16865',
  state: 'open' as const,
};

// 【補足】各テストの既定状態:
//   - サイドカーはまだ無い（status: 'absent'）
//   - upsertSessionPrs は渡された候補をすべて「新規追加（added）」として返す
//   - URL 形式チェックは http(s):// で始まれば OK
//   - gh は常に RESOLVED の PR を返す
beforeEach(() => {
  vi.clearAllMocks();
  mocks.readSessionPrsDetailed.mockResolvedValue({ status: 'absent' });
  mocks.upsertSessionPrs.mockImplementation(
    async (
      _path: string,
      candidates: Array<{ number: number; url: string }>,
    ) => ({
      prs: candidates.map((candidate) => ({
        ...candidate,
        createdAt: '2026-11-11T00:00:00.000Z',
      })),
      added: candidates.map((candidate) => candidate.number),
      alreadyBound: [],
      unresolved: [],
    }),
  );
  mocks.isValidSessionPrUrl.mockImplementation((url: string) =>
    /^https?:\/\//i.test(url),
  );
  mocks.fetchPullRequestByReference.mockResolvedValue({
    status: 'pr',
    ...RESOLVED,
  });
});

describe('prCommand', () => {
  it('declares all execution modes', () => {
    expect(prCommand.supportedModes).toEqual([
      'interactive',
      'non_interactive',
      'acp',
    ]);
  });

  it('advertises an optional argument since bare /pr lists bindings', () => {
    // The hint feeds ACP available_commands, the OpenTUI suggestion line and
    // terminal command metadata; square brackets mark the argument optional
    // (bare /pr lists). Reverting to the required <number | url> reds this.
    // この引数ヒントは ACP の available_commands、OpenTUI の候補表示行、ターミナルのコマンド
    // メタデータに使われる。角括弧は引数が省略可能であることを示す（引数なしの /pr は一覧表示）。
    // 必須を意味する <number | url> に戻すとこのテストが失敗（red）する。
    expect(prCommand.argumentHint).toBe('[number | url]');
  });

  it('returns error when config is not loaded', async () => {
    const context = createMockCommandContext({ services: { config: null } });
    const result = await prCommand.action?.(context, '16865');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Config'),
    });
  });

  it('lists nothing and shows usage when no argument and no bindings', async () => {
    const { context } = createContext();
    const result = await prCommand.action?.(context, '');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('No PRs bound to this session.'),
    });
    expect((result as { content: string }).content).toContain('/pr');
    expect(mocks.upsertSessionPrs).not.toHaveBeenCalled();
    // Pin the read path: an active session must read the active sidecar, not
    // the archived one (the mock otherwise answers any path identically).
    // 読み込み先パスを固定して検証する: アクティブなセッションはアーカイブ側ではなく
    // アクティブ側のサイドカーを読まなければならない（モックはどのパスにも同じ答えを返すので、
    // ここで確認しないと取り違えに気付けない）。
    expect(mocks.readSessionPrsDetailed).toHaveBeenCalledWith(PR_PATH);
  });

  it('lists bound PRs when no argument', async () => {
    mocks.readSessionPrsDetailed.mockResolvedValue({
      status: 'ok',
      prs: [
        { ...RESOLVED, createdAt: 'x' },
        {
          number: 42,
          url: 'https://github.com/o/r/pull/42',
          state: 'merged',
          createdAt: 'y',
        },
      ],
    });
    const { context } = createContext();
    const result = await prCommand.action?.(context, '  ');
    const content = (result as { content: string }).content;
    expect(content).toContain('#16865 (open)');
    expect(content).toContain('#42 (merged)');
    expect(mocks.readSessionPrsDetailed).toHaveBeenCalledWith(PR_PATH);
  });

  it('rejects an invalid reference', async () => {
    const { context } = createContext();
    const result = await prCommand.action?.(context, 'not-a-pr');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Invalid PR reference'),
    });
    expect(mocks.fetchPullRequestByReference).not.toHaveBeenCalled();
    expect(mocks.upsertSessionPrs).not.toHaveBeenCalled();
  });

  // 【補足】PR #0 は存在せず、先頭ゼロ（0123）を許すと番号⇔URL の対応が曖昧になるため拒否する。
  it('rejects PR 0 and leading zeros', async () => {
    const { context } = createContext();
    for (const input of ['0', '0123']) {
      const result = await prCommand.action?.(context, input);
      expect(result?.type).toBe('message');
      expect((result as { messageType: string }).messageType).toBe('error');
    }
  });

  // 【補足】番号だけの紐付けの正常系。次の流れを順に検証する:
  //   1. gh で作業ディレクトリ（/repo）のリポジトリから PR #16865 を解決
  //   2. セッション ID とアーカイブ状態 'active' からサイドカーのパスを得る
  //   3. 解決した URL・状態を source: 'create' 付きで upsert（なければ追加、あれば更新）
  //   4. カタログへ紐付けを通知し、結果メッセージに番号と URL を表示
  it('binds a bare number with gh-resolved url and state', async () => {
    const { context, sessionService } = createContext();
    const result = await prCommand.action?.(context, '16865');
    expect(mocks.fetchPullRequestByReference).toHaveBeenCalledWith(
      '/repo',
      '16865',
    );
    expect(sessionService.getPrSessionPathForArchiveState).toHaveBeenCalledWith(
      SESSION_ID,
      'active',
    );
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { ...RESOLVED, source: 'create' },
    ]);
    expect(sessionService.emitSessionPrBound).toHaveBeenCalledWith(SESSION_ID, {
      number: RESOLVED.number,
      url: RESOLVED.url,
    });
    expect(result?.type).toBe('message');
    expect((result as { messageType: string }).messageType).toBe('info');
    // The resolved URL must be visible: a bare number resolves in the
    // target-directory repository, and a wrong-repo bind has no unbind path.
    // 解決後の URL を必ず表示すること: 番号だけの指定は作業ディレクトリのリポジトリで解決されるため、
    // 意図と別のリポジトリの PR に紐付いても、紐付けを解除する手段が無い（だから気付けるようにする）。
    const content = (result as { content: string }).content;
    expect(content).toContain('#16865');
    expect(content).toContain(RESOLVED.url);
  });

  it('binds the #N shorthand', async () => {
    const { context } = createContext();
    await prCommand.action?.(context, '#16865');
    expect(mocks.fetchPullRequestByReference).toHaveBeenCalledWith(
      '/repo',
      '16865',
    );
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { ...RESOLVED, source: 'create' },
    ]);
  });

  // 【補足】PR ページのタブ（/files 等）付きの URL は、gh に渡す前に正規の PR URL に直す。
  it('hands gh the canonical URL, not the raw /files spelling', async () => {
    const { context } = createContext();
    const input = 'https://github.com/QwenLM/qwen-code/pull/16865/files';
    await prCommand.action?.(context, input);
    expect(mocks.fetchPullRequestByReference).toHaveBeenCalledWith(
      '/repo',
      'https://github.com/QwenLM/qwen-code/pull/16865',
    );
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { ...RESOLVED, source: 'create' },
    ]);
  });

  // 【補足】`https://user:token@host/...` 形式の URL に埋め込まれたアクセストークンを除去してから
  // gh に渡す。除去しないとトークンがプロセス引数やサイドカーファイルに残り、漏洩につながる。
  it('strips URL credentials before handing the reference to gh', async () => {
    const { context } = createContext();
    await prCommand.action?.(
      context,
      'https://x-access-token:ghs_abc123@github.com/QwenLM/qwen-code/pull/16865',
    );
    expect(mocks.fetchPullRequestByReference).toHaveBeenCalledWith(
      '/repo',
      'https://github.com/QwenLM/qwen-code/pull/16865',
    );
  });

  // 【補足】URL 指定時に gh が失敗した場合（【推測】GitHub Enterprise のホストで gh が使えない等）は、
  // URL から読み取れる番号と URL だけで記録する「縮退（degrade）」動作になる。状態（state）は不明なので付かない。
  it('degrades to the user URL without state when gh fails on a URL', async () => {
    mocks.fetchPullRequestByReference.mockResolvedValue({
      status: 'error',
      reason: 'failed',
    });
    const { context, sessionService } = createContext();
    const input = 'https://github.example.com/o/r/pull/5';
    const result = await prCommand.action?.(context, input);
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { number: 5, url: input, source: 'create' },
    ]);
    expect(sessionService.emitSessionPrBound).toHaveBeenCalledWith(SESSION_ID, {
      number: 5,
      url: input,
    });
    expect((result as { messageType: string }).messageType).toBe('info');
  });

  // 【補足】縮退時も URL は正規形（/files やクエリ文字列を除いたもの）で保存する。
  // URL はサイドカー内で PR を識別するキーにもなるため、表記ゆれがあると重複登録になる。
  it('normalizes a degraded /files URL to the canonical sidecar key', async () => {
    mocks.fetchPullRequestByReference.mockResolvedValue({
      status: 'error',
      reason: 'failed',
    });
    const { context } = createContext();
    await prCommand.action?.(
      context,
      'https://github.com/o/r/pull/5/files?x=1',
    );
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { number: 5, url: 'https://github.com/o/r/pull/5', source: 'create' },
    ]);
  });

  it('derives the degraded number from the canonical URL, not the raw dot-segment parse', async () => {
    // /pull/5/../6 dot-normalizes to /pull/6: the raw matcher captures 5
    // while the canonical url names 6. Both fields must come from one parse
    // or the sidecar stores {number:5, url:.../pull/6} — a badge naming one
    // PR and linking another. Deleting the rederivation reds this test.
    // /pull/5/../6 はドットセグメントの正規化で /pull/6 になる。素朴なパターン照合では 5 を
    // 取り出すが、正規化後の URL は 6 を指す。番号と URL を同じ 1 回の解析から得ないと、
    // サイドカーに {number:5, url:.../pull/6}（表示は #5 なのにリンク先は #6）が保存されてしまう。
    // 正規 URL から番号を導き直す処理を消すと、このテストが失敗する。
    mocks.fetchPullRequestByReference.mockResolvedValue({
      status: 'error',
      reason: 'failed',
    });
    const { context, sessionService } = createContext();
    const result = await prCommand.action?.(
      context,
      'https://github.com/o/r/pull/5/../6',
    );
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { number: 6, url: 'https://github.com/o/r/pull/6', source: 'create' },
    ]);
    expect(sessionService.emitSessionPrBound).toHaveBeenCalledWith(SESSION_ID, {
      number: 6,
      url: 'https://github.com/o/r/pull/6',
    });
    expect((result as { messageType: string }).messageType).toBe('info');
    const content = (result as { content: string }).content;
    expect(content).toContain('#6');
    expect(content).toContain('https://github.com/o/r/pull/6');
  });

  it('fails closed when the URL spelling cannot be canonicalized', async () => {
    // /PULL/5 is accepted by parsePRReference's looser /i match but rejected
    // by the canonical helper; forwarding the raw input would leak it (and
    // any credentials it carries) to gh and the sidecar, so refuse it.
    // /PULL/5 は parsePRReference の緩い（大文字小文字を区別しない /i）照合では受け付けられるが、
    // 正規化ヘルパーでは拒否される。生の入力をそのまま渡すと、その文字列（と含まれる認証情報）が
    // gh やサイドカーに漏れるので、拒否する（fail closed: 判断できないときは安全側に倒す）。
    const { context } = createContext();
    const result = await prCommand.action?.(
      context,
      'https://github.com/o/r/PULL/5',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Invalid PR reference'),
    });
    expect(mocks.fetchPullRequestByReference).not.toHaveBeenCalled();
    expect(mocks.upsertSessionPrs).not.toHaveBeenCalled();
  });

  it('never forwards a credential-bearing non-canonical URL to gh or the sidecar', async () => {
    const { context } = createContext();
    const result = await prCommand.action?.(
      context,
      'https://x-access-token:ghs_abc123@github.com/o/r/PULL/5',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Invalid PR reference'),
    });
    expect(mocks.fetchPullRequestByReference).not.toHaveBeenCalled();
    expect(mocks.upsertSessionPrs).not.toHaveBeenCalled();
  });

  // 【補足】番号だけの指定では gh が失敗すると URL を組み立てる材料が無いので、縮退せず
  // エラーにして「完全な PR URL を指定して」と案内する。
  it('errors when gh fails on a bare number', async () => {
    mocks.fetchPullRequestByReference.mockResolvedValue({
      status: 'error',
      reason: 'failed',
    });
    const { context } = createContext();
    const result = await prCommand.action?.(context, '999999999');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('full PR URL'),
    });
    expect(mocks.upsertSessionPrs).not.toHaveBeenCalled();
  });

  // 【補足】gh が未インストール（unavailable）やタイムアウトの場合は、原因が分かる文言にする。
  // `as const` で配列要素を 'unavailable' | 'timeout' のリテラル型に固定している。
  it('names the cause when gh is unavailable or timed out', async () => {
    for (const reason of ['unavailable', 'timeout'] as const) {
      mocks.fetchPullRequestByReference.mockResolvedValue({
        status: 'error',
        reason,
      });
      const { context } = createContext();
      const result = await prCommand.action?.(context, '16865');
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('unavailable or timed out'),
      });
      expect(mocks.upsertSessionPrs).not.toHaveBeenCalled();
    }
  });

  it('reports already-bound and notifies so a repaired state reaches live clients', async () => {
    // An already-bound re-bind can repair a stale state in place; the catalog
    // must be marked or a live client keeps rendering the stale badge.
    // 既に紐付け済みの PR を再度紐付けると、古い状態（例: merged と記録されたまま）をその場で
    // 修復できる。その場合もカタログに通知しないと、接続中のクライアントは古いバッジを表示し続ける。
    mocks.upsertSessionPrs.mockResolvedValue({
      prs: [{ ...RESOLVED, createdAt: 'old', state: 'merged' }],
      added: [],
      alreadyBound: [RESOLVED.number],
      unresolved: [],
    });
    const { context, sessionService } = createContext();
    const result = await prCommand.action?.(context, '16865');
    expect(result?.type).toBe('message');
    expect((result as { messageType: string }).messageType).toBe('info');
    const content = (result as { content: string }).content;
    expect(content).toContain('already bound');
    expect(content).toContain(RESOLVED.url);
    expect(sessionService.emitSessionPrBound).toHaveBeenCalledWith(SESSION_ID, {
      number: RESOLVED.number,
      url: RESOLVED.url,
    });
  });

  // 【補足】アーカイブ済みのセッションでは、アーカイブ側のサイドカー（.archived.pr.json）に書く。
  it('writes to the archived sidecar when the session is archived', async () => {
    const { context, sessionService } = createContext();
    sessionService.getSessionLocation.mockResolvedValue('archived');
    await prCommand.action?.(context, '16865');
    expect(sessionService.getPrSessionPathForArchiveState).toHaveBeenCalledWith(
      SESSION_ID,
      'archived',
    );
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(ARCHIVED_PR_PATH, [
      { ...RESOLVED, source: 'create' },
    ]);
  });

  it('re-resolves the archive location after the gh round trip', async () => {
    // The ordering the source comment insists on: a session archived while
    // gh is in flight must land on the archived sidecar, not the active one
    // read before the round trip.
    // ソースコードのコメントが求める順序の検証: gh の応答待ちの間にセッションがアーカイブされたら、
    // 往復前に読んだ「アクティブ」ではなく、アーカイブ側のサイドカーに書き込まなければならない。
    // 【補足】gh モックの実行中に getSessionLocation の戻り値を 'archived' に変えることで、
    // 「await の間に状態が変わる」状況を再現している。
    const { context, sessionService } = createContext();
    mocks.fetchPullRequestByReference.mockImplementation(async () => {
      sessionService.getSessionLocation.mockResolvedValue('archived');
      return { status: 'pr', ...RESOLVED };
    });
    await prCommand.action?.(context, '16865');
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(ARCHIVED_PR_PATH, [
      { ...RESOLVED, source: 'create' },
    ]);
  });

  // 【補足】紐付け自体（ファイルへの保存）は完了しているので、UI への通知が例外を投げても
  // 成功として報告する。通知は付随処理であり、失敗で保存結果を否定すべきではないため。
  it('reports success even when the catalog notification throws', async () => {
    const { context, sessionService } = createContext();
    sessionService.emitSessionPrBound.mockImplementation(() => {
      throw new Error('catalog disposed');
    });
    const result = await prCommand.action?.(context, '16865');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('Bound PR #16865'),
    });
  });

  it('surfaces a persistence failure as an error message', async () => {
    mocks.upsertSessionPrs.mockRejectedValue(new Error('EACCES'));
    const { context } = createContext();
    const result = await prCommand.action?.(context, '16865');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('EACCES'),
    });
  });

  it('errors when the upsert declines the entry', async () => {
    mocks.upsertSessionPrs.mockResolvedValue({
      prs: [],
      added: [],
      alreadyBound: [],
      unresolved: [RESOLVED.number],
    });
    const { context, sessionService } = createContext();
    const result = await prCommand.action?.(context, '16865');
    expect((result as { messageType: string }).messageType).toBe('error');
    // The other half of the announce guard: a declined entry (neither added
    // nor already-bound) must not notify the catalog.
    // 通知ガードのもう半分: 拒否されたエントリ（added にも alreadyBound にも入らないもの）では
    // カタログに通知してはならない。
    expect(sessionService.emitSessionPrBound).not.toHaveBeenCalled();
  });

  // 【補足】紐付け（書き込み）モードでは、セッションの場所が分からない（取得失敗・アクティブと
  // アーカイブの両方に存在する conflict）場合、アクティブ側に書く方針。一覧（読み込み）モードとは
  // 扱いが異なる点に注意（後述の list mode のテストではエラーになる）。
  it('falls back to the active sidecar when the location query fails', async () => {
    const { context, sessionService } = createContext();
    sessionService.getSessionLocation.mockRejectedValue(new Error('busy'));
    const result = await prCommand.action?.(context, '16865');
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { ...RESOLVED, source: 'create' },
    ]);
    expect((result as { messageType: string }).messageType).toBe('info');
  });

  it('binds to the active sidecar when the location is an active/archived conflict', async () => {
    const { context, sessionService } = createContext();
    sessionService.getSessionLocation.mockResolvedValue('conflict');
    const result = await prCommand.action?.(context, '16865');
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { ...RESOLVED, source: 'create' },
    ]);
    expect((result as { messageType: string }).messageType).toBe('info');
  });

  it('treats a transcript-less session (undefined location) as active in both modes', async () => {
    // A brand-new session has neither an active nor an archived transcript
    // head, so getSessionLocation returns undefined. That must default to
    // active: list mode answers an authoritative "No PRs bound" (not "could
    // not read"), and bind mode writes the active sidecar. Mapping undefined
    // to 'unresolved' instead reds the list arm.
    // 作成直後のセッションにはアクティブ・アーカイブどちらの会話記録（transcript）の先頭も無いため、
    // getSessionLocation は undefined を返す。これはアクティブ扱いにしなければならない:
    // 一覧モードは「読めなかった」ではなく確定的に「No PRs bound」と答え、紐付けモードは
    // アクティブ側のサイドカーに書く。undefined を 'unresolved' と扱うと一覧側のテストが失敗する。
    const { context, sessionService } = createContext();
    sessionService.getSessionLocation.mockResolvedValue(undefined);
    const listed = await prCommand.action?.(context, '');
    expect(listed).toEqual({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('No PRs bound to this session.'),
    });
    const bound = await prCommand.action?.(context, '16865');
    expect(mocks.upsertSessionPrs).toHaveBeenCalledWith(PR_PATH, [
      { ...RESOLVED, source: 'create' },
    ]);
    expect((bound as { messageType: string }).messageType).toBe('info');
  });

  // 【補足】以下 3 つは一覧モードの「誤って空と報告しない」ことの検証。読み込み失敗・
  // ファイル破損（status: 'invalid'）・場所不明のいずれも、「紐付けなし」と答えると
  // ユーザーは本当に何も無いと誤解するため、明示的なエラーにする。
  it('reports a read failure in list mode instead of an empty list', async () => {
    mocks.readSessionPrsDetailed.mockRejectedValue(new Error('EACCES'));
    const { context } = createContext();
    const result = await prCommand.action?.(context, '');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Could not read the PR bindings'),
    });
  });

  it('reports a corrupt sidecar in list mode instead of an empty list', async () => {
    mocks.readSessionPrsDetailed.mockResolvedValue({ status: 'invalid' });
    const { context } = createContext();
    const result = await prCommand.action?.(context, '');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Could not read the PR bindings'),
    });
  });

  it('reports an unresolved archive location in list mode instead of an empty list', async () => {
    // A rejected head read or an active/archived conflict must not be turned
    // into an authoritative "No PRs bound" — the sidecar may have moved.
    // 会話記録の先頭の読み込み失敗や、アクティブ/アーカイブの競合を、確定的な「No PRs bound」に
    // すり替えてはならない。サイドカーが（アーカイブ処理などで）移動している可能性があるため。
    const { context, sessionService } = createContext();
    sessionService.getSessionLocation.mockRejectedValue(
      new Error('head read failed'),
    );
    const rejected = await prCommand.action?.(context, '');
    expect(rejected).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Could not read the PR bindings'),
    });
    sessionService.getSessionLocation.mockResolvedValue('conflict');
    const conflicted = await prCommand.action?.(context, '');
    expect(conflicted).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Could not read the PR bindings'),
    });
  });

  // 【補足】縮退経路でも isValidSessionPrUrl（保存してよい URL 形式かのチェック）に通らなければ
  // 保存せずエラーにする。サイドカーに不正な URL が入るのを防ぐ最後の防御。
  it('errors when a degraded URL fails the url shape guard', async () => {
    mocks.fetchPullRequestByReference.mockResolvedValue({
      status: 'error',
      reason: 'failed',
    });
    mocks.isValidSessionPrUrl.mockReturnValue(false);
    const { context } = createContext();
    const result = await prCommand.action?.(
      context,
      'https://github.com/o/r/pull/5',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Could not resolve PR'),
    });
    expect(mocks.upsertSessionPrs).not.toHaveBeenCalled();
  });

  // 【補足】読み込みモックがパスに '.archived.' を含むときだけ PR を返すようにして、
  // アーカイブ済みセッションの一覧がアーカイブ側サイドカーから読まれることを確認する。
  it('lists archived bindings when the session is archived', async () => {
    const { context, sessionService } = createContext();
    sessionService.getSessionLocation.mockResolvedValue('archived');
    mocks.readSessionPrsDetailed.mockImplementation(async (path: string) =>
      path.includes('.archived.')
        ? { status: 'ok', prs: [{ ...RESOLVED, createdAt: 'x' }] }
        : { status: 'absent' },
    );
    const result = await prCommand.action?.(context, '');
    expect((result as { content: string }).content).toContain('#16865 (open)');
  });
});
