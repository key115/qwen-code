// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type {
  ManagedSideQuery,
  ManagedSideQueriesProvider,
} from './managed-side-query-types';
import {
  sideQuery,
  sideQueryContext,
} from './managed-side-query.test-fixtures';
import { useManagedSideQueries } from './use-managed-side-queries';

// 【補足】このファイルの役割: ./use-managed-side-queries.ts の useManagedSideQueries フック
// （`/btw` と `/recap` のサイドクエリ管理）を、実 DOM（jsdom）上で React に描画して検証する。
// - フックの値を外から触るため、何も描画しない Probe コンポーネントで戻り値を変数 current に退避する。
// - サーバー API（provider.sideQueries）は vi.fn() のモックで差し替え、呼び出し引数を検証する。
// - 時間経過（10 秒ごとの定期更新・5 分の離席判定）は偽タイマー（vi.useFakeTimers）で進める。
// - タブの表示/非表示は document.hidden を差し替えて visibilitychange イベントを発火させて再現する。
// 共有フィクスチャは ./managed-side-query.test-fixtures.ts（sideQuery / sideQueryContext）。
describe('useManagedSideQueries', () => {
  // 【補足】各テストで共有する可変状態。let で宣言して beforeEach で毎回作り直す
  // （Java の @BeforeEach でフィールドを初期化するのと同じ考え方）。
  // Parameters<typeof fn>[3] は「関数 fn の 4 番目の引数の型」、ReturnType は「戻り値の型」を取り出す型演算。
  let root: Root;
  let provider: ManagedAgentProvider;
  let api: ManagedSideQueriesProvider;
  let options: Parameters<typeof useManagedSideQueries>[3];
  let current: ReturnType<typeof useManagedSideQueries>;
  let hidden: boolean;
  // 【補足】フックはコンポーネント内でしか呼べないため、戻り値を current に書き出すだけの
  // 検証用コンポーネント。clientId='client'、sessionId='s1' 固定で呼ぶ。
  function Probe() {
    current = useManagedSideQueries(provider, 'client', 's1', options);
    return null;
  }
  // 【補足】テスト用ヘルパー。いずれも act() で包み、React の state 更新と effect の実行を
  // 完了させてから検証へ進めるようにしている。
  // - render: 現在の options で Probe を（再）描画する。options を変えて再度呼ぶと props 変化を再現できる。
  // - visibility: タブの表示状態を切り替えて visibilitychange を発火する（true=タブを離れた）。
  // - advance: 偽タイマーを指定ミリ秒進め、その間に予約されたタイマーと Promise を消化する。
  const render = () =>
    act(async () => {
      root.render(<Probe />);
    });
  const visibility = (value: boolean) =>
    act(async () => {
      hidden = value;
      document.dispatchEvent(new Event('visibilitychange'));
    });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  // 【補足】準備処理:
  // 1. 偽タイマーを有効化する。
  // 2. localStorage を Map ベースの簡易実装に差し替える（自動 recap 設定の保存先。テスト間で独立させる）。
  // 3. sessionStorage（作成 intent の保存先）を空にし、document.hidden を変数 hidden に連動させる。
  // 4. サイドクエリ API を、既定では「完了済みの sideQuery を返す」モックとして用意する。
  //    stream は何も yield しない async generator（`async function* () {}`）で、更新なしを表す。
  beforeEach(() => {
    vi.useFakeTimers();
    const preferences = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => preferences.get(key) ?? null,
      setItem: (key: string, value: string) => {
        preferences.set(key, value);
      },
      removeItem: (key: string) => {
        preferences.delete(key);
      },
      clear: () => preferences.clear(),
    });
    sessionStorage.clear();
    localStorage.clear();
    hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    root = createRoot(document.createElement('div'));
    options = { idle: true, interactive: true, btw: true, recap: true };
    api = {
      context: vi.fn().mockResolvedValue(sideQueryContext),
      list: vi.fn().mockResolvedValue({ items: [] }),
      create: vi.fn().mockResolvedValue(sideQuery),
      get: vi.fn().mockResolvedValue(sideQuery),
      cancel: vi.fn().mockResolvedValue({
        ...sideQuery,
        status: 'cancelled',
        resultRevision: 4,
      }),
      stream: vi.fn().mockImplementation(async function* () {}),
    };
    // 【補足】provider はテストで使う 2 項目だけを持つ部分オブジェクト。`as unknown as` で
    // 型検査を迂回して完全な ManagedAgentProvider として扱う（テスト専用の常套手段）。
    provider = {
      storageKey: 'product',
      sideQueries: api,
    } as unknown as ManagedAgentProvider;
  });
  // 【補足】後始末: アンマウントして effect のクリーンアップ（タイマー解除・リスナー解除）を走らせ、
  // モック・グローバル差し替え・偽タイマーを元に戻す。
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // 【補足】btw も recap も利用不可（サーバー側機能が無い）なら、30 秒待っても context/list を
  // 一切呼ばないことを確認する。非対応サーバーへの無駄なポーリングや 404 エラーを防ぐため。
  it('issues no context or list request when neither btw nor recap is capable', async () => {
    options = { ...options, btw: false, recap: false };
    await render();
    await advance(30_000);
    expect(api.context).not.toHaveBeenCalled();
    expect(api.list).not.toHaveBeenCalled();
    expect(current.available('btw')).toBe(false);
    expect(current.available('recap')).toBe(false);
  });

  // 【補足】最初は機能なし → 再描画で recap が有効になった時点で context の取得が始まることを確認する
  // （機能フラグは非同期に判明するため、後から有効化されても追従できる必要がある）。
  it('starts fetching once a capability becomes available', async () => {
    options = { ...options, btw: false, recap: false };
    await render();
    await advance(10_000);
    expect(api.context).not.toHaveBeenCalled();
    options = { ...options, recap: true };
    await render();
    expect(api.context).toHaveBeenCalled();
  });

  // 【補足】作成リクエストの応答が失われた（サーバーが受理したか不明な）ケースの復旧を検証する。
  // 1. create が例外 → pending に 'btw' が残り、sessionStorage に { request, idempotencyKey } が保存される。
  // 2. アンマウント→再マウント（ページ再読み込み相当）すると、同じ内容・同じ冪等キー（idempotency key）で再送する。
  //    同じキーならサーバーは二重作成せず同じクエリを返すので、重複実行を防げる。
  // 3. 復旧後は pending が空になり、保存領域は消え、回答本文（sideQuery.text）がストレージに残らない
  //    （プライバシー保護のため回答はメモリ上にだけ持つ）。
  it('replays the original payload and key after an unknown admission without storing answer bodies', async () => {
    vi.mocked(api.create).mockRejectedValueOnce(new Error('lost response'));
    await render();
    const request = { kind: 'btw' as const, question: 'original question' };
    await act(async () => {
      await current.create(request);
    });
    const original = vi.mocked(api.create).mock.calls[0];
    expect(current.pending).toEqual(['btw']);
    const pendingKey = Object.keys(sessionStorage)[0];
    expect(JSON.parse(sessionStorage.getItem(pendingKey)!)).toEqual({
      request,
      idempotencyKey: original[2].idempotencyKey,
    });
    await act(async () => root.unmount());
    root = createRoot(document.createElement('div'));
    await render();
    const replay = vi.mocked(api.create).mock.calls[1];
    expect(replay[1]).toEqual(request);
    expect(replay[2].idempotencyKey).toBe(original[2].idempotencyKey);
    expect(current.queries).toEqual([sideQuery]);
    expect(current.pending).toEqual([]);
    expect(JSON.stringify(sessionStorage)).not.toContain(sideQuery.text);
    expect(sessionStorage.getItem(pendingKey)).toBeNull();
  });

  // 【補足】サーバーが受理（running で返却）した後は、保存内容が質問文入りの request から
  // { queryId } だけに置き換わる（質問文 'secret prompt' を残さない）ことを確認する。
  // queryId は実行が終わるまで保持され、キャンセルで終端状態になれば pending から外れる。
  it('clears only the admitted payload and retains a query ID until its independent execution settles', async () => {
    const running: ManagedSideQuery = {
      ...sideQuery,
      status: 'running',
      text: '',
      resultRevision: 1,
    };
    vi.mocked(api.create).mockResolvedValue(running);
    vi.mocked(api.get).mockResolvedValue(running);
    await render();
    await act(async () => {
      await current.create({ kind: 'btw', question: 'secret prompt' });
    });
    const saved = sessionStorage.getItem(Object.keys(sessionStorage)[0])!;
    expect(JSON.parse(saved)).toEqual({ queryId: 'q1' });
    expect(saved).not.toContain('secret prompt');
    await act(async () => current.cancel(running));
    expect(current.queries[0].status).toBe('cancelled');
    expect(current.pending).toEqual([]);
  });

  // 【補足】SSE ストリームで完了（終端）スナップショットを受け取った後、get が返す古い running 状態で
  // 表示が巻き戻らないことを確認する（resultRevision の大小で新旧を判定する）。
  // stream は受理時のリビジョン 1 以降（afterRevision: 1）を要求して呼ばれる。
  it('does not regress a terminal SSE snapshot when the reconnect read is older', async () => {
    const running: ManagedSideQuery = {
      ...sideQuery,
      status: 'running',
      resultRevision: 1,
    };
    vi.mocked(api.create).mockResolvedValue(running);
    vi.mocked(api.get).mockResolvedValue(running);
    vi.mocked(api.stream).mockImplementation(async function* () {
      yield { ...running, text: 'partial', resultRevision: 2 };
      yield sideQuery;
    });
    await render();
    await act(async () => {
      await current.create({ kind: 'btw', question: 'question' });
    });
    expect(current.queries[0]).toEqual(sideQuery);
    expect(current.pending).toEqual([]);
    expect(api.stream).toHaveBeenCalledWith(
      's1',
      'q1',
      expect.objectContaining({ afterRevision: 1 }),
    );
  });

  // 【補足】ログイン中の利用者（actorScopeKey）が定期更新（10 秒）で別人に変わったら、前の利用者の
  // 結果と自動 recap 設定をメモリから消すことを確認する。さらに、変更前に取得した古い戻り値
  // （previousOwner）経由の cancel / setAutomatic は無効化され、API を呼ばないことも検証する
  // （古いクロージャから別利用者のデータを操作できてしまう事故を防ぐ）。
  it('clears private in-memory results and settings when the authenticated actor changes', async () => {
    vi.mocked(api.list).mockResolvedValueOnce({ items: [sideQuery] });
    await render();
    await act(async () => current.setAutomatic(true));
    expect(current.queries).toEqual([sideQuery]);
    const previousOwner = current;
    vi.mocked(api.context).mockResolvedValue({
      ...sideQueryContext,
      actorScopeKey: 'opaque-actor-b',
    });
    await advance(10_000);
    expect(current.queries).toEqual([]);
    expect(current.automatic).toBe(false);
    await act(async () => previousOwner.cancel(sideQuery));
    await act(async () => previousOwner.setAutomatic(true));
    expect(api.cancel).not.toHaveBeenCalled();
    expect(current.automatic).toBe(false);
    expect(api.create).not.toHaveBeenCalled();
  });

  // 【補足】自動 recap は既定で無効。離席中に有効化した場合、その離席時間は数えない
  // （有効化より前に始まった離席は対象外）。また離席が 5 分に 1ms 足りない（299_999ms）場合も発火しない。
  it('defaults automatic recap off and never counts an absence that began before enabling it', async () => {
    await render();
    expect(current.automatic).toBe(false);
    await visibility(true);
    await advance(300_000);
    await act(async () => current.setAutomatic(true));
    await visibility(false);
    expect(api.create).not.toHaveBeenCalled();
    await visibility(true);
    await advance(299_999);
    await visibility(false);
    expect(api.create).not.toHaveBeenCalled();
  });

  // 【補足】5 分離席して戻っても、エージェントが作業中（idle=false）なら自動 recap を作らず、
  // idle に戻った瞬間に 1 回だけ作成することを確認する。リクエストには最新の context から
  // expectedContentVersion / expectedMainInputBoundary（会話内容の版と本会話入力の境界）を載せ、
  // サーバー側で「要約対象が古くないか」を検査させる。成功すれば recap パネルが自動で開く。
  it('waits for idle after five minutes away and admits automatic recap with both fresh boundaries', async () => {
    const recap: ManagedSideQuery = {
      ...sideQuery,
      kind: 'recap',
      trigger: 'automatic',
    };
    vi.mocked(api.create).mockResolvedValue(recap);
    await render();
    await act(async () => current.setAutomatic(true));
    await visibility(true);
    await advance(300_000);
    options = { ...options, idle: false };
    await render();
    await visibility(false);
    expect(api.create).not.toHaveBeenCalled();
    options = { ...options, idle: true };
    await render();
    expect(api.create).toHaveBeenCalledExactlyOnceWith(
      's1',
      {
        kind: 'recap',
        trigger: 'automatic',
        expectedContentVersion: 'v3',
        expectedMainInputBoundary: 3,
      },
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(current.open).toBe('recap');
    expect(current.queries).toEqual([recap]);
  });

  // 【補足】2 段階で検証する:
  // 1. サーバーが automaticEligible=false を返したら、5 分離席後でも自動 recap を作らない（判定はサーバー優先）。
  // 2. 作成中に別タブなどから本会話へ入力が入り mainInputBoundary が 3→4 に進んだ場合、
  //    出来上がった自動 recap は古いので表示せず破棄する（パネルも開かない）。
  it('uses server eligibility and discards automatic output after another tab admits a failed or queued input', async () => {
    await render();
    await act(async () => current.setAutomatic(true));
    await visibility(true);
    await advance(300_000);
    vi.mocked(api.context).mockResolvedValue({
      ...sideQueryContext,
      automaticEligible: false,
    });
    await visibility(false);
    expect(api.create).not.toHaveBeenCalled();
    vi.mocked(api.context).mockResolvedValue(sideQueryContext);
    await visibility(true);
    await advance(300_000);
    vi.mocked(api.create).mockImplementation(async () => {
      vi.mocked(api.context).mockResolvedValue({
        ...sideQueryContext,
        mainInputBoundary: 4,
      });
      return { ...sideQuery, kind: 'recap', trigger: 'automatic' };
    });
    await visibility(false);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(current.open).toBeUndefined();
    expect(current.queries).toEqual([]);
  });

  // 【補足】create は running を返すが、その処理中に stream / get で完了済みの recap が届く競合ケース。
  // 受理処理と完了通知が前後しても、完了した自動 recap が表示される（パネルが開く）ことを確認する。
  it('displays an automatic recap that settles while its admission response is being handled', async () => {
    const recap: ManagedSideQuery = {
      ...sideQuery,
      kind: 'recap',
      trigger: 'automatic',
    };
    const running: ManagedSideQuery = {
      ...recap,
      status: 'running',
      text: '',
      resultRevision: 1,
    };
    vi.mocked(api.create).mockResolvedValue(running);
    vi.mocked(api.get).mockResolvedValue(recap);
    vi.mocked(api.stream).mockImplementation(async function* () {
      yield recap;
    });
    await render();
    await act(async () => current.setAutomatic(true));
    await visibility(true);
    await advance(300_000);
    await visibility(false);
    expect(current.open).toBe('recap');
    expect(current.queries).toEqual([recap]);
  });

  // 【補足】復帰時の 1 回目の context 取得は成功、自動 recap 直前の再取得が失敗するケース。
  // 自動処理はユーザーが頼んだものではないため、失敗してもエラー表示やパネル表示をせず静かに諦める。
  it('keeps automatic context failures silent', async () => {
    await render();
    await act(async () => current.setAutomatic(true));
    await visibility(true);
    await advance(300_000);
    vi.mocked(api.context)
      .mockResolvedValueOnce(sideQueryContext)
      .mockRejectedValueOnce(new Error('temporary context failure'));
    await visibility(false);
    expect(api.create).not.toHaveBeenCalled();
    expect(current.error).toBeUndefined();
    expect(current.open).toBeUndefined();
  });

  // 【補足】サーバーが既存の結果を再利用して返したが、その source.mainInputBoundary（2）が現在の
  // 境界（3）より古い場合、古い要約なので表示しないことを確認する。
  it('does not display a reused automatic result captured before the current main-input boundary', async () => {
    vi.mocked(api.create).mockResolvedValue({
      ...sideQuery,
      kind: 'recap',
      trigger: 'automatic',
      source: { ...sideQuery.source, mainInputBoundary: 2 },
    });
    await render();
    await act(async () => current.setAutomatic(true));
    await visibility(true);
    await advance(300_000);
    await visibility(false);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(current.open).toBeUndefined();
    expect(current.queries).toEqual([]);
  });
});
