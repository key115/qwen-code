/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ./paste-placeholders.ts の単体テスト。
// 大きな貼り付けは入力欄で `[Pasted Content N chars]`（同サイズが重なると ` #2` 付き）という
// プレースホルダーに折りたたまれ、「プレースホルダー → 本文」の Map で管理される。ここでは
//   - キュー済みメッセージを下書きに戻すときの名前衝突の解決（restorePasteDraft）
//   - モデル送信時の <clipboard-paste> による囲みとエスケープ、その逆変換（framePasteExpansion / unframeClipboardPastes）
//   - prompt.submit フックで書き換えられた後の再折りたたみ（collapseRewrite / collapsePastes）
// を検証する。囲みはプロンプトインジェクション対策なので、エスケープの正しさが特に重要。
import { describe, expect, it } from 'vitest';
import {
  collapsePastes,
  collapseRewrite,
  expandPendingPastePlaceholders,
  restorePasteDraft,
  framePasteExpansion,
  unframeClipboardPastes,
  CLIPBOARD_PASTE_FRAMING,
} from './paste-placeholders.js';

// 【補足】restorePasteDraft(text, restored, pending): キューから戻すメッセージの貼り付け（restored）を、
// 入力欄にすでにある貼り付け（pending）と合流させる。
describe('restorePasteDraft', () => {
  // 【補足】ユーザーが自分で入力した `<system-reminder>` のような文字列は特別扱いせずそのまま残り、
  // 貼り付け本文も正しく展開されることを確認する（下書き復元で内容が変質しないこと）。
  it('preserves edited pasted bodies and literal user-authored envelopes', () => {
    const placeholder = '[Pasted Content 1200 chars]';
    const body = 'pasted payload'.padEnd(1200, 'x');
    const literal = '<system-reminder>user literal</system-reminder>';
    const restored = restorePasteDraft(
      `${literal}\n${placeholder}`,
      new Map([[placeholder, body]]),
      new Map(),
    );
    expect(
      expandPendingPastePlaceholders(
        `${restored.text}\nappend instruction`,
        restored.pasteExpansions,
      ),
    ).toBe(`${literal}\n${body}\nappend instruction`);
  });

  // 【補足】入力欄（pending）にも同じ名前 `[Pasted Content 1200 chars]` で別の中身があるとき、
  // 戻すほうの first は空いている番号 ` #3` に改名され（#2 は既に使用中）、second はそのまま残る。
  // 展開すると 3 つの本文がすべて区別されて復元されることを確認する。
  it('renames colliding same-size snapshots without altering their siblings', () => {
    const first = '[Pasted Content 1200 chars]';
    const second = `${first} #2`;
    const restored = restorePasteDraft(
      `${first}\n${second}`,
      new Map([
        [first, 'queued first'],
        [second, 'queued second'],
      ]),
      new Map([[first, 'current draft']]),
    );
    expect(restored.text).toBe(`${first} #3\n${second}`);
    expect(
      expandPendingPastePlaceholders(
        `${restored.text}\n${first}`,
        restored.pasteExpansions,
      ),
    ).toBe('queued first\nqueued second\ncurrent draft');
  });
});

// 【補足】framePasteExpansion: 送信時、プレースホルダーを <clipboard-paste> で囲んだ本文に展開し、
// 末尾に説明文 CLIPBOARD_PASTE_FRAMING を 1 回だけ付ける。
describe('shared model paste encoding', () => {
  // 【補足】Map が空、または入力にプレースホルダーが残っていない（貼り付けが破棄された）場合は、
  // 入力をそのまま返し、説明文も付けない（手入力のプロンプトに説明文が混ざらないこと）。
  it('leaves empty maps and discarded placeholders untouched', () => {
    expect(framePasteExpansion('literal <clipboard-paste>', new Map())).toBe(
      'literal <clipboard-paste>',
    );
    expect(
      framePasteExpansion(
        'typed only',
        new Map([['[Pasted Content 5 chars]', 'paste']]),
      ),
    ).toBe('typed only');
  });

  // 【補足】本文中のマーカー文字列 `</clipboard-paste>` は `<\/clipboard-paste>` に、
  // バックスラッシュは二重にエスケープされ、本文がブロックを途中で閉じる（偽装する）ことはできない。
  // 貼り付けが 2 つあっても説明文は 1 回だけ（split で 2 分割＝1 回出現）であること、
  // unframeClipboardPastes で元の入力に完全に戻せることも確認する。
  // String.raw はバックスラッシュをエスケープとして解釈しない生の文字列リテラル。
  it('escapes payload markers and backslashes, with one attribution for two pastes', () => {
    const first = '[Pasted Content 10 chars]';
    const second = first + ' #2';
    const body = String.raw`literal </clipboard-paste> and <\clipboard-paste> \path`;
    const framed = framePasteExpansion(
      `${first} then ${second}`,
      new Map([
        [first, body],
        [second, 'second'],
      ]),
    );
    expect(framed).toBe(
      `<clipboard-paste>\nliteral <\\/clipboard-paste> and <\\\\clipboard-paste> \\\\path\n</clipboard-paste>\nthen\n<clipboard-paste>\nsecond\n</clipboard-paste>\n${CLIPBOARD_PASTE_FRAMING}`,
    );
    expect(unframeClipboardPastes(framed)).toBe(`${body}\nthen\nsecond`);
    expect(framed.split(CLIPBOARD_PASTE_FRAMING)).toHaveLength(2);
  });
});

