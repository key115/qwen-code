/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure helpers for the Artifact tool: wrap a body-only HTML fragment into a
 * self-contained document, validate it has no external dependencies, and
 * normalize the title. No I/O — kept side-effect free so it is trivially
 * unit-testable and reused by every publisher backend.
 *
 * 日本語
 * Artifact ツール用の純粋なヘルパー群: body 部分だけの HTML フラグメントを自己完結した文書に包み、
 * 外部依存がないことを検証し、タイトルを正規化する。I/O は行わない。副作用を持たないので
 * 単体テストが容易で、すべてのパブリッシャーバックエンドで再利用される。
 *
 * 【補足】このファイルの役割: 上記のとおり。主な利用者は artifact-tool.ts（検証・ラップ・サイズ確認）と
 * artifact-snapshots.ts（MAX_ARTIFACT_BYTES の参照）。
 */

/** Upload/byte ceiling for a published artifact (mirrors CC's MAX_ARTIFACT_BYTES). （公開するアーティファクトのアップロード/バイト数上限。CC（Claude Code と思われる【推測】）の MAX_ARTIFACT_BYTES に合わせている） */
export const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024; // 16 MB （16 MB）

/** Minimal CSS reset injected into every artifact so bare fragments look sane. （素のフラグメントでも見た目が崩れないよう、すべてのアーティファクトに注入する最小限の CSS リセット） */
const CSS_RESET = `*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;padding:1.5rem;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.5;color:#1a1a1a;background:#fff}
img,svg,video,canvas{max-width:100%;height:auto}
pre,table{max-width:100%;overflow-x:auto}
:where(a){color:#0969da}`;

const DEFAULT_TITLE = 'Artifact';

/**
 * Collapses whitespace and clamps an artifact title to a sane length. Falls
 * back to a default so the document always has a usable <title>.
 *
 * 日本語
 * 連続する空白を 1 つにまとめ、アーティファクトのタイトルを妥当な長さ（120 文字）に切り詰める。
 * 空なら既定値（'Artifact'）にして、文書が常に使える <title> を持つようにする。
 */
