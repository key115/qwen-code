/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import { describe, expect, it } from 'vitest';
import {
  normalizeExplicitFileLink,
  resolveFileLinkFromAnchor,
} from './fileLinks.js';

// 【補足】このファイルの役割: fileLinks.ts（チャット中のリンク <a> から「VS Code で開くファイルパス」を取り出す処理）のテスト。
// 呼び出し元: webview/EmbeddedApp.tsx のクリックハンドラ。ここで得たパスを 'openFile' メッセージとして
// 拡張ホストに送り、エディタでファイルを開く。判定を誤ると、ファイルが開けない・外部 URL を
// ファイルとして扱ってしまう・ファイル名中の # が壊れる、といった不具合になる。
// `@vitest-environment jsdom` により document.createElement で本物に近い <a> 要素を作れる。

// 【補足】テスト用の <a> 要素を作るヘルパー。href に null を渡すと href 属性を付けない
// （Markdown 描画時のサニタイズで href が除去されたケースを再現するため）。
function anchorWith(href: string | null, text = ''): HTMLAnchorElement {
  const anchor = document.createElement('a');
  if (href !== null) {
    anchor.setAttribute('href', href);
  }
  anchor.textContent = text;
  return anchor;
}

// 【補足】normalizeExplicitFileLink: href 文字列をファイルパスに正規化する。検証している規則:
// 1. file:// スキームを外す（Unix では先頭の / を残し、Windows では C:/... のドライブ形式を保つ）。
// 2. `#L42` のような行番号フラグメントを `:42` に変換する（エディタで該当行へジャンプするため）。
// 3. パーセント復号より先に「生の #」でフラグメントを分割する。こうしないと %23（エンコードされた #）が
//    復号後に # となり、ファイル名の一部なのにフラグメントと誤認されてしまう。
describe('normalizeExplicitFileLink', () => {
  it('strips the file:// scheme and restores the leading slash', () => {
    expect(normalizeExplicitFileLink('file:///tmp/report.md')).toBe(
      '/tmp/report.md',
    );
  });

  it('keeps Windows drive paths intact', () => {
    expect(normalizeExplicitFileLink('file:///C:/Users/me/notes.txt')).toBe(
      'C:/Users/me/notes.txt',
    );
  });

  it('converts a line-number fragment into a path:line suffix', () => {
    expect(normalizeExplicitFileLink('/src/app.ts#L42')).toBe('/src/app.ts:42');
  });

  it('treats an encoded %23 as a literal # in the filename, not a fragment', () => {
    expect(normalizeExplicitFileLink('/tmp/my%23file.md')).toBe(
      '/tmp/my#file.md',
    );
  });

  it('splits line fragments on the raw # before percent-decoding', () => {
    expect(normalizeExplicitFileLink('/src/app%20main.ts#L42')).toBe(
      '/src/app main.ts:42',
    );
  });

  it('decodes %23 inside file:// paths without applying fragment logic', () => {
    expect(
      normalizeExplicitFileLink('file:///workspace/export%20(%231).html'),
    ).toBe('/workspace/export (#1).html');
  });
});

// 【補足】resolveFileLinkFromAnchor: <a> 要素全体を見て、ファイルリンクならパスを、そうでなければ null を返す。
// - file:// / 絶対パス / 既知の拡張子を持つ相対パスはファイルとみなす。
// - href がサニタイズで消えていればリンクテキストにフォールバックする（その場合テキスト中の # はそのまま）。
// - https: や mailto: などの外部リンク、'#section' のようなページ内アンカー、ファイルらしくないテキストは null。
describe('resolveFileLinkFromAnchor', () => {
  it('resolves file:// anchors', () => {
    expect(resolveFileLinkFromAnchor(anchorWith('file:///tmp/a.md'))).toBe(
      '/tmp/a.md',
    );
  });

  it('resolves absolute-path anchors', () => {
    expect(
      resolveFileLinkFromAnchor(anchorWith('/tmp/insight-report.md')),
    ).toBe('/tmp/insight-report.md');
  });

  it('resolves relative anchors with a known file extension', () => {
    expect(resolveFileLinkFromAnchor(anchorWith('src/index.ts'))).toBe(
      'src/index.ts',
    );
  });

  it('falls back to the anchor text when the href was sanitized away', () => {
    expect(
      resolveFileLinkFromAnchor(anchorWith(null, '/var/log/app.log')),
    ).toBe('/var/log/app.log');
  });

  it('resolves hrefs whose filename contains an encoded #', () => {
    expect(
      resolveFileLinkFromAnchor(anchorWith('/tmp/my%23file.md', 'r')),
    ).toBe('/tmp/my#file.md');
  });

  it('keeps a literal # in sanitized-away anchor text intact', () => {
    expect(
      resolveFileLinkFromAnchor(anchorWith(null, 'export (#1).html')),
    ).toBe('export (#1).html');
  });

  it('resolves file:// export links with an encoded # in the filename', () => {
    expect(
      resolveFileLinkFromAnchor(
        anchorWith(
          'file:///workspace/export%20(%231).html',
          'export (#1).html',
        ),
      ),
    ).toBe('/workspace/export (#1).html');
  });

  it('ignores external links', () => {
    expect(
      resolveFileLinkFromAnchor(anchorWith('https://example.com/')),
    ).toBeNull();
    expect(resolveFileLinkFromAnchor(anchorWith('mailto:a@b.c'))).toBeNull();
  });

  it('ignores fragment-only anchors', () => {
    expect(resolveFileLinkFromAnchor(anchorWith('#'))).toBeNull();
    expect(resolveFileLinkFromAnchor(anchorWith('#section'))).toBeNull();
  });

  it('ignores text without a file-like shape', () => {
    expect(
      resolveFileLinkFromAnchor(anchorWith(null, 'click here')),
    ).toBeNull();
  });
});