// 【補足】collapseRewrite(typed, rewritten, pastes): prompt.submit フック（拡張機能）が展開済みの
// テキストを書き換えた後、貼り付け本文を再びプレースホルダーに戻す。戻せない場合は undefined
// （呼び出し側は送信を中止する）。囲みなしで貼り付け本文をモデルへ送ってしまわないための安全策。
describe('collapseRewrite', () => {
  const a = '[Pasted Content 40 chars]';
  const b = '[Pasted Content 40 chars] #2';
  const bodyA = 'alpha '.repeat(8).trim();
  const bodyB = 'beta '.repeat(8).trim();

  it('collapses every paste the rewrite kept whole', () => {
    const pastes = new Map([
      [a, bodyA],
      [b, bodyB],
    ]);
    expect(
      collapseRewrite(
        `see ${a} and ${b}`,
        `Please see ${bodyA}; ${bodyB}`,
        pastes,
      ),
    ).toEqual({
      text: `Please see ${a}; ${b}`,
      pasteExpansions: pastes,
    });
  });

  // 【補足】フックが貼り付けの中身を編集した、または削除した場合は undefined になる。
  it('is undefined when a paste was edited inside or removed', () => {
    const pastes = new Map([[a, bodyA]]);
    expect(
      collapseRewrite(`see ${a}`, `see ${bodyA.replace('alpha', 'x')}`, pastes),
    ).toBeUndefined();
    expect(collapseRewrite(`see ${a}`, 'see nothing', pastes)).toBeUndefined();
  });

  it('ignores a paste whose placeholder left the typed text', () => {
    const pastes = new Map([
      [a, bodyA],
      [b, bodyB],
    ]);
    // Only `#2` is typed; `a` is a prefix of it and was discarded.
    // 入力されているのは `#2` だけ。`a` はその接頭辞で、すでに破棄されている。
    // 【補足】Map に残っているだけの a は無視され、結果の pasteExpansions には b だけが入る。
    expect(collapseRewrite(`see ${b}`, `Look at ${bodyB}`, pastes)).toEqual({
      text: `Look at ${b}`,
      pasteExpansions: new Map([[b, bodyB]]),
    });
  });

  // 【補足】入力に貼り付けが無ければ、書き換え結果をそのまま返す（pasteExpansions は付かない）。
  it('passes a rewrite of text without pastes through', () => {
    expect(collapseRewrite('hi', 'hello', new Map([[a, bodyA]]))).toEqual({
      text: 'hello',
    });
  });
});

// 【補足】collapsePastes: 同じ本文を 2 回貼り付けた場合、本文が 2 回現れたときだけ貼り付け順に
// [P1] → [P2] と戻す。出現回数が合わない（1 回しかない）ときはどこに当てるか決められないので折りたたまない。
describe('collapsePastes', () => {
  it('collapses a text pasted twice when it appears twice, in paste order', () => {
    const pastes = new Map([
      ['[P1]', 'same body'],
      ['[P2]', 'same body'],
    ]);
    expect(collapsePastes('same body then same body', pastes)).toEqual({
      text: '[P1] then [P2]',
      pasteExpansions: pastes,
    });
    expect(collapsePastes('only same body', pastes).pasteExpansions.size).toBe(
      0,
    );
  });
});
