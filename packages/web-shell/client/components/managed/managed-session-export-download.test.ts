// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { downloadManagedSession } from './managed-session-export';
import type { ManagedAgentProvider } from './managed-agent-provider';

// 【補足】このファイルの役割: セッションのエクスポート（HTML/Markdown ダウンロード）を行う
// downloadManagedSession()（managed-session-export.tsx、ManagedSessionsPage.tsx から呼ばれる）の
// ダウンロード処理部分を jsdom 上で検証する。Web Shell は他アプリに埋め込まれるため、
// ダウンロード用の一時 <a> のクリックがホスト側のリンクルーター（document のクリックハンドラ）に
// 拾われないこと、Blob URL が後で解放されることが要件になる。

// 【補足】各テスト後に偽タイマーと vi.stubGlobal で差し替えたグローバル（URL）を元に戻す。
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// 【補足】検証内容:
//   1. createObjectURL が 1 回だけ呼ばれる（Blob URL を作ってダウンロードする）
//   2. document に登録したホストのルーター（hostRouter）にクリックが届かない
//      （実装側で一時リンクのクリックに stopPropagation を付けているため）
//   3. 一時 <a download> は DOM から除去済み
//   4. setTimeout(…, 0) で遅延実行される revokeObjectURL が、タイマーを進めると呼ばれる
// 【補足】モックの意図: URL を継承したクラスで静的メソッドだけ差し替え（jsdom には createObjectURL が無い）、
// body のキャプチャ段階で preventDefault して jsdom の実ナビゲーションを止めている。
// provider は getSession / exportSnapshot だけを持つ最小の偽物で、`as unknown as` で型を合わせている。
it('keeps an export download out of the embedding host link router and releases its URL', async () => {
  vi.useFakeTimers();
  const createObjectURL = vi.fn().mockReturnValue('blob:managed-export');
  const revokeObjectURL = vi.fn();
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = createObjectURL;
      static override revokeObjectURL = revokeObjectURL;
    },
  );
  const hostRouter = vi.fn((event: Event) => event.preventDefault());
  const preventNavigation = (event: Event) => event.preventDefault();
  document.addEventListener('click', hostRouter);
  document.body.addEventListener('click', preventNavigation, { capture: true });
  const provider = {
    getSession: vi
      .fn()
      .mockResolvedValue({ sessionId: 's', title: 'Title', lastSequence: 0 }),
    exportSnapshot: vi.fn().mockResolvedValue({
      items: [],
      hasMore: false,
      snapshotThroughSequence: 0,
    }),
  } as unknown as ManagedAgentProvider;
  try {
    await downloadManagedSession(
      provider,
      'c',
      's',
      'html',
      new AbortController().signal,
    );
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(hostRouter).not.toHaveBeenCalled();
    expect(document.querySelector('a[download]')).toBeNull();
    await vi.runAllTimersAsync();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:managed-export');
  } finally {
    document.removeEventListener('click', hostRouter);
    document.body.removeEventListener('click', preventNavigation, {
      capture: true,
    });
  }
});
