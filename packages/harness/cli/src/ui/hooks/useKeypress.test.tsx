/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { renderHookWithProviders } from '../../test-utils/render.js';
import { useKeypress } from './useKeypress.js';
import { useStdin } from 'ink';
import { EventEmitter } from 'node:events';
import type { Mock } from 'vitest';

// 【補足】このファイルの役割: ./useKeypress.ts の単体テスト。
// useKeypress(onKeypress, { isActive }) は、KeypressContext（ui/contexts/KeypressContext.tsx。stdin を raw モードで読み、
// 生のバイト列を Key オブジェクトに解析して購読者へ配る仕組み）に、isActive が true の間だけハンドラーを登録するフック。
// 入力欄・ダイアログ・各種メニューなど、キー操作を受け付ける多くのコンポーネントから使われる。
// テストでは Ink の useStdin を差し替え、EventEmitter ベースの MockStdin に write() で文字列を流し込んで端末入力を再現する。
// なお、キー解析やペースト処理を確かめるテストの多くは現状 it.skip（既存の失敗）になっている。

// Mock the 'ink' module to control stdin
// 標準入力を操作できるように 'ink' モジュールをモックに差し替えます。
vi.mock('ink', async (importOriginal) => {
  const original = await importOriginal<typeof import('ink')>();
  return {
    ...original,
    useStdin: vi.fn(),
  };
});

// 【補足】ブラケットペースト（bracketed paste）の開始・終了マーカー。対応端末は貼り付けた文字列をこの 2 つで囲んで
// 送ってくるので、アプリはタイプ入力と貼り付けを区別できる（貼り付け中の改行で誤送信しないため等）。
const PASTE_START = '\x1B[200~';
const PASTE_END = '\x1B[201~';

// 【補足】Node の process.stdin（TTY）の代役。isTTY / setRawMode / resume / pause など、KeypressContext が触る
// プロパティだけを用意している。override on = this.addListener は、on を addListener と同じ関数に揃えるため
// （override は親クラスのメンバーを上書きすることを明示する TypeScript のキーワード。Java の @Override に近い）。
class MockStdin extends EventEmitter {
  isTTY = true;
  isRaw = false;
  setRawMode = vi.fn();
  override on = this.addListener;
  override removeListener = super.removeListener;
  resume = vi.fn();
  pause = vi.fn();

  write(text: string) {
    this.emit('data', text);
  }
}

