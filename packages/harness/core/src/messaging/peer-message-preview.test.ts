/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { QueuedCommand } from '../input/types.js';
import { buildCrossSessionEnvelope } from './cross-session-envelope.js';
import {
  MAX_BODY_LINES,
  MAX_BODY_LINE_LENGTH,
  MAX_PREVIEW_LENGTH,
  sanitizeForDisplay,
  summarizeHeldMessage,
} from './peer-message-preview.js';

// 【補足】このファイルの役割: peer-message-preview.ts の表示用ユーティリティを検証する。
// - sanitizeForDisplay(): 端末に表示する前に、画面を書き換えたり UI になりすましたりできる文字を取り除く
// - summarizeHeldMessage(): 受信ポリシー（inbound-policy.ts）で「保留（hold）」されたピアメッセージを、
//   承認ダイアログ（cli の usePeerInboundApproval.ts）や `/peers` 一覧で見せるための要約（1 行プレビュー・本文・切り詰めフラグ等）に変換する
// 人間がこの要約を見て「受け入れるか」を判断するので、偽装されない・本文が正しく見える、の 2 点が重要。
// [AC17] や [RA6] は受け入れ条件・レビュー指摘の管理番号と思われる【推測】。

// 【補足】プロンプト文字列だけを持つ最小の QueuedCommand（モデルへの入力キューに積まれるコマンド）を作る。
function command(prompt: QueuedCommand['prompt']): QueuedCommand {
  return { prompt, commandMode: 'prompt' };
}

/**
 * A command shaped the way the inbound path builds one: the model reads the
 * envelope, and `origin.body` carries the same text unwrapped.
 *
 * 日本語
 * 受信経路が組み立てるのと同じ形のコマンド。モデルはエンベロープ（`<cross-session-message>` で包んだ文字列）を読み、
 * `origin.body` には同じテキストが枠なしで入る。
 */
function peerCommand(
  body: string,
  from = 'uds:%2Ftmp%2Fqwen-socks%2F12345.sock',
): QueuedCommand {
  return {
    prompt: buildCrossSessionEnvelope({ from, body }),
    commandMode: 'prompt',
    origin: { kind: 'peer', transport: 'uds', from, body },
  };
}

// 【補足】送信元アドレスを既定値にして summarizeHeldMessage() を呼ぶ短縮ヘルパー。
function summarize(prompt: QueuedCommand['prompt'], from = 'uds:/tmp/a.sock') {
  return summarizeHeldMessage({ command: command(prompt), from });
}

