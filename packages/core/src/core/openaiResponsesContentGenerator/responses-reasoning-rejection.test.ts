/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  countReasoningItems,
  isEncryptedReasoningRejection,
  downgradeEncryptedReasoningItems,
  downgradeRejectedReasoningItems,
  parseReasoningIdRejection,
} from './responses-reasoning-rejection.js';
import type { ResponsesApiInputItem } from './types.js';

// 【補足】このファイルの役割: ./responses-reasoning-rejection.ts の純粋関数群の単体テスト。
// - parseReasoningIdRejection: 400 エラーボディが「再送した reasoning アイテムの id が長すぎる」
//   拒否かどうかを、フェイルクローズ（fail-closed: 曖昧なら undefined）で分類できるか。
// - downgradeRejectedReasoningItems / downgradeEncryptedReasoningItems: 拒否された reasoning を
//   要約メッセージへ置換し、対になる tool call グループを道連れに除去できるか。
// - isEncryptedReasoningRejection: `invalid_encrypted_content` 拒否を厳密に認識できるか。
// これらは ./responses-pipeline.ts の connect()（エラー分類）と buildReasoningReplayRetry()
// （1 回だけのリトライ）から使われる。パイプライン経由の結合テストは responses-pipeline.test.ts 側にある。

// Contract matrices for the classifier and the downgrade, written after the
// behavior was driven out through the pipeline seam. Every id and payload
// here is synthetic.
//
// 日本語
// 分類器（classifier）とダウングレード処理の「契約マトリクス」。挙動はパイプラインの継ぎ目
// （pipeline seam）経由のテストで先に固めており、その後でこの網羅表を書いた。ここに出てくる
// id やペイロードはすべて合成（架空）のもの。

// 【補足】`{ error: fields }` 形式の JSON 文字列を作るヘルパー。OpenAI のエラーボディの外形を模す。
function body(fields: Record<string, unknown>): string {
  return JSON.stringify({ error: fields });
}

// 【補足】OpenAI が実際に返す「id が 64 文字上限を超えた」エラーメッセージを模した定数。
// メッセージ中の 'input[1].id' と "maximum length 64" から、maxLength=64 が関連付けられる。
const MAX_64 =
  "Invalid 'input[1].id': string too long. Expected a string with maximum " +
  'length 64, but got a string with length 83 instead.';

// 【補足】code=string_above_max_length の正規の拒否ボディを作るヘルパー。param と message を差し替えて
// 「一致する／しない」の各ケースを作る。
function rejection(param: string, message: string): string {
  return body({
    message,
    type: 'invalid_request_error',
    param,
    code: 'string_above_max_length',
  });
}