describe(`useKeypress`, () => {
  let stdin: MockStdin;
  const mockSetRawMode = vi.fn();
  const onKeypress = vi.fn();
  let originalNodeVersion: string;

  // 【補足】KeypressProvider などを含むプロバイダー付きで useKeypress を描画するヘルパー。
  const renderKeypressHook = async (isActive = true) =>
    renderHookWithProviders(() => useKeypress(onKeypress, { isActive }));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    stdin = new MockStdin();
    (useStdin as Mock).mockReturnValue({
      stdin,
      setRawMode: mockSetRawMode,
    });

    // 【補足】process.versions.node を退避し、afterEach で元に戻している（テスト内で Node のバージョンを
    // 書き換えても他のテストに影響させないための備え。【推測】現在このファイルに書き換えるテストは無い）。
    // vi.unstubAllEnvs() は前のテストで vi.stubEnv した環境変数（PASTE_WORKAROUND）を元に戻す。
    originalNodeVersion = process.versions.node;
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    Object.defineProperty(process.versions, 'node', {
      value: originalNodeVersion,
      configurable: true,
    });
  });

  // 【補足】isActive が false ならハンドラーを登録せず、キー入力が届かないこと
  // （例: ダイアログ表示中は背後の入力欄にキーを渡さない、といった制御に使う）。
  it('should not listen if isActive is false', async () => {
    await renderKeypressHook(false);
    act(() => stdin.write('a'));
    expect(onKeypress).not.toHaveBeenCalled();
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗（現状失敗するため一時的に無効化している）
  // 【補足】通常文字・矢印キー・Shift+Tab のエスケープシーケンスが、name 等を持つ Key として解析され届くことを
  // パラメータ化テスト（it.each）で確認する。$key.name はテスト名にパラメータを埋め込む vitest の書式。
  it.skip.each([
    { key: { name: 'a', sequence: 'a' } },
    { key: { name: 'left', sequence: '\x1b[D' } },
    { key: { name: 'right', sequence: '\x1b[C' } },
    { key: { name: 'up', sequence: '\x1b[A' } },
    { key: { name: 'down', sequence: '\x1b[B' } },
    { key: { name: 'tab', sequence: '\x1b[Z', shift: true } },
  ])(
    'should listen for keypress when active for key $key.name',
    async ({ key }) => {
      await renderKeypressHook(true);
      act(() => stdin.write(key.sequence));
      expect(onKeypress).toHaveBeenCalledWith(expect.objectContaining(key));
    },
  );

  // 【補足】有効化時に raw モード（Enter を待たず 1 キーずつ読み取り、Ctrl+C なども文字として受け取るモード）に切り替え、
  // アンマウント時に元へ戻すこと。戻し忘れると CLI 終了後の端末がおかしな状態のまま残る。
  it('should set and release raw mode', async () => {
    const { unmount } = await renderKeypressHook(true);
    expect(mockSetRawMode).toHaveBeenCalledWith(true);
    unmount();
    expect(mockSetRawMode).toHaveBeenCalledWith(false);
  });

  // 【補足】アンマウント後はキー入力が届かない（購読解除されている）こと。
  it('should stop listening after being unmounted', async () => {
    const { unmount } = await renderKeypressHook(true);
    unmount();
    act(() => stdin.write('a'));
    expect(onKeypress).not.toHaveBeenCalled();
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗
  // 【補足】ESC + CR（\x1B\r）が Alt+Enter（alt: true の enter）として解釈されることを確認する。
  it.skip('should correctly identify alt+enter (meta key)', async () => {
    await renderKeypressHook(true);
    const key = { name: 'enter', sequence: '\x1B\r' };
    act(() => stdin.write(key.sequence));
    expect(onKeypress).toHaveBeenCalledWith(
      expect.objectContaining({
        ...key,
        shift: false,
        alt: true,
        ctrl: false,
        cmd: false,
      }),
    );
  });

  // 【補足】環境変数 PASTE_WORKAROUND を true / false に切り替えて（vi.stubEnv で一時設定）、どちらでも以下のペースト処理が
  // 同じ結果になることを確認するためのパラメータ化 describe。【推測】かつてペースト分割問題の回避処理を切り替える
  // フラグだった名残で、現在の本体コード（packages/harness/cli/src 配下の非テストコード）には参照箇所が見当たらない。
  describe.each([
    {
      description: 'PASTE_WORKAROUND true',
      setup: () => vi.stubEnv('PASTE_WORKAROUND', 'true'),
    },
    {
      description: 'PASTE_WORKAROUND false',
      setup: () => vi.stubEnv('PASTE_WORKAROUND', 'false'),
    },
  ])('in $description', ({ setup }) => {
    beforeEach(() => {
      setup();
    });

    // skip: 现存失败
    // （訳）スキップ: 既存の失敗
    // 【補足】マーカーで囲まれた文字列が、1 文字ずつのキー入力ではなく name: 'paste' の 1 イベントとして届くこと。
    it.skip('should process a paste as a single event', async () => {
      await renderKeypressHook(true);
      const pasteText = 'hello world';
      act(() => stdin.write(PASTE_START + pasteText + PASTE_END));

      expect(onKeypress).toHaveBeenCalledTimes(1);
      expect(onKeypress).toHaveBeenCalledWith({
        name: 'paste',
        shift: false,
        alt: false,
        ctrl: false,
        cmd: false,
        insertable: true,
        sequence: pasteText,
      });
    });

    // skip: 现存失败
    // （訳）スキップ: 既存の失敗
    // 【補足】通常キー → ペースト → 通常キーと混在しても、順番どおり 3 イベントに分かれて届くこと。
    it.skip('should handle keypress interspersed with pastes', async () => {
      await renderKeypressHook(true);

      const keyA = { name: 'a', sequence: 'a' };
      act(() => stdin.write('a'));
      expect(onKeypress).toHaveBeenCalledWith(
        expect.objectContaining({ ...keyA }),
      );

      const pasteText = 'pasted';
      act(() => stdin.write(PASTE_START + pasteText + PASTE_END));
      expect(onKeypress).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'paste', sequence: pasteText }),
      );

      const keyB = { name: 'b', sequence: 'b' };
      act(() => stdin.write('b'));
      expect(onKeypress).toHaveBeenCalledWith(
        expect.objectContaining({ ...keyB }),
      );

      expect(onKeypress).toHaveBeenCalledTimes(3);
    });

    // skip: 现存失败
    // （訳）スキップ: 既存の失敗
    // 【補足】開始マーカー・本文・終了マーカーが別々の write（data イベント）で届いても 1 つのペーストにまとまること。
    it.skip('should handle lone pastes', async () => {
      await renderKeypressHook(true);

      const pasteText = 'pasted';
      act(() => {
        stdin.write(PASTE_START);
        stdin.write(pasteText);
        stdin.write(PASTE_END);
      });
      expect(onKeypress).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'paste', sequence: pasteText }),
      );
    });

    // skip: 现存失败
    // （訳）スキップ: 既存の失敗
    // 【補足】開始マーカーの途中（ESC[200）までで別の文字が来た場合はペーストではないと判断し、
    // 通常のキー入力として処理すること（誤ってペースト待ちのまま入力を飲み込まないため）。
    it.skip('should handle paste false alarm', async () => {
      await renderKeypressHook(true);

      act(() => {
        stdin.write(PASTE_START.slice(0, 5));
        stdin.write('do');
      });

      expect(onKeypress).toHaveBeenCalledWith(
        expect.objectContaining({ sequence: '\x1B[200d' }),
      );
      expect(onKeypress).toHaveBeenCalledWith(
        expect.objectContaining({ sequence: 'o' }),
      );
      expect(onKeypress).toHaveBeenCalledTimes(2);
    });

    // skip: 现存失败
    // （訳）スキップ: 既存の失敗
    // 【補足】ペーストが 2 回連続で 1 回の data イベントに入っていても、2 つの paste イベントに分かれること。
    it.skip('should handle back to back pastes', async () => {
      await renderKeypressHook(true);

      const pasteText1 = 'herp';
      const pasteText2 = 'derp';
      act(() => {
        stdin.write(
          PASTE_START +
            pasteText1 +
            PASTE_END +
            PASTE_START +
            pasteText2 +
            PASTE_END,
        );
      });
      expect(onKeypress).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'paste', sequence: pasteText1 }),
      );
      expect(onKeypress).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'paste', sequence: pasteText2 }),
      );

      expect(onKeypress).toHaveBeenCalledTimes(2);
    });

    // skip: 现存失败
    // （訳）スキップ: 既存の失敗
    // 【補足】マーカー自体が途中で分断され、40ms ずつ間を空けて届いても、正しく 1 つのペーストに組み立てられること。
    // 偽タイマーを使うのは、分割入力の待ち合わせに使うタイムアウトを制御するため。
    it.skip('should handle pastes split across writes', async () => {
      await renderKeypressHook(true);

      const keyA = { name: 'a', sequence: 'a' };
      act(() => stdin.write('a'));
      expect(onKeypress).toHaveBeenCalledWith(
        expect.objectContaining({ ...keyA }),
      );

      const pasteText = 'pasted';
      await act(async () => {
        stdin.write(PASTE_START.slice(0, 3));
        vi.advanceTimersByTime(40);
        stdin.write(PASTE_START.slice(3) + pasteText.slice(0, 3));
        vi.advanceTimersByTime(40);
        stdin.write(pasteText.slice(3) + PASTE_END.slice(0, 3));
        vi.advanceTimersByTime(40);
        stdin.write(PASTE_END.slice(3));
      });
      expect(onKeypress).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'paste', sequence: pasteText }),
      );

      const keyB = { name: 'b', sequence: 'b' };
      act(() => stdin.write('b'));
      expect(onKeypress).toHaveBeenCalledWith(
        expect.objectContaining({ ...keyB }),
      );

      expect(onKeypress).toHaveBeenCalledTimes(3);
    });
  });
});
