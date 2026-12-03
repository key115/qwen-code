/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenTUI 版のクリップボード処理 ./clipboard.ts の単体テスト。
// - osc52Sequence: OSC 52（端末エスケープシーケンスでクリップボードに書き込む仕組み。SSH 越しでも
//   手元の端末のクリップボードに届く）の文字列を作る。tmux / GNU screen といった端末多重化ソフト
//   （multiplexer）の中では、外側の端末まで届くよう DCS パススルーで包む必要がある。
// - copyText: 実際のコピー処理。OS ごとの方法（pbcopy/xclip 等や OSC 52 の代替）は
//   Ink 版と共通の copyToClipboard（../utils/commandUtils.js）に任せる。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { osc52Sequence } from './clipboard.js';

const copyToClipboardMock = vi.hoisted(() => vi.fn());

// 【補足】copyToClipboard をモック化し、委譲されたかどうかと成否だけを検証できるようにする。
vi.mock('../utils/commandUtils.js', () => ({
  copyToClipboard: copyToClipboardMock,
}));

// 【補足】環境変数（第 2 引数）に応じた OSC 52 文字列を検証する。内容は Base64 で埋め込み、終端は BEL(\x07)。
describe('osc52Sequence', () => {
  it('emits a bare OSC 52 outside multiplexers', () => {
    const b64 = Buffer.from('hello', 'utf8').toString('base64');
    expect(osc52Sequence('hello', {})).toBe(`\x1b]52;c;${b64}\x07`);
  });

  // 【補足】tmux 内（TMUX 環境変数あり）では、素のシーケンスと tmux 用 DCS パススルー
  // （ESC P tmux; … ESC \、内部の ESC は二重化）の両方を出すことを検証。
  it('emits both the bare sequence and the tmux DCS passthrough under TMUX', () => {
    const b64 = Buffer.from('hello', 'utf8').toString('base64');
    const bare = `\x1b]52;c;${b64}\x07`;
    expect(osc52Sequence('hello', { TMUX: '/tmp/tmux-0/default' })).toBe(
      bare + `\x1bPtmux;\x1b${bare}\x1b\\`,
    );
  });

  // 【補足】GNU screen 内（STY 環境変数あり）では、素の DCS（ESC P … ESC \）で包むことを検証。
  it('wraps the sequence raw in a plain DCS passthrough under GNU screen (STY)', () => {
    const b64 = Buffer.from('hi', 'utf8').toString('base64');
    expect(osc52Sequence('hi', { STY: '12345.pts-0.host' })).toBe(
      `\x1bP\x1b]52;c;${b64}\x07\x1b\\`,
    );
  });
});

describe('copyText', () => {
  beforeEach(() => {
    copyToClipboardMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】copyText はプラットフォーム依存の処理を copyToClipboard に委譲し、成功で true、
  // 失敗（例外）で false を返す（例外を投げない）ことを検証。
  // import をテスト内で動的に行うのは、モック適用後のモジュールを確実に読むためと【推測】。
  it('delegates the platform fallback to ink copyToClipboard', async () => {
    const { copyText } = await import('./clipboard.js');
    copyToClipboardMock.mockResolvedValueOnce(undefined);
    await expect(copyText('snippet')).resolves.toBe(true);
    expect(copyToClipboardMock).toHaveBeenCalledWith('snippet');
  });

  it('returns false when the platform fallback fails', async () => {
    const { copyText } = await import('./clipboard.js');
    copyToClipboardMock.mockRejectedValueOnce(new Error('exit 1'));
    await expect(copyText('snippet')).resolves.toBe(false);
  });

  // 【補足】copyText 自身は OSC 52 を標準出力/標準エラーに書かない（二重送信しない）ことを検証。
  it('does not write OSC 52 itself (R4-16: single emission)', async () => {
    // copyText must delegate OSC 52 to copyToClipboard's existing fallback
    // (writeOsc52 in clipboardUtils.ts), not emit its own — the old
    // self-write double-emitted on the no-xclip Linux path.
    // 日本語
    // copyText は OSC 52 を copyToClipboard の既存の代替処理（clipboardUtils.ts の writeOsc52）に任せるべきで、
    // 自分で出力してはならない。以前の自前書き込みは、xclip が無い Linux 経路で二重に送信していた。
    const { copyText } = await import('./clipboard.js');
    const stderrWrite = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const stdoutWrite = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    copyToClipboardMock.mockResolvedValueOnce(undefined);
    await expect(copyText('snippet')).resolves.toBe(true);
    // No raw OSC 52 bytes from copyText itself.
    // 日本語: copyText 自身からは生の OSC 52 バイト列が出ていないこと。
    const osc = osc52Sequence('snippet');
    expect(stderrWrite).not.toHaveBeenCalledWith(osc);
    expect(stdoutWrite).not.toHaveBeenCalledWith(osc);
  });
});
