import React from 'react';
import ReactDOM from 'react-dom/client';
import '../styles/standalone.css';
import { WebShellWithProviders } from '../index';

// 【補足】このファイルの役割: コンポーザー（入力欄）のレイアウト検証用 E2E ハーネス。
// composer-layout-harness.html から読み込まれ、web-shell.composer.mobile.spec.ts、
// web-shell.composer-simple.spec.ts、utils/emptyMobileComposer.ts などが
// クエリパラメータで表示条件を切り替えて開く。
// 主なクエリ: emptyMobileWelcome / welcomeFooter / customFooter / sessionId /
// composerVariant(simple) / tags(false でタグ無し) / theme(light|dark)。

const params = new URLSearchParams(window.location.search);
const emptyMobileWelcome = params.get('emptyMobileWelcome') === 'true';
const includeWelcomeFooter = params.get('welcomeFooter') !== 'false';
const includeCustomFooter = params.get('customFooter') === 'true';
const sessionId = params.get('sessionId') ?? 'composer-layout-e2e';
const composerVariant =
  params.get('composerVariant') === 'simple' ? 'simple' : undefined;
// 【補足】入力欄の上部に並べるタグ（チップ）を 18 個生成する。多数のタグで折り返し・
// はみ出しが起きる状況を再現するため。Array.from({ length }, fn) は長さ指定の配列生成。
const tags = Array.from(
  { length: params.get('tags') === 'false' ? 0 : 18 },
  (_, index) => ({
    id: `table-${index + 1}`,
    label: 'Table',
    value: `analytics_table_${index + 1}`,
  }),
);
// 【補足】emptyMobileWelcome=true の場合はセッション無し（空のウェルカム画面）で、
// ヘッダー/フッターの差し込み描画（render* props）を与える。そうでなければ指定セッションを開く。
// `...(cond ? {...} : {})` は条件付きでプロパティを追加するスプレッド構文の定番パターン。
const sessionProps = emptyMobileWelcome
  ? {
      mobileWelcomeFooterMiddle: true,
      renderWelcomeHeader: () => (
        <div data-e2e-mobile-welcome-header>Welcome header</div>
      ),
      ...(includeWelcomeFooter
        ? {
            renderWelcomeFooter: () => (
              <div data-e2e-mobile-welcome-footer>Welcome footer</div>
            ),
          }
        : {}),
      ...(includeCustomFooter
        ? {
            renderFooter: () => <div data-e2e-custom-footer>Custom footer</div>,
            bottomStatusItems: [
              { id: 'composer-layout-status', label: 'Bottom status item' },
            ],
          }
        : {}),
    }
  : { sessionId };

// 【補足】サイドバーを消した状態で Web Shell を描画する。composerInput は宣言的に与える
// 入力欄の値（ここではタグ）で、composerInputVersion はその値を再適用するためのキー
// （値を増やすと同じ内容でも再度流し込まれる）。
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <WebShellWithProviders
      baseUrl={window.location.origin}
      sidebar={false}
      composerVariant={composerVariant}
      theme={
        params.get('theme') === 'light'
          ? 'light'
          : params.get('theme') === 'dark'
            ? 'dark'
            : undefined
      }
      composerInput={{ tags, tagPlacement: 'top' }}
      composerInputVersion={1}
      renderComposerTagTooltip={({ tag }) => `Details for ${tag.value}`}
      {...sessionProps}
    />
  </React.StrictMode>,
);
