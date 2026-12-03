/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/core/src/utils/yaml-parser.ts（YAML の parse / stringify ラッパー）の
// ユニットテスト。このパーサーはスキル（SKILL.md）やサブエージェント定義ファイルの YAML フロントマター
// （ファイル先頭の `---` で囲まれた設定部分）を読むのに使われる（packages/core/src/skills/skill-load.ts,
// packages/core/src/subagents/subagent-manager.ts など）。ユーザーが書いたファイルを読むため、
//   - 日付や yes/no を勝手に別の型に変換しない、null を取り除く
//   - `__proto__` キーによるプロトタイプ汚染（prototype pollution）を防ぐ
//   - 壊れた YAML でも簡易パーサーにフォールバックして読める範囲は読む
//   - 同じ入力の再パースをキャッシュで省きつつ、返り値は毎回独立したコピーにする
// といった性質をテストで固定している。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse, sanitizeValue, stringify } from './yaml-parser.js';

// 【補足】vi.hoisted() は vi.mock() より先に評価される変数を作るための仕組み（vi.mock はファイル先頭へ
// 巻き上げられるため、普通の const はまだ初期化前で参照できない）。warn はデバッグロガーの warn をすり替えた
// モック関数で、「フォールバックが起きたか（warn が呼ばれたか）」の確認に使う。
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('./debugLogger.js', () => ({
  createDebugLogger: () => ({ warn }),
}));
// 【補足】yaml ライブラリは本物を使いつつ、parseDocument だけを呼び出し回数を数えられる vi.fn で包む。
// importOriginal で元のモジュールを取得し、スプレッド構文 `...actual` で他の関数はそのまま残している。
vi.mock('yaml', async (importOriginal) => {
  const actual = await importOriginal<typeof import('yaml')>();
  return { ...actual, parseDocument: vi.fn(actual.parseDocument) };
});

