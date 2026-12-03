// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { I18nProvider } from '../../i18n';
import {
  MANAGED_RECOVERY_MESSAGES_EN,
  useManagedRecoveryText,
} from './managed-recovery-messages';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';

// 【補足】このファイルの役割: セッション回復（recovery）UI の文言フック useManagedRecoveryText()
// （managed-recovery-messages.ts）を、繁体字中国語（zh-TW）設定で検証する。
// 先頭の `@vitest-environment jsdom` は、このテストをブラウザ DOM を模した jsdom 環境で動かす指定。
// renderHook は React フックをテスト用コンポーネント内で実行する @testing-library/react のヘルパーで、
// wrapper で I18nProvider を被せて言語を zh-TW に固定している。

describe('managed recovery copy', () => {
  // 【補足】zh-TW 専用テーブルが使われること、そして全キーの訳に簡体字専用字形
  // （client/test/zh-tw-glyphs.ts の SIMPLIFIED_ONLY_GLYPHS）が混入していないことを検証する。
  // 簡体字テーブルを流用した訳し漏れを検出するため。`${key}: ...` 形式にしているのは失敗時にキー名を表示するため。
  it('reads the zh-TW table, and every entry in it is Traditional', () => {
    const { result } = renderHook(() => useManagedRecoveryText(), {
      wrapper: ({ children }: PropsWithChildren) => (
        <I18nProvider language="zh-TW">{children}</I18nProvider>
      ),
    });
    const t = result.current;
    expect(t('managed.recovery.title')).toBe('會話恢復');
    expect(t('managed.recovery.handoff')).toBe('在新會話繼續');
    for (const key of Object.keys(MANAGED_RECOVERY_MESSAGES_EN) as Array<
      keyof typeof MANAGED_RECOVERY_MESSAGES_EN
    >) {
      expect(`${key}: ${t(key)}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });

  // 【補足】'ended' の説明文が繁体字で訳されていること、および辞書に無い未知キー（unpublished）は
  // 汎用の運用者向け文言（state.operator_required）にフォールバックすることを検証する。
  // 古いフロントエンドが新しいサーバーから未知の回復状態を受け取っても空表示にならないための仕様。
  // `as keyof typeof ...` は型アサーションで、存在しないキーを型チェックを通して渡すために使っている。
  it('translates the ended explanation and falls back in Traditional Chinese', () => {
    const { result } = renderHook(() => useManagedRecoveryText(), {
      wrapper: ({ children }: PropsWithChildren) => (
        <I18nProvider language="zh-TW">{children}</I18nProvider>
      ),
    });
    const t = result.current;
    expect(t('managed.recovery.explanation.ended')).toBe(
      '原會話已關閉。可以檢視保留的記錄，或在新會話繼續。',
    );
    expect(
      t(
        'managed.recovery.explanation.unpublished' as keyof typeof MANAGED_RECOVERY_MESSAGES_EN,
      ),
    ).toBe('原會話需要運維處理');
  });
});
