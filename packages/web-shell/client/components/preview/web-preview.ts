// 【補足】このファイルの役割: Web プレビュー（開発中の Web アプリを Web Shell 内の iframe で表示する機能）の
// URL 検証と、iframe に埋め込む安全なラッパー HTML の生成を担う純粋関数群。
// - WebPreviewPanel.tsx が parseWebPreviewUrl / webPreviewDocument を使ってライブプレビューを表示する。
// - artifacts/artifactUtils.ts が escapeAttribute を HTML 属性値のエスケープに再利用する。
// - セキュリティ上の要点: Web Shell 自身やデーモン（daemon）の origin を iframe に読み込ませない
//   （自分自身の API を埋め込みページから操作されるのを防ぐ）、認証情報入り URL を拒否する、など。

// 【補足】プレビュー状態。ArtifactPanel.tsx が保持し、WebPreviewPanel に渡す。
// viewport は表示幅の切り替え（'mobile' は幅 390px で表示）。
export interface WebPreviewState {
  url: string;
  viewport: 'desktop' | 'mobile';
}

// 【補足】origin 比較用に URL を正規化する。末尾のドット（例: "localhost."）を除去し、
// ループバック系のホスト名（localhost, [::1], 0.0.0.0, host.docker.internal, *.localhost, 127.x.x.x）を
// すべて "localhost" に寄せる。これにより「別名で同じマシンを指す URL」で保護対象の origin を
// すり抜けられないようにする。
function protectedOrigin(url: URL): string {
  const normalized = new URL(url);
  normalized.hostname = normalized.hostname.replace(/\.$/, '');
  if (
    normalized.hostname === 'localhost' ||
    normalized.hostname === '[::1]' ||
    normalized.hostname === '0.0.0.0' ||
    normalized.hostname === 'host.docker.internal' ||
    normalized.hostname.endsWith('.localhost') ||
    /^127\./.test(normalized.hostname)
  ) {
    normalized.hostname = 'localhost';
  }
  return normalized.origin;
}

// 【補足】ユーザー入力の URL を検証し、プレビュー可能なら URL オブジェクト、不可なら undefined を返す。
// 拒否条件:
// 1. http/https 以外のスキーム（javascript:, file: 等）
// 2. ユーザー名・パスワード入り URL（認証情報の漏洩防止）
// 3. 末尾ドット付きホスト名や、英数字・`._-` 以外を含むホスト名（IPv6 リテラル等も含め弾く）
// 4. Web Shell 自身（shellUrl）またはデーモン（daemonUrl。相対 URL なら shellUrl 基準で解決）と同じ origin
// new URL() が例外を投げる不正な文字列も catch で undefined にする。
// 呼び出し元: WebPreviewPanel.tsx（現在値の判定と、フォーム送信時の検証）。
export function parseWebPreviewUrl(
  input: string,
  shellUrl: string,
  daemonUrl: string,
): URL | undefined {
  try {
    const url = new URL(input.trim());
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hostname.endsWith('.') ||
      !/^[a-z0-9._-]+$/i.test(url.hostname)
    ) {
      return;
    }
    const protectedOrigins = [
      protectedOrigin(new URL(shellUrl)),
      protectedOrigin(new URL(daemonUrl, shellUrl)),
    ];
    const upgraded = new URL(url);
    upgraded.protocol = 'https:';
    // CSP HTTP sources also permit HTTPS upgrades.
    // CSP の http ソース指定は HTTPS へのアップグレード版も許可してしまう。
    // 【補足】そのため入力 URL を https に置き換えた版（upgraded）でも保護対象 origin と一致しないかを確認する。
    if (
      protectedOrigins.includes(protectedOrigin(url)) ||
      protectedOrigins.includes(protectedOrigin(upgraded))
    ) {
      return;
    }
    return url;
  } catch {
    return;
  }
}

// 【補足】HTML 属性値（ダブルクォート囲み）に埋め込む文字列をエスケープする。
// `&` を最初に置換しないと、後続の置換で生成した `&quot;` 等の `&` を二重エスケープしてしまう点に注意。
export function escapeAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function webPreviewDocument(url: URL, title: string): string {
  // Pin direct child navigation; host frame-ancestors also protects against
  // descendant frames created by the application itself.
  //
  // 日本語
  // 直下の子フレームの遷移先を固定する。アプリ自身が作る孫以下のフレームについては、
  // ホスト側の frame-ancestors も保護になる。
  // 【補足】返す HTML は「CSP 付きの空ページの中に、対象 URL を表示する iframe を 1 枚置く」ラッパー。
  // - CSP（Content-Security-Policy）でスクリプトを全面禁止し、frame-src を対象 origin のみに限定する。
  // - referrer を送らない（Web Shell の URL を外部に漏らさない）。
  // - 内側の iframe には sandbox 属性で scripts / same-origin / forms のみ許可する。
  // WebPreviewPanel.tsx が iframe の srcDoc にこの文字列を渡す。
  const policy = `default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; frame-src ${url.origin}; base-uri 'none'; form-action 'none'`;
  return `<!doctype html><html><head>
<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(policy)}">
<meta name="referrer" content="no-referrer">
<style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block;overflow:hidden}</style>
</head><body><iframe title="${escapeAttribute(title)}" src="${escapeAttribute(url.href)}" sandbox="allow-scripts allow-same-origin allow-forms" referrerpolicy="no-referrer"></iframe></body></html>`;
}