describe('yaml-parser', () => {
  // 【補足】parse() の基本動作のテスト（キャッシュの有無とは無関係な、入出力の仕様）。
  describe('parse', () => {
    it('should parse simple key-value pairs', () => {
      const yaml = 'name: test\ndescription: A test config';
      const result = parse(yaml);
      expect(result).toEqual({
        name: 'test',
        description: 'A test config',
      });
    });

    it('should parse arrays', () => {
      const yaml = 'tools:\n  - file\n  - shell';
      const result = parse(yaml);
      expect(result).toEqual({
        tools: ['file', 'shell'],
      });
    });

    it('should parse nested objects', () => {
      const yaml = 'modelConfig:\n  temperature: 0.7\n  maxTokens: 1000';
      const result = parse(yaml);
      expect(result).toEqual({
        modelConfig: {
          temperature: 0.7,
          maxTokens: 1000,
        },
      });
    });

    // 【補足】ブロックスカラー（複数行文字列）の 3 形式の確認:
    //   `>` 折りたたみ（改行を空白に変換、末尾改行あり）/ `|` リテラル（改行を保持）/ `>-` 末尾改行を削除。
    // スキルの description は複数行で書かれることが多いため重要。
    it('should parse YAML folded block scalar (>)', () => {
      const input =
        'name: test-skill\ndescription: >\n  This is a folded\n  multiline description.';
      const result = parse(input);
      expect(result['name']).toBe('test-skill');
      expect(result['description']).toBe(
        'This is a folded multiline description.\n',
      );
    });

    it('should parse YAML literal block scalar (|)', () => {
      const input =
        'name: test-skill\ndescription: |\n  Line one.\n  Line two.';
      const result = parse(input);
      expect(result['name']).toBe('test-skill');
      expect(result['description']).toBe('Line one.\nLine two.\n');
    });

    it('should parse YAML block scalar with strip chomping (>-)', () => {
      const input =
        'name: test-skill\ndescription: >-\n  Folded without trailing newline.';
      const result = parse(input);
      expect(result['name']).toBe('test-skill');
      expect(result['description']).toBe('Folded without trailing newline.');
    });

    it('should not coerce date-like strings into Date objects', () => {
      // 【補足】YAML 1.1 では `2024-01-01` が Date 型になってしまうが、文字列のまま扱うことを確認する
      // （下流のコードは文字列を前提にしているため）。
      const input = 'name: test\ncreated: 2024-01-01';
      const result = parse(input);
      expect(typeof result['created']).toBe('string');
      expect(result['created']).toBe('2024-01-01');
    });

    it('should strip bare keys with no value', () => {
      // 【補足】値の無いキー（`hooks:` は null になる）は結果から取り除かれる。呼び出し側は
      // `!== undefined` だけで「設定されているか」を判定できる。
      const input = 'name: test\nhooks:';
      const result = parse(input);
      expect(result['name']).toBe('test');
      expect(result['hooks']).toBeUndefined();
    });

    it('should strip explicit null and tilde values', () => {
      const input = 'a: null\nb: ~';
      const result = parse(input);
      expect(result['a']).toBeUndefined();
      expect(result['b']).toBeUndefined();
    });

    it('should treat yes/no as strings in YAML 1.2 core schema', () => {
      // 【補足】YAML 1.1 では yes/no が真偽値になるが、1.2 の core スキーマでは文字列のまま（「Norway 問題」の回避）。
      const input = 'answer: yes\nother: no';
      const result = parse(input);
      expect(result['answer']).toBe('yes');
      expect(result['other']).toBe('no');
    });

    it('should fall back to simple parser on invalid YAML', () => {
      // 閉じていないフロー形式のシーケンス（`[` の閉じ忘れ）は yaml.parse のエラーを引き起こす。
      // 【補足】本格パーサーが失敗しても、簡易パーサー parseSimple() にフォールバックして name は読めることを確認する。
      // Unclosed flow sequence triggers a yaml.parse error
      const input = 'name: test\nallowedTools: [unclosed';
      const result = parse(input);
      expect(result['name']).toBe('test');
    });

    it('should strip null values in fallback path same as main path', () => {
      // 日本語
      // 閉じていないフロー形式により parseSimple へのフォールバックが強制される。明示的な null は
      // 取り除かれなければならない。そうすれば呼び出し側は一貫して `!== undefined` を使える。
      // Unclosed flow forces fallback to parseSimple; explicit null
      // must be stripped so callers can use `!== undefined` consistently.
      const input = 'name: test\noptional: null\nbroken: [unclosed';
      const result = parse(input);
      expect(result['name']).toBe('test');
      expect(result['optional']).toBeUndefined();
      expect('optional' in result).toBe(false);
    });

    it('should not allow prototype pollution via simple parser fallback', () => {
      // 日本語
      // yaml.parse を（閉じていないフロー形式で）失敗させて parseSimple を発動させるよう細工した入力。
      // parseSimple では、ネストしたオブジェクトのキーとしての __proto__ がプロトタイプを汚染し得る。
      // 【補足】プロトタイプ汚染: `obj['__proto__'] = {...}` のような代入で Object.prototype を書き換えられると、
      // 無関係なオブジェクト（下の clean）にまでプロパティが生えてしまう。結果のプロトタイプが null であることも確認する。
      // Crafted to fail yaml.parse (unclosed flow) and trigger parseSimple,
      // where __proto__ as a nested-object key could pollute the prototype.
      const input =
        '__proto__:\n  polluted: true\nname: test\nbroken: [unclosed';
      const result = parse(input);
      expect(result['name']).toBe('test');
      const clean: Record<string, unknown> = {};
      expect(clean['polluted']).toBeUndefined();
      expect(Object.getPrototypeOf(result)).toBeNull();
    });

    it('should handle empty input gracefully', () => {
      const result = parse('');
      expect(result).toEqual({});
    });

    it('should handle comment-only input gracefully', () => {
      const result = parse('# just a comment');
      expect(result).toEqual({});
    });

    it('should not allow prototype pollution via __proto__ key', () => {
      const input = 'name: legit\n__proto__:\n  polluted: true';
      const result = parse(input);
      expect(result['name']).toBe('legit');
      // 結果は null プロトタイプを使う —— __proto__ は単なる自身のプロパティ（own property）になる。
      // 【補足】Object.create(null) で作ったオブジェクトには継承元が無いため、`__proto__` も普通のキーとして保存される。
      // result uses null prototype — __proto__ is a plain own property
      expect(Object.getPrototypeOf(result)).toBeNull();
      expect(Object.hasOwn(result, '__proto__')).toBe(true);
    });

    it('should not resolve !!timestamp explicit tags', () => {
      // 【補足】`!!timestamp` のように型を明示しても Date にはならず文字列で返ることの確認（下のテストはネスト版）。
      const input = 'name: test\ncreated: !!timestamp 2024-01-01';
      const result = parse(input);
      expect(typeof result['created']).toBe('string');
    });

    it('should sanitize nested objects recursively', () => {
      const input =
        'name: test\nmetadata:\n  created: !!timestamp 2024-01-01\n  note: hello';
      const result = parse(input);
      const metadata = result['metadata'] as Record<string, unknown>;
      expect(typeof metadata['created']).toBe('string');
      expect(metadata['note']).toBe('hello');
      expect(Object.getPrototypeOf(metadata)).toBeNull();
    });
  });

  // 【補足】parse() の「成功結果キャッシュ（positive raw cache）」のテスト群
  // （設計: docs/design/yaml-frontmatter-parse-cache.md）。スキル一覧の読み込みなどで同じファイルを
  // 何度もパースするのを避けるため、入力文字列をキーに yaml の生の変換結果を保持する。検証する性質:
  //   - キャッシュヒット時も呼び出し側には毎回新しいコピーを返す（呼び出し側の書き換えがキャッシュを汚さない）
  //   - 入力文字列が 1 文字でも違えば別エントリ、16,384 UTF-16 コードユニット超は非キャッシュ
  //   - 最大 256 件で、ヒットしても順位を更新しない FIFO 方式で追い出す
  //   - 警告やエラーが出る入力はキャッシュせず、毎回同じ警告を出す
  //   - デバッグ用環境変数 LOG_TOKENS / LOG_STREAM が設定されている間はキャッシュを使わない
  describe('positive raw cache', () => {
    let parseCached: typeof parse;
    let documentCalls: () => number;
    let conversionCalls: () => number;

    // 【補足】キャッシュはモジュール内の変数なので、vi.resetModules() でモジュールを読み込み直して
    // テストごとに空のキャッシュから始める。parseDocument（事前検査）と Document.prototype.toJS（JS 値への変換）の
    // 呼び出し回数をスパイで数え、「実際にパースが走ったか」を外から観測できるようにしている。
    // `({ parse: parseCached } = await import(...))` は分割代入で既存変数に代入する書き方（括弧が必要）。
    beforeEach(async () => {
      vi.resetModules();
      vi.clearAllMocks();
      vi.stubEnv('LOG_TOKENS', '');
      vi.stubEnv('LOG_STREAM', '');
      const yaml = await import('yaml');
      const documents = vi.spyOn(yaml, 'parseDocument');
      const conversions = vi.spyOn(yaml.Document.prototype, 'toJS');
      documentCalls = () => documents.mock.calls.length;
      conversionCalls = () => conversions.mock.calls.length;
      ({ parse: parseCached } = await import('./yaml-parser.js'));
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    it('reuses parsing while returning independent sanitized records and arrays', () => {
      // 【補足】アンカー（&source）とエイリアス（*source）を含む入力を 1 回目でパースし、返り値を書き換えても、
      // 2 回目の結果は元のまま・別オブジェクトであること、かつパース自体は 1 回しか走らないことを確認する。
      // キャッシュの中身をそのまま返すと、呼び出し側の変更が次の呼び出しに漏れてしまうため。
      const input =
        'source: &source {items: [one, null, two]}\ncopy: *source\n' +
        'hooks: {pre: [{command: original}]}\n__proto__: {marker: safe}';
      const first = parseCached(input);
      const source = first['source'] as Record<string, unknown>;
      (source['items'] as string[]).push('changed');
      const hooks = first['hooks'] as Record<string, unknown>;
      (hooks['pre'] as Array<Record<string, unknown>>)[0]!['command'] =
        'changed';
      (first['__proto__'] as Record<string, unknown>)['marker'] = 'changed';

      const second = parseCached(input);
      expect(second).toEqual({
        source: { items: ['one', 'two'] },
        copy: { items: ['one', 'two'] },
        hooks: { pre: [{ command: 'original' }] },
        ['__proto__']: { marker: 'safe' },
      });
      expect(first).not.toBe(second);
      for (const key of ['source', 'copy', 'hooks', '__proto__']) {
        expect(first[key]).not.toBe(second[key]);
        expect(Object.getPrototypeOf(second[key])).toBeNull();
      }
      expect(Object.getPrototypeOf(second)).toBeNull();
      expect((first['copy'] as Record<string, unknown>)['items']).toEqual([
        'one',
        'two',
      ]);
      expect(documentCalls()).toBe(1);
      expect(conversionCalls()).toBe(1);
    });

    it('keeps typed value coercion on cache hits', () => {
      // 【補足】キャッシュヒット時も、!!timestamp → ISO 文字列、!!binary → デコード済み文字列などの変換が
      // 毎回適用されることを確認する（キャッシュには変換前の値を持ち、返す直前にサニタイズしている）。
      // !!set / !!omap は空の null プロトタイプオブジェクトになる（現状の挙動を固定）。
      const input =
        'date: !!timestamp 2024-01-01\nbytes: !!binary aGVsbG8=\n' +
        'set: !!set {one: null, two: null}\n' +
        'pairs: !!omap [{one: 1}, {two: 2}]';
      const first = parseCached(input);
      const second = parseCached(input);
      expect(second).toEqual({
        date: '2024-01-01T00:00:00.000Z',
        bytes: 'hello',
        set: {},
        pairs: {},
      });
      expect(second['set']).not.toBe(first['set']);
      expect(Object.getPrototypeOf(second['set'])).toBeNull();
      expect(documentCalls()).toBe(1);
      expect(conversionCalls()).toBe(1);
    });

    it('keys entries by the complete input text', () => {
      // 【補足】改行コード（\n と \r\n）、コメント、引用符、BOM（﻿）だけが違う入力も別エントリとして扱う。
      // 結果が同じでも入力を正規化せず完全一致でキーにすることで、取り違えの可能性をなくしている。
      const inputs = [
        'name: exact\n',
        'name: exact\r\n',
        '# comment\nname: exact\n',
        'name: "exact"\n',
        '\uFEFFname: exact\n',
      ];
      for (const input of inputs) {
        expect(parseCached(input)).toEqual({ name: 'exact' });
        expect(parseCached(input)).toEqual({ name: 'exact' });
      }
      expect(documentCalls()).toBe(inputs.length);
      expect(conversionCalls()).toBe(inputs.length);
    });

    it('bounds input length in UTF-16 code units and bypasses oversized input', () => {
      // 【補足】絵文字は UTF-16 で 2 コードユニットなので、ちょうど 16,384 になる入力を作って境界を確認する。
      // 上限ちょうどはキャッシュされ、1 文字超過すると毎回 yaml.parse が走る（toJS が内部で呼ばれるので回数が増える）。
      const prefix = 'name: ';
      const input = prefix + '😀'.repeat((16_384 - prefix.length) / 2);
      expect(input.length).toBe(16_384);
      expect(parseCached(input)).toEqual(parseCached(input));
      expect(documentCalls()).toBe(1);
      expect(conversionCalls()).toBe(1);
      const oversized = input + 'x';
      expect(parseCached(oversized)).toEqual(parseCached(oversized));
      expect(documentCalls()).toBe(1);
      expect(conversionCalls()).toBe(3);
    });

    it('evicts the oldest of 256 entries without refreshing hits', () => {
      // 【補足】256 件埋めた後に inputs[0] を再参照しても順位は更新されない（LRU ではなく FIFO）。
      // そのため 257 件目を追加すると inputs[0] が追い出され、再パース（documentCalls 258）が発生する。
      // 一方 inputs[255] は残っているのでヒットする。
      const inputs = Array.from({ length: 256 }, (_, i) => `name: fifo-${i}`);
      for (const input of inputs) parseCached(input);
      parseCached(inputs[0]!);
      parseCached('name: fifo-256');
      expect(documentCalls()).toBe(257);
      parseCached(inputs[0]!);
      expect(documentCalls()).toBe(258);
      parseCached(inputs[255]!);
      expect(documentCalls()).toBe(258);
    });

    // 【補足】コレクションやエイリアス、タグ付き値をマップのキーにすると yaml ライブラリが
    // 「Keys with collection values ...」警告を process.emitWarning で出す。こうした入力はキャッシュせず、
    // 呼ぶたびに同じ警告が出る（キャッシュで警告が消えない）ことを確認する。
    it.each([
      ['collection', '? [one, two]\n: value'],
      ['alias', 'source: &key [one, two]\n? *key\n: value'],
      ['timestamp', '? !!timestamp 2024-01-01\n: value'],
      ['binary', '? !!binary aGVsbG8=\n: value'],
    ])(
      'preserves the conversion warning for %s keys on every call',
      (_, input) => {
        const warnings = vi
          .spyOn(process, 'emitWarning')
          .mockImplementation(() => {});
        expect(parseCached(input)).toEqual(parseCached(input));
        expect(warnings).toHaveBeenCalledTimes(2);
        for (const [warning] of warnings.mock.calls) {
          expect(String(warning)).toContain('Keys with collection values');
        }
        expect(warn).not.toHaveBeenCalled();
        expect(documentCalls()).toBe(2);
        expect(conversionCalls()).toBe(2);
      },
    );

    it('preserves document warnings on every call', () => {
      // 【補足】未知のタグ（!unknown）による TAG_RESOLVE_FAILED 警告も、毎回出ることを確認する。
      const warnings = vi
        .spyOn(process, 'emitWarning')
        .mockImplementation(() => {});
      const input = 'name: !unknown value';
      expect(parseCached(input)).toEqual(parseCached(input));
      expect(warnings).toHaveBeenCalledTimes(2);
      for (const [warning] of warnings.mock.calls) {
        expect(warning).toMatchObject({ code: 'TAG_RESOLVE_FAILED' });
      }
      expect(warn).not.toHaveBeenCalled();
      expect(documentCalls()).toBe(2);
    });

    // 【補足】構文エラー、重複キー、複数ドキュメント、循環参照、エイリアス過多（Billion Laughs 攻撃のような
    // 展開爆発）、オブジェクト以外のトップレベル値などは、フォールバック経路に入る。これらはキャッシュされず、
    // 2 回とも warn が出て、毎回新しいオブジェクトが返ることを確認する。
    it.each([
      ['syntax', 'name: fallback\nbroken: [unclosed'],
      ['duplicate key', 'name: first\nname: second'],
      ['multiple documents', 'name: first\n---\nname: second'],
      ['cycle', 'name: cycle\nloop: &loop {self: *loop}'],
      [
        'excessive aliases',
        'a: &a [x,x,x,x,x,x,x,x,x,x]\n' +
          'b: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]\n' +
          'c: [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]',
      ],
      ['scalar', 'plain'],
      ['array', '[one, two]'],
      ['null', 'null'],
      ['empty', ''],
    ])('does not cache %s fallback results', (_, input) => {
      const first = parseCached(input);
      const second = parseCached(input);
      expect(second).toEqual(first);
      expect(second).not.toBe(first);
      expect(Object.getPrototypeOf(second)).toBeNull();
      expect(warn).toHaveBeenCalledTimes(2);
      expect(documentCalls()).toBe(2);
    });

    // 【補足】デバッグ用環境変数 LOG_TOKENS / LOG_STREAM を設定すると、yaml ライブラリ自身が console.log / console.dir に
    // デバッグ出力を行う。キャッシュを使うとその出力が出なくなってしまうため、これらが設定されている間は
    // キャッシュを使わず、「キャッシュなしの元の yaml.parse を呼んだ場合」と結果・コンソール出力・警告が
    // 完全に一致することを確認する。手順:
    //   1. フラグなしで 1 回パースしてキャッシュに載せる
    //   2. フラグを設定し、比較用に本物の yaml.parse を同じオプションで呼んで出力を記録する
    //   3. parseCached を 2 回呼び、出力と警告が記録と一致し、parseDocument（キャッシュ経路）が増えないことを確認
    //   4. フラグを戻すと、再びキャッシュから返る（出力なし・変換なし）ことを確認
    it.each([
      ['LOG_TOKENS', '1', 'log'],
      ['LOG_TOKENS', '0', 'log'],
      ['LOG_STREAM', '1', 'dir'],
      ['LOG_STREAM', '0', 'dir'],
    ] as const)(
      'preserves one original parse for %s=%s',
      async (flag, value, method) => {
        const yaml = await import('yaml');
        const output = vi.spyOn(console, method).mockImplementation(() => {});
        const warnings = vi
          .spyOn(process, 'emitWarning')
          .mockImplementation(() => {});
        const input = 'name: debug\nmetadata: {items: [one, null]}';
        const expected = parseCached(input);
        parseCached(input);
        expect(documentCalls()).toBe(1);
        expect(conversionCalls()).toBe(1);
        vi.stubEnv(flag, value);
        for (const text of [input, '? [one, two]\n: value']) {
          output.mockClear();
          warnings.mockClear();
          const original = sanitizeValue(
            yaml.parse(text, {
              schema: 'core',
              customTags: (tags) =>
                tags.filter((tag) => {
                  const uri = typeof tag === 'string' ? tag : tag.tag;
                  return ![
                    'tag:yaml.org,2002:timestamp',
                    'tag:yaml.org,2002:binary',
                    'timestamp',
                    'binary',
                  ].includes(uri);
                }),
            }),
          );
          const originalOutput = output.mock.calls.slice();
          const originalWarnings = warnings.mock.calls.slice();
          expect(originalOutput.length).toBeGreaterThan(0);
          const convertedBefore = conversionCalls();
          for (let i = 0; i < 2; i++) {
            output.mockClear();
            warnings.mockClear();
            expect(parseCached(text)).toEqual(original);
            expect(output.mock.calls).toEqual(originalOutput);
            expect(warnings.mock.calls).toEqual(originalWarnings);
          }
          expect(documentCalls()).toBe(1);
          expect(conversionCalls()).toBe(convertedBefore + 2);
        }
        vi.stubEnv(flag, '');
        output.mockClear();
        const convertedBefore = conversionCalls();
        expect(parseCached(input)).toEqual(expected);
        expect(output).not.toHaveBeenCalled();
        expect(documentCalls()).toBe(1);
        expect(conversionCalls()).toBe(convertedBefore);
      },
    );
  });

  // 【補足】stringify()（オブジェクト → YAML 文字列）のテスト。
  describe('stringify', () => {
    // Stringify now delegates to eemeli/yaml's serializer, which appends a
    // trailing newline and is free to choose among equivalent serializations
    // depending on content. Assertions therefore check round-trip rather
    // than byte-exact output.
    // 日本語
    // stringify は現在 eemeli/yaml のシリアライザーに処理を委ねている。このシリアライザーは末尾に改行を付け、
    // 内容に応じて等価な表現の中から自由に選ぶ。そのため、アサーションはバイト単位で一致する出力ではなく、
    // 往復変換（round-trip）で確認している。
    it('should stringify simple objects', () => {
      const obj = { name: 'test', description: 'A test config' };
      expect(parse(stringify(obj))).toEqual(obj);
    });

    it('should stringify arrays', () => {
      const obj = { tools: ['file', 'shell'] };
      expect(parse(stringify(obj))).toEqual(obj);
    });

    it('should stringify nested objects', () => {
      const obj = {
        modelConfig: {
          temperature: 0.7,
          maxTokens: 1000,
        },
      };
      expect(parse(stringify(obj))).toEqual(obj);
    });

    describe('round-trip integrity', () => {
      // Property-based: parse(stringify(x)) === x. We no longer pin the
      // exact YAML bytes — eemeli/yaml's stringify legitimately chooses
      // among equivalent plain / quoted / block-scalar representations
      // depending on content. The contract that matters at the API
      // boundary is round-trip.
      // 日本語
      // プロパティベース: parse(stringify(x)) === x。正確な YAML のバイト列はもう固定しない ——
      // eemeli/yaml の stringify は、内容に応じてプレーン / 引用符付き / ブロックスカラーの等価な表現から
      // 正当に選択するからだ。API の境界で重要な契約は往復変換が成り立つことである。
      // 【補足】引用符・バックスラッシュ・コロン・`#`・前後空白・改行・Unicode など、エスケープを誤りやすい値を並べている。
      it.each([
        ['simple string', 'simplevalue'],
        ['with quotes', 'value with "quotes"'],
        ['with backslash', 'value with \\ backslash'],
        ['with backslash-quote', 'value with \\" sequence'],
        ['windows-style path', 'C:\\Program Files\\"App"\\file.txt'],
        ['containing colon', 'value:with:colons'],
        ['containing hash', 'value#with#hash'],
        ['leading/trailing spaces', ' value with spaces '],
        ['multiline newlines', 'line one\nline two\nline three'],
        ['unicode', '中文 — naïve café'],
      ])('round-trips: %s', (_label, str) => {
        const obj = { key: str };
        expect(parse(stringify(obj))).toEqual(obj);
      });
    });

    describe('nested round-trip for mcpServers / hooks', () => {
      // The previous hand-rolled stringifier emitted `[object Object]` for
      // any value below the first level of nesting. With yaml.stringify
      // the CC-shape `mcpServers` (record-of-records) and `hooks`
      // (record-of-array-of-records) now round-trip cleanly.
      // 日本語
      // 以前の自作 stringify は、最初の階層より深い値をすべて `[object Object]` と出力していた。
      // yaml.stringify を使うことで、CC 形式（Claude Code 互換の形式【推測】）の `mcpServers`（レコードのレコード）と
      // `hooks`（レコードの配列のレコード）がきれいに往復変換できるようになった。
      it('round-trips a CC-shape mcpServers block', () => {
        const obj = {
          mcpServers: {
            filesystem: {
              type: 'stdio',
              command: 'node',
              args: ['/path/to/server.js'],
            },
          },
        };
        expect(parse(stringify(obj))).toEqual(obj);
      });

      it('round-trips a CC-shape hooks block', () => {
        const obj = {
          hooks: {
            PreToolUse: [
              {
                matcher: 'Bash',
                hooks: [{ type: 'command', command: 'echo before' }],
              },
            ],
          },
        };
        expect(parse(stringify(obj))).toEqual(obj);
      });
    });

    // 【補足】引用符なしの数値は number、引用符付きは string として読まれることの確認。
    // 例えばスキル名が `11` だと number になるため、呼び出し側で型を意識する必要がある。
    describe('numeric string handling', () => {
      it('should parse unquoted numeric values as numbers', () => {
        const yaml = 'name: 11\ndescription: 333';
        const result = parse(yaml);
        expect(result).toEqual({
          name: 11,
          description: 333,
        });
        expect(typeof result['name']).toBe('number');
        expect(typeof result['description']).toBe('number');
      });

      it('should parse quoted numeric values as strings', () => {
        const yaml = 'name: "11"\ndescription: "333"';
        const result = parse(yaml);
        expect(result).toEqual({
          name: '11',
          description: '333',
        });
        expect(typeof result['name']).toBe('string');
        expect(typeof result['description']).toBe('string');
      });

      it('should handle mixed numeric and string values', () => {
        const yaml = 'name: "11"\nage: 25\ndescription: "333"';
        const result = parse(yaml);
        expect(result).toEqual({
          name: '11',
          age: 25,
          description: '333',
        });
        expect(typeof result['name']).toBe('string');
        expect(typeof result['age']).toBe('number');
        expect(typeof result['description']).toBe('string');
      });
    });

    // 【補足】ネストした構造（レコードの配列、配列を含むレコード）が正しくパースされることの確認。
    describe('nested YAML', () => {
      it('parses array-of-records', () => {
        const yaml =
          'mcpServers:\n  - filesystem:\n      type: stdio\n      command: node';
        const result = parse(yaml);
        expect(result['mcpServers']).toEqual([
          { filesystem: { type: 'stdio', command: 'node' } },
        ]);
      });

      it('parses record-of-records with arrays', () => {
        const yaml = 'hooks:\n  PreToolUse:\n    - matcher: Read';
        const result = parse(yaml);
        expect(result['hooks']).toEqual({
          PreToolUse: [{ matcher: 'Read' }],
        });
      });
    });
  });
});
