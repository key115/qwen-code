/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * File-link detection for clicks inside the WebShell transcript.
 *
 * The legacy webui timeline intercepted file links through its own markdown
 * renderer (`onFileClick`). The shared WebShell transcript has no file-open
 * callback, so the companion intercepts anchor clicks at the container level
 * instead and posts the existing `openFile` message. The heuristics mirror
 * webui's MarkdownRenderer so identical markdown resolves identically.
 *
 * 日本語
 * WebShell の会話ログ内でクリックされたリンクがファイルへのリンクかどうかを判定する。
 *
 * 旧 webui タイムラインは独自の Markdown レンダラー（`onFileClick`）でファイルリンクを横取りしていた。
 * 共通の WebShell transcript にはファイルを開くコールバックが無いため、companion がコンテナ要素の
 * レベルでアンカー（<a>）のクリックを横取りし、既存の `openFile` メッセージを拡張ホストへ送る。
 * 判定ロジックは webui の MarkdownRenderer をなぞっているので、同じ Markdown は同じ結果になる。
 */

// 【補足】このファイルの役割: クリックされた <a> 要素から「エディタで開くべきファイルパス」を取り出す。
// 呼び出し元: webview/EmbeddedApp.tsx のクリックハンドラ（resolveFileLinkFromAnchor）。
// null が返ればブラウザ標準の動作（外部リンク・ページ内リンク）に任せ、パスが返れば
// postMessage('openFile') で VS Code にファイルを開かせる。`path:42` の形なら 42 行目を開く。

// Known file extensions for validation of explicit markdown links
// 明示的な Markdown リンクがファイルかどうかを確認するための既知の拡張子一覧（相対パスのときだけ使う）
const KNOWN_FILE_EXTENSIONS =
  /\.(tsx?|jsx?|css|scss|json|md|py|java|go|rs|c|cpp|h|hpp|sh|ya?ml|toml|xml|html|vue|svelte)$/i;

// 【補足】パーセントエンコード（%20 など）を復号する。不正な % 列で例外が出たら元の文字列をそのまま返す。
const safeDecodePath = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

