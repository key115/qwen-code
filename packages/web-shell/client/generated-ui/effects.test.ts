/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  copyRequestText,
  downloadRequestFile,
  sanitizeFilename,
  startDownload,
  writeClipboard,
} from './effects';

// 【補足】このファイルの役割: Generated UI カード（iframe 内の MCP App）がホストに依頼する副作用
// （クリップボードへのコピー、ファイルのダウンロード）を扱う ./effects.ts のテスト。
// iframe 側は信頼できない入力源なので、「受け付けてよい要求」と「拒否すべき要求」の境界
// （サイズ上限・MIME 種別・URI 形式・ファイル名のサニタイズ）を重点的に検証している。
// 実行側は components/messages/McpApp.tsx から呼ばれる。

// 【補足】ダウンロード要求のパラメータ（MCP の埋め込みリソース形式）を作るテスト用ファクトリ。
// 既定は file:///plans の text/csv テキスト。fields で一部だけ上書きして異常系を作る
// （スプレッド構文 ...fields は後勝ちでプロパティを上書きする）。
const resource = (fields: Record<string, unknown>) => ({
  contents: [
    {
      type: 'resource',
      resource: {
        uri: 'file:///plans',
        mimeType: 'text/csv',
        text: 'plan,payment\n',
        ...fields,
      },
    },
  ],
});

// 【補足】各テスト後に spyOn のモックと stubGlobal で差し替えたグローバル（navigator, URL）を元に戻す。
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('generated UI copy requests', () => {
  // 【補足】コピー要求の上限は「文字数」ではなく UTF-8 のバイト数で 16 KiB。
  // '界' は UTF-8 で 3 バイトなので 5461 文字（16383 バイト）は可、5462 文字（16386 バイト）は不可。
  // 未指定・空文字・文字列以外も拒否（undefined）されることを確認する。
  it('accepts non-empty text up to 16 KiB of UTF-8', () => {
    expect(copyRequestText({ text: 'Total: 12.30' })).toBe('Total: 12.30');
    expect(copyRequestText({ text: '界'.repeat(5461) })).toBe(
      '界'.repeat(5461),
    );
    for (const params of [
      undefined,
      {},
      { text: '' },
      { text: 1 },
      { text: '界'.repeat(5462) },
    ]) {
      expect(copyRequestText(params)).toBeUndefined();
    }
  });
});