// 【補足】parseReasoningIdRejection の分類契約。戻り値 { namedIndex, maxLength } の namedIndex は
// 拒否された input 配列の位置、maxLength はメッセージから確実に関連付けられた上限（不明なら null）。
// 誤判定するとリトライで会話履歴を不必要に書き換えるため、「曖昧なら undefined」を徹底的に検証している。
describe('parseReasoningIdRejection', () => {
  // 【補足】OpenAI API 直結時の標準形を正しく分類し、メッセージ中の上限 64 を採用することを確認する。
  it('classifies the direct API shape and trusts an associated maximum', () => {
    expect(
      parseReasoningIdRejection(400, rejection('input[1].id', MAX_64)),
    ).toEqual({ namedIndex: 1, maxLength: 64 });
  });

  // 【補足】トランスポートが既に JSON.parse 済みのオブジェクトを渡してきても分類できること。
  it('accepts an already-parsed object body', () => {
    expect(
      parseReasoningIdRejection(400, {
        error: {
          message: MAX_64,
          param: 'input[1].id',
          code: 'string_above_max_length',
        },
      }),
    ).toEqual({ namedIndex: 1, maxLength: 64 });
  });

  // 【補足】JSON の \uXXXX エスケープ（正規の文法）で書かれた param もデコードして一致させること。
  it('reads a \\u escape in the quoted parameter', () => {
    // "input[1]\u002Eid" -- a proxy re-encoding the body can escape the dot.
    // （訳: ボディを再エンコードするプロキシは、ドットを . のようにエスケープすることがある）
    const escaped =
      '{"error":{"message":"' +
      MAX_64 +
      '","param":"input[1]\\u002Eid","code":"string_above_max_length"}}';
    expect(parseReasoningIdRejection(400, escaped)).toEqual({
      namedIndex: 1,
      maxLength: 64,
    });
  });

  // 【補足】HTTP ステータスが厳密に 400 でなければ、ボディが一致していても分類しないこと。
  // it.each は Java の JUnit @ParameterizedTest に相当し、配列の各値でテストを 1 件ずつ生成する。
  it.each([200, 401, 404, 413, 429, 500, 502, 0, -1])(
    'refuses status %s even with a matching body',
    (status) => {
      expect(
        parseReasoningIdRejection(status, rejection('input[1].id', MAX_64)),
      ).toBeUndefined();
    },
  );

  // 【補足】文字列/オブジェクト以外や、JSON として不完全な文字列など「読めないボディ」は
  // 例外を投げずに undefined を返すこと（全域関数であることの確認）。
  it.each<[string, unknown]>([
    ['undefined', undefined],
    ['null', null],
    ['a number', 400],
    ['a boolean', true],
    ['an array', [{ code: 'string_above_max_length', param: 'input[1].id' }]],
    ['an empty string', ''],
    ['HTML', '<html><body>Bad Gateway</body></html>'],
    ['a JSON primitive', '"string_above_max_length input[1].id"'],
    ['a JSON array', '[{"code":"string_above_max_length"}]'],
    ['an unterminated object', '{"error":{"code":"string_above_max_length"'],
    ['an unterminated string', '{"error":{"code":"string_above_max_length}'],
  ])('returns undefined for %s', (_label, value) => {
    expect(parseReasoningIdRejection(400, value)).toBeUndefined();
  });

  // 【補足】循環参照で JSON.stringify が例外になるオブジェクトでも、クラッシュせず undefined になること。
  it('returns undefined for an object it cannot stringify', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(parseReasoningIdRejection(400, cyclic)).toBeUndefined();
  });

  // 【補足】ボディ長の上限（実装の MAX_BODY_CHARS = 64,000 文字）を超えたら解析しないこと。
  // 巨大なボディを 1 文字ずつ走査するコストを避ける防御。
  it('returns undefined for a body past the size bound', () => {
    const padded = JSON.stringify({
      error: {
        message: MAX_64,
        param: 'input[1].id',
        code: 'string_above_max_length',
        pad: 'x'.repeat(64_000),
      },
    });
    expect(padded.length).toBeGreaterThan(64_000);
    expect(parseReasoningIdRejection(400, padded)).toBeUndefined();
  });

  // 【補足】走査するオブジェクト数の予算（実装の MAX_OBJECT_CANDIDATES = 32）を使い切ったら
  // 諦めること。padded(n) は n 個のダミーオブジェクトの後ろに本物の error を置いたボディを作る。
  it('returns undefined once the object-candidate budget is exhausted', () => {
    const padded = (count: number) =>
      `{"items":[${Array.from({ length: count }, (_, i) => `{"n":${i}}`).join(
        ',',
      )}],"error":{"message":"${MAX_64}","param":"input[1].id","code":"string_above_max_length"}}`;
    // The identical shape under the bound still classifies, so this is the
    // bound firing rather than the shape failing to parse.
    //
    // 日本語
    // 上限内なら同じ形のボディは分類できる。したがって 40 個で失敗するのは形の解析失敗ではなく、
    // 上限が発動したためだと言える（対照実験）。
    expect(parseReasoningIdRejection(400, padded(10))).toEqual({
      namedIndex: 1,
      maxLength: 64,
    });
    expect(parseReasoningIdRejection(400, padded(40))).toBeUndefined();
  });

  // 【補足】code と param が同一オブジェクト上に揃っていない、キー重複、一致が 2 つある、
  // code 違い、param の形式違い（負数・巨大な数・前後に余計な文字）など、少しでも曖昧・不一致なら
  // undefined を返すこと。
  it.each<[string, string]>([
    [
      'the code and param live on different objects',
      JSON.stringify({
        error: { code: 'string_above_max_length', message: MAX_64 },
        detail: { param: 'input[1].id' },
      }),
    ],
    [
      'a relevant key is declared twice',
      '{"error":{"code":"string_above_max_length","code":"other","param":"input[1].id"}}',
    ],
    [
      'two objects both match',
      JSON.stringify({
        first: {
          code: 'string_above_max_length',
          param: 'input[1].id',
          message: MAX_64,
        },
        second: {
          code: 'string_above_max_length',
          param: 'input[3].id',
          message: MAX_64,
        },
      }),
    ],
    [
      'the fields appear only as prose',
      body({ message: 'string_above_max_length on input[1].id', code: '400' }),
    ],
    [
      'the code is a different one',
      rejection('input[1].id', MAX_64).replace(
        'string_above_max_length',
        'string_too_long',
      ),
    ],
    ['the param is not an input id', rejection('model', MAX_64)],
    ['the param index is negative', rejection('input[-1].id', MAX_64)],
    [
      'the param index is not a safe integer',
      rejection('input[99999999999999999999].id', MAX_64),
    ],
    ['the param has trailing content', rejection('input[1].id.extra', MAX_64)],
    ['the param has leading content', rejection('body.input[1].id', MAX_64)],
  ])('returns undefined when %s', (_label, value) => {
    expect(parseReasoningIdRejection(400, value)).toBeUndefined();
  });

  // A matching object is only ever read out of the body's own structured
  // error. Anything the endpoint merely quoted -- in a debug field, past the
  // envelope, or behind an escape the JSON grammar does not define -- is not
  // evidence about the request we sent.
  //
  // 日本語
  // 一致するオブジェクトは、ボディ自身の構造化された error からしか読み取らない。エンドポイントが
  // 単に引用しただけのもの — debug フィールド内、エンベロープ（外枠オブジェクト）の後ろ、
  // あるいは JSON 文法が定義していないエスケープの向こう側 — は、こちらが送ったリクエストに
  // ついての証拠ではない。
  it.each<[string, string]>([
    [
      'a matching object is quoted inside an unrelated debug field',
      JSON.stringify({
        error: {
          message: 'Unsupported model',
          param: 'model',
          code: 'model_not_found',
        },
        debug: `example: ${rejection('input[1].id', MAX_64)}`,
      }),
    ],
    [
      'trailing non-whitespace follows the top-level object',
      `${rejection('input[1].id', MAX_64)} trailing`,
    ],
    [
      'an unterminated string tail follows a matching object',
      `{"error":{"message":"${MAX_64}","param":"input[1].id",` +
        '"code":"string_above_max_length"},"tail":"oops',
    ],
    [
      'the body uses an unknown backslash escape',
      '{"error":{"message":"Invalid \'input[1]\\.id\': string too long. ' +
        'Expected a string with maximum length 64, but got a string with ' +
        'length 83 instead.","param":"input[1]\\.id",' +
        '"code":"string_above_max_length"}}',
    ],
    [
      'a \\u escape is not followed by four hex digits',
      '{"error":{"message":"Invalid \'input[1].id\' \\u00ZZ: string too long. ' +
        'Expected a string with maximum length 64.","param":"input[1].id",' +
        '"code":"string_above_max_length"}}',
    ],
    [
      'the envelope declares a key twice',
      `{"error":{"param":"input[1].id","code":"string_above_max_length"},` +
        `"error":{"other":1}}`,
    ],
    [
      'a raw control character sits outside every string',
      '{"error":\u0001{"param":"input[1].id",' +
        '"code":"string_above_max_length"}}',
    ],
  ])('returns undefined when %s', (_label, value) => {
    expect(parseReasoningIdRejection(400, value)).toBeUndefined();
  });

  // Raw control characters are tolerated only where a proxy actually splices
  // them: a raw newline, tab, or carriage return inside the ONE recognized
  // `error.message`. Anywhere else -- another field, another control
  // character, or outside the object entirely -- the body is not one we can
  // read exactly, so it is not one we act on.
  //
  // 日本語
  // 生の制御文字は、プロキシが実際に差し込む場所に限って許容する。つまり、認識対象である「1 つの」
  // `error.message` の内側にある生の改行・タブ・復帰（CR）だけ。それ以外 — 別のフィールド、別の
  // 制御文字、オブジェクトの外側 — にある場合、そのボディは正確には読めないものなので、それを根拠に
  // 動作はしない。
  it.each<[string, string]>([
    [
      'a raw newline sits inside an unrelated top-level field',
      `{"error":{"message":"${MAX_64}","param":"input[1].id",` +
        '"code":"string_above_max_length"},"debug":"first\nsecond"}',
    ],
    [
      'a raw NUL sits inside the recognized error message',
      `{"error":{"message":"${MAX_64}\u0000","param":"input[1].id",` +
        '"code":"string_above_max_length"}}',
    ],
    [
      'a raw newline sits in a sibling of the recognized error message',
      `{"error":{"message":"${MAX_64}","type":"invalid\nrequest_error",` +
        '"param":"input[1].id","code":"string_above_max_length"}}',
    ],
    [
      'a raw newline sits inside the quoted upstream body itself',
      // The attested proxy shape splices its control character BEFORE the
      // quoted JSON. One spliced inside the quoted body's own fields is
      // damage we have no account of, so the reopened text is read strictly.
      // （既知のプロキシの形は、引用された JSON の「手前」に制御文字を差し込む。引用されたボディ
      // 自身のフィールド内に差し込まれたものは説明のつかない破損なので、開き直したテキストは厳格に読む）
      '{"error":{"message":"upstream said -{\\"error\\":{\\"message\\":\\"' +
        MAX_64 +
        '\n\\",\\"param\\":\\"input[1].id\\",\\"code\\":' +
        '\\"string_above_max_length\\"}}","code":"400"}}',
    ],
    [
      'a vertical tab follows the top-level object',
      `${rejection('input[1].id', MAX_64)}\u000b`,
    ],
    [
      'a form feed follows the top-level object',
      `${rejection('input[1].id', MAX_64)}\u000c`,
    ],
    [
      'a no-break space follows the top-level object',
      `${rejection('input[1].id', MAX_64)}\u00a0`,
    ],
    [
      'a vertical tab precedes the top-level object',
      `\u000b${rejection('input[1].id', MAX_64)}`,
    ],
  ])('returns undefined when %s', (_label, value) => {
    expect(parseReasoningIdRejection(400, value)).toBeUndefined();
  });

  // The control for the block above: the four characters JSON's own grammar
  // calls whitespace stay acceptable on both sides of the object.
  //
  // 日本語
  // 上のブロックに対する対照（control）テスト: JSON 文法自身が空白と定める 4 文字（スペース・タブ・
  // CR・LF）は、オブジェクトの前後どちらにあっても受け入れられる。
  it('accepts JSON whitespace around the top-level object', () => {
    expect(
      parseReasoningIdRejection(
        400,
        ` \t\r\n${rejection('input[1].id', MAX_64)} \t\r\n`,
      ),
    ).toEqual({ namedIndex: 1, maxLength: 64 });
  });

  // 【補足】Proxy.revocable で失効させた Proxy はあらゆる操作で TypeError を投げる。それでも
  // 例外を外に漏らさず undefined を返すこと（parseReasoningIdRejection の try/catch の確認）。
  it('returns undefined for a revoked proxy rather than throwing', () => {
    const { proxy, revoke } = Proxy.revocable({ error: {} }, {});
    revoke();
    expect(parseReasoningIdRejection(400, proxy)).toBeUndefined();
  });

  // 【補足】\" \\ \/ \uXXXX など JSON 文法が定義する正規のエスケープは、未知エスケープと違って
  // 拒否理由にならないこと（厳格すぎて正当なボディを取りこぼさないことの確認）。
  it('preserves the valid JSON escapes the grammar does define', () => {
    const message =
      'Invalid \\"input[1].id\\" \\\\ \\/ \\u2014 string too long. ' +
      'Expected a string with maximum length 64.';
    expect(
      parseReasoningIdRejection(
        400,
        `{"error":{"message":"${message}","param":"input[1].id",` +
          '"code":"string_above_max_length"}}',
      ),
    ).toEqual({ namedIndex: 1, maxLength: 64 });
  });

  it("never inherits a nested object's fields onto its envelope", () => {
    // The outer object declares neither code nor param; only the inner one
    // matches, so this stays a single match rather than two.
    // （外側のオブジェクトは code も param も宣言していない。一致するのは内側だけなので、
    // 一致は 2 つではなく 1 つのまま）
    // 【補足】param は input[2] だがメッセージ MAX_64 は input[1] を名指ししているため、
    // 上限は関連付けられず maxLength は null になる。
    expect(
      parseReasoningIdRejection(400, rejection('input[2].id', MAX_64)),
    ).toEqual({ namedIndex: 2, maxLength: null });
  });

  // 【補足】メッセージ中の「maximum length N」を maxLength として採用してよい条件の検証。
  // メッセージが一致した param だけを名指しし、上限がちょうど 1 つ（かつ正の値）のときだけ採用し、
  // それ以外は null（上限不明＝すべての reasoning を疑わしいとみなす側に倒す）になる。
  describe('maximum association', () => {
    it.each<[string, string, number | null]>([
      ['names the matched param and one maximum', MAX_64, 64],
      [
        'names a different param',
        "Invalid 'input[7].id': maximum length 64 exceeded.",
        null,
      ],
      [
        'names two params',
        "Invalid 'input[1].id' and 'input[3].id': maximum length 64.",
        null,
      ],
      ['reports no maximum', "Invalid 'input[1].id': string too long.", null],
      [
        'reports two maxima',
        "Invalid 'input[1].id': maximum length 64 or maximum length 128.",
        null,
      ],
      [
        'reports a zero maximum',
        "Invalid 'input[1].id': maximum length 0.",
        null,
      ],
    ])('%s', (_label, message, expected) => {
      expect(
        parseReasoningIdRejection(400, rejection('input[1].id', message)),
      ).toEqual({ namedIndex: 1, maxLength: expected });
    });

    it('treats a missing message as no maximum', () => {
      expect(
        parseReasoningIdRejection(
          400,
          body({ param: 'input[1].id', code: 'string_above_max_length' }),
        ),
      ).toEqual({ namedIndex: 1, maxLength: null });
    });
  });

  // 【補足】ゲートウェイ/プロキシが上流のエラー JSON を自分の error.message に文字列として引用する
  // ケース（1 段ネスト）。proxied() は inner のダブルクォートをエスケープして message 内に埋め込み、
  // control で生の制御文字を引用の直前に差し込む。
  describe('proxied nesting', () => {
    function proxied(inner: string, control = ''): string {
      return `{"error":{"message":"upstream said -${control}${inner.replace(
        /"/g,
        '\\"',
      )}","code":"400"}}`;
    }

    it.each<[string, string, boolean]>([
      ['no control character', '', true],
      ['a raw newline', '\n', false],
      ['a raw tab', '\t', false],
      ['a raw carriage return', '\r', false],
    ])(
      'classifies a nested object with %s',
      (_label, control, parsesAsJson) => {
        const wrapped = proxied(rejection('input[1].id', MAX_64), control);
        // A raw control character is precisely why the whole body cannot be
        // read with JSON.parse -- pin that, so a future "just parse it"
        // simplification fails here rather than in production.
        // （生の制御文字こそが、ボディ全体を JSON.parse で読めない理由である。それをここで固定しておけば、
        // 将来「普通に parse すればいい」という単純化をしても本番ではなくここで失敗する）
        if (parsesAsJson) {
          expect(() => JSON.parse(wrapped)).not.toThrow();
        } else {
          expect(() => JSON.parse(wrapped)).toThrow(SyntaxError);
        }
        expect(parseReasoningIdRejection(400, wrapped)).toEqual({
          namedIndex: 1,
          maxLength: 64,
        });
      },
    );

    // 【補足】サポートするネストは 1 段だけ。2 段目まで潜って一致を探さないこと。
    it('does not descend a second nesting level', () => {
      const once = rejection('input[1].id', MAX_64).replace(/"/g, '\\"');
      const twice = proxied(`{\\"relay\\":\\"${once}\\"}`);
      expect(parseReasoningIdRejection(400, twice)).toBeUndefined();
    });
  });
});

