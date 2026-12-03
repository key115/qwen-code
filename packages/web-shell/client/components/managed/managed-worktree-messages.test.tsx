// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { I18nProvider } from '../../i18n';
import { useManagedWorktreeText } from './managed-worktree-messages';

// 【補足】このファイルの役割: managed-worktree-messages.ts の useManagedWorktreeText フックのテスト。
// renderHook で I18nProvider（言語 zh-TW）に包んだ状態でフックを実行し、
// 返される翻訳関数 t が繁体字中国語の文言テーブルを参照することを確認する。

describe('managed worktree copy', () => {
  // 【補足】zh-TW 指定時に簡体字（zh-CN）や英語へフォールバックせず、繁体字の文言が返ることを検証する。
  // 言語コードの前方一致（zh）だけで判定すると簡体字が選ばれてしまう誤りを防ぐための回帰テスト【推測】。
  it('reads the zh-TW table rather than the Simplified or English one', () => {
    const { result } = renderHook(() => useManagedWorktreeText(), {
      wrapper: ({ children }: PropsWithChildren) => (
        <I18nProvider language="zh-TW">{children}</I18nProvider>
      ),
    });
    const t = result.current;
    expect(t('mode')).toBe('會話檔案');
    expect(t('cleanup')).toBe('刪除 worktree 目錄');
    expect(t('unsupported')).toBe('當前部署或執行環境不支援會話 worktree。');
    expect(t('sessionActive')).toBe('請先關閉會話，再刪除它的 worktree。');
  });
});