describe('generated UI download requests', () => {
  // 【補足】正常系: URI の名前部分からファイル名を作り、MIME 種別に応じた拡張子を付ける
  // （"plans" + text/csv → "plans.csv"）。URL エンコードされた名前（空白入り）もデコードされる。
  it('accepts one embedded text resource and forces its extension', () => {
    expect(downloadRequestFile(resource({}))).toEqual({
      filename: 'plans.csv',
      mimeType: 'text/csv',
      text: 'plan,payment\n',
    });
    expect(
      downloadRequestFile(
        resource({
          uri: `file:///${encodeURIComponent('Q4 report.md')}`,
          mimeType: 'text/markdown',
        }),
      ),
    ).toMatchObject({ filename: 'Q4 report.md' });
  });

  // 【補足】ファイル名本体は 100 文字に切り詰められるが、その境界付近（95〜100 文字 + ".json"）でも
  // 付けた拡張子が切り落とされずに残ることを確認する（切り詰め後に拡張子を付け直す実装の回帰防止）。
  it.each([95, 96, 97, 98, 99, 100])(
    'preserves the appended extension after a %i-character basename',
    (length) => {
      const name = `${'x'.repeat(length)}.json`;
      expect(
        downloadRequestFile(
          resource({ uri: `file:///${name}`, mimeType: 'application/json' }),
        ),
      ).toMatchObject({ filename: name });
    },
  );

  // 【補足】拒否すべきダウンロード要求の一覧。リンク（resource_link）、複数ファイル、バイナリ（blob）、
  // HTML（ブラウザで開くと任意スクリプト実行の恐れ）、空ファイル、64 KiB 超、file:/// 以外の URI、
  // デコードできない名前、長すぎる名前（100 + 拡張子分を超える）をすべて undefined にする。
  it.each([
    ['a link', { contents: [{ type: 'resource_link', uri: 'https://x' }] }],
    [
      'two files',
      { contents: [...resource({}).contents, ...resource({}).contents] },
    ],
    ['binary content', resource({ blob: 'AAAA', text: undefined })],
    ['binary next to text', resource({ blob: 'AAAA' })],
    ['an HTML file', resource({ mimeType: 'text/html' })],
    ['an empty file', resource({ text: '' })],
    ['more than 64 KiB', resource({ text: 'x'.repeat(64 * 1024 + 1) })],
    ['a remote URI', resource({ uri: 'https://example.com/plans.csv' })],
    ['a malformed name', resource({ uri: 'file:///%E0%A4%A' })],
    ['a long name', resource({ uri: `file:///${'x'.repeat(106)}` })],
  ])('refuses %s', (_name, params) => {
    expect(downloadRequestFile(params)).toBeUndefined();
  });

  // 【補足】sanitizeFilename の変換例（入力名, MIME, 期待値）。
  // パスの区切り（/ や \）以前を捨てる、Windows 禁止文字 <>:? を '-' に置換、先頭の空白やドット
  // （隠しファイル化）を除去、名前が無くなれば 'download'、日本語・中国語などの文字は残す、を確認する。
  // 'a<b>:c?.CSV' のように拡張子が大文字でも MIME と一致すれば重複付与しない。
  // %j は vitest のテスト名で値を JSON 形式で埋め込む書式。
  it.each([
    ['../../etc/passwd', 'text/plain', 'passwd.txt'],
    ['C:\\Users\\me\\run.exe', 'text/csv', 'run.exe.csv'],
    ['  .hidden', 'application/json', 'hidden.json'],
    ['a<b>:c?.CSV', 'text/csv', 'a-b-c-.CSV'],
    ['...', 'text/csv', 'download.csv'],
    ['账单', 'text/csv', '账单.csv'],
  ])('sanitizes %j as %j', (name, mimeType, expected) => {
    expect(sanitizeFilename(name, mimeType)).toBe(expected);
  });
});

describe('performing effects', () => {
  // 【補足】navigator.clipboard.writeText をモックし、1 回目は成功、2 回目はブラウザの権限拒否
  // （NotAllowedError）、3 回目は clipboard API 自体が無い環境とする。成功時のみ true、
  // それ以外は例外を投げずに false を返すことを確認する（呼び出し側は false なら「再試行用ボタン」を出す）。
  it('reports whether the browser accepted the clipboard write', async () => {
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new DOMException('', 'NotAllowedError'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await expect(writeClipboard('a')).resolves.toBe(true);
    await expect(writeClipboard('b')).resolves.toBe(false);
    vi.stubGlobal('navigator', {});
    await expect(writeClipboard('c')).resolves.toBe(false);
  });

  // 【補足】startDownload の動作確認:
  //   1. URL.createObjectURL / revokeObjectURL と <a>.click をモックし、実際の遷移を起こさない
  //   2. download 属性にファイル名、href に Blob URL を持つリンクが 1 回だけクリックされる
  //   3. クリック後リンクは DOM から外されている（isConnected === false）
  //   4. Blob の MIME 種別が要求どおり
  //   5. URL の破棄（revoke）は即時ではなく 1 秒後（フェイクタイマーで時間を進めて確認）
  //      — すぐ破棄するとブラウザがダウンロードを開始する前に URL が無効になり得るため
  it('clicks a temporary link with the file name and revokes its URL', () => {
    vi.useFakeTimers();
    const createObjectURL = vi.fn(() => 'blob:download');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal(
      'URL',
      Object.assign(URL, { createObjectURL, revokeObjectURL }),
    );
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push(this);
    });
    startDownload({ filename: 'plans.csv', mimeType: 'text/csv', text: 'a' });
    expect(clicked).toHaveLength(1);
    expect(clicked[0]).toMatchObject({ download: 'plans.csv' });
    expect(clicked[0].getAttribute('href')).toBe('blob:download');
    expect(clicked[0].isConnected).toBe(false);
    const blob = (createObjectURL.mock.calls[0] as unknown[])[0] as Blob;
    expect(blob.type).toBe('text/csv');
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:download');
    vi.useRealTimers();
  });
});