describe('peer message preview', () => {
  describe('sanitizeForDisplay', () => {
    // [AC17] The realistic impersonation vectors for a terminal dialog.
    // [AC17] 端末のダイアログでなりすましに使われうる現実的な手口。
    // 【補足】ソース上は見えないが、各文字列には ESC（ANSI エスケープの開始）、ゼロ幅スペース、
    // 右から左への上書き文字（bidi override）、罫線文字が埋め込まれており、それらが除去されることを確認している。
    it('strips escapes, zero-width characters and box drawing', () => {
      expect(sanitizeForDisplay('a[31mred[0m')).toBe('a[31mred[0m');
      expect(sanitizeForDisplay('in​visible')).toBe('invisible');
      expect(sanitizeForDisplay('‮override')).toBe('override');
      expect(sanitizeForDisplay('─│ border')).toBe(' border');
    });

    // 【補足】改行とタブは本文の読みやすさに必要なので残す（制御文字でも除去対象外）。
    it('keeps newlines and tabs', () => {
      expect(sanitizeForDisplay('one\ntwo\tthree')).toBe('one\ntwo\tthree');
    });

    // Deliberately not a general punctuation strip: these are ordinary
    // characters in Chinese and Japanese text, and removing them would mangle
    // the common case to defend against the rare one.
    //
    // 日本語
    // 意図的に、句読点を一律に除去するものにはしていない。これらは中国語や日本語の文章ではごく普通の文字であり、
    // 除去すると、まれな攻撃を防ぐために一般的なケースを壊してしまう。
    it('leaves CJK punctuation alone', () => {
      const text = '他说「你好」——【重要】';
      expect(sanitizeForDisplay(text)).toBe(text);
    });
  });

  describe('summarizeHeldMessage', () => {
    // 【補足】プレビューは連続する空白・改行を 1 つの空白にまとめ、前後の空白を削った 1 行になる。
    it('collapses a preview to one bounded line', () => {
      const summary = summarize('  lots\n  of\n  whitespace  ');
      expect(summary.preview).toBe('lots of whitespace');
    });

    it('caps the preview length', () => {
      const summary = summarize('x'.repeat(MAX_PREVIEW_LENGTH + 50));
      expect(summary.preview).toHaveLength(MAX_PREVIEW_LENGTH + 1); // plus ellipsis （省略記号 '…' の分を足す）
      expect(summary.preview.endsWith('…')).toBe(true);
    });

    // [AC17] Both bounds, and the flag that lets a surface say so.
    // [AC17] 2 つの上限（行数と行の長さ）と、表示側が「切り詰めた」と伝えられるようにするフラグ（truncated）。
    it('bounds the body by line count', () => {
      const summary = summarize(
        Array.from({ length: MAX_BODY_LINES + 10 }, (_, i) => `line ${i}`).join(
          '\n',
        ),
      );
      expect(summary.body.split('\n')).toHaveLength(MAX_BODY_LINES);
      expect(summary.truncated).toBe(true);
    });

    it('bounds the body by line length', () => {
      const summary = summarize('y'.repeat(MAX_BODY_LINE_LENGTH + 10));
      expect(summary.body).toHaveLength(MAX_BODY_LINE_LENGTH + 1);
      expect(summary.truncated).toBe(true);
    });

    // 【補足】上限内に収まるメッセージでは truncated が false になり、本文はそのまま。
    it('does not flag a message that fits', () => {
      const summary = summarize('short enough');
      expect(summary.truncated).toBe(false);
      expect(summary.body).toBe('short enough');
    });

    // [AC17] A non-string body is described rather than coerced.
    // [AC17] 文字列でない本文（テキストブロックの配列など）は、無理に文字列化せず「プレビューできない内容」と説明する。
    it('describes an unpreviewable body', () => {
      const summary = summarize([
        { type: 'text', text: 'a' },
        { type: 'text', text: 'b' },
      ] as QueuedCommand['prompt']);
      expect(summary.body).toContain('Unpreviewable content: 2 block(s)');
      // The placeholder fully describes it, so there is nothing to warn about.
      // 代わりの文言が内容を完全に説明しているので、警告（truncated）すべきことはない。
      expect(summary.truncated).toBe(false);
    });

    // [AC17] Identity is a claim, and the type carries it as one.
    // [AC17] 身元はあくまで自己申告であり、型もそれを申告として扱う（フィールド名が claimedName / claimedAddress）。
    // 【補足】申告された名前とアドレスにも無害化が適用される（埋め込まれた ESC やゼロ幅スペースが消える）。
    it('sanitizes the claimed name and address', () => {
      const summary = summarizeHeldMessage({
        command: command('hi'),
        from: 'uds:/tmp/​peer.sock',
        fromName: 'worker[0m',
      });
      expect(summary.claimedName).toBe('worker[0m');
      expect(summary.claimedAddress).toBe('uds:/tmp/peer.sock');
    });

    // 【補足】添付ファイルのパス一覧が渡されれば、その件数を attachmentCount として要約に含める。
    it('counts attachments', () => {
      const summary = summarizeHeldMessage({
        command: command('hi'),
        from: 'uds:/tmp/a.sock',
        attachmentPaths: ['/uploads/one', '/uploads/two'],
      });
      expect(summary.attachmentCount).toBe(2);
    });

    // [RA6] What a reviewer decides on is the message, not the envelope the
    // model reads. Regression: previewing `prompt` spent the whole 120-character
    // budget on the opening tag and showed none of the message.
    //
    // 日本語
    // [RA6] レビューする人が判断する対象はメッセージであり、モデルが読むエンベロープではない。
    // 回帰（regression）の記録: 以前は `prompt` をプレビューしていたため、120 文字の枠を開始タグだけで使い切り、
    // メッセージ本体が 1 文字も表示されなかった。
    // 【補足】そのため origin.body（枠なしの本文）があればそちらを要約に使う。
    it('[RA6] previews the message body, not the envelope wrapping it', () => {
      const body = 'please run the integration suite and report the failures';
      const summary = summarizeHeldMessage({
        command: peerCommand(body),
        from: 'uds:%2Ftmp%2Fqwen-socks%2F12345.sock',
      });
      expect(summary.preview).toBe(body);
      expect(summary.body).toBe(body);
      expect(summary.preview).not.toContain('cross-session-message');
    });

    // [RA6] The flag has to describe the body, not the wrapping — an envelope is
    // never "short enough" once its attributes are counted.
    // [RA6] 切り詰めフラグは、包み（エンベロープ）ではなく本文について判定しなければならない。
    // 属性まで数えると、エンベロープは決して「十分短い」にはならないからだ。
    it('[RA6] measures truncation against the body', () => {
      const body = Array.from(
        { length: MAX_BODY_LINES + 10 },
        (_, i) => `line ${i}`,
      ).join('\n');
      const summary = summarizeHeldMessage({
        command: peerCommand(body),
        from: 'uds:%2Ftmp%2Fqwen-socks%2F12345.sock',
      });
      expect(summary.body.split('\n')).toHaveLength(MAX_BODY_LINES);
      expect(summary.body).not.toContain('cross-session-message');
      expect(summary.truncated).toBe(true);
    });

    // [RA6] An envelope may carry an empty body, and blank space in the dialog
    // would say less than the markup this replaced.
    // [RA6] エンベロープの本文が空のこともある。ダイアログに空白を出すと、以前表示していたマークアップ（タグ）よりも情報が少なくなってしまう。
    // 【補足】そこで空・空白のみの本文は '(empty message)' と明示する。
    it('[RA6] names an empty body rather than rendering blank space', () => {
      for (const body of ['', '   \n  ']) {
        const summary = summarizeHeldMessage({
          command: peerCommand(body),
          from: 'uds:%2Ftmp%2Fqwen-socks%2F12345.sock',
        });
        expect(summary.preview).toBe('(empty message)');
        expect(summary.body).toBe('(empty message)');
      }
    });
  });

});
