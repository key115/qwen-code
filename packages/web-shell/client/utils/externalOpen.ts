/**
 * External-URL opening helper shared by markdown links and `external_url`
 * link artifacts.
 *
 * Inside the packaged desktop shell, external clicks use Tauri's opener
 * plugin. Plain browsers keep native anchor behavior at the call sites.
 *
 * 日本語
 * Markdown のリンクと `external_url` 型のリンクアーティファクトで共有する、外部 URL を開くヘルパー。
 *
 * パッケージ化されたデスクトップアプリ（Tauri 製）の中では、外部リンクのクリックは Tauri の
 * opener プラグインで OS の既定ブラウザに渡す。通常のブラウザでは、呼び出し側で
 * `<a>` タグ本来の動作をそのまま使う。
 * 【補足】Tauri: Web 技術でデスクトップアプリを作るフレームワーク（Electron の軽量版のような位置付け）。
 * アプリ内の WebView で外部リンクを開くとアプリ内で遷移してしまうため、OS 側に委ねる必要がある。
 * 主な呼び出し元: hooks/useExternalLinkOpener.ts、components/messages/AuthMessage.tsx、
 * hooks/useSubscriptionLogout.ts。
 */

// 【補足】Tauri が window.__TAURI__.core.invoke として公開する、ネイティブ側コマンド呼び出し関数の型。

type TauriInvoke = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

// 【補足】OS に渡してよい URL スキームの許可リスト。file: や javascript: など危険なスキームを
// OS のハンドラに渡さないためのセキュリティ上の制限。
const EXTERNAL_OPEN_SCHEMES = /^(https?:|mailto:)/i;

// 【補足】Tauri 環境なら invoke 関数を、そうでなければ undefined を返す。
// SSR やテストなど window がない環境でも落ちないよう typeof window を先に確認する。
function tauriInvoke(): TauriInvoke | undefined {
  if (typeof window === 'undefined') return undefined;
  const core = (window as { __TAURI__?: { core?: { invoke?: unknown } } })
    .__TAURI__?.core;
  return typeof core?.invoke === 'function'
    ? (core.invoke as TauriInvoke)
    : undefined;
}

/** True when the Web Shell runs inside the packaged Tauri desktop window. （Web Shell がパッケージ化された Tauri デスクトップウィンドウ内で動いていれば true） */
export function isDesktopShell(): boolean {
  return tauriInvoke() !== undefined;
}

export function isExternalOpenUrl(url: string | undefined): boolean {
  return Boolean(url?.trim() && EXTERNAL_OPEN_SCHEMES.test(url.trim()));
}

/**
 * Opens `url` in the OS default browser. Rejects when the open fails so
 * callers can surface a visible error instead of swallowing the click.
 *
 * 日本語
 * `url` を OS の既定ブラウザで開く。開けなかった場合は reject するので、呼び出し側は
 * クリックを黙って無視せず、目に見えるエラーを表示できる。
 * 【補足】Tauri 環境でないとき、または許可されていないスキームのときは例外を投げる。
 * スキーム部分だけを小文字化して渡す（例: "HTTPS://Example.com" → "https://Example.com"）。
 */
export async function openExternalUrl(url: string): Promise<void> {
  const invoke = tauriInvoke();
  if (!invoke) throw new Error('The desktop URL opener is unavailable.');
  if (!isExternalOpenUrl(url)) {
    throw new Error('Only http, https, and mailto URLs can be opened.');
  }
  await invoke('plugin:opener|open_url', {
    url: url
      .trim()
      .replace(EXTERNAL_OPEN_SCHEMES, (scheme) => scheme.toLowerCase()),
  });
}
