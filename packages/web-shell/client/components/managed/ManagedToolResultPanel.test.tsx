// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  ManagedToolResultPanel,
  MANAGED_OUTPUT_PAGE_BYTES,
} from './ManagedToolResultPanel';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import {
  artifact,
  result,
  notStartedResult,
  blockedResult,
  previewOnlyResult,
} from './managed-tool-result.test-fixtures';
import type { ManagedToolResultReader } from './managed-tool-result-types';

// 【補足】このファイルの役割: ManagedToolResultPanel.tsx（ツール実行結果の出力（stdout/stderr などの
// 成果物 artifact）をページ単位で読み込み表示・ダウンロードするパネル。呼び出し元は ManagedSessionsPage.tsx）のテスト。
// 主な検証内容:
// 1. 成果物一覧のページング（追加読み込み・失敗時の同一カーソル再試行）
// 2. 読み取り権限（can_read_content）の確認と、権限が無い場合に内容を読まないこと
// 3. 64KiB（MANAGED_OUTPUT_PAGE_BYTES）単位の範囲読み込み、UTF-8 文字がページ境界をまたぐ場合の正しいデコード、
//    ページキャッシュ（最大 4 ページ分）の追い出し
// 4. 期限切れ（410）・権限なし（403）・メタデータ不一致時の扱い
// 5. セッション／プロバイダー切り替えやアンマウント時に、進行中の読み込み・ダウンロードを中断（AbortSignal）し、
//    遅れて届いた応答を捨てること

