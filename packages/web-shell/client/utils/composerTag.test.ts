import { describe, expect, it } from 'vitest';
import {
  createInputAnnotationsFromComposerTags,
  getComposerTagIconUrl,
  getComposerTagViewModel,
  isBuiltinComposerTagIconUrl,
  isPreviewableFileComposerTag,
  parseUserMessageContentSafely,
  splitComposerTagContentByAnnotations,
} from './composerTag';

// 【補足】このファイルの役割: utils/composerTag.ts（入力欄の「タグ（チップ）」処理）の単体テスト。
// 入力欄で `@ファイル名` や MCP リソース、スキルなどを選ぶと、テキストではなく丸いチップとして表示される。
// 送信時はプロンプト本文に `@Makefile` のような直列化（serialized）文字列として埋め込まれ、
// 別途「本文のどの範囲（start〜end）がどのタグか」を表すアノテーション（DaemonInputAnnotation）を付けて送る。
// 履歴表示ではそのアノテーションを使って本文を再びテキストとチップに分割する。主な検証対象:
//   - getComposerTagIconUrl / isBuiltinComposerTagIconUrl: タグ種別ごとのアイコン URL の解決と安全性
//   - getComposerTagViewModel: チップに表示するラベル・値・代替文字列の算出
//   - parseUserMessageContentSafely: 外部パーサーの結果を検証し、不正なら null で安全に諦める
//   - createInputAnnotationsFromComposerTags: 送信時のアノテーション生成（範囲の特定方法）
//   - splitComposerTagContentByAnnotations: 表示時の本文分割（不正なアノテーションは無視してテキスト扱い）

// 【補足】本文 content 中で text が最初に現れる位置から、参照アノテーションを組み立てるテスト用ヘルパー。
// 見つからなければテストデータの誤りなので例外にする。
function referenceAnnotation(
  content: string,
  text: string,
  reference: {
    id: string;
    kind?: string;
    label?: string;
    value?: string;
    serialized?: string;
    removable?: boolean;
  },
) {
  const start = content.indexOf(text);
  if (start < 0) {
    throw new Error(`Missing annotation text: ${text}`);
  }
  return {
    type: 'reference' as const,
    start,
    end: start + text.length,
    text,
    reference,
  };
}

describe('composer tag icon URLs', () => {
  it('uses registered icons for custom tag kinds', () => {
    expect(getComposerTagIconUrl('table', { table: '/icons/table.svg' })).toBe(
      '/icons/table.svg',
    );
  });

  it('falls back to built-in tag icons', () => {
    expect(getComposerTagIconUrl('file')).toBeTruthy();
  });

  // 【補足】組み込みアイコンは data: URL（SVG を URL に埋め込んだもの）。それと完全一致するものだけを
  // 「組み込み」と認め、似た SVG や javascript: URL は認めない（外部由来の URL を信用しないため）。
  it('recognizes only exact built-in tag icon URLs', () => {
    for (const kind of ['extension', 'file', 'mcp', 'skill'] as const) {
      const iconUrl = getComposerTagIconUrl(kind);
      expect(iconUrl).toMatch(/^data:image\/svg\+xml/);
      expect(isBuiltinComposerTagIconUrl(iconUrl)).toBe(true);
    }
    expect(
      isBuiltinComposerTagIconUrl(
        'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" />',
      ),
    ).toBe(false);
    expect(isBuiltinComposerTagIconUrl('javascript:alert(1)')).toBe(false);
  });

  // 【補足】JavaScript のオブジェクトはプロトタイプ（Java の親クラスに近い仕組み）からプロパティを継承する。
  // `icons[kind]` を素朴に読むと、継承されたプロパティや 'toString' のような組み込みメソッドまで
  // アイコンとして拾ってしまうので、自身のプロパティ（own property）だけを見ることを確認する。
  it('ignores inherited object properties', () => {
    const icons = Object.create({ table: '/icons/table.svg' }) as Record<
      string,
      string
    >;

    expect(getComposerTagIconUrl('table', icons)).toBeUndefined();
    expect(getComposerTagIconUrl('toString')).toBeUndefined();
  });
});

