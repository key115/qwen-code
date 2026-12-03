/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: VS Code 拡張の Webview（サイドバーのチャット画面）で、
// 未ログイン時に表示する「はじめに（オンボーディング）」画面の React コンポーネント。
// - EmbeddedApp.tsx が authenticated === false のときに、Web Shell の代わりに描画する。
// - 「Get started」ボタンで onGetStarted（EmbeddedApp の openAuthentication()）を呼び、認証フローを開始する。
// - Qwen サブスクリプションのログイン中は children に QwenSubscriptionPanel が渡され、
//   ボタンの代わりにそのパネルを同じ枠の中に表示する（見た目の枠を共通化するため）。
// 色は `var(--vscode-*)` の CSS 変数を使うので、VS Code のテーマ（ライト/ダーク等）に自動追従する。
import type { CSSProperties, ReactNode } from 'react';
// eslint-disable-next-line import/no-internal-modules -- bundle the extension icon into the webview
import iconUrl from '../../../assets/icon.png';
import type { ChromeStrings } from '../strings.js';

// 【補足】props（Java でいうコンストラクタ引数のようなもの）の定義。
// - connecting: 認証処理中なら true。ボタンを無効化しスピナーを出す。
// - error: 認証失敗時のメッセージ。あれば role="alert" で表示（スクリーンリーダーにも通知される）。
// - t: UI 文言の翻訳関数（strings.ts の createChromeStrings() が生成）。
// - onGetStarted: ボタン押下時のコールバック。
// - children: 指定されるとボタン部分の代わりに表示する中身（サブスクリプションのログインパネル）。
//   `?` はオプショナル（省略可能）を表す。
interface QwenOnboardingProps {
  connecting: boolean;
  error?: string;
  t: ChromeStrings;
  onGetStarted: () => void;
  children?: ReactNode;
}

// 【補足】ボタンの共通スタイル。色・カーソルは connecting 状態で変わるため、
// 描画時にスプレッド構文（`...BUTTON_STYLE`）で展開してから上書きする。
const BUTTON_STYLE: CSSProperties = {
  display: 'inline-flex',
  width: '100%',
  minHeight: 32,
  alignItems: 'center',
  justifyContent: 'center',
  gap: 8,
  padding: '6px 12px',
  border: '1px solid transparent',
  borderRadius: 4,
  font: 'inherit',
  fontWeight: 600,
};

export function QwenOnboarding({
  connecting,
  error,
  t,
  onGetStarted,
  children,
}: QwenOnboardingProps) {
  // 【補足】レイアウト: 外側の div が縦横中央寄せ＋スクロール可能な領域、内側が幅最大 300px のカード。
  // children があればそれを左寄せで表示し、なければ「開始」ボタン（＋エラー表示）を出す。
  // スピナーのアニメーション 'qwen-vscode-spin' の @keyframes は EmbeddedApp.tsx 側で定義している。
  return (
    <div
      style={{
        display: 'flex',
        minWidth: 0,
        minHeight: 0,
        flex: '1 1 auto',
        alignItems: 'stretch',
        justifyContent: 'center',
        overflowY: 'auto',
        padding: 24,
        color: 'var(--vscode-foreground)',
      }}
    >
      <div
        style={{
          display: 'flex',
          width: 'min(100%, 300px)',
          flexShrink: 0,
          marginBlock: 'auto',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 14,
          textAlign: 'center',
        }}
      >
        <img
          src={iconUrl}
          alt="Qwen Code"
          width={48}
          height={48}
          style={{ objectFit: 'contain' }}
        />
        <div>
          <div style={{ fontSize: 17, fontWeight: 600 }}>
            {t('onboarding.title')}
          </div>
          <div
            style={{
              marginTop: 5,
              color: 'var(--vscode-descriptionForeground)',
              fontSize: 12,
              lineHeight: 1.5,
            }}
          >
            {t('onboarding.subtitle')}
          </div>
        </div>
        {children ? (
          <div style={{ width: '100%', textAlign: 'left' }}>{children}</div>
        ) : (
          <>
            <div
              style={{
                boxSizing: 'border-box',
                width: '100%',
                padding: 14,
                border:
                  '1px solid var(--vscode-widget-border, var(--vscode-panel-border))',
                borderRadius: 6,
                background: 'var(--vscode-editorWidget-background)',
              }}
            >
              <button
                type="button"
                disabled={connecting}
                onClick={onGetStarted}
                style={{
                  ...BUTTON_STYLE,
                  background: connecting
                    ? 'var(--vscode-button-secondaryBackground)'
                    : 'var(--vscode-button-background)',
                  color: connecting
                    ? 'var(--vscode-button-secondaryForeground)'
                    : 'var(--vscode-button-foreground)',
                  cursor: connecting ? 'wait' : 'pointer',
                  opacity: connecting ? 0.75 : 1,
                }}
              >
                {connecting && (
                  <span
                    aria-hidden="true"
                    style={{
                      width: 13,
                      height: 13,
                      border: '2px solid currentColor',
                      borderTopColor: 'transparent',
                      borderRadius: '50%',
                      animation: 'qwen-vscode-spin 0.8s linear infinite',
                    }}
                  />
                )}
                {connecting ? t('onboarding.connecting') : t('onboarding.cta')}
              </button>
              {error && (
                <div
                  role="alert"
                  style={{
                    marginTop: 10,
                    color: 'var(--vscode-errorForeground)',
                    fontSize: 11,
                    lineHeight: 1.45,
                    textAlign: 'left',
                  }}
                >
                  {error}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