describe('ManagedToolResultPanel', () => {
  let root: Root;
  let container: HTMLDivElement;
  let reader: ManagedToolResultReader;
  let close: ReturnType<typeof vi.fn>;

  // 【補足】reader（成果物読み取り API）のモックを用意する。既定では 5 バイトの 'hello' を返す成果物 1 件で、
  // readRange は offset / length に応じたバイト列を返す（実際の HTTP Range 読み込みの代役）。
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    close = vi.fn();
    reader = {
      canDownload: true,
      getResult: vi
        .fn()
        .mockResolvedValue({ result, access: { can_read_content: true } }),
      getArtifact: vi
        .fn()
        .mockResolvedValue({ artifact, access: { can_read_content: true } }),
      listArtifacts: vi.fn().mockResolvedValue({
        data: [{ artifact, access: { can_read_content: true } }],
        hasMore: false,
        nextCursor: null,
      }),
      readRange: vi
        .fn()
        .mockImplementation(async (_artifact, offset: number, length: number) =>
          new TextEncoder().encode('hello').slice(offset, offset + length),
        ),
      downloadArtifact: vi.fn().mockResolvedValue(undefined),
    };
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  // 【補足】非同期処理の連鎖（Promise のチェーン）が進み切るよう、マイクロタスクを 20 回分回す。
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  // 【補足】パネルを描画するヘルパー。itemId に null を渡すと特定のツール結果ではなく
  // セッション全体の成果物一覧モード（listArtifacts を使う）になる。
  async function render(
    sessionId = 'session-1',
    itemId: string | null = 'item-1',
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedToolResultPanel
            reader={reader}
            sessionId={sessionId}
            itemId={itemId ?? undefined}
            clientId="client"
            onClose={close}
          />
        </I18nProvider>,
      );
      await flush();
    });
  }
  // 【補足】ラベルが一致するボタンをクリックし、非同期処理の完了まで待つ。
  async function click(label: string) {
    const button = [...document.body.querySelectorAll('button')].find(
      (node) => node.textContent === label,
    );
    expect(button).toBeTruthy();
    await act(async () => {
      button!.click();
      await flush();
    });
  }

  // 【補足】一覧の「さらに読み込む」で次ページを追加しても、既存の項目と選択状態（aria-pressed）が保たれることを検証。
  it('keeps listed artifacts and selection when loading another page', async () => {
    const second = { ...artifact, id: 'artifact-2', byte_length: 6 };
    vi.mocked(reader.listArtifacts)
      .mockResolvedValueOnce({
        data: [{ artifact, access: { can_read_content: true } }],
        hasMore: true,
        nextCursor: 'page-2',
      })
      .mockResolvedValueOnce({
        data: [{ artifact: second, access: { can_read_content: true } }],
        hasMore: false,
        nextCursor: null,
      });
    await render('session-1', null);
    await click('Load more');
    expect(document.body.textContent).toContain('stdout · 5 B');
    expect(document.body.textContent).toContain('stdout · 6 B');
    expect(
      document.body.querySelector('button[aria-pressed="true"]')?.textContent,
    ).toBe('stdout · 5 B');
  });

  // 【補足】次ページ取得が失敗しても表示中の一覧を維持し、再試行時は同じカーソル（'page-2'）を使うことを検証。
  it('preserves the current page and retries the same cursor after paging fails', async () => {
    vi.mocked(reader.listArtifacts)
      .mockResolvedValueOnce({
        data: [{ artifact, access: { can_read_content: true } }],
        hasMore: true,
        nextCursor: 'page-2',
      })
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValueOnce({ data: [], hasMore: false, nextCursor: null });
    await render('session-1', null);
    await click('Load more');
    expect(document.body.textContent).toContain('stdout · 5 B');
    await click('Load more');
    expect(
      vi.mocked(reader.listArtifacts).mock.calls.map((call) => call[1]?.cursor),
    ).toEqual([undefined, 'page-2', 'page-2']);
  });

  // 【補足】ツール結果自体は共有で見えても、成果物ごとの現在の読み取り権限（getArtifact の can_read_content）が
  // false なら「アカウントで利用できません」と表示し、readRange もダウンロードボタンも出さないことを検証。
  it('checks current content access separately from the shared result before reading', async () => {
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact,
      access: { can_read_content: false },
    });
    await render();
    expect(document.body.textContent).toContain(
      'Original output is not available to your account.',
    );
    expect(reader.readRange).not.toHaveBeenCalled();
    expect(
      [...document.body.querySelectorAll('button')].some(
        (node) => node.textContent === 'Download',
      ),
    ).toBe(false);
  });

  // 【補足】ホストにストリーミング保存先（canDownload=false）が無ければダウンロードボタンを隠し、
  // 説明文を出すが、ページ単位の閲覧は引き続きできることを検証。
  it('hides download when the host lacks a streaming sink while keeping bounded reading', async () => {
    reader = { ...reader, canDownload: false };
    await render();
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent,
    ).toBe('hello');
    expect(document.body.textContent).toContain('needs a host integration');
    expect(
      [...document.body.querySelectorAll('button')].some(
        (node) => node.textContent === 'Download',
      ),
    ).toBe(false);
  });

  // 【補足】4 バイトの絵文字 '😀' が 1 ページ目末尾と 2 ページ目先頭にまたがる場合、1 ページ目に置換文字 '�' が
  // 出ず、2 ページ目で '😀end' と正しく表示されることを検証。全体を一括で読まず 1 ページずつ readRange すること、
  // 前ページがキャッシュにあるので戻る操作で再読み込みしないことも確認する。
  it('decodes a UTF-8 character crossing two pages without replacement or a full-body read', async () => {
    const bytes = new Uint8Array(MANAGED_OUTPUT_PAGE_BYTES + 5).fill(65);
    bytes.set(new TextEncoder().encode('😀end'), MANAGED_OUTPUT_PAGE_BYTES - 2);
    const large = { ...artifact, byte_length: bytes.byteLength };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [large] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: large,
      access: { can_read_content: true },
    });
    vi.mocked(reader.readRange).mockImplementation(
      async (_artifact, offset, length) => bytes.slice(offset, offset + length),
    );
    await render();
    expect(reader.readRange).toHaveBeenCalledTimes(1);
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent,
    ).not.toContain('�');
    await click('Next page');
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent,
    ).toBe('😀end');
    expect(reader.readRange).toHaveBeenCalledTimes(2);
    expect(reader.readRange).toHaveBeenLastCalledWith(
      large,
      MANAGED_OUTPUT_PAGE_BYTES,
      MANAGED_OUTPUT_PAGE_BYTES,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    await click('Previous page');
    expect(reader.readRange).toHaveBeenCalledTimes(2);
  });

  // 【補足】100MiB の大きな出力でも、表示は常に 1 ページ分の長さで、キャッシュは直近の数ページだけ保持すること
  // （3 ページ戻るまでは再読み込み無し、それ以上戻ると追い出されたページを再読み込みし、
  // 前ページが無いため UTF-8 境界補正用に直前 3 バイトを別途読む）、1 回の読み込みが 1 ページを超えないことを検証。
  it('evicts old pages instead of retaining or rendering a large output', async () => {
    const large = { ...artifact, byte_length: 100 * 1024 * 1024 };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [large] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: large,
      access: { can_read_content: true },
    });
    vi.mocked(reader.readRange).mockImplementation(
      async (_artifact, _offset, length) => new Uint8Array(length).fill(65),
    );
    await render();
    for (let index = 0; index < 5; index++) await click('Next page');
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent
        ?.length,
    ).toBe(MANAGED_OUTPUT_PAGE_BYTES);
    const calls = vi.mocked(reader.readRange).mock.calls.length;
    for (let index = 0; index < 3; index++) await click('Previous page');
    expect(reader.readRange).toHaveBeenCalledTimes(calls);
    await click('Previous page');
    expect(reader.readRange).toHaveBeenLastCalledWith(
      large,
      MANAGED_OUTPUT_PAGE_BYTES - 3,
      3,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(reader.readRange).toHaveBeenCalledTimes(calls + 2);
    expect(
      vi
        .mocked(reader.readRange)
        .mock.calls.every((call) => call[2] <= MANAGED_OUTPUT_PAGE_BYTES),
    ).toBe(true);
  });

  // 【補足】読み込みが 410（この出力リビジョンは期限切れ）なら期限切れを表示し、勝手に最新版を読み直さず、
  // ユーザーが「出力を更新」を押したときだけ getResult からやり直すことを検証。
  it('shows expiry and requires explicit refresh rather than reading latest implicitly', async () => {
    vi.mocked(reader.readRange).mockRejectedValueOnce(
      new JavaManagedAgentHttpError(410, 'expired', 'expired'),
    );
    await render();
    expect(document.body.textContent).toContain(
      'This output revision has expired.',
    );
    expect(reader.getResult).toHaveBeenCalledTimes(1);
    await click('Refresh output');
    expect(reader.getResult).toHaveBeenCalledTimes(2);
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent,
    ).toBe('hello');
  });

  // 【補足】内容の読み込みが 403 なら、生のエラー文ではなく翻訳済みの拒否メッセージを表示することを検証。
  it('shows the localized denial text when a content read is forbidden', async () => {
    vi.mocked(reader.readRange).mockRejectedValue(
      new JavaManagedAgentHttpError(403, 'forbidden', 'forbidden'),
    );
    await render();
    expect(document.body.textContent).toContain(
      'Original output is not available to your account.',
    );
  });

  // 【補足】セッションを切り替えると、進行中の readRange の AbortSignal が中断され、後から届いた
  // 旧セッションの応答（'wrong session'）が表示されないことを検証（他セッションのデータ混入防止）。
  it('aborts pending reads on session change and discards their late response', async () => {
    let finish: (bytes: Uint8Array) => void = () => undefined;
    vi.mocked(reader.readRange).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await render();
    const signal = vi.mocked(reader.readRange).mock.calls[0][3].signal!;
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, session_id: 'session-2', artifacts: [] },
      access: { can_read_content: false },
    });
    await render('session-2');
    expect(signal.aborted).toBe(true);
    await act(async () => {
      finish(new TextEncoder().encode('wrong session'));
      await flush();
    });
    expect(document.body.textContent).not.toContain('wrong session');
  });

  // 【補足】一覧の追加読み込みで選択対象が再取得されると古い読み込みは中断される。後から遅れて届いた古い応答（'S'）は
  // 画面に描かれず、ページキャッシュも汚さない（前ページに戻っても最新の 'F' のまま）ことを検証。
  it('discards late reads without repainting or poisoning the page cache', async () => {
    const large = { ...artifact, byte_length: 2 * MANAGED_OUTPUT_PAGE_BYTES };
    const finishes: Array<(bytes: Uint8Array) => void> = [];
    vi.mocked(reader.readRange).mockImplementation(
      () => new Promise((resolve) => finishes.push(resolve)),
    );
    vi.mocked(reader.getArtifact).mockImplementation(async () => ({
      artifact: { ...large },
      access: { can_read_content: true },
    }));
    vi.mocked(reader.listArtifacts)
      .mockResolvedValueOnce({
        data: [{ artifact: large, access: { can_read_content: true } }],
        hasMore: true,
        nextCursor: 'next',
      })
      .mockResolvedValueOnce({
        data: [{ artifact: { ...large }, access: { can_read_content: true } }],
        hasMore: false,
        nextCursor: null,
      });
    await render('session-1', null);
    const signal = vi.mocked(reader.readRange).mock.calls[0][3].signal!;
    await click('Load more');
    expect(signal.aborted).toBe(true);
    expect(finishes.length).toBeGreaterThanOrEqual(2);
    const stale = finishes.slice(0, -1);
    await act(async () => {
      finishes.at(-1)!(new Uint8Array(MANAGED_OUTPUT_PAGE_BYTES).fill(70));
      await flush();
    });
    await act(async () => {
      for (const finish of stale)
        finish(new Uint8Array(MANAGED_OUTPUT_PAGE_BYTES).fill(83));
      await flush();
    });
    const output = () =>
      document.body.querySelector('[data-managed-output-bytes]')?.textContent;
    expect(output()).toBe('F'.repeat(MANAGED_OUTPUT_PAGE_BYTES));
    await click('Next page');
    await act(async () => {
      finishes.at(-1)!(new Uint8Array(MANAGED_OUTPUT_PAGE_BYTES).fill(78));
      await flush();
    });
    await click('Previous page');
    expect(output()).toBe('F'.repeat(MANAGED_OUTPUT_PAGE_BYTES));
  });

  // 【補足】親の無関係な再描画では TextDecoder.decode を再実行せず、デコード済みテキストを再利用する（メモ化）ことを検証。
  it('reuses decoded page text during an unrelated parent render', async () => {
    const decode = vi.spyOn(TextDecoder.prototype, 'decode');
    try {
      await render();
      const count = decode.mock.calls.length;
      expect(count).toBeGreaterThan(0);
      await render();
      expect(decode).toHaveBeenCalledTimes(count);
    } finally {
      decode.mockRestore();
    }
  });

  // 【補足】3 ページ進んでから先頭まで戻る間（計 4 ページ）は、すべてキャッシュから表示され readRange が増えないことを検証。
  // キャッシュ上限 MAX_CACHE_BYTES が「4 ページ + 境界補正 3 バイト × 4」に設定されていることの確認。
  it('retains four full pages while returning to the first page', async () => {
    const large = { ...artifact, byte_length: 8 * MANAGED_OUTPUT_PAGE_BYTES };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [large] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: large,
      access: { can_read_content: true },
    });
    vi.mocked(reader.readRange).mockImplementation(
      async (_artifact, _offset, length) => new Uint8Array(length).fill(65),
    );
    await render();
    for (let i = 0; i < 3; i++) await click('Next page');
    const before = vi.mocked(reader.readRange).mock.calls.length;
    for (let i = 0; i < 3; i++) await click('Previous page');
    expect(reader.readRange).toHaveBeenCalledTimes(before);
  });

  // 【補足】成果物が availability: 'unavailable' のとき、また更新後にリビジョン（revision）が変わっていたときは、
  // 内容を読まずにそれぞれ「利用不可」「変更された」旨を表示することを検証。
  it('rejects unavailable and mismatched metadata without reading content', async () => {
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: { ...artifact, availability: 'unavailable' },
      access: { can_read_content: true },
    });
    await render();
    expect(reader.readRange).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('unavailable');
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: { ...artifact, revision: 'b'.repeat(64) },
      access: { can_read_content: true },
    });
    await click('Refresh output');
    expect(reader.readRange).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('changed');
  });

  // 【補足】ダウンロード中にパネルがアンマウントされたら、downloadArtifact に渡した AbortSignal が中断されることを検証。
  it('aborts a download when the panel unmounts', async () => {
    let signal: AbortSignal | undefined;
    vi.mocked(reader.downloadArtifact).mockImplementation(
      async (_artifact, options) => {
        signal = options?.signal;
        await new Promise<void>((resolve) =>
          signal?.addEventListener('abort', () => resolve(), { once: true }),
        );
      },
    );
    await render();
    await click('Download');
    expect(signal?.aborted).toBe(false);
    await act(async () => root.unmount());
    expect(signal?.aborted).toBe(true);
    // Keep afterEach safe after this intentional unmount.
    // 日本語訳: 意図的にアンマウントしたので、afterEach が安全に動くよう root を作り直しておく。
    root = createRoot(container);
  });

  // 【補足】セッション ID が同じでも reader（プロバイダー）が変われば、古いキャッシュ内容（'hello'）を消し、
  // 新しいプロバイダーの結果が届くまで出力を表示せず、届いたら新しい内容（'fresh'）を読むことを検証。
  it('clears cached content when the provider changes even for the same Session ID', async () => {
    await render();
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent,
    ).toBe('hello');
    let release!: (
      value: Awaited<ReturnType<ManagedToolResultReader['getResult']>>,
    ) => void;
    const fresh = {
      ...reader,
      getResult: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      ),
      getArtifact: vi
        .fn()
        .mockResolvedValue({ artifact, access: { can_read_content: true } }),
      readRange: vi.fn().mockResolvedValue(new TextEncoder().encode('fresh')),
    };
    reader = fresh;
    await render();
    expect(
      document.body.querySelector('[data-managed-output-bytes]'),
    ).toBeNull();
    await act(async () => {
      release({ result, access: { can_read_content: true } });
      await flush();
    });
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent,
    ).toBe('fresh');
    expect(fresh.readRange).toHaveBeenCalledTimes(1);
  });

  // 【補足】3 ページ目の先頭にまたがる絵文字について、7 ページ進んで 4 ページ戻る（前ページがキャッシュから
  // 追い出された状態）と、直前 3 バイトの先読み（lookback: offset - 3, 長さ 3）で境界を補正し、
  // 絵文字が欠けずに表示されることを検証。
  it('preserves a boundary emoji after its predecessor is evicted and checks the lookback', async () => {
    const bytes = new Uint8Array(9 * MANAGED_OUTPUT_PAGE_BYTES).fill(65);
    bytes.set(
      new TextEncoder().encode('😀'),
      3 * MANAGED_OUTPUT_PAGE_BYTES - 2,
    );
    const large = { ...artifact, byte_length: bytes.length };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [large] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: large,
      access: { can_read_content: true },
    });
    vi.mocked(reader.readRange).mockImplementation(
      async (_artifact, offset, length) => bytes.slice(offset, offset + length),
    );
    await render();
    for (let i = 0; i < 7; i++) await click('Next page');
    for (let i = 0; i < 4; i++) await click('Previous page');
    const text = document.body.querySelector(
      '[data-managed-output-bytes]',
    )?.textContent;
    expect(text?.startsWith('😀')).toBe(true);
    expect(text).not.toContain('�');
    expect(
      vi.mocked(reader.readRange).mock.calls.map((call) => [call[1], call[2]]),
    ).toContainEqual([3 * MANAGED_OUTPUT_PAGE_BYTES - 3, 3]);
  });

  // 【補足】ダウンロードは選択中の成果物（そのリビジョン）を clientId と AbortSignal 付きで要求し、
  // 保存先での失敗（'save failed'）を画面に表示すること、閉じるボタンで onClose が呼ばれることを検証。
  it('downloads the selected revision with a signal and shows sink failures', async () => {
    vi.mocked(reader.downloadArtifact).mockRejectedValue(
      new Error('save failed'),
    );
    await render();
    await click('Download');
    expect(reader.downloadArtifact).toHaveBeenCalledWith(
      artifact,
      expect.objectContaining({
        clientId: 'client',
        signal: expect.any(AbortSignal),
      }),
    );
    expect(document.body.textContent).toContain('save failed');
    await click('Close output');
    expect(close).toHaveBeenCalledTimes(1);
  });

  // 【補足】0 バイトの成果物では readRange を呼ばずに「空の出力（0 バイト）」と表示することを検証。
  it('reads an empty artifact without issuing a byte request', async () => {
    const empty = { ...artifact, byte_length: 0 };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [empty] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: empty,
      access: { can_read_content: true },
    });
    await render();
    expect(reader.readRange).not.toHaveBeenCalled();
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent,
    ).toBe('Empty output (0 bytes)');
  });

  // 【補足】2 ページ目を表示中に別のストリーム（stderr）を選ぶと、そのストリームの先頭（offset 0）から読み直すことを検証。
  it('resets the page when selecting another stream', async () => {
    const large = { ...artifact, byte_length: MANAGED_OUTPUT_PAGE_BYTES * 2 };
    const other = {
      ...artifact,
      id: 'artifact-2',
      stream_role: 'stderr' as const,
    };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, artifacts: [large, other] },
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockImplementation(async (_session, id) => ({
      artifact: id === large.id ? large : other,
      access: { can_read_content: true },
    }));
    vi.mocked(reader.readRange).mockImplementation(
      async (a, _offset, length) =>
        a.id === other.id
          ? new TextEncoder().encode('other')
          : new Uint8Array(length).fill(65),
    );
    await render();
    await click('Next page');
    await click('stderr · 5 B');
    expect(reader.readRange).toHaveBeenLastCalledWith(
      other,
      0,
      MANAGED_OUTPUT_PAGE_BYTES,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(
      document.body.querySelector('[data-managed-output-bytes]')?.textContent,
    ).toBe('other');
  });
  // 【補足】生の出力を読む権限が無くても、共有されている実行・取得状況の事実（未実行・配信ブロック・
  // 承認済み抜粋のみ）はフィクスチャごとに表示し、readRange やダウンロードは行わないことを検証。
  it.each([
    [notStartedResult, 'Command not executed'],
    [blockedResult, 'Output delivery blocked'],
    [previewOnlyResult, 'approved excerpt'],
  ])(
    'renders shared execution/capture facts when raw access is denied: %s',
    async (fixture, expected) => {
      vi.mocked(reader.getResult).mockResolvedValue({
        result: fixture,
        access: { can_read_content: false },
      });
      vi.mocked(reader.getArtifact).mockResolvedValue({
        artifact,
        access: { can_read_content: false },
      });
      await render();
      expect(document.body.textContent).toContain(expected);
      expect(reader.readRange).not.toHaveBeenCalled();
      expect(reader.downloadArtifact).not.toHaveBeenCalled();
    },
  );
});