describe('getComposerTagViewModel', () => {
  it('returns display fields for custom tags', () => {
    expect(
      getComposerTagViewModel({
        id: 'custom:1',
        label: '  Dataset  ',
        value: '  users.csv  ',
      }),
    ).toEqual({
      tagLabel: 'Dataset',
      tagValue: 'users.csv',
      fallback: 'custom:1',
      iconUrl: undefined,
    });
  });

  // 【補足】組み込み種別（file など）はアイコンで種類が分かるので、ラベル（'File'）を表示しない。
  // 独自種別（dataset など）はアイコンがないためラベルを残す（後述のテスト）。
  it('hides labels for built-in tag kinds and resolves icons', () => {
    const model = getComposerTagViewModel({
      id: 'file:@.qwen/',
      kind: 'file',
      label: 'File',
      value: '.qwen/',
    });

    expect(model.tagLabel).toBe('');
    expect(model.tagValue).toBe('.qwen/');
    expect(model.fallback).toBe('file:@.qwen/');
    expect(model.iconUrl).toBeTruthy();
  });

  it('uses custom icon maps when provided', () => {
    expect(
      getComposerTagViewModel(
        {
          id: 'file:@src/index.ts',
          kind: 'file',
          value: 'src/index.ts',
        },
        { file: '/custom-file.svg' },
      ).iconUrl,
    ).toBe('/custom-file.svg');
  });

  it('uses fallback when tag has no display text', () => {
    expect(getComposerTagViewModel({ id: 'tag-id' })).toEqual({
      tagLabel: '',
      tagValue: '',
      fallback: 'tag-id',
      iconUrl: undefined,
    });
  });

  it('keeps labels for custom tag kinds', () => {
    expect(
      getComposerTagViewModel({
        id: 'dataset:users',
        kind: 'dataset',
        label: 'Dataset',
        value: 'users',
      }),
    ).toEqual({
      tagLabel: 'Dataset',
      tagValue: 'users',
      fallback: 'dataset:users',
      iconUrl: undefined,
    });
  });
});

// 【補足】ファイルタグをクリックしたときにプレビューを開けるか。ファイルなら可、ディレクトリなら不可。
describe('isPreviewableFileComposerTag', () => {
  it('accepts files and rejects directories', () => {
    expect(
      isPreviewableFileComposerTag({
        id: 'file:@notes.txt',
        kind: 'file',
        value: 'notes.txt',
        metadata: { fileKind: 'file' },
      }),
    ).toBe(true);
    expect(
      isPreviewableFileComposerTag({
        id: 'file:@docs/',
        kind: 'file',
        value: 'docs',
        metadata: { fileKind: 'directory' },
      }),
    ).toBe(false);
  });
});

// 【補足】parseUserMessageContentSafely(元の文字列, パーサー関数, 警告文, オプション) は、
// パーサーの戻り値（テキスト/タグの部品配列）を検証し、空・配列でない・型が不正・タグ ID がない場合は
// null を返す（呼び出し側は元の文字列をそのまま表示するフォールバックに回る）。
// テストでは `as unknown as Parameters<...>[1]` で、わざと型に合わない不正なパーサーを作っている
// （Parameters<F>[1] は「関数 F の 2 番目の引数の型」を取り出す TypeScript のユーティリティ型）。
describe('parseUserMessageContentSafely', () => {
  it('rejects an empty parser result', () => {
    expect(
      parseUserMessageContentSafely('original', () => [], 'test warning'),
    ).toBeNull();
  });

  it('rejects a non-array parser result', () => {
    const parser = (() => 'not an array') as unknown as Parameters<
      typeof parseUserMessageContentSafely
    >[1];

    expect(
      parseUserMessageContentSafely('original', parser, 'test warning'),
    ).toBeNull();
  });

  it('rejects a text part with non-string text', () => {
    const parser = (() => [{ type: 'text', text: 1 }]) as unknown as Parameters<
      typeof parseUserMessageContentSafely
    >[1];

    expect(
      parseUserMessageContentSafely('original', parser, 'test warning'),
    ).toBeNull();
  });

  it('rejects a tag without an id', () => {
    const parser = (() => [
      { type: 'tag', tag: { value: 'orders' } },
    ]) as unknown as Parameters<typeof parseUserMessageContentSafely>[1];

    expect(
      parseUserMessageContentSafely('original', parser, 'test warning'),
    ).toBeNull();
  });

  // 【補足】round-trip（往復）= 部品を連結すると元の文字列に戻ること。requireSourcePreservation: true の
  // ときだけ、元の文字列と一致しない解析結果を拒否する（本文を勝手に書き換えた表示を防ぐ）。
  it('allows valid non-round-tripping parts when source preservation is omitted', () => {
    const parts = parseUserMessageContentSafely(
      'original',
      () => [{ type: 'text', text: 'rewritten' }],
      'test warning',
    );

    expect(parts).toEqual([{ type: 'text', text: 'rewritten' }]);
  });

  it('rejects valid non-round-tripping parts when source preservation is required', () => {
    const parts = parseUserMessageContentSafely(
      'original',
      () => [{ type: 'text', text: 'rewritten' }],
      'test warning',
      { requireSourcePreservation: true },
    );

    expect(parts).toBeNull();
  });
});

