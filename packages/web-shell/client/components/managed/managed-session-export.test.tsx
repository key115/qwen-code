import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  collectManagedReadingExport,
  renderManagedReadingExport,
  MANAGED_EXPORT_MAX_BYTES,
} from './managed-session-export';
import type {
  ManagedAgentProvider,
  ManagedExportItem,
  ManagedExportPage,
} from './managed-agent-provider';

// 【補足】このファイルの役割: マネージドセッションの会話を HTML / Markdown として書き出すための
// collectManagedReadingExport()（サーバーのエクスポート用スナップショットをページングで取得・整合性検証）と
// renderManagedReadingExport()（読みやすい文書へ描画）（managed-session-export.tsx）を検証する。
// 呼び出し元は downloadManagedSession() 経由の ManagedSessionsPage.tsx。ダウンロード部分は
// managed-session-export-download.test.ts が担当する。
// 重点は (1) ページ間の整合性（同じ水位線 watermark・重複なし・別セッション混入なし・カーソル循環なし）、
// (2) 公開してよい表示用フィールドだけを出力し秘密情報を漏らさないこと、(3) HTML を無害（inert）にすること。

// 【補足】エクスポート項目（アシスタントの完了済みメッセージ 1 件）を作るヘルパー。
// firstSequence / lastSequence はイベント通番の範囲で、スナップショットの水位線との比較に使われる。
const item = (id: string, value = '你好 **world**'): ManagedExportItem => ({
  itemId: id,
  sessionId: 's',
  turnId: 't',
  type: 'message',
  role: 'assistant',
  status: 'completed',
  content: [
    {
      partId: id,
      type: 'output_text',
      text: value,
      firstSequence: 1,
      lastSequence: 2,
    },
  ],
  attributes: {},
  firstSequence: 1,
  lastSequence: 2,
  createdAt: 1,
  updatedAt: 2,
});
// 【補足】偽プロバイダー。getSession は lastSequence = watermark（エクスポート開始時点の水位線）を返し、
// exportSnapshot は呼ばれるたびに pages の先頭を 1 つずつ取り出して返す（shift）。
function provider(pages: ManagedExportPage[], watermark = 2) {
  return {
    getSession: vi.fn().mockResolvedValue({
      sessionId: 's',
      title: 'Title',
      lastSequence: watermark,
    }),
    exportSnapshot: vi.fn().mockImplementation(async () => pages.shift()),
  } as unknown as ManagedAgentProvider;
}
// 【補足】偽タイマーを使ったテストの後に実タイマーへ戻す。
afterEach(() => vi.useRealTimers());
describe('Managed reading exports', () => {
  // 【補足】live 方式（exportConsistency: 'live'）では、スナップショットの水位線が追いつくのを待たず、
  // 所属判定の境界（membership bound: firstSequence が水位線以下）を満たす項目なら、その後に更新された
  // 本文（lastSequence 9）もそのまま書き出すことを検証する。出力には「Live export range」の注記が付く。
  it('exports live bodies updated after the membership bound without waiting for a snapshot', async () => {
    const first = item('first');
    const second = {
      ...item('second', 'updated live'),
      firstSequence: 2,
      lastSequence: 9,
    };
    const api = {
      ...provider(
        [
          {
            items: [first],
            hasMore: true,
            nextCursor: 'next',
            snapshotThroughSequence: 3,
          },
          { items: [second], hasMore: false, snapshotThroughSequence: 3 },
        ],
        3,
      ),
      exportConsistency: 'live' as const,
    };
    const data = await collectManagedReadingExport(
      api,
      'c',
      's',
      new AbortController().signal,
    );
    expect(api.exportSnapshot).toHaveBeenCalledTimes(2);
    expect(data.consistency).toBe('live');
    expect(data.blocks.map((block) => block.text)).toContain('updated live');
    expect(renderManagedReadingExport(data, 'md')).toContain(
      'Live export range: 3',
    );
    expect(renderManagedReadingExport(data, 'html')).toContain(
      'Live export range',
    );
  });

  // 【補足】live 方式でも整合性ガードは維持されることを検証する。水位線より後に作られた項目・
  // 重複 ID・別セッションの項目・ページ間で異なる水位線・最終ページなのに hasMore が true（同じカーソルの循環）
  // のいずれも 'invalid_export_snapshot' で拒否する。
  it.each(['future membership', 'duplicate', 'scope', 'range', 'cursor'])(
    'keeps the live export guard for %s',
    async (violation) => {
      const first = {
        items: [item('first')],
        hasMore: true,
        nextCursor: 'next',
        snapshotThroughSequence: 3,
      };
      const second = {
        items: [item('second')],
        hasMore: false,
        nextCursor: 'next',
        snapshotThroughSequence: 3,
      };
      if (violation === 'future membership') second.items[0]!.firstSequence = 4;
      if (violation === 'duplicate') second.items[0]!.itemId = 'first';
      if (violation === 'scope') second.items[0]!.sessionId = 'other';
      if (violation === 'range') second.snapshotThroughSequence = 4;
      if (violation === 'cursor') second.hasMore = true;
      const api = {
        ...provider([first, second], 3),
        exportConsistency: 'live' as const,
      };
      await expect(
        collectManagedReadingExport(
          api,
          'c',
          's',
          new AbortController().signal,
        ),
      ).rejects.toThrow('invalid_export_snapshot');
    },
  );

  // 【補足】nextCursor を辿って 2 ページ目を取得すること、HTML 出力では script タグをエスケープし、
  // CSP（default-src）を付け、外部画像を読み込まない（追跡や攻撃を防ぐ無害な HTML）こと、
  // 一方 Markdown 出力は元の Markdown ソースをそのまま保持することを検証する。
  it('collects immutable pages for inert HTML and original Markdown source', async () => {
    const api = provider([
      {
        items: [
          item(
            '1',
            '<script>alert(1)</script>\n\n![remote](https://example.com/a.png)',
          ),
        ],
        hasMore: true,
        nextCursor: 'page2',
        snapshotThroughSequence: 2,
      },
      { items: [item('2')], hasMore: false, snapshotThroughSequence: 2 },
    ]);
    const data = await collectManagedReadingExport(
      api,
      'c',
      's',
      new AbortController().signal,
    );
    expect(api.exportSnapshot).toHaveBeenLastCalledWith(
      's',
      expect.objectContaining({ cursor: 'page2' }),
    );
    expect(data.blocks).toHaveLength(2);
    const html = renderManagedReadingExport(data, 'html');
    expect(html).toContain('你好');
    expect(html).toContain('default-src');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('src="https:');
    expect(html).not.toContain('example.com/a.png');
    const markdown = renderManagedReadingExport(data, 'md');
    expect(markdown).toContain('你好 **world**');
    expect(markdown).toContain('<script>alert(1)</script>');
    expect(markdown).toContain('![remote](https://example.com/a.png)');
  });
  // 【補足】スナップショット方式では、開始時に取得したセッションの lastSequence（2）にスナップショットが
  // 追いつくまで 1 秒間隔で再取得し、古い末尾のまま書き出さないことを検証する。
  // advanceTimersByTimeAsync で偽タイマーを 1 秒進め、2 回目の取得（水位線 2）が使われることを確認する。
  it('waits for the captured watermark instead of exporting a stale tail', async () => {
    vi.useFakeTimers();
    const api = provider([
      { items: [], hasMore: false, snapshotThroughSequence: 1 },
      { items: [item('1')], hasMore: false, snapshotThroughSequence: 2 },
    ]);
    const result = collectManagedReadingExport(
      api,
      'c',
      's',
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect((await result).snapshotThroughSequence).toBe(2);
  });
  // 【補足】サーバー側のスナップショット生成（materialization）が 30 秒以内に追いつかなければ
  // 'export_not_ready' で失敗することを検証する。先に catch を付けた rejected を作っておくのは、
  // タイマーを進める間に未処理の Promise 拒否（unhandled rejection）が出ないようにするため。
  it('fails after 30 seconds if materialization never catches up', async () => {
    vi.useFakeTimers();
    const api = provider([]);
    vi.mocked(api.exportSnapshot!).mockResolvedValue({
      items: [],
      hasMore: false,
      snapshotThroughSequence: 1,
    });
    const result = collectManagedReadingExport(
      api,
      'c',
      's',
      new AbortController().signal,
    );
    const rejected = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await rejected).toMatchObject({ message: 'export_not_ready' });
  });
  // 【補足】スナップショット方式で、ページ間の水位線の不一致・別セッションの項目・重複 ID・
  // 同じカーソルの循環があれば 'invalid_export_snapshot' で拒否することを検証する。
  it.each(['watermark', 'identity', 'duplicate', 'cursor'])(
    'rejects inconsistent %s pages',
    async (mode) => {
      const first = {
        items: [item('1')],
        hasMore: true,
        nextCursor: 'next',
        snapshotThroughSequence: 2,
      };
      const second = {
        items: [item('2')],
        hasMore: false,
        nextCursor: undefined as string | undefined,
        snapshotThroughSequence: 2,
      };
      if (mode === 'watermark') second.snapshotThroughSequence = 3;
      if (mode === 'identity') second.items[0]!.sessionId = 'other';
      if (mode === 'duplicate') second.items[0]!.itemId = '1';
      if (mode === 'cursor') {
        second.hasMore = true;
        second.nextCursor = 'next';
      }
      await expect(
        collectManagedReadingExport(
          provider([first, second]),
          'c',
          's',
          new AbortController().signal,
        ),
      ).rejects.toThrow('invalid_export_snapshot');
    },
  );
  // 【補足】許可された表示用フィールドだけを出力することを検証する: ラスター画像の添付（data URL）、
  // 添付テキスト、ツールの公開タイトル、引数が含まれない旨の注記、ISO 形式の時刻、切り詰め済みプレビューの注記。
  // credential / storageRef / receipt といった秘密・内部参照（SECRET / PRIVATE）は出力に現れない。
  it('exports only approved public presentation fields, raster attachments and explicit truncation', async () => {
    const image = item('1');
    image.role = 'user';
    image.attributes = {
      inputAttachments: [
        { type: 'image', mimeType: 'image/png', data: 'YQ==' },
        {
          type: 'resource',
          resource: {
            uri: 'managed-input:///hello.txt',
            text: 'attached text',
          },
        },
      ],
      credential: 'SECRET',
      storageRef: 'PRIVATE',
    };
    const tool = item('2');
    tool.type = 'tool_call';
    tool.content = [];
    tool.attributes = {
      kind: 'tool_call',
      toolCallId: 'call',
      callId: 'call',
      title: 'Public shell title',
      name: 'run_shell_command',
      status: 'completed',
      sourceSequence: 2,
      result: {
        preview: { text: 'preview', truncated: true },
        storageRef: 'PRIVATE',
      },
      receipt: 'SECRET',
    };
    const data = await collectManagedReadingExport(
      provider([
        { items: [image, tool], hasMore: false, snapshotThroughSequence: 2 },
      ]),
      'c',
      's',
      new AbortController().signal,
    );
    const html = renderManagedReadingExport(data, 'html');
    expect(html).toContain('data:image/png;base64,YQ==');
    expect(html).toContain('attached text');
    expect(html).toContain('Public shell title');
    expect(html).toContain('Arguments not included in this public snapshot');
    expect(html).toContain('1970-01-01T00:00:00.001Z');
    expect(html).toContain('Truncated preview');
    expect(renderManagedReadingExport(data, 'md')).toContain('preview');
    expect(html).not.toContain('SECRET');
    expect(html).not.toContain('PRIVATE');
  });
  // 【補足】ツールの引数や結果プレビューが公開スナップショットに無い場合、完全な記録であるかのように
  // 見せず「含まれていない」旨を明記すること、属性に紛れた input / output の生データは出力しないことを
  // HTML / Markdown の両形式で検証する。
  it('marks unavailable tool details instead of implying a complete transcript', async () => {
    const tool = item('1');
    tool.type = 'tool_call';
    tool.content = [];
    tool.attributes = {
      name: 'read_file',
      title: 'Read README',
      status: 'completed',
      callId: 'read-call',
      sourceSequence: 2,
      input: { secret: 'PRIVATE' },
      output: 'SECRET',
    };
    const data = await collectManagedReadingExport(
      provider([{ items: [tool], hasMore: false, snapshotThroughSequence: 2 }]),
      'c',
      's',
      new AbortController().signal,
    );
    for (const format of ['html', 'md'] as const) {
      const output = renderManagedReadingExport(data, format);
      expect(output).toContain('Read README');
      expect(output).toContain(
        'Arguments not included in this public snapshot',
      );
      expect(output).toContain(
        'Result preview not included in this public snapshot',
      );
      expect(output).not.toContain('PRIVATE');
      expect(output).not.toContain('SECRET');
    }
  });
  // 【補足】公開された推論（reasoning）パートと最終回答（output_text）を見出しで区別し、推論が先に並ぶこと、
  // 推論だけの項目は role 'reasoning' のブロックになることを検証する。
  it('distinguishes public reasoning parts from the final assistant answer', async () => {
    const mixed = item('mixed', 'FINAL_ANSWER');
    mixed.content.unshift({
      partId: 'thought',
      type: 'reasoning',
      text: 'PUBLIC_THOUGHT',
      firstSequence: 1,
      lastSequence: 2,
    });
    const thought = item('thought-only', 'ONLY_THOUGHT');
    thought.content[0]!.type = 'reasoning';
    const data = await collectManagedReadingExport(
      provider([
        { items: [mixed, thought], hasMore: false, snapshotThroughSequence: 2 },
      ]),
      'c',
      's',
      new AbortController().signal,
    );
    expect(data.blocks[1]!.role).toBe('reasoning');
    for (const format of ['html', 'md'] as const) {
      const output = renderManagedReadingExport(data, format);
      expect(output).toContain('Public reasoning');
      expect(output).toContain('Assistant answer');
      expect(output).toContain('PUBLIC_THOUGHT');
      expect(output).toContain('FINAL_ANSWER');
      expect(output).toContain('ONLY_THOUGHT');
      expect(output.indexOf('PUBLIC_THOUGHT')).toBeLessThan(
        output.indexOf('FINAL_ANSWER'),
      );
    }
  });
  // 【補足】2 ページ目の取得でカーソル期限切れ（cursor_expired）になったら、取得済みの 1 ページ目だけで
  // 不完全な記録を出力せず、エラーをそのまま伝えることを検証する。
  it('propagates cursor expiry without downloading a partial transcript', async () => {
    const api = provider([]);
    vi.mocked(api.exportSnapshot!)
      .mockResolvedValueOnce({
        items: [item('1')],
        hasMore: true,
        nextCursor: 'next',
        snapshotThroughSequence: 2,
      })
      .mockRejectedValueOnce(new Error('cursor_expired'));
    await expect(
      collectManagedReadingExport(api, 'c', 's', new AbortController().signal),
    ).rejects.toThrow('cursor_expired');
    expect(api.exportSnapshot).toHaveBeenCalledTimes(2);
    expect(api.exportSnapshot).toHaveBeenLastCalledWith(
      's',
      expect.objectContaining({ cursor: 'next' }),
    );
  });
  // 【補足】描画結果が上限 MANAGED_EXPORT_MAX_BYTES（32 MiB）を超える場合は 'export_too_large' で拒否することを検証する。
  // `as never` はテストに不要なセッション項目を省略するための型チェック回避。
  it('rejects oversized output', () => {
    expect(() =>
      renderManagedReadingExport(
        {
          session: { title: 'title', sessionId: 's' } as never,
          exportedAt: 'now',
          snapshotThroughSequence: 1,
          blocks: [
            {
              role: 'assistant',
              text: 'x'.repeat(MANAGED_EXPORT_MAX_BYTES),
              images: [],
            },
          ],
        },
        'md',
      ),
    ).toThrow('export_too_large');
  });
});
