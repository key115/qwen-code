/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: src/contracts.ts の単体テスト。
// contracts.ts は MCP サーバー（Node 側、src/mcp.ts）とブラウザ側 App（src/app/controller.ts）が共有する「契約」で、
//   - createShowResult(): generated_ui_show の入力を検証し、ツール結果（CallToolResult）を作る
//   - parseToolResult(): App 側で受け取った結果を検証し、ドキュメント本体を取り出す
//   - hashDocument()/serializeDocument(): 内容の SHA-256 から documentId を作る
// を提供する。ここでは「結果の 3 か所（content / structuredContent / _meta）の役割分担」
// 「改ざん・不一致の検出」「不可視文字の除去」「サイズ予算（24,000 文字/バイト）」を重点的に検証する。
// これらが崩れると、改ざんされたカードが描画されたり、モデルに見えるテキストに HTML/JS が漏れたりする。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CARD_ID,
  createShowResult,
  documentSchema,
  hashDocument,
  MAX_RESULT_BYTES,
  MAX_RESULT_CHARS,
  META_KEY,
  parseToolResult,
  serializeDocument,
  showInputSchema,
  type ShowInput,
} from './contracts.js';

// 【補足】各テストで共通に使う正しい入力例（レンジ入力の値を 2 倍して表示する小さなビュー）。
const input: ShowInput = {
  title: 'Capacity simulation',
  summary: 'Adjust the assumed arrival rate to compare estimated capacity.',
  html: '<label>Rate <input id="rate" type="range" value="20"></label><p id="answer"></p>',
  css: 'label { display: block; }',
  javascript: 'ui.text("answer", String(Number(ui.input("rate").value) * 2));',
};