// 【補足】リンクの href をファイルパスの形に正規化する。
// - バックスラッシュを '/' に統一する。
// - file:// URI ならスキームを外して復号する（例: 'file:///tmp/a.md' → '/tmp/a.md'）。
// - '#L42' や '#42-50' のような行番号フラグメントは 'パス:42' に変換する（範囲の終わりは捨てる）。
export const normalizeExplicitFileLink = (raw: string): string => {
  const value = raw.replace(/\\/g, '/');

  // file:// URIs (e.g. from vscode.Uri.file().toString()) encode special
  // characters like # as %23 in the path component. A raw # cannot appear
  // inside the encoded path, so decode only the path part after stripping
  // the scheme — any # in the decoded result is a literal filename
  // character, not an anchor.
  // file:// URI（例: vscode.Uri.file().toString() が生成するもの）は、パス部分の # などの特殊文字を
  // %23 にエンコードする。エンコード済みのパス内に生の # は現れないので、スキームを外した後のパス部分
  // だけを復号すればよい。復号結果に含まれる # はファイル名の文字そのもので、アンカーではない。
  if (/^file:\/\//i.test(value)) {
    let filePath = safeDecodePath(value.replace(/^file:\/\/\//i, ''));
    // On Unix the path should start with /
    // Unix ではパスは / で始まるはず（Windows のドライブレター C: で始まる場合は付けない）
    if (!/^[a-zA-Z]:/.test(filePath) && !filePath.startsWith('/')) {
      filePath = '/' + filePath;
    }
    return filePath;
  }

  // A URL fragment is delimited by a raw #; %23 is an encoded literal # in
  // the filename. Split on the raw # before percent-decoding and decode the
  // path and fragment parts separately, so an encoded # in the filename is
  // not mistaken for a fragment delimiter.
  // URL のフラグメントは生の # で区切られ、%23 はファイル名中のエンコードされた # である。
  // そこで、パーセント復号の前に生の # で分割し、パスとフラグメントを別々に復号する。
  // こうすればファイル名中のエンコード済み # をフラグメント区切りと誤認しない。
  const hashIndex = value.indexOf('#');
  const base = safeDecodePath(
    hashIndex < 0 ? value : value.slice(0, hashIndex),
  );
  if (hashIndex < 0) {
    return base;
  }

  const fragment = value.slice(hashIndex + 1);
  const lineMatch = fragment.match(/^L?(\d+)(?:-\d+)?$/i);
  if (lineMatch) {
    return `${base}:${parseInt(lineMatch[1], 10)}`;
  }

  return base;
};

/**
 * Return the filesystem path an anchor points to when it is a file link,
 * or `null` for external/in-page links the browser should keep handling.
 *
 * 日本語
 * アンカーがファイルリンクなら、それが指すファイルシステム上のパスを返す。
 * 外部リンクやページ内リンクなど、ブラウザに処理を任せるべきものなら `null` を返す。
 * 【補足】判定順序:
 * 1. file:// → 正規化して返す
 * 2. http(s) / mailto / ftp / data スキーム、または '#' だけのリンク → null
 * 3. href（無ければアンカーのテキスト）が絶対パス、または既知の拡張子を持つ相対パスなら返す
 * 4. それ以外 → null
 */
export function resolveFileLinkFromAnchor(
  anchor: HTMLAnchorElement,
): string | null {
  const href = anchor.getAttribute('href') || '';

  // file:// URIs come from trusted system-generated content (e.g. /export).
  // file:// URI は信頼できるシステム生成のコンテンツ（例: /export）から来る。
  if (/^file:\/\//i.test(href)) {
    return normalizeExplicitFileLink(href);
  }

  // External schemes and fragment-only links stay with the browser.
  // 外部スキームとフラグメントだけのリンクはブラウザに任せる。
  if (/^(https?|mailto|ftp|data):/i.test(href) || href.startsWith('#')) {
    return null;
  }

  // Explicit markdown file-path links (e.g. [report](/tmp/report.md)).
  // Falls back to the anchor text for anchors whose href was stripped by
  // markdown sanitizers, matching the legacy webui behavior. Anchor text is
  // a literal path, so it must not run through URL decoding or fragment
  // splitting — a # in the text is a filename character (e.g. the
  // `export (#1).html` links /export renders after the sanitizer strips the
  // file: href).
  // 明示的な Markdown のファイルパスリンク（例: [report](/tmp/report.md)）。
  // Markdown のサニタイザーに href を取り除かれたアンカーについては、旧 webui と同じくアンカーの
  // テキストにフォールバックする。アンカーのテキストはパスそのものなので、URL 復号やフラグメント分割を
  // 通してはならない。テキスト中の # はファイル名の文字である（例: サニタイザーが file: の href を
  // 取り除いた後に /export が描画する `export (#1).html` というリンク）。
  const text = (anchor.textContent || '').trim();
  const candidate = href
    ? normalizeExplicitFileLink(href)
    : text.replace(/\\/g, '/');

  // 【補足】絶対パス判定: 'C:/' や 'C:\\' などのドライブレター、または '/' か '\\' で始まるもの。
  // 相対パスの場合は末尾の ':行' や ':行:列' を外してから拡張子を確認する（例: 'src/a.ts:10' → OK）。
  const isAbsolutePath = /^(?:[a-zA-Z]:[/\\]|[/\\])/i.test(candidate);
  const isRelativeFile =
    !isAbsolutePath &&
    KNOWN_FILE_EXTENSIONS.test(candidate.replace(/:\d+(?::\d+)?$/, ''));

  if (isAbsolutePath || isRelativeFile) {
    return candidate;
  }

  return null;
}
