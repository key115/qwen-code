import React, { useEffect, useState } from 'react';
import ReactDOM from 'react-dom/client';
import '../styles/standalone.css';
import { WebShellWithProviders, WEB_SHELL_SETTING_ITEM_IDS } from '../index';
import type { WebShellSettingItemId } from '../settings';
import type { WebShellTheme } from '../themeContext';
import type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipMount,
} from '../unavailableModels';

// 【補足】このファイルの役割: 設定画面・モデル管理まわりを検証する E2E ハーネス。
// settings-harness.html から読み込まれ、web-shell.settings-exclusions.spec.ts、
// web-shell.model-management.spec.ts、web-shell.unavailable-models.spec.ts、
// web-shell.loading-phrases.spec.ts などが使う。主なクエリ:
//   include / exclude（表示する/隠す設定項目 ID のカンマ区切り）、allowAdd / allowDelete（モデル追加・削除可否）、
//   unavailableModels=1（利用不可モデルの一覧）、unavailableMount=1（その説明ツールチップをホスト DOM で描画）、
//   loadingPhrase（応答待ち中の表示文言）、disableArrowKeyHistory、sidebar=false、theme=light。

const params = new URLSearchParams(window.location.search);
const sessionId = params.get('sessionId') ?? 'settings-harness-e2e';
const theme: WebShellTheme = params.get('theme') === 'light' ? 'light' : 'dark';

// main.tsx owns the <html> theme class on the standalone entry; a harness
// page mounts the shell directly and must apply it itself.
// スタンドアロン版のエントリでは <html> のテーマクラスを main.tsx が管理している。
// ハーネスページはシェルを直接マウントするので、自分でテーマクラスを付ける必要がある。
document.documentElement.classList.add(`theme-${theme}`);
document.documentElement.classList.toggle('dark', theme === 'dark');

// 【補足】カンマ区切りの項目 ID を、既知の設定項目 ID だけに絞って配列化する。
// `(item): item is WebShellSettingItemId => ...` は型ガード（type predicate）で、
// filter 後の配列の型を string[] ではなく WebShellSettingItemId[] に絞り込める（Java には無い仕組み）。
const validIds: ReadonlySet<string> = new Set(WEB_SHELL_SETTING_ITEM_IDS);
const parseItems = (value: string) =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter((item): item is WebShellSettingItemId => validIds.has(item));
const excludeItems = parseItems(params.get('exclude') ?? '');
const includeItems = params.has('include')
  ? parseItems(params.get('include') ?? '')
  : undefined;
const unavailableModels: readonly WebShellUnavailableModel[] | undefined =
  params.get('unavailableModels') === '1'
    ? [
        {
          id: 'qwen-max',
          label: 'Qwen Max',
          tooltip: 'Available on the Pro plan.',
        },
        {
          id: 'gpt-5',
          label: 'GPT-5',
          tooltip: 'Requires an enterprise account.',
        },
      ]
    : undefined;
// 【補足】利用不可モデルのツールチップをホスト側の素の DOM で描画するマウント関数の例。
// コンテナに説明文と「Authorize」ボタンを差し込み、update / dispose を持つハンドルを返す。
const mountUnavailableModelTooltip:
  | WebShellUnavailableModelTooltipMount
  | undefined =
  params.get('unavailableMount') === '1'
    ? (container, info) => {
        const summary = container.ownerDocument.createElement('p');
        summary.style.margin = '0';
        const button = container.ownerDocument.createElement('button');
        button.type = 'button';
        button.textContent = 'Authorize';
        button.style.cssText =
          'appearance:none;border:1px solid var(--border);border-radius:8px;padding:6px 10px;background:transparent;color:var(--foreground);font:inherit;font-size:13px;font-weight:500;cursor:pointer';
        const update = () => {
          summary.textContent = 'Not authorized for the current account.';
        };
        update(info);
        container.replaceChildren(summary, button);
        return {
          update,
          dispose() {
            container.replaceChildren();
          },
        };
      }
    : undefined;

// 【補足】modelManagement（モデル追加・削除の許可）は state で持ち、テストが
// 'model-management-change' カスタムイベントを投げると実行中に差し替わる。
// クエリ未指定の項目は undefined（＝ Web Shell の既定に従う）。
function SettingsHarness() {
  const [modelManagement, setModelManagement] = useState(() => ({
    allowAdd: params.has('allowAdd')
      ? params.get('allowAdd') !== 'false'
      : undefined,
    allowDelete: params.has('allowDelete')
      ? params.get('allowDelete') !== 'false'
      : undefined,
  }));
  useEffect(() => {
    const update = (event: Event) => {
      setModelManagement((event as CustomEvent<typeof modelManagement>).detail);
    };
    window.addEventListener('model-management-change', update);
    return () => window.removeEventListener('model-management-change', update);
  }, []);
  return (
    <WebShellWithProviders
      baseUrl={window.location.origin}
      sessionId={sessionId}
      theme={theme}
      sidebar={params.get('sidebar') === 'false' ? false : undefined}
      settings={{ includeItems, excludeItems }}
      disableArrowKeyHistory={params.get('disableArrowKeyHistory') === 'true'}
      loadingPhrases={
        params.has('loadingPhrase')
          ? () => [params.get('loadingPhrase')!]
          : undefined
      }
      modelManagement={modelManagement}
      unavailableModels={unavailableModels}
      mountUnavailableModelTooltip={mountUnavailableModelTooltip}
    />
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <SettingsHarness />
  </React.StrictMode>,
);
