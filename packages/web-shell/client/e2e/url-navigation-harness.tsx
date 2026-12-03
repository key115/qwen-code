import React from 'react';
import ReactDOM from 'react-dom/client';
import '../styles/standalone.css';
import { WebShellWithProviders } from '../index';

// 【補足】このファイルの役割: URL ナビゲーション（urlNavigation.basePath 配下でのパス⇔画面の同期）の
// E2E ハーネス。url-navigation-harness.html から読み込まれ、web-shell.url-navigation.spec.ts が使う。
// クエリ `sidebar` で サイドバー設定を切り替える:
//   hidden → false（非表示） / omitted → undefined（props 省略時の既定） /
//   default → { enabled: true } / それ以外 → primaryNav・footer の項目を明示したカスタム構成。

const mode = new URLSearchParams(location.search).get('sidebar');

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <WebShellWithProviders
      urlNavigation={{ basePath: '/agentic-code' }}
      sidebar={
        mode === 'hidden'
          ? false
          : mode === 'omitted'
            ? undefined
            : mode === 'default'
              ? { enabled: true }
              : {
                  enabled: true,
                  primaryNav: {
                    items: ['plugins', 'channels', 'scheduledTasks', 'goals'],
                  },
                  footer: { items: ['settings'] },
                }
      }
      language="en-US"
    />
  </React.StrictMode>,
);
