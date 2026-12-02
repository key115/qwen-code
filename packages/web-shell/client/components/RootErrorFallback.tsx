import type { CSSProperties } from 'react';
import type { WebShellLanguage } from '../i18n';

// 【補足】このファイルの役割: 最上位のエラーバウンダリ（error boundary: 子コンポーネントの描画中の
// 例外を捕まえて代替 UI を出す React の仕組み）が表示する、最後の砦のエラー画面。
// 主な呼び出し元: client/main.tsx（スタンドアロン起動時のルート。retryMode='reload' の場合あり）、
// client/ManagedAgentWebShell.tsx、components/WebShellTranscript.tsx、components/artifacts/ArtifactPanel.tsx。
// App 全体が描画できない状況でも表示できるよう、i18n・テーマ・provider に一切依存しない自己完結の実装。

interface RootErrorFallbackProps {
  error: Error;
  onRetry: () => void;
  /** Selects the fallback copy. Defaults to English when omitted. （代替画面の文言の言語を選ぶ。省略時は英語） */
  language?: WebShellLanguage;
  /**
   * What the retry button does, so its label stays honest. Defaults to
   * 'reset' (an in-place boundary retry); 'reload' is for callers whose
   * retry navigates (e.g. the standalone root boundary reloads the page).
   *
   * 日本語
   * 再試行ボタンが実際に何をするか。ボタンのラベルを実際の動作と一致させるために使う。既定値は
   * 'reset'（その場でバウンダリを再試行）。'reload' は再試行でページ遷移する呼び出し元向け
   * （例: スタンドアロンのルートバウンダリはページを再読み込みする）。
   */
  retryMode?: 'reset' | 'reload';
}

interface FallbackCopy {
  title: string;
  body: string;
  retry: string;
  reload: string;
}

// This surface renders OUTSIDE the in-app I18nProvider (the boundary wraps the
// whole App, which owns that provider), so it cannot call useI18n. It carries
// its own minimal copy instead of pulling the full translation table.
//
// 日本語
// この画面はアプリ内の I18nProvider の「外側」で描画される（バウンダリは App 全体を包んでおり、
// その provider は App 自身が持っている）ため、useI18n を呼べない。代わりに、翻訳テーブル全体を
// 読み込むのではなく、必要最小限の文言を自前で持っている。
// 【補足】COPY は Record<WebShellLanguage, FallbackCopy> 型なので、対応言語を追加すると
// ここに文言を足さない限りコンパイルエラーになり、訳し漏れを防げる。
const EN_COPY: FallbackCopy = {
  title: 'Something went wrong',
  body: 'An unexpected error occurred and this content could not be displayed.',
  retry: 'Try again',
  reload: 'Reload page',
};

const COPY: Record<WebShellLanguage, FallbackCopy> = {
  en: EN_COPY,
  'zh-TW': {
    title: '出了點問題',
    body: '發生意外錯誤，無法顯示此內容。',
    retry: '重試',
    reload: '重新載入',
  },
  'zh-CN': {
    title: '出了点问题',
    body: '发生意外错误，无法显示此内容。',
    retry: '重试',
    reload: '重新加载',
  },
  ru: {
    title: 'Что-то пошло не так',
    body: 'Произошла непредвиденная ошибка, и это содержимое не удалось отобразить.',
    retry: 'Повторить',
    reload: 'Перезагрузить страницу',
  },
};

// The boundary wraps the whole App, so this surface renders when the themed
// App container (which defines --text-primary etc.) never mounted. It therefore
// cannot use app theme tokens. Inheriting the host's text color keeps it
// readable on both light and dark hosts; opacity carries the hierarchy and a
// neutral gray border reads acceptably on either background.
//
// 日本語
// バウンダリは App 全体を包んでいるため、この画面が描画されるのは、テーマ付きの App コンテナ
// （--text-primary などを定義する要素）がマウントされなかった場合である。したがってアプリの
// テーマトークンは使えない。ホストの文字色を継承することで明るい/暗いどちらのホストでも読みやすく保ち、
// 情報の階層は不透明度（opacity）で表現し、中間色のグレーの枠線はどちらの背景でも十分に見える。
// 【補足】そのため CSS Modules や Tailwind クラスではなく、インラインスタイルのオブジェクトで定義している。
const containerStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '0.75rem',
  padding: '2rem',
  minHeight: '8rem',
  height: '100%',
  textAlign: 'center',
  color: 'inherit',
};

const titleStyle: CSSProperties = {
  margin: 0,
  fontSize: '1rem',
  fontWeight: 600,
};

const bodyStyle: CSSProperties = {
  margin: 0,
  fontSize: '0.85rem',
  opacity: 0.7,
  maxWidth: '32rem',
};

const buttonStyle: CSSProperties = {
  appearance: 'none',
  cursor: 'pointer',
  padding: '0.4rem 1rem',
  fontSize: '0.85rem',
  borderRadius: '6px',
  border: '1px solid rgba(128, 128, 128, 0.4)',
  background: 'transparent',
  color: 'inherit',
};

/**
 * Last-resort surface for the top-level boundary. Self-contained (no provider,
 * theme-token, or i18n dependency) so it survives even when the whole App tree
 * fails to mount. Offers a retry instead of forcing a host-page reload, which
 * would be hostile in embedded integrations.
 *
 * 日本語
 * 最上位バウンダリ用の最後の砦となる画面。自己完結しており（provider・テーマトークン・i18n に依存しない）、
 * App ツリー全体のマウントに失敗した場合でも表示できる。ホストページの再読み込みを強制する代わりに
 * 再試行を提示する。埋め込み利用（ホストアプリへの組み込み）でページ再読み込みを強いるのは不親切なため。
 */
export function RootErrorFallback({
  error,
  onRetry,
  language = 'en',
  retryMode = 'reset',
}: RootErrorFallbackProps) {
  // 【補足】未知の言語コードが渡されても英語にフォールバックする。
  const copy = COPY[language] ?? COPY.en;
  // 【補足】下の JSX 内の既存コメント（Dev-only: ...）の訳:
  // 開発時のみ表示する。エンドユーザー（や埋め込み先のホスト）に内部エラーの生テキストを見せるべきではない
  // （エラー内容は全員向けに console.error に残る）。公開ライブラリのビルドでは DEV が静的に false となるため、
  // この部分が利用者に配布されることはない。
  // 【補足】import.meta.env.DEV は Vite がビルド時に定数へ置き換える値で、false の分岐はビルド時に除去される。
  return (
    <div role="alert" style={containerStyle} data-web-shell-error>
      <p style={titleStyle}>{copy.title}</p>
      <p style={bodyStyle}>{copy.body}</p>
      {/* Dev-only: end users (and embedded hosts) shouldn't see raw internal
          error text — it stays in console.error for everyone. In the published
          lib build DEV is statically false, so this never ships to consumers. */}
      {import.meta.env.DEV && error.message && (
        <p style={{ ...bodyStyle, fontFamily: 'monospace', opacity: 0.55 }}>
          {error.message}
        </p>
      )}
      <button type="button" style={buttonStyle} onClick={onRetry}>
        {retryMode === 'reload' ? copy.reload : copy.retry}
      </button>
    </div>
  );
}