// 【補足】downgradeRejectedReasoningItems の契約。拒否された reasoning を要約（summary）の
// assistant メッセージへ置換し（要約が無ければ削除）、直後の tool call グループとその出力も除去する。
// 入力はすべて Object.freeze で凍結しており、関数が入力を書き換えれば strict mode の ESM では
// TypeError になる（＝イミュータブル性の検証を兼ねる）。
describe('downgradeRejectedReasoningItems', () => {
  // 【補足】83 文字の id（64 文字上限を超える）。拒否対象となる reasoning に使う。
  const LONG = `rs_${'a'.repeat(80)}`;

  // 【補足】暗号化内容と要約を持つ reasoning アイテムを作るヘルパー（凍結済み）。
  function reasoningItem(
    id: string,
    summaries: string[],
  ): ResponsesApiInputItem {
    return Object.freeze({
      type: 'reasoning',
      id,
      encrypted_content: `enc-${id}`,
      summary: Object.freeze(
        summaries.map((text) => Object.freeze({ type: 'summary_text', text })),
      ),
    }) as ResponsesApiInputItem;
  }

  function userItem(content: string): ResponsesApiInputItem {
    return Object.freeze({
      type: 'message',
      role: 'user',
      content,
    }) as ResponsesApiInputItem;
  }

  // 【補足】以下 3 件は「何も変えるべきでない」ケースで、新しい配列ではなく元の配列そのもの（toBe は
  // Java の == に相当する参照比較）を返すこと。呼び出し側（responses-pipeline.ts の
  // buildReasoningReplayRetry()）は参照の同一性で「変更なし＝リトライ不要」を判断するため重要。
  it('returns the original array by identity when the named item is not reasoning', () => {
    const items = Object.freeze([
      userItem('hi'),
      reasoningItem(LONG, ['thought']),
    ]) as ResponsesApiInputItem[];
    expect(
      downgradeRejectedReasoningItems(items, { namedIndex: 0, maxLength: 64 }),
    ).toBe(items);
  });

  it('returns the original array by identity when the named index is out of range', () => {
    const items = Object.freeze([userItem('hi')]) as ResponsesApiInputItem[];
    expect(
      downgradeRejectedReasoningItems(items, { namedIndex: 9, maxLength: 64 }),
    ).toBe(items);
  });

  it('returns the original array by identity when the named id is within the maximum', () => {
    const items = Object.freeze([
      reasoningItem('rs_short', ['thought']),
    ]) as ResponsesApiInputItem[];
    expect(
      downgradeRejectedReasoningItems(items, { namedIndex: 0, maxLength: 64 }),
    ).toBe(items);
  });

  // 【補足】対象外のアイテムは同じオブジェクト参照・同じ位置のまま残り、対象だけが
  // 要約テキストの assistant メッセージに置き換わること。
  it('preserves every untargeted item by object identity and position', () => {
    const first = userItem('hi');
    const keep = reasoningItem('rs_short', ['kept']);
    const last = userItem('bye');
    const items = Object.freeze([
      first,
      reasoningItem(LONG, ['dropped']),
      keep,
      last,
    ]) as ResponsesApiInputItem[];

    const result = downgradeRejectedReasoningItems(items, {
      namedIndex: 1,
      maxLength: 64,
    });

    expect(result).not.toBe(items);
    expect(result[0]).toBe(first);
    expect(result[2]).toBe(keep);
    expect(result[3]).toBe(last);
    expect(result[1]).toEqual({
      type: 'message',
      role: 'assistant',
      content: 'dropped',
    });
  });

  // 【補足】複数の要約は空文字を除いて改行で連結されること。
  it('joins multiple non-empty summary texts with a newline and skips empty ones', () => {
    const items = Object.freeze([
      reasoningItem(LONG, ['one', '', 'two']),
    ]) as ResponsesApiInputItem[];
    expect(
      downgradeRejectedReasoningItems(items, { namedIndex: 0, maxLength: 64 }),
    ).toEqual([{ type: 'message', role: 'assistant', content: 'one\ntwo' }]);
  });

  // 【補足】要約テキストが無い（暗号化署名だけの）reasoning は、置換先の文が無いので削除されること。
  // ここでは maxLength=64 を超える 2 件目（rs_b...）も同時に削除される。
  it('drops a targeted item whose summary carries no text', () => {
    const keep = userItem('hi');
    const items = Object.freeze([
      keep,
      reasoningItem(LONG, []),
      reasoningItem(`rs_${'b'.repeat(80)}`, ['']),
    ]) as ResponsesApiInputItem[];
    expect(
      downgradeRejectedReasoningItems(items, { namedIndex: 1, maxLength: 64 }),
    ).toEqual([keep]);
  });

  // 【補足】署名だけの reasoning を削除するとき、直後の function_call とその output も一緒に
  // 削除されること。残すと「reasoning を伴わない function_call」となりエンドポイントが再び 400 を返す。
  it('drops the call unit whose signature-only reasoning is dropped', () => {
    const keep = userItem('hi');
    const after = userItem('bye');
    const items = Object.freeze([
      keep,
      reasoningItem(LONG, []),
      Object.freeze({
        type: 'function_call',
        call_id: 'c1',
        name: 'f',
        arguments: '{}',
      }),
      Object.freeze({
        type: 'function_call_output',
        call_id: 'c1',
        output: 'ok',
      }),
      after,
    ]) as ResponsesApiInputItem[];
    expect(
      downgradeRejectedReasoningItems(items, { namedIndex: 1, maxLength: 64 }),
    ).toEqual([keep, after]);
  });

  // 【補足】並列ツール呼び出し（function_call が連続する）でも、グループ全体と各 output が削除されること。
  it('drops the whole call group whose signature-only reasoning is dropped', () => {
    const keep = userItem('hi');
    const after = userItem('bye');
    const items = Object.freeze([
      keep,
      reasoningItem(LONG, []),
      Object.freeze({
        type: 'function_call',
        call_id: 'c1',
        name: 'f',
        arguments: '{}',
      }),
      Object.freeze({
        type: 'function_call',
        call_id: 'c2',
        name: 'g',
        arguments: '{}',
      }),
      Object.freeze({
        type: 'function_call_output',
        call_id: 'c1',
        output: 'ok',
      }),
      Object.freeze({
        type: 'function_call_output',
        call_id: 'c2',
        output: 'ok',
      }),
      after,
    ]) as ResponsesApiInputItem[];
    expect(
      downgradeRejectedReasoningItems(items, { namedIndex: 1, maxLength: 64 }),
    ).toEqual([keep, after]);
  });

  it('drops the custom_tool_call unit whose signature-only reasoning is dropped', () => {
    // The group scan covers custom_tool_call too, so the over-length head
    // takes its calls and their outputs; keeping them would orphan the calls
    // on the retry wire (#13233).
    // （グループ走査は custom_tool_call も対象とするため、上限超過の先頭 reasoning はその呼び出しと
    // 出力も道連れにする。残すとリトライ時の送信データで呼び出しが孤立してしまう（#13233））
    const keep = userItem('hi');
    const after = userItem('bye');
    const items = Object.freeze([
      keep,
      reasoningItem(LONG, []),
      Object.freeze({
        type: 'custom_tool_call',
        call_id: 'x1',
        name: 'exec',
        input: 'ls',
      }),
      Object.freeze({
        type: 'custom_tool_call_output',
        call_id: 'x1',
        output: 'ok',
      }),
      after,
    ]) as ResponsesApiInputItem[];
    expect(
      downgradeRejectedReasoningItems(items, { namedIndex: 1, maxLength: 64 }),
    ).toEqual([keep, after]);
  });

  it('drops the call group when the reasoning downgrades to a message', () => {
    // The endpoint's pairing error names the reasoning item specifically, so
    // an assistant message in its place does not satisfy a following
    // function_call; keeping the group would retry into the same 400 (#11665).
    // （エンドポイントの対応付けエラーは reasoning アイテムを名指しするため、代わりに置いた assistant
    // メッセージでは後続の function_call の条件を満たせない。グループを残すとリトライが同じ 400 に
    // なる（#11665））
    const keep = userItem('hi');
    const items = Object.freeze([
      keep,
      reasoningItem(LONG, ['thought']),
      Object.freeze({
        type: 'function_call',
        call_id: 'c1',
        name: 'f',
        arguments: '{}',
      }),
      Object.freeze({
        type: 'function_call_output',
        call_id: 'c1',
        output: 'ok',
      }),
    ]) as ResponsesApiInputItem[];
    expect(
      downgradeRejectedReasoningItems(items, { namedIndex: 1, maxLength: 64 }),
    ).toEqual([
      keep,
      { type: 'message', role: 'assistant', content: 'thought' },
    ]);
  });

  it('downgrades the kept adjacent episode whose call group the rejected episode owned', () => {
    // Two signed episodes replay adjacently and only the second is over the
    // maximum. The first episode's group scan breaks on the second reasoning
    // item, so the rejected episode's unit drop removes the only call group
    // in the turn. A bare reasoning item in the retry 400s the same way, so
    // the kept episode downgrades too, preserving its summary as a message.
    //
    // 日本語
    // 署名付きの 2 つのエピソードが隣接して再送され、上限を超えるのは 2 つ目だけ。1 つ目のエピソードの
    // グループ走査は 2 つ目の reasoning で止まるため、拒否されたエピソードのユニット削除がターン内
    // 唯一の call グループを取り除く。相方の無い（bare な）reasoning が残るとリトライでも同様に 400 に
    // なるので、残したエピソードもダウングレードし、その要約をメッセージとして保存する。
    // 【補足】これが実装の「2 パス目（右から左への走査）」の検証になっている。
    const keep = userItem('hi');
    const after = userItem('bye');
    const items = Object.freeze([
      keep,
      reasoningItem('rs_short', ['first thought']),
      reasoningItem(LONG, []),
      Object.freeze({
        type: 'function_call',
        call_id: 'c1',
        name: 'f',
        arguments: '{}',
      }),
      Object.freeze({
        type: 'function_call_output',
        call_id: 'c1',
        output: 'ok',
      }),
      after,
    ]) as ResponsesApiInputItem[];
    expect(
      downgradeRejectedReasoningItems(items, { namedIndex: 2, maxLength: 64 }),
    ).toEqual([
      keep,
      { type: 'message', role: 'assistant', content: 'first thought' },
      after,
    ]);
  });

  it('keeps the adjacent episode whose signature-only sibling owned no call group', () => {
    // The sibling is dropped for carrying no summary, but it owned no call
    // group, so its removal leaves no pairing debt; the kept episode's
    // encrypted_content, which the endpoint accepted and never named,
    // survives the retry.
    //
    // 日本語
    // 兄弟の reasoning は要約が無いので削除されるが、call グループを持っていなかったので、その削除は
    // 対応付けの負債を残さない。残したエピソードの encrypted_content（エンドポイントが受理し、
    // 名指しもしなかったもの）はリトライでもそのまま残る。
    const keep = userItem('hi');
    const sibling = reasoningItem('rs_short', ['second thought']);
    const after = userItem('continue');
    const items = Object.freeze([
      keep,
      reasoningItem(LONG, ['first thought']),
      sibling,
      reasoningItem(`rs_${'b'.repeat(80)}`, []),
      after,
    ]) as ResponsesApiInputItem[];
    expect(
      downgradeRejectedReasoningItems(items, { namedIndex: 1, maxLength: 64 }),
    ).toEqual([
      keep,
      { type: 'message', role: 'assistant', content: 'first thought' },
      sibling,
      after,
    ]);
  });

  it('cascades the sweep through a chain of summary-less episodes', () => {
    // rs_x80's unit drop removes the only call group. rs_b loses its
    // successor to that drop, and rs_a in turn loses rs_b; without the
    // sweep recording each summary-less removal, rs_a survives bare.
    //
    // 日本語
    // rs_x80 のユニット削除が唯一の call グループを取り除く。rs_b はその削除で後続を失い、rs_a は
    // さらに rs_b を失う。要約の無い削除を 1 件ずつ記録しながら掃引（sweep）しなければ、rs_a が
    // 相方の無い状態で残ってしまう（連鎖的な削除の検証）。
    const keep = userItem('hi');
    const after = userItem('bye');
    const items = Object.freeze([
      keep,
      reasoningItem('rs_a', []),
      reasoningItem('rs_b', []),
      reasoningItem(`rs_${'x'.repeat(80)}`, []),
      Object.freeze({
        type: 'function_call',
        call_id: 'c1',
        name: 'f',
        arguments: '{}',
      }),
      Object.freeze({
        type: 'function_call_output',
        call_id: 'c1',
        output: 'ok',
      }),
      after,
    ]) as ResponsesApiInputItem[];
    expect(
      downgradeRejectedReasoningItems(items, { namedIndex: 3, maxLength: 64 }),
    ).toEqual([keep, after]);
  });

  it('scopes the unit drop to the rejected reasoning group only', () => {
    // A second call group later in the turn must survive the first group's
    // drop intact.
    // （ターン内で後に続く 2 つ目の call グループは、1 つ目のグループの削除の影響を受けずに残らなければならない）
    const keep = userItem('hi');
    const after = userItem('bye');
    const items = Object.freeze([
      keep,
      reasoningItem(LONG, []),
      Object.freeze({
        type: 'function_call',
        call_id: 'c1',
        name: 'f',
        arguments: '{}',
      }),
      Object.freeze({
        type: 'function_call_output',
        call_id: 'c1',
        output: 'ok',
      }),
      reasoningItem('rs_short', ['kept']),
      Object.freeze({
        type: 'function_call',
        call_id: 'c2',
        name: 'g',
        arguments: '{}',
      }),
      Object.freeze({
        type: 'function_call_output',
        call_id: 'c2',
        output: 'ok',
      }),
      after,
    ]) as ResponsesApiInputItem[];
    expect(
      downgradeRejectedReasoningItems(items, { namedIndex: 1, maxLength: 64 }),
    ).toEqual([keep, items[4], items[5], items[6], after]);
  });

  it('drops the whole unit on the encrypted-content recovery path', () => {
    // downgradeEncryptedReasoningItems reports no maximum, so every signed
    // reasoning item exceeds and its call group goes with it.
    // （downgradeEncryptedReasoningItems は上限を null として渡すので、署名付き reasoning はすべて
    // 超過扱いとなり、その call グループも一緒に削除される）
    const items = Object.freeze([
      reasoningItem(LONG, ['thought']),
      Object.freeze({
        type: 'function_call',
        call_id: 'c1',
        name: 'f',
        arguments: '{}',
      }),
      Object.freeze({
        type: 'function_call_output',
        call_id: 'c1',
        output: 'ok',
      }),
    ]) as ResponsesApiInputItem[];
    expect(downgradeEncryptedReasoningItems(items)).toEqual([
      { type: 'message', role: 'assistant', content: 'thought' },
    ]);
  });

  it('drops the tool-media follow-up whose call the unit drop removed', () => {
    // The converter flushes tool-returned media as a captioned user message
    // after the turn's outputs; with the call group gone the caption points
    // nowhere.
    // （コンバーターはツールが返したメディアを、ターンの出力の後にキャプション付きの user メッセージとして
    // 書き出す。call グループが消えると、そのキャプションは何も指さなくなる）
    const mediaFollowUp = Object.freeze({
      type: 'message',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: '(attached media from previous tool call)',
        },
        { type: 'input_image', image_url: 'data:image/png;base64,AAA' },
      ],
    }) as unknown as ResponsesApiInputItem;
    const items = Object.freeze([
      reasoningItem(LONG, []),
      Object.freeze({
        type: 'function_call',
        call_id: 'c1',
        name: 'f',
        arguments: '{}',
      }),
      Object.freeze({
        type: 'function_call_output',
        call_id: 'c1',
        output: 'ok',
      }),
      mediaFollowUp,
      userItem('next'),
    ]) as ResponsesApiInputItem[];
    expect(
      downgradeRejectedReasoningItems(items, { namedIndex: 0, maxLength: 64 }),
    ).toEqual([items[4]]);
  });

  // 【補足】上の対照ケース: 直前の call グループ（c2）が残った場合、メディアの追従メッセージも残ること。
  it('keeps tool media when its call group survived', () => {
    const mediaFollowUp = Object.freeze({
      type: 'message',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: '(attached media from previous tool call)',
        },
        { type: 'input_image', image_url: 'data:image/png;base64,AAA' },
      ],
    }) as unknown as ResponsesApiInputItem;
    const items = Object.freeze([
      reasoningItem(LONG, []),
      Object.freeze({
        type: 'function_call',
        call_id: 'c1',
        name: 'f',
        arguments: '{}',
      }),
      Object.freeze({
        type: 'function_call_output',
        call_id: 'c1',
        output: 'ok',
      }),
      reasoningItem('rs_short', ['kept']),
      Object.freeze({
        type: 'function_call',
        call_id: 'c2',
        name: 'g',
        arguments: '{}',
      }),
      Object.freeze({
        type: 'function_call_output',
        call_id: 'c2',
        output: 'ok',
      }),
      mediaFollowUp,
    ]) as ResponsesApiInputItem[];
    expect(
      downgradeRejectedReasoningItems(items, { namedIndex: 0, maxLength: 64 }),
    ).toEqual([items[3], items[4], items[5], mediaFollowUp]);
  });

  // 【補足】maxLength が null（上限不明）なら、短い id も含めすべての reasoning をダウングレードすること。
  it('downgrades every reasoning item when no maximum is reported', () => {
    const items = Object.freeze([
      reasoningItem(LONG, ['long']),
      reasoningItem('rs_short', ['short']),
      userItem('bye'),
    ]) as ResponsesApiInputItem[];
    expect(
      downgradeRejectedReasoningItems(items, {
        namedIndex: 0,
        maxLength: null,
      }),
    ).toEqual([
      { type: 'message', role: 'assistant', content: 'long' },
      { type: 'message', role: 'assistant', content: 'short' },
      items[2],
    ]);
  });

  // 【補足】要約が空でも、平文の推論本文（content の reasoning_text）があればそれを改行連結して
  // メッセージ化すること（推論内容を失わないためのフォールバック）。
  it('preserves plaintext reasoning_text content when downgrading summary-empty reasoning items', () => {
    const plaintextReasoning = Object.freeze({
      type: 'reasoning',
      id: LONG,
      status: 'completed',
      summary: [],
      content: [
        { type: 'reasoning_text', text: 'first plain step' },
        { type: 'reasoning_text', text: 'second plain step' },
      ],
    }) as ResponsesApiInputItem;
    const keep = userItem('hi');
    const items = Object.freeze([
      keep,
      plaintextReasoning,
      userItem('bye'),
    ]) as ResponsesApiInputItem[];
    expect(
      downgradeRejectedReasoningItems(items, { namedIndex: 1, maxLength: 64 }),
    ).toEqual([
      keep,
      {
        type: 'message',
        role: 'assistant',
        content: 'first plain step\nsecond plain step',
      },
      items[2],
    ]);
  });

  // 【補足】呼び出し前後で JSON スナップショットが一致すること（入力を書き換えないことの直接確認）。
  it('never mutates the input array or its items', () => {
    const items = Object.freeze([
      reasoningItem(LONG, ['thought']),
      userItem('bye'),
    ]) as ResponsesApiInputItem[];
    const snapshot = JSON.stringify(items);

    downgradeRejectedReasoningItems(items, { namedIndex: 0, maxLength: 64 });
    downgradeRejectedReasoningItems(items, { namedIndex: 0, maxLength: null });

    expect(JSON.stringify(items)).toBe(snapshot);
    expect(items).toHaveLength(2);
  });

  // 【補足】countReasoningItems はリトライ時の診断ログ用に reasoning アイテム数を数える。
  it('counts reasoning items for the retry diagnostic', () => {
    const items = [
      reasoningItem(LONG, ['a']),
      userItem('hi'),
      reasoningItem('rs_short', ['b']),
    ];
    expect(countReasoningItems(items)).toBe(2);
    expect(countReasoningItems([])).toBe(0);
  });
});