// 【補足】createInputAnnotationsFromComposerTags(本文, タグ一覧, 既知の配置一覧?) の範囲特定ルール:
//   1. 第 3 引数の「既知の配置（エディター上でチップがあった start/end）」が本文と一致すればそれを使う。
//   2. 一致しない（古い）配置は、その直列化文字列が本文中に 1 回だけ現れる場合に限り、その位置へ補正する。
//   3. 第 2 引数のタグは、本文を先頭から検索して見つかった順に割り当てる（同じ文字列が複数あれば順番に）。
//   4. 本文に見つからないタグは無視する。
// splitComposerTagContentByAnnotations は逆に、アノテーションで本文をテキスト部品と参照部品に分割する。
describe('composer tag input annotations', () => {
  it('preserves file kinds for replayed tags', () => {
    const content = '@docs/';
    const annotations = createInputAnnotationsFromComposerTags(content, [
      {
        id: 'file:@docs/',
        kind: 'file',
        value: 'docs',
        metadata: { fileKind: 'directory' },
        serialized: content,
      },
    ]);

    expect(annotations[0]?.reference.metadata).toEqual({
      fileKind: 'directory',
    });
    expect(splitComposerTagContentByAnnotations(content, annotations)).toEqual([
      {
        type: 'reference',
        tag: expect.objectContaining({
          metadata: { fileKind: 'directory' },
        }),
      },
    ]);
  });

  it('creates reference annotations using ranges from final prompt text', () => {
    expect(
      createInputAnnotationsFromComposerTags('@dataset:users\n\nshow rows', [
        {
          id: 'dataset:users',
          kind: 'dataset',
          label: 'Dataset',
          value: 'users',
          serialized: '@dataset:users',
        },
      ]),
    ).toEqual([
      {
        type: 'reference',
        start: 0,
        end: 14,
        text: '@dataset:users',
        reference: {
          id: 'dataset:users',
          kind: 'dataset',
          label: 'Dataset',
          value: 'users',
          serialized: '@dataset:users',
        },
      },
    ]);
  });

  // 【補足】拡張子のないファイル名（Makefile, LICENSE）もファイル参照として扱えることを確認する。
  // 「拡張子があればファイル」のような推測に頼らず、タグ情報から範囲を作るため。
  it('creates annotations for extensionless file references', () => {
    expect(
      createInputAnnotationsFromComposerTags(
        '@Makefile @LICENSE @src/Makefile',
        [
          {
            id: 'file:@Makefile',
            kind: 'file',
            value: 'Makefile',
            serialized: '@Makefile',
          },
          {
            id: 'file:@LICENSE',
            kind: 'file',
            value: 'LICENSE',
            serialized: '@LICENSE',
          },
          {
            id: 'file:@src/Makefile',
            kind: 'file',
            value: 'src/Makefile',
            serialized: '@src/Makefile',
          },
        ],
      ),
    ).toEqual([
      {
        type: 'reference',
        start: 0,
        end: 9,
        text: '@Makefile',
        reference: {
          id: 'file:@Makefile',
          kind: 'file',
          value: 'Makefile',
          serialized: '@Makefile',
        },
      },
      {
        type: 'reference',
        start: 10,
        end: 18,
        text: '@LICENSE',
        reference: {
          id: 'file:@LICENSE',
          kind: 'file',
          value: 'LICENSE',
          serialized: '@LICENSE',
        },
      },
      {
        type: 'reference',
        start: 19,
        end: 32,
        text: '@src/Makefile',
        reference: {
          id: 'file:@src/Makefile',
          kind: 'file',
          value: 'src/Makefile',
          serialized: '@src/Makefile',
        },
      },
    ]);
  });

  it('returns no annotations for empty tags', () => {
    expect(
      createInputAnnotationsFromComposerTags('show @Makefile', []),
    ).toEqual([]);
  });

  it('skips tags whose serialized text is absent from the prompt', () => {
    expect(
      createInputAnnotationsFromComposerTags('show @Makefile', [
        {
          id: 'file:@LICENSE',
          kind: 'file',
          value: 'LICENSE',
          serialized: '@LICENSE',
        },
        {
          id: 'file:@Makefile',
          kind: 'file',
          value: 'Makefile',
          serialized: '@Makefile',
        },
      ]),
    ).toEqual([
      {
        type: 'reference',
        start: 5,
        end: 14,
        text: '@Makefile',
        reference: {
          id: 'file:@Makefile',
          kind: 'file',
          value: 'Makefile',
          serialized: '@Makefile',
        },
      },
    ]);
  });

  it('matches repeated serialized references in order', () => {
    expect(
      createInputAnnotationsFromComposerTags('@file @file', [
        {
          id: 'file:first',
          kind: 'file',
          value: 'first',
          serialized: '@file',
        },
        {
          id: 'file:second',
          kind: 'file',
          value: 'second',
          serialized: '@file',
        },
      ]),
    ).toEqual([
      {
        type: 'reference',
        start: 0,
        end: 5,
        text: '@file',
        reference: {
          id: 'file:first',
          kind: 'file',
          value: 'first',
          serialized: '@file',
        },
      },
      {
        type: 'reference',
        start: 6,
        end: 11,
        text: '@file',
        reference: {
          id: 'file:second',
          kind: 'file',
          value: 'second',
          serialized: '@file',
        },
      },
    ]);
  });

  it('uses known placements instead of matching earlier identical text', () => {
    // Issue #12980: plain text spelled like a chip's serialized text must
    // not steal the chip's annotation.
    // （訳）Issue #12980: チップの直列化文字列と同じ綴りの普通のテキストが、チップのアノテーションを
    // 横取りしてはならない。
    // 【補足】ここでは 1 つ目の `@foo` はユーザーが手で打った文字、2 つ目（18〜22）が本物のチップ。
    const content = 'literal @foo then @foo';
    expect(
      createInputAnnotationsFromComposerTags(
        content,
        [],
        [
          {
            start: 18,
            end: 22,
            tag: { id: 'file:@foo', kind: 'file', value: '@foo' },
          },
        ],
      ),
    ).toEqual([
      {
        type: 'reference',
        start: 18,
        end: 22,
        text: '@foo',
        reference: { id: 'file:@foo', kind: 'file', value: '@foo' },
      },
    ]);
  });

  it('combines searched tags with known inline placements', () => {
    const content = '@ctx\n\nliteral @foo then @foo';
    expect(
      createInputAnnotationsFromComposerTags(
        content,
        [{ id: 'file:@ctx', kind: 'file', value: '@ctx' }],
        [
          {
            start: 24,
            end: 28,
            tag: { id: 'file:@foo', kind: 'file', value: '@foo' },
          },
        ],
      ).map(({ start, end, reference }) => [start, end, reference.id]),
    ).toEqual([
      [0, 4, 'file:@ctx'],
      [24, 28, 'file:@foo'],
    ]);
  });

  // 【補足】範囲が本文と合わない配置で、しかも本文中に一意に特定できない（@foo は 2 回、@bar は 0 回）
  // 場合は、間違った範囲を付けるより何も付けない方を選ぶ。
  it('skips known placements whose range does not match the prompt text', () => {
    const content = 'literal @foo then @foo';
    expect(
      createInputAnnotationsFromComposerTags(
        content,
        [],
        [
          {
            start: 0,
            end: 4,
            tag: { id: 'file:@foo', kind: 'file', value: '@foo' },
          },
          {
            start: 8,
            end: 30,
            tag: { id: 'file:@bar', kind: 'file', value: '@bar' },
          },
        ],
      ),
    ).toEqual([]);
  });

  it('falls back to a unique textual match when a known placement is stale', () => {
    // The editor range no longer matches the prompt text (the document text
    // under a chip drifted from its serialized form, e.g. an edit inside the
    // chip's range): a serialized form occurring exactly once can still be
    // annotated without risking the wrong span, while a repeated one stays
    // plain text.
    //
    // 日本語
    // エディター上の範囲がもう本文と一致しない（チップ下の文書テキストが直列化形式からずれた。
    // 例: チップの範囲内で編集が行われた）。直列化形式が本文にちょうど 1 回だけ現れるなら、
    // 間違った範囲を付ける危険なくアノテーションできる。複数回現れるものは普通のテキストのままにする。
    const content = 'open @foo and @bar then @foo';
    expect(
      createInputAnnotationsFromComposerTags(
        content,
        [],
        [
          {
            start: 0,
            end: 3,
            tag: { id: 'file:@bar', kind: 'file', value: '@bar' },
          },
          {
            start: 0,
            end: 3,
            tag: { id: 'file:@foo', kind: 'file', value: '@foo' },
          },
        ],
      ),
    ).toEqual([
      {
        type: 'reference',
        start: 14,
        end: 18,
        text: '@bar',
        reference: { id: 'file:@bar', kind: 'file', value: '@bar' },
      },
    ]);
  });

  it('recovers a stale placement whose true occurrence is behind its recorded start', () => {
    // The first chip's inserted text was longer than its serialized form, so
    // every later chip's recorded range sits past its true position. The
    // fallback therefore has to search the whole prompt: anchoring the search
    // at the stale start would silently drop the later chip's annotation.
    //
    // 日本語
    // 最初のチップが挿入したテキストが直列化形式より長かったため、後続のチップの記録範囲はすべて
    // 本当の位置より後ろにずれている。そのためフォールバック検索はプロンプト全体を対象にしなければならない。
    // 古い start から検索を始めると、後続チップのアノテーションが黙って失われる。
    const content = '@alpha X @beta';
    expect(
      createInputAnnotationsFromComposerTags(
        content,
        [],
        [
          {
            start: 0,
            end: 12,
            tag: { id: 'file:@alpha', kind: 'file', value: '@alpha' },
          },
          {
            start: 15,
            end: 21,
            tag: { id: 'file:@beta', kind: 'file', value: '@beta' },
          },
        ],
      ).map(({ start, end, reference }) => [start, end, reference.id]),
    ).toEqual([
      [0, 6, 'file:@alpha'],
      [9, 14, 'file:@beta'],
    ]);
  });

  it('uses annotations for custom provider references', () => {
    expect(
      splitComposerTagContentByAnnotations('open @dataset:users now', [
        {
          type: 'reference',
          start: 5,
          end: 19,
          text: '@dataset:users',
          reference: {
            id: 'dataset:users',
            kind: 'dataset',
            label: 'Dataset',
            value: 'users',
            serialized: '@dataset:users',
          },
        },
      ]),
    ).toEqual([
      { type: 'text', text: 'open ' },
      {
        type: 'reference',
        tag: {
          id: 'dataset:users',
          kind: 'dataset',
          label: 'Dataset',
          value: 'users',
          serialized: '@dataset:users',
        },
      },
      { type: 'text', text: ' now' },
    ]);
  });

  it('uses annotations for extensionless file references', () => {
    const content = 'open @Makefile and @src/Makefile';

    expect(
      splitComposerTagContentByAnnotations(content, [
        referenceAnnotation(content, '@Makefile', {
          id: 'file:@Makefile',
          kind: 'file',
          value: 'Makefile',
          serialized: '@Makefile',
        }),
        referenceAnnotation(content, '@src/Makefile', {
          id: 'file:@src/Makefile',
          kind: 'file',
          value: 'src/Makefile',
          serialized: '@src/Makefile',
        }),
      ]),
    ).toEqual([
      { type: 'text', text: 'open ' },
      {
        type: 'reference',
        tag: {
          id: 'file:@Makefile',
          kind: 'file',
          value: 'Makefile',
          serialized: '@Makefile',
        },
      },
      { type: 'text', text: ' and ' },
      {
        type: 'reference',
        tag: {
          id: 'file:@src/Makefile',
          kind: 'file',
          value: 'src/Makefile',
          serialized: '@src/Makefile',
        },
      },
    ]);
  });

  // 【補足】MCP（Model Context Protocol: 外部ツール/リソースを LLM に提供する仕組み）のリソース参照は
  // `@サーバー\:URI` のように `:` をバックスラッシュでエスケープして直列化される。末尾の `.` のような
  // 句読点も、アノテーション範囲内ならタグの一部として保持する（文末の句点として切り落とさない）。
  it('keeps MCP resource trailing punctuation from annotations', () => {
    const serialized = '@docs\\:res\\://doc.';
    const content = `open ${serialized} now`;

    expect(
      splitComposerTagContentByAnnotations(content, [
        referenceAnnotation(content, serialized, {
          id: `mcp:${serialized}`,
          kind: 'mcp',
          value: 'docs:res://doc.',
          serialized,
        }),
      ]),
    ).toEqual([
      { type: 'text', text: 'open ' },
      {
        type: 'reference',
        tag: {
          id: 'mcp:@docs\\:res\\://doc.',
          kind: 'mcp',
          value: 'docs:res://doc.',
          serialized: '@docs\\:res\\://doc.',
        },
      },
      { type: 'text', text: ' now' },
    ]);
  });

  it('keeps escaped trailing punctuation from annotations', () => {
    const serialized = '@path\\:';
    const content = `open ${serialized}`;

    expect(
      splitComposerTagContentByAnnotations(content, [
        referenceAnnotation(content, serialized, {
          id: `file:${serialized}`,
          kind: 'file',
          value: 'path:',
          serialized,
        }),
      ]),
    ).toEqual([
      { type: 'text', text: 'open ' },
      {
        type: 'reference',
        tag: {
          id: 'file:@path\\:',
          kind: 'file',
          value: 'path:',
          serialized: '@path\\:',
        },
      },
    ]);
  });

  // 【補足】以下は「信用できないアノテーション」への防御。アノテーションのない `@...` 、範囲の文字列が
  // 本文と食い違うもの、reference が欠けたもの、null 要素、範囲が重なるもの（後ろを捨てる）は
  // チップ化せずテキストとして表示する。履歴のメタデータは外部から来るため形が保証されない。
  it('leaves unannotated references as text', () => {
    expect(splitComposerTagContentByAnnotations('list @.qwen/ files')).toEqual([
      { type: 'text', text: 'list @.qwen/ files' },
    ]);
  });

  it('leaves invalid annotation ranges as text', () => {
    expect(
      splitComposerTagContentByAnnotations('list @.qwen/ files', [
        {
          type: 'reference',
          start: 5,
          end: 12,
          text: '@wrong/',
          reference: {
            id: 'file:@wrong/',
            kind: 'file',
            value: 'wrong/',
            serialized: '@wrong/',
          },
        },
      ]),
    ).toEqual([{ type: 'text', text: 'list @.qwen/ files' }]);
  });

  it('leaves malformed reference annotations as text', () => {
    expect(
      splitComposerTagContentByAnnotations('list @.qwen/ files', [
        {
          type: 'reference',
          start: 5,
          end: 12,
          text: '@.qwen/',
        } as unknown as DaemonInputAnnotation,
      ]),
    ).toEqual([{ type: 'text', text: 'list @.qwen/ files' }]);
  });

  it('skips non-object annotation entries from untrusted metadata', () => {
    const content = 'open @one';
    expect(
      splitComposerTagContentByAnnotations(content, [
        null,
        referenceAnnotation(content, '@one', {
          id: 'file:@one',
          kind: 'file',
          value: 'one',
          serialized: '@one',
        }),
        undefined,
      ] as unknown as DaemonInputAnnotation[]),
    ).toEqual([
      { type: 'text', text: 'open ' },
      {
        type: 'reference',
        tag: {
          id: 'file:@one',
          kind: 'file',
          value: 'one',
          serialized: '@one',
        },
      },
    ]);
    expect(
      splitComposerTagContentByAnnotations(content, [
        null,
      ] as unknown as DaemonInputAnnotation[]),
    ).toEqual([{ type: 'text', text: 'open @one' }]);
  });

  it('skips overlapping annotations', () => {
    expect(
      splitComposerTagContentByAnnotations('open @one @two', [
        {
          type: 'reference',
          start: 5,
          end: 9,
          text: '@one',
          reference: {
            id: 'file:@one',
            kind: 'file',
            value: 'one',
            serialized: '@one',
          },
        },
        {
          type: 'reference',
          start: 8,
          end: 13,
          text: 'e @tw',
          reference: {
            id: 'file:overlap',
            kind: 'file',
            value: 'overlap',
            serialized: 'e @tw',
          },
        },
      ]),
    ).toEqual([
      { type: 'text', text: 'open ' },
      {
        type: 'reference',
        tag: {
          id: 'file:@one',
          kind: 'file',
          value: 'one',
          serialized: '@one',
        },
      },
      { type: 'text', text: ' @two' },
    ]);
  });
});