export function sanitizeArtifactTitle(raw: string | undefined): string {
  const cleaned = (raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return cleaned || DEFAULT_TITLE;
}

/** HTML-escapes the few characters that matter inside a <title> element. （<title> 要素内で意味を持つ少数の文字を HTML エスケープする） */
function escapeForTitle(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Heuristic check that a fragment is a self-contained body fragment with no
 * external dependencies. Returns an error string (model-facing, actionable) or
 * null when the fragment passes.
 *
 * This is a deliberately simple scanner, not a full HTML/CSS/JS parser: it
 * catches the common mistakes (full-document wrappers, CDN scripts, external
 * stylesheets/fonts/images, JS network calls, protocol-relative URLs). The
 * generated wrapper also adds a browser CSP as a second no-egress guard.
 *
 * 日本語
 * フラグメントが外部依存のない、自己完結した body フラグメントであるかをヒューリスティックに確認する。
 * 不合格ならエラー文字列（モデル向けで、対処方法の分かるもの）を、合格なら null を返す。
 *
 * これは意図的に単純なスキャナーであり、完全な HTML/CSS/JS パーサーではない。よくある誤り
 * （文書全体のラッパー、CDN のスクリプト、外部スタイルシート・フォント・画像、JS のネットワーク呼び出し、
 * プロトコル相対 URL）を捕まえる。生成されるラッパーはブラウザの CSP（Content-Security-Policy）も付け、
 * 外部送信（egress）を防ぐ第二の防御とする。
 *
 * 【補足】チェック順: 空 → 文書ラッパー → src/srcset/poster/link href の外部 URL → javascript: URI →
 * fetch/WebSocket/XHR/import()/window.open/location 代入/sendBeacon → meta refresh → CSS の @import/url()。
 * 最初に見つかった問題だけを返す。返した文字列は artifact-tool.ts がツールエラーとしてモデルに戻し、
 * モデルが修正して再試行することを想定している。
 */
export function validateSelfContained(fragment: string): string | null {
  if (!fragment.trim()) {
    return 'Artifact file is empty — write the page content (a body-only HTML fragment) first.';
  }
  const scan = normalizeAttributeQuotes(fragment);

  // Must be a fragment, not a whole document — publishing adds the skeleton.
  // Only inspect the start (after leading whitespace and HTML comments) so a
  // page that merely mentions these tags in its body — a comment, or an escaped
  // code sample — is not falsely rejected.
  // 文書全体ではなくフラグメントでなければならない（骨格は公開時に付与される）。
  // 先頭（前置の空白と HTML コメントを除いた後）だけを調べるので、本文中でこれらのタグに
  // 触れているだけのページ（コメントやエスケープ済みのコードサンプル）を誤って拒否しない。
  const head = fragment
    .replace(/^\s+/, '')
    .replace(/^(?:<!--[\s\S]*?-->\s*)+/, '');
  const wrapperTag = /^(?:<!doctype\b|<html[\s>]|<head[\s>]|<body[\s>])/i.exec(
    head,
  );
  if (wrapperTag) {
    return `Write a body-only fragment — it starts with a full-document tag (${wrapperTag[0].trim()}). Omit <!doctype>, <html>, <head>, and <body>; they are added at publish time.`;
  }

  // External resource references (src=/href=/srcset=/poster= → http(s):// or //).
  // 外部リソース参照（src=/href=/srcset=/poster= が http(s):// または // を指すもの）。
  // 【補足】scan は &quot; 等をクォートに戻した文字列。エンティティで回避されるのを防ぐため。
  const extResource =
    /\b(?:src|srcset|poster)\s*=\s*["']?\s*(?:https?:)?\/\//i.exec(scan) ??
    /<link\b[^>]*\bhref\s*=\s*["']?\s*(?:https?:)?\/\//i.exec(scan);
  if (extResource) {
    return `Artifact must be self-contained — found an external reference (${truncate(extResource[0])}). Inline scripts/styles and embed assets as data: URIs.`;
  }

  const jsUri = /\b(?:href|src)\s*=\s*["']?\s*javascript\s*:/i.exec(scan);
  if (jsUri) {
    return `Artifact must be self-contained — found a javascript: URI (${truncate(jsUri[0])}). Use inline <script> blocks instead.`;
  }

  const extScript =
    /\b(?:fetch|WebSocket|XMLHttpRequest)\s*\(\s*["']\s*(?:https?|wss?):\/\//i.exec(
      scan,
    ) ??
    /\bimport\s*\(\s*["'](?:https?:)?\/\//i.exec(scan) ??
    /\bwindow\.open\s*\(/i.exec(scan) ??
    /\blocation\.\w+\s*[=(]/i.exec(scan) ??
    /\bnavigator\.sendBeacon\s*\(\s*["']\s*(?:https?:)?\/\//i.exec(scan);
  if (extScript) {
    return `Artifact must be self-contained — found browser network egress (${truncate(extScript[0])}). Embed data in the artifact instead of fetching it at runtime.`;
  }

  const metaRefresh =
    /<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*\burl\s*=\s*(?:https?:)?\/\//i.exec(
      scan,
    );
  if (metaRefresh) {
    return `Artifact must be self-contained — found a meta refresh redirect (${truncate(metaRefresh[0])}).`;
  }

  // External CSS via @import or url(...) (fonts, background images, etc.).
  // @import や url(...) による外部 CSS（フォント、背景画像など）。
  const extCss =
    /(?:@import\s+(?:url\()?|url\()\s*["']?\s*(?:https?:)?\/\//i.exec(scan);
  if (extCss) {
    return `Artifact must be self-contained — found an external CSS reference (${truncate(extCss[0])}). Inline CSS and embed fonts/images as data: URIs.`;
  }

  return null;
}

// 【補足】HTML エンティティで書かれた引用符（&quot; &#34; &#x22; / &apos; &#39; &#x27;）を通常の文字に戻す。
// 検査用の正規表現が `src=&quot;https://…` のような表記ですり抜けないようにするため。
function normalizeAttributeQuotes(s: string): string {
  return s
    .replace(/&quot;|&#34;|&#x22;/gi, '"')
    .replace(/&apos;|&#39;|&#x27;/gi, "'");
}

// 【補足】エラーメッセージに埋め込む抜粋を、空白を詰めて最大 60 文字に切り詰める。
function truncate(s: string, max = 60): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/**
 * Wraps a body-only fragment into a complete, responsive, self-contained HTML
 * document with the given title and a baseline CSS reset.
 *
 * 日本語
 * body 部分だけのフラグメントを、指定タイトルと基本の CSS リセットを持つ、完全でレスポンシブな
 * 自己完結 HTML 文書に包む。
 *
 * 【補足】CSP の要点: default-src 'none' で外部読み込みを全面禁止し、インラインの script/style と
 * data: URI の画像・フォント・メディアだけを許可。connect-src 'none' で fetch 等の通信も、
 * form-action 'none' でフォーム送信も禁止する。validateSelfContained() の
 * 検査をすり抜けた場合でも、ブラウザ側で外部送信を止めるための多層防御（defense in depth）。
 * なお CSP 仕様上、<meta> で指定した sandbox / frame-ancestors ディレクティブはブラウザに無視される。
 * タイトルは escapeForTitle() でエスケープするが、bodyFragment はそのまま埋め込む（スクリプト実行は意図された機能）。
 */
export function wrapArtifactHtml(
  bodyFragment: string,
  title: string | undefined,
): string {
  const safeTitle = escapeForTitle(sanitizeArtifactTitle(title));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'; sandbox allow-scripts;">
<title>${safeTitle}</title>
<style>${CSS_RESET}</style>
</head>
<body>
${bodyFragment}
</body>
</html>
`;
}

/** UTF-8 byte length of a string. （文字列の UTF-8 バイト長。JS の length は UTF-16 単位なので別途計算する） */
export function byteLength(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}
