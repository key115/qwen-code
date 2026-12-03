import React, { useState } from 'react';
import ReactDOM from 'react-dom/client';
import '../styles/standalone.css';
import { WebShellWithProviders } from '../index';

// 【補足】このファイルの役割: サイドバー（ナビゲーションレール）の構成バリエーションを検証する
// E2E ハーネス。navigation-rail-harness.html から読み込まれ、web-shell.navigation-rail.spec.ts
// をはじめ footer-overflow / live-navigation / minimal-navigation / tabs-indicator など
// 多数の spec が使う。クエリパラメータの「有無」（params.has）だけで構成を切り替える:
//   - disabled → サイドバー無し / default → props 省略（既定構成）
//   - single / split-only / minimal / plugin-only / rich-footer → primaryNav・footer の項目セット違い
//   - custom → ホスト独自のブランド・ナビ・フッターを render 関数で差し込む
//   - narrow / split-only → ホスト側コンテナ幅を 560px / 800px に制限
//   - hide-workspace-ui / hide-source-switch / hide-branding / hide-compact-branding / live / locked / light
// テーマは onThemeChange で state を更新し、サイドバーのテーマ切り替え操作が反映されるようにする。

const params = new URLSearchParams(location.search);
// 【補足】ホスト側コンテナ（data-testid="host-shell"）の中に Web Shell を置き、埋め込み時の
// 幅制約の下でサイドバーがどう折りたたまれるかを確認できるようにしている。
function Harness() {
  const custom = params.has('custom');
  const [theme, setTheme] = useState<'dark' | 'light'>(
    params.has('light') ? 'light' : 'dark',
  );
  return (
    <div style={{ padding: 24, height: '100vh', boxSizing: 'border-box' }}>
      <div
        data-testid="host-shell"
        style={{
          width: params.has('narrow')
            ? 560
            : params.has('split-only')
              ? 800
              : '100%',
          height: '100%',
          maxWidth: '100%',
        }}
      >
        <WebShellWithProviders
          language="en-US"
          theme={theme}
          onThemeChange={setTheme}
          composerToolbarActions={
            params.has('hide-workspace-ui')
              ? ['approvalMode', 'model']
              : undefined
          }
          lockWorkspaceCwd={
            params.has('locked') ? '/tmp/qwen-web-shell-e2e' : undefined
          }
          sidebar={
            params.has('disabled')
              ? false
              : params.has('default')
                ? undefined
                : {
                    hideProjectHeader: params.has('hide-workspace-ui'),
                    showSessionSourceSwitch: !params.has('hide-source-switch'),
                    branding: params.has('hide-branding')
                      ? false
                      : params.has('hide-compact-branding')
                        ? { hideWhenCompact: true }
                        : undefined,
                    primaryNav: {
                      items:
                        params.has('single') ||
                        params.has('split-only') ||
                        params.has('minimal') ||
                        params.has('rich-footer')
                          ? ['newTask']
                          : params.has('plugin-only')
                            ? ['newTask', 'plugins']
                            : [
                                'newTask',
                                'plugins',
                                'channels',
                                'live',
                                'scheduledTasks',
                                'workflows',
                                'goals',
                                'managed',
                              ],
                    },
                    footer: {
                      items: params.has('rich-footer')
                        ? [
                            'settings',
                            'version',
                            'theme',
                            'sessionsOverview',
                            'workspacesOverview',
                            'splitView',
                            'daemonStatus',
                            'localFiles',
                            'desktopRelay',
                            'collapse',
                          ]
                        : params.has('minimal')
                          ? ['settings', 'theme', 'daemonStatus', 'collapse']
                          : params.has('split-only')
                            ? ['splitView', 'collapse']
                            : params.has('single') || params.has('plugin-only')
                              ? ['collapse']
                              : [
                                  'settings',
                                  'update',
                                  'version',
                                  'theme',
                                  'sessionsOverview',
                                  'splitView',
                                  'daemonStatus',
                                  'localFiles',
                                  'collapse',
                                ],
                    },
                    showLive: params.has('live'),
                    ...(custom
                      ? {
                          branding: { render: () => <div>Host brand</div> },
                          primaryNav: {
                            items: params.has('single')
                              ? ['newTask']
                              : ['newTask', 'plugins'],
                            render: () => <button>Host navigation</button>,
                          },
                          footer: {
                            items: params.has('single')
                              ? ['collapse']
                              : ['settings', 'collapse'],
                            render: () => <button>Host footer</button>,
                          },
                        }
                      : {}),
                  }
          }
        />
      </div>
    </div>
  );
}
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Harness />
  </React.StrictMode>,
);