// 【補足】「生成ビューは不変（immutable）」という契約全体のテスト群。
// 一度作ったカードの内容は documentId（内容のハッシュ）に結び付けられ、後から変えられないことを確かめる。
describe('immutable generated view contract', () => {
  // 【補足】ツール結果の 3 つの置き場所の役割を検証する:
  //   - _meta[META_KEY]: App 用の完全なスナップショット（HTML/CSS/JS を含む全文）
  //   - structuredContent: 公開情報（ID・タイトル・要約・cardId）のみ。ソースは含めない
  //   - content: 「タイトル + 改行 + 要約」の読めるテキスト（App を描画できないクライアントやモデル向け）
  // ソースが structuredContent / content に漏れないこと、区切りが実際の改行文字（文字コード 10）であり
  // エスケープされた "\n" 文字列ではないこと、も確認している。
  it('keeps source only in the complete private snapshot', () => {
    const result = createShowResult(input);
    const document = parseToolResult(result);
    expect(document).toEqual({
      schemaVersion: 1,
      documentId: hashDocument(input),
      cardId: expect.stringMatching(CARD_ID),
      ...input,
    });
    expect(result.structuredContent).toEqual({
      schemaVersion: 1,
      documentId: document.documentId,
      title: input.title,
      summary: input.summary,
      cardId: document.cardId,
    });
    expect(result.content).toEqual([
      { type: 'text', text: `${input.title}\n${input.summary}` },
    ]);
    const text = result.content[0];
    if (text.type !== 'text') throw new Error('Expected a text summary.');
    expect(text.text.charCodeAt(input.title.length)).toBe(10);
    expect(text.text).not.toContain(String.raw`\n`);
    expect(JSON.stringify(result.structuredContent)).not.toContain(input.html);
    expect(JSON.stringify(result.content)).not.toContain(input.javascript);
    expect(result._meta).toEqual({ [META_KEY]: document });
  });

  // 【補足】ハッシュがキーの並び順に依存せず（正規化シリアライズ）、Node 標準の SHA-256 と同じ値になることを確認する。
  // App（ブラウザ）側は @noble/hashes で再計算するので、両者が一致しないと正しいカードも拒否されてしまう。
  // withoutCard は毎回ランダムに変わる cardId を除いて比較するためのヘルパー（分割代入で cardId を取り除く）。
  it('hashes explicit canonical fields consistently with Node SHA-256', () => {
    const reordered = {
      javascript: input.javascript,
      css: input.css,
      html: input.html,
      summary: input.summary,
      title: input.title,
    };
    const expected = JSON.stringify({ schemaVersion: 1, ...input });
    expect(serializeDocument(reordered)).toBe(expected);
    expect(hashDocument(reordered)).toBe(
      `g1_${createHash('sha256').update(expected).digest('hex')}`,
    );
    const withoutCard = (value: unknown) => {
      const { cardId: _cardId, ...document } = parseToolResult(value);
      return document;
    };
    expect(withoutCard(createShowResult(reordered))).toEqual(
      withoutCard(createShowResult(input)),
    );
  });

  // 【補足】同じ内容で 2 回呼んでも documentId（内容ハッシュ）は同じ、cardId（カードごとの識別子）は毎回別になる。
  // cardId がハッシュに含まれないので、同じ内容のカードでも状態（ui.state）を別々に保存できる。
  it('mints a separate card id for every result, outside the document hash', () => {
    const first = parseToolResult(createShowResult(input));
    const second = parseToolResult(createShowResult(input));
    expect(first.documentId).toBe(second.documentId);
    expect(first.cardId).toMatch(CARD_ID);
    expect(second.cardId).toMatch(CARD_ID);
    expect(first.cardId).not.toBe(second.cardId);
  });

  // 【補足】後方互換性: cardId 導入前に記録された結果（cardId 無し）は受け入れて cardId を undefined とし、
  // 一方で形式の不正な cardId（短すぎ・接頭辞違い・数値）は拒否することを確認する。
  // 過去のセッション履歴を再表示したときに古いカードが壊れないようにするため。
  it('accepts a recorded result without a card id and rejects a malformed one', () => {
    const result = createShowResult(input);
    const document = result._meta![META_KEY] as Record<string, unknown>;
    const { cardId: _cardId, ...recorded } = document;
    const { cardId: _publicCardId, ...publicSummary } =
      result.structuredContent!;
    expect(
      parseToolResult({
        ...result,
        structuredContent: publicSummary,
        _meta: { [META_KEY]: recorded },
      }).cardId,
    ).toBeUndefined();
    for (const cardId of ['gc_short', 'card_aaaaaaaaaaaaaaaaaaaa', 7])
      expect(() =>
        parseToolResult({
          ...result,
          _meta: { [META_KEY]: { ...document, cardId } },
        }),
      ).toThrow();
  });

  // 【補足】structuredContent に cardId が載ること、structuredContent に cardId が無い古い結果も
  // _meta 側の cardId で解釈できること、両者が食い違えば 'identity'（同一性）エラーになることを確認する。
  it('names the card in structured content and parses results recorded before it did', () => {
    const result = createShowResult(input);
    const { cardId, ...recorded } = result.structuredContent!;
    expect(cardId).toMatch(CARD_ID);
    expect(
      parseToolResult({ ...result, structuredContent: recorded }).cardId,
    ).toBe(cardId);
    expect(() =>
      parseToolResult({
        ...result,
        structuredContent: { ...recorded, cardId: `gc_${'a'.repeat(22)}` },
      }),
    ).toThrow('identity');
  });

  // 【補足】revises（どの既存カードを置き換えるか）は記録されるがハッシュには含まれない。
  // また空文字・不正形式・数値・null の revises は入力検証で拒否される。
  it('records the card a call revises outside the document hash', () => {
    const revises = `gc_${'b'.repeat(22)}`;
    const document = parseToolResult(createShowResult({ ...input, revises }));
    expect(document.revises).toBe(revises);
    expect(document.documentId).toBe(hashDocument(input));
    for (const value of ['', 'gc_short', 'card_aaaaaaaaaaaaaaaaaaaa', 7, null])
      expect(() => createShowResult({ ...input, revises: value })).toThrow();
  });

  // 【補足】タイトル/要約に含まれる端末制御文字（ESC シーケンス \u001b[2J = 画面消去、BEL \u0007、\r）が
  // 読めるフォールバックとスナップショットの両方から除去されることを確認する。
  // ターミナルに表示されたときに画面を壊されたり偽装されたりするのを防ぐため。タブと改行は残る。
  it('keeps terminal control characters out of the readable fallback', () => {
    const candidate = {
      ...input,
      title: 'Title\u001b[2J',
      summary: 'Line one\r\nLine two\tvalue\u0007',
    };
    const result = createShowResult(candidate);
    const text = result.content[0];
    if (text.type !== 'text') throw new Error('Expected a text summary.');
    expect(text.text).toBe('Title[2J\nLine one\nLine two\tvalue');
    expect(parseToolResult(result)).toMatchObject({
      ...candidate,
      title: 'Title[2J',
      summary: 'Line one\nLine two\tvalue',
    });
  });

  // 【補足】不可視の書式文字（\u202e = 右から左への表示切替 RLO、\u2028 = 行区切り、\u200b = ゼロ幅スペース）が
  // すべての公開チャネルから除去されることを確認する。RLO を使うと "deliah" が逆順に見えるなど表示を偽装できるため。
  it('keeps invisible formatting characters out of every public channel', () => {
    const result = createShowResult({
      ...input,
      title: 'Rate\u202edeliah',
      summary: 'Line\u2028one\u200bvalue',
    });
    const text = result.content[0];
    if (text.type !== 'text') throw new Error('Expected a text summary.');
    expect(text.text).toBe('Ratedeliah\nLineonevalue');
    expect(JSON.stringify(result.structuredContent)).not.toMatch(
      /[\p{Cf}\p{Zl}\p{Zp}]/u,
    );
    const document = parseToolResult(result);
    expect(document.title).toBe('Ratedeliah');
    expect(document.summary).toBe('Lineonevalue');
  });

  // 【補足】除去しすぎないことの確認: 中国語や、ZWJ（\u200d）で結合した絵文字 👩\u200d💻、ZWNJ（\u200c）は残し、
  // 正規化後の値で documentId・structuredContent・content が一貫していることを検証する。
  // 最後の expect は、呼び出し元の入力オブジェクト（candidate）自体は書き換えられていないことの確認。
  it('preserves text and emoji joiners while binding the normalized public fields', () => {
    const candidate = {
      ...input,
      title: '中文👩‍💻\u202eTitle\u200b',
      summary: 'A\u200cB\r\nLine\tvalue\u0007\u0085\u00ad\ufeff\u2028\u2029',
    };
    const normalized = {
      ...candidate,
      title: '中文👩‍💻Title',
      summary: 'A\u200cB\nLine\tvalue',
    };
    const result = createShowResult(candidate);
    const document = parseToolResult(result);
    expect(document).toMatchObject(normalized);
    expect(document.documentId).toBe(hashDocument(normalized));
    expect(result.structuredContent).toMatchObject({
      title: normalized.title,
      summary: normalized.summary,
      documentId: document.documentId,
    });
    expect(result.content).toEqual([
      { type: 'text', text: `${normalized.title}\n${normalized.summary}` },
    ]);
    expect(candidate.title).toContain('\u202e');
  });

  // 【補足】空白・結合子・除去対象の制御文字だけのタイトル/要約は、除去後に「見た目が空」になるので拒否する。
  // as const はタプルをリテラル型（'title' | 'summary'）として扱わせる TypeScript の指定。
  it.each(['title', 'summary'] as const)(
    'rejects a %s containing only whitespace, joiners or removed controls',
    (field) => {
      for (const value of [
        '\u202e\u0007',
        ' \t\n',
        '\u200c',
        '\u200d\u200c',
        ' \t\u200d\n\u200c ',
      ]) {
        expect(() => createShowResult({ ...input, [field]: value })).toThrow(
          'Invalid generated view document.',
        );
      }
    },
  );

  // 【補足】改ざん検出: 除去されていない（RLO を含む）タイトル/要約で正しいハッシュを付けた「偽造スナップショット」は、
  // 読めるテキストが一致していても 'identity' エラーで拒否される。
  // 不可視文字を含む値は createShowResult() では決して作られないので、存在すれば偽造とみなせる。
  it.each(['title', 'summary'] as const)(
    'rejects a stored snapshot with an unswept %s and matching readable text',
    (field) => {
      const raw = { ...input, [field]: 'Unsafe\u202evalue' };
      const readable = { ...raw, [field]: 'Unsafevalue' };
      const document = {
        schemaVersion: 1 as const,
        documentId: hashDocument(raw),
        ...raw,
      };
      const forged = {
        content: [
          {
            type: 'text' as const,
            text: `${readable.title}\n${readable.summary}`,
          },
        ],
        structuredContent: {
          schemaVersion: 1 as const,
          documentId: document.documentId,
          title: raw.title,
          summary: raw.summary,
        },
        _meta: { [META_KEY]: document },
      };
      expect(() => parseToolResult(forged)).toThrow('identity');
    },
  );

  // 【補足】structuredContent のタイトル/要約のどちらか一方だけを書き換えても、不一致として検出される。
  it.each(['title', 'summary'] as const)(
    'rejects a changed public %s independently of the other public fields',
    (field) => {
      const result = createShowResult(input);
      result.structuredContent![field] = 'Other';
      expect(() => parseToolResult(result)).toThrow('identity');
    },
  );

  // 【補足】ハッシュまで正しく作り直した保存済みスナップショットでも、タイトル/要約が読める文字を含まなければ拒否する。
  // parseToolResult() 側でも「空でないこと」を独立に検査していることの確認。
  it.each(['title', 'summary'] as const)(
    'rejects a matching saved snapshot whose %s has no readable text',
    (field) => {
      for (const value of [' ', '\u200c\u200d']) {
        const result = createShowResult(input);
        const raw = { ...input, [field]: value };
        const document = {
          ...parseToolResult(result),
          ...raw,
          documentId: hashDocument(raw),
        };
        result._meta![META_KEY] = document;
        result.structuredContent = {
          schemaVersion: 1,
          documentId: document.documentId,
          title: raw.title,
          summary: raw.summary,
        };
        result.content = [
          { type: 'text', text: `${raw.title}\n${raw.summary}` },
        ];
        expect(() => parseToolResult(result)).toThrow();
      }
    },
  );

  // 【補足】5 つのソースフィールドのどれを書き換えても documentId と一致しなくなり 'identity' エラーになる
  // （＝すべてのフィールドがハッシュに含まれている）ことを確認する。
  it.each(['title', 'summary', 'html', 'css', 'javascript'] as const)(
    'binds %s to the snapshot identity',
    (field) => {
      const result = createShowResult(input);
      const document = parseToolResult(result);
      result._meta![META_KEY] = {
        ...document,
        [field]: `${document[field]} changed`,
      };
      expect(() => parseToolResult(result)).toThrow('identity');
      expect(
        hashDocument({ ...input, [field]: `${input[field]} changed` }),
      ).not.toBe(document.documentId);
    },
  );

  // 【補足】結果オブジェクトが呼び出し間や呼び出し元オブジェクトと共有されていないこと（防御的コピー）を確認する。
  // 入力オブジェクトを後で変更しても、また parseToolResult() の戻り値を書き換えても、作成済みの結果は変わらない。
  it('does not share or mutate snapshots across calls or caller objects', () => {
    const candidate = { ...input };
    const first = createShowResult(candidate);
    const original = JSON.stringify(first);
    candidate.html = '<p>Second document</p>';
    const second = createShowResult(candidate);
    expect(JSON.stringify(first)).toBe(original);
    expect(parseToolResult(first).documentId).not.toBe(
      parseToolResult(second).documentId,
    );
    const parsed = parseToolResult(first);
    parsed.html = '<p>Changed reader copy</p>';
    expect(JSON.stringify(first)).toBe(original);
  });

  // 【補足】入力検証: 未知のフィールド、空や上限超え（title 120 / summary 2,000 / html 12,000 / css 6,000 /
  // javascript 12,000 文字）、型違いはすべて拒否する。切り詰めて受け入れることはしない（ソースが壊れるため）。
  it.each([
    { ...input, unknown: true },
    { ...input, title: '' },
    { ...input, title: 'x'.repeat(121) },
    { ...input, summary: '' },
    { ...input, summary: 'x'.repeat(2001) },
    { ...input, html: '' },
    { ...input, html: 'x'.repeat(12_001) },
    { ...input, css: 'x'.repeat(6001) },
    { ...input, javascript: 'x'.repeat(12_001) },
    { ...input, html: 123 },
  ])('rejects invalid fields without truncation', (candidate) => {
    expect(showInputSchema.safeParse(candidate).success).toBe(false);
    expect(() => createShowResult(candidate)).toThrow(
      'Invalid generated view document.',
    );
  });

  // 【補足】検証エラーのメッセージに上限・下限（>=1, <=120）が含まれることを確認する。
  // モデルが何を直せばよいか分かるようにするため。
  it('keeps field bounds in validation messages', () => {
    const messageFor = (title: unknown) => {
      const result = showInputSchema.safeParse({ ...input, title });
      if (result.success) throw new Error('Expected validation to fail.');
      return result.error.issues[0].message;
    };
    expect(messageFor(42)).toBe('Expected text.');
    expect(messageFor('')).toContain('>=1');
    expect(messageFor('x'.repeat(121))).toContain('<=120');
  });

  // 【補足】境界値テスト: JSON 化した結果全体がちょうど MAX_RESULT_CHARS（24,000）なら受け入れ、
  // 1 文字増えると 'budget' エラーになることを確認する。ASCII なので文字数とバイト数が一致する。
  // remaining は「上限までに残っている文字数」で、javascript をその長さで埋めて境界ちょうどにしている。
  it('accepts the exact serialized ASCII budget and rejects one more byte', () => {
    const candidate = {
      ...input,
      html: 'h'.repeat(12_000),
      css: 'c'.repeat(6000),
      javascript: '',
    };
    const remaining =
      MAX_RESULT_CHARS - JSON.stringify(createShowResult(candidate)).length;
    candidate.javascript = 'j'.repeat(remaining);
    const result = createShowResult(candidate);
    expect(JSON.stringify(result).length).toBe(MAX_RESULT_CHARS);
    expect(Buffer.byteLength(JSON.stringify(result))).toBe(MAX_RESULT_BYTES);
    expect(parseToolResult(result).javascript).toBe(candidate.javascript);
    expect(() =>
      createShowResult({
        ...candidate,
        javascript: `${candidate.javascript}j`,
      }),
    ).toThrow('budget');
  });

  // 【補足】予算は「文字数」だけでなく「UTF-8 バイト数」と「JSON エスケープ後の長さ」でも数える。
  //   - '界' は 1 文字 3 バイト → 8000 文字で 24,000 バイトを超える
  //   - '\u0001' は JSON で "\u0001"（6 文字）にエスケープされる → 文字数上限を超える
  // どちらも個別フィールドの上限（showInputSchema）は満たすが、結果全体では予算超過になる。
  it('counts UTF-8 bytes and JSON escaping in the complete result', () => {
    const unicode = { ...input, html: '<p>中文 😀</p>' };
    expect(parseToolResult(createShowResult(unicode))).toMatchObject(unicode);
    const tooManyBytes = { ...input, html: '界'.repeat(8000) };
    expect(showInputSchema.safeParse(tooManyBytes).success).toBe(true);
    expect(() => createShowResult(tooManyBytes)).toThrow('budget');
    const tooMuchEscaping = { ...input, html: '\u0001'.repeat(8000) };
    expect(showInputSchema.safeParse(tooMuchEscaping).success).toBe(true);
    expect(() => createShowResult(tooMuchEscaping)).toThrow('budget');
  });

  // 【補足】受信側（parseToolResult）でも、スナップショットを使う前に結果全体のサイズを検証することを確認する。
  // 文字数は上限未満でもバイト数で超えるケース（'界'）も拒否される。
  it('validates the whole received result before consuming its snapshot', () => {
    const result = createShowResult(input);
    const oversized = {
      ...result,
      content: [{ type: 'text', text: 'x'.repeat(MAX_RESULT_CHARS) }],
    };
    expect(() => parseToolResult(oversized)).toThrow('budget');
    const oversizedBytes = {
      ...result,
      content: [{ type: 'text', text: '界'.repeat(8000) }],
    };
    expect(JSON.stringify(oversizedBytes).length).toBeLessThan(
      MAX_RESULT_CHARS,
    );
    expect(() => parseToolResult(oversizedBytes)).toThrow('budget');
  });

  // 【補足】様々な不正な結果を拒否することの確認:
  // エラー結果（isError: true）、_meta 欠落、未知のスキーマバージョン、余分なキー、
  // structuredContent にソースを入れたもの、content の書き換え、documentId のすり替え、
  // ツール引数そのものを渡したもの、null/undefined など。
  // 「ホストや他のツールの結果を、正規の生成ビューと取り違えない」ための防御。
  it('rejects unsupported snapshots, error results and metadata substitutions', () => {
    const result = createShowResult(input);
    const document = parseToolResult(result);
    const invalid = [
      { ...result, isError: true },
      { ...result, _meta: undefined },
      { ...result, _meta: {} },
      { ...result, _meta: { [META_KEY]: { ...document, schemaVersion: 2 } } },
      { ...result, _meta: { [META_KEY]: { ...document, extra: true } } },
      { ...result, _meta: { [META_KEY]: document, extra: true } },
      { ...result, extra: true },
      { ...result, structuredContent: document },
      { ...result, content: [{ type: 'text', text: 'Another summary' }] },
      {
        ...result,
        structuredContent: {
          ...result.structuredContent,
          documentId: `g1_${'0'.repeat(64)}`,
        },
      },
      { content: [{ type: 'text', text: JSON.stringify(document) }] },
      { structuredContent: document },
      { toolArguments: input },
      null,
      undefined,
    ];
    for (const value of invalid) {
      expect(() => parseToolResult(value)).toThrow();
    }
    expect(documentSchema.safeParse({ ...document, extra: true }).success).toBe(
      false,
    );
  });

  // 【補足】循環参照を持つ値（JSON.stringify できない）でも、例外が漏れず決まったメッセージで失敗することを確認する。
  it('rejects non-serializable data with a bounded error', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(() => parseToolResult(circular)).toThrow(
      'Invalid generated view result.',
    );
  });

  // 【補足】README と SKILL.md に載っているツール引数の例（各 2 件）が、そのまま createShowResult() → parseToolResult()
  // を往復できることを確認する。ドキュメントと実装の不整合を防ぐ回帰テスト。
  it.each(['../README.md', '../skills/generated-ui/SKILL.md'])(
    'accepts every complete documented tool argument in %s',
    (path) => {
      const text = readFileSync(new URL(path, import.meta.url), 'utf8');
      const examples = [...text.matchAll(/```json\n([\s\S]*?)\n```/g)];
      expect(examples).toHaveLength(2);
      for (const [, json] of examples) {
        const example: unknown = JSON.parse(json);
        expect(parseToolResult(createShowResult(example))).toMatchObject(
          showInputSchema.parse(example),
        );
      }
    },
  );
});
