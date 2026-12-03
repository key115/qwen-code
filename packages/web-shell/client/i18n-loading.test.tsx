// @vitest-environment jsdom

// 【補足】このファイルの役割: Web Shell の翻訳カタログ（言語ごとの文言辞書）が
// 「要求された言語だけ遅延読み込み（lazy load）され、読み込み完了時にマウント済みの
// React コンポーネントが自動で再描画される」ことを検証する統合テスト。
// 対象は client/i18n.tsx の loadLanguage() / getTranslator() / useTranslator()。
// 先頭の `@vitest-environment jsdom` 指定により、Node 上でブラウザ DOM を模した
// jsdom 環境でテストが動く（document.createElement 等が使える）。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { getTranslator, loadLanguage, useTranslator } from './i18n';
import type { WebShellLanguage } from './i18n';

// 【補足】共通セットアップ client/test/setup.ts は i18n-catalogs.js を「全言語を最初から
// 同梱した版（i18n-catalogs.eager.ts）」にモック差し替えしている。このテストは遅延読み込み
// そのものを検証したいので、vi.unmock() で本物の i18n-catalogs.ts（動的 import 版）に戻す。
vi.unmock('./i18n-catalogs.js');

// 【補足】useTranslator() を使う最小のテスト用コンポーネント。
// 言語カタログが読み込まれると useSyncExternalStore 経由で再描画され、表示文言が切り替わる。
// また useTranslator() 内の useEffect が loadLanguage() を呼ぶので、描画するだけで読み込みが始まる。

function Prompt({ language }: { language: WebShellLanguage }) {
  const t = useTranslator(language);
  return <>{t('welcome.prompt')}</>;
}

// 【補足】検証内容（順番に）:
// 1. 英語（en）は最初から同梱済みなので loadLanguage('en') は何も読み込まず undefined を返す。
//    未読み込みの ru / zh-CN / zh-TW は英語にフォールバックする。
// 2. zh-TW を描画すると読み込みが始まる。loadLanguage を 2 回呼んでも同じ Promise が返る
//    （読み込み中の Promise を共有し、多重ダウンロードしない）。完了前の表示はまだ英語。
// 3. 完了後はマウント済みコンポーネントが繁体字中国語に再描画される。読み込み済みなので
//    loadLanguage('zh-TW') は undefined を返し、他言語（ru / zh-CN）は読み込まれていない。
// 4. ru の読み込み中に表示言語を zh-TW に戻しても、ru の完了で表示が ru に化けないこと、
//    その後 ru に切り替えれば読み込み済みのロシア語が即座に表示されることを確認する。
// act() は React の状態更新・effect を確定させてから検証するためのラッパー。
it('loads only requested catalogs and updates a mounted translator', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const english = getTranslator('en')('welcome.prompt');
  try {
    expect(loadLanguage('en')).toBeUndefined();
    expect(getTranslator('ru')('welcome.prompt')).toBe(english);
    expect(getTranslator('zh-CN')('welcome.prompt')).toBe(english);
    expect(getTranslator('zh-TW')('welcome.prompt')).toBe(english);

    act(() => root.render(<Prompt language="zh-TW" />));
    const traditional = loadLanguage('zh-TW');
    expect(traditional).toBeDefined();
    expect(loadLanguage('zh-TW')).toBe(traditional);
    expect(container.textContent).toBe(english);
    await act(async () => {
      await traditional;
    });
    expect(container.textContent).toBe('你想構建什麼？');
    expect(loadLanguage('zh-TW')).toBeUndefined();
    expect(getTranslator('ru')('welcome.prompt')).toBe(english);
    expect(getTranslator('zh-CN')('welcome.prompt')).toBe(english);

    act(() => root.render(<Prompt language="ru" />));
    const russian = loadLanguage('ru');
    expect(russian).toBeDefined();
    act(() => root.render(<Prompt language="zh-TW" />));
    await act(async () => {
      await russian;
    });
    expect(container.textContent).toBe('你想構建什麼？');
    act(() => root.render(<Prompt language="ru" />));
    expect(container.textContent).toBe('Что вы хотите сделать?');
  } finally {
    act(() => root.unmount());
  }
});
