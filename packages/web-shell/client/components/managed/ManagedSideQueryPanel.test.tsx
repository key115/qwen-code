// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { WebShellLanguage } from '../../i18n';
import { ManagedSideQueryPanel } from './ManagedSideQueryPanel';
import type { useManagedSideQueries } from './use-managed-side-queries';

// 【補足】このファイルの役割: BTW（by the way）サイドクエリ（本筋の会話とは別に追加質問する機能）の
// ダイアログ ManagedSideQueryPanel.tsx のテスト。表示言語ごとに正しいラベル（タイトル・入力欄の
// aria-label）が描画されることを検証する。パネルの呼び出し元は ManagedSessionsPage.tsx。
// テスト対象のラベル表は「言語の並び順（en, zh-CN, zh-TW, ru）でインデックス参照する配列」なので、
// 並びがずれても型エラーにならず、ここでしか検出できない。

// 【補足】React に「act() 環境で動いている」と伝えるフラグ。未設定だと act() 使用時に警告が出る。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let container: HTMLDivElement | undefined;

// 【補足】指定言語の I18nProvider でパネルをマウントし、ダイアログ要素（role="dialog"）を返す。
// sideQueries は useManagedSideQueries フックの戻り値の最小限のスタブ（open: 'btw' で BTW ダイアログを開いた状態）。
// `as unknown as X` は型を強制変換する TypeScript のイディオム（Java の無検査キャストに近い）。
function mount(language: WebShellLanguage) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const sideQueries = {
    open: 'btw',
    identity: {},
    queries: [],
    pending: [],
    automatic: false,
    available: () => true,
    close: () => {},
    create: async () => true,
    setAutomatic: () => {},
  } as unknown as ReturnType<typeof useManagedSideQueries>;
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <ManagedSideQueryPanel sideQueries={sideQueries} interactive />
      </I18nProvider>,
    );
  });
  return document.querySelector('[role="dialog"]');
}

// 【補足】各テスト後にアンマウントして DOM を片付け、テスト間で状態が漏れないようにする。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe('ManagedSideQueryPanel', () => {
  // The table is positional, so a moved index renders a whole other language
  // to every user of that locale without a type error.
  // 日本語訳: ラベル表は位置（インデックス）で参照するため、インデックスがずれると型エラーなしに
  // そのロケールの全ユーザーにまったく別の言語が表示されてしまう。
  // 【補足】it.each で 4 言語分を 1 テストとして回し、ダイアログ本文にタイトルが含まれること、
  // textarea の aria-label が追問プレースホルダーの訳と一致することを検証する。
  // `as const` で各行をリテラル型のタプルにし、引数の型推論を正確にしている。
  it.each([
    ['en', 'BTW', 'Ask a follow-up question'],
    ['zh-CN', 'BTW 追问', '继续追问'],
    ['zh-TW', 'BTW 追問', '繼續追問'],
    ['ru', 'BTW', 'Задать уточняющий вопрос'],
  ] as const)(
    'reads the %s column of the label table',
    (language, title, question) => {
      const dialog = mount(language);
      expect(dialog?.textContent).toContain(title);
      expect(
        dialog?.querySelector('textarea')?.getAttribute('aria-label'),
      ).toBe(question);
    },
  );
});
