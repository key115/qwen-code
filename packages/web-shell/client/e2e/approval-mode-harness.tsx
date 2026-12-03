import React, { useEffect, useState } from 'react';
import ReactDOM from 'react-dom/client';
import type { WebShellProps } from '../App';
import '../styles/standalone.css';

// 【補足】このファイルの役割: Playwright E2E 用のハーネス（テスト専用ページ）。
// approval-mode-harness.html から読み込まれ、Web Shell 本体（WebShellWithProviders）を
// クエリパラメータで指定した allowedApprovalModes（選択可能な実行/承認モード）付きで描画する。
// web-shell.approval-mode-allowlist.spec.ts が `/e2e/approval-mode-harness.html?...` を開き、
// window に 'approval-modes-change' カスタムイベントを投げてモード一覧を実行中に差し替える。
// 通信先のデーモンは spec 側の mockDaemon（utils/mockDaemon.ts）でモックされる。

// 【補足】URL のクエリ（?allowed=...&split=...&plan=...&sessionId=...）で描画条件を切り替える。
const params = new URLSearchParams(window.location.search);
// 【補足】import 先を変数に入れて動的 import（await import(...)）する。
// 直後の `@vite-ignore` は「静的解析できない動的 import」に対する Vite の警告を抑止する指示。
// トップレベル await は ESM モジュールでのみ使える（Java には無い構文）。
const indexEntry = '../index.tsx';
const { WebShellWithProviders } = await import(/* @vite-ignore */ indexEntry);
const splitSessionIds = params.get('split')?.split(',');
document.documentElement.classList.add('theme-dark', 'dark');

// 【補足】ハーネス本体のコンポーネント。初期値はクエリ `allowed`（カンマ区切り）から作り、
// 未指定なら undefined（＝ Web Shell の既定設定に従う）にする。
// `!` は非 null アサーション（TypeScript の型上だけの宣言で、実行時チェックは無い）。
function ApprovalModeHarness() {
  const [allowedApprovalModes, setAllowedApprovalModes] = useState<
    WebShellProps['allowedApprovalModes']
  >(
    params.has('allowed')
      ? (params.get('allowed')!.split(',').filter(Boolean) as NonNullable<
          WebShellProps['allowedApprovalModes']
        >)
      : undefined,
  );
  // 【補足】テストから window.dispatchEvent(new CustomEvent('approval-modes-change', { detail }))
  // されたら state を更新し、props 変更時の再描画挙動を検証できるようにする。
  // return で返す関数はアンマウント時のクリーンアップ（リスナー解除）。
  useEffect(() => {
    const update = (event: Event) => {
      setAllowedApprovalModes(
        (event as CustomEvent<WebShellProps['allowedApprovalModes']>).detail,
      );
    };
    window.addEventListener('approval-modes-change', update);
    return () => window.removeEventListener('approval-modes-change', update);
  }, []);
  // 【補足】`??` は左辺が null/undefined のときだけ右辺を使う（Null 合体演算子）。
  // クエリ `plan` があるときだけコンポーザーのツールバーに plan ボタンを並べる。
  return (
    <WebShellWithProviders
      baseUrl={window.location.origin}
      sessionId={params.get('sessionId') ?? 'approval-mode-harness-e2e'}
      workspaceCwd={params.get('workspaceCwd') ?? '/tmp/qwen-web-shell-e2e'}
      theme="dark"
      allowedApprovalModes={allowedApprovalModes}
      splitSessionIds={splitSessionIds}
      composerToolbarActions={
        params.has('plan') ? ['approvalMode', 'plan', 'addMenu'] : undefined
      }
    />
  );
}

// 【補足】#root に React アプリをマウントする。StrictMode は開発時に副作用を二重実行して不具合を炙り出す。
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ApprovalModeHarness />
  </React.StrictMode>,
);