// 【補足】isEncryptedReasoningRejection の契約。direct は API 直結の形、gateway は特定ゲートウェイが
// routify_response.error_detail に包んだ形、`data: ...` は非 2xx でも SSE フレームで返す形。
describe('isEncryptedReasoningRejection', () => {
  const error = {
    code: 'invalid_encrypted_content',
    type: 'invalid_request_error',
  };
  const direct = JSON.stringify({ error });
  const gateway = JSON.stringify({
    routify_response: { success: false, status: 400, error_detail: { error } },
  });

  it.each([direct, gateway, `data: ${gateway}\n\n`])(
    'recognizes an explicit encrypted-content rejection: %s',
    (body) => {
      expect(isEncryptedReasoningRejection(400, body)).toBe(true);
    },
  );

  // 【補足】ステータス違い、code ではなく message にしか現れない、debug 内の引用、ゲートウェイの
  // success/status の矛盾、キー重複、サイズ超過、後続ゴミ、複数フレーム、不正 JSON、配列など、
  // 少しでも曖昧なら false（リカバリしない）になること。
  it.each([
    ['wrong status', direct, 500],
    [
      'unknown code',
      JSON.stringify({
        error: {
          code: 'invalid_request_error',
          message: 'invalid_encrypted_content',
        },
      }),
      400,
    ],
    ['quoted request', JSON.stringify({ debug: { error } }), 400],
    ['contradictory gateway', gateway.replace('false', 'true'), 400],
    ['wrong gateway status', gateway.replace('400', '500'), 400],
    [
      'duplicate error key',
      `{"error":{},"error":${JSON.stringify(error)}}`,
      400,
    ],
    ['oversized', direct.padEnd(64001, ' '), 400],
    ['trailing garbage', direct + 'garbage', 400],
    ['multiple frames', `data: ${gateway}\n\ndata: ${gateway}\n\n`, 400],
    ['malformed', '{', 400],
    ['array', `[${direct}]`, 400],
  ])('does not recover on %s', (_label, body, status) => {
    expect(isEncryptedReasoningRejection(Number(status), String(body))).toBe(
      false,
    );
  });
});
