import { describe, it, expect } from 'vitest';
import {
  buildCardContent,
  extractTitle,
  splitByTables,
  splitChunks,
} from './markdown.js';

// 【補足】このファイルの役割: markdown.ts（エージェントの Markdown 出力を Feishu（飛書 / Lark）の
// カード JSON に変換・分割する純粋関数群）のユニットテスト。対象関数は 4 つ:
//   - splitByTables(): 1 要素に表が 1 つだけになるよう Markdown を分割（Feishu の描画崩れ対策）
//   - buildCardContent(): カード JSON（schema 2.0）を組み立てる（ストリーミング表示・停止ボタン・折りたたみ等）
//   - extractTitle(): カードのヘッダー用タイトルを本文先頭行から作る
//   - splitChunks(): 長文を 4000 文字以下のチャンクに分ける（コードフェンスの閉じ/開き直しを含む）
// 実装の呼び出し元は FeishuAdapter.ts（カード送信・ストリーミング更新）と webhook-card.ts。
// 特にコードフェンス（``` / ~~~）の判定は CommonMark の規則に沿う必要があり、境界ケースのテストが多い。

// 【補足】buildCardContent() の戻り値は型が緩い（Record 等）ため、テストで中身を参照しやすいよう
// 必要な部分だけを型として宣言し、`as unknown as CardStructure` でキャストして使う。
interface CardElement {
  tag: string;
  content?: string;
  value?: Record<string, unknown>;
  elements?: CardElement[];
}

interface CardStructure {
  schema: string;
  header?: { title: { content: string }; template: string };
  body: { elements: CardElement[] };
}

describe('Feishu markdown utilities', () => {
  // 【補足】コードフェンス内に表っぽい行（| A | B |）があっても、それは「コード」なので表として分割してはいけない。
  // フェンスの開始・終了の判定を CommonMark の規則どおりに行えているかを、様々な書き方で検証するグループ。
  describe('table splitting around code fences', () => {
    const table = '| A | B |\n| --- | --- |\n| 1 | 2 |';

    // 【補足】フェンス記号の種類（` と ~）と長さ（3 個・4 個）を変えても、フェンス内の表は分割されず
    // 前後の本物の表だけが別セグメントになること。buildCardContent でも 1 要素のまま渡ることを確認する。
    it.each(['```', '~~~', '````', '~~~~'])(
      'keeps %s code intact between real tables',
      (fence) => {
        const code = `${fence}text\n${table}\n${fence}`;
        expect(splitByTables(`${table}\n${code}\n${table}`)).toEqual([
          table,
          code,
          table,
        ]);
        const card = buildCardContent(code) as unknown as CardStructure;
        expect(card.body.elements).toEqual([
          { tag: 'markdown', content: code },
        ]);
      },
    );

    // 【補足】行の途中にある ``` は（行頭ではないので）フェンスの開始ではない。
    it('does not treat inline triple backticks as an opening fence', () => {
      expect(splitByTables(`Use \`\`\` literally.\n${table}\nAfter`)).toEqual([
        'Use ``` literally.',
        table,
        'After',
      ]);
    });

    // 【補足】```` で開いたフェンスは、``` や ~~~ では閉じず、開始時以上の長さの ` でのみ閉じる。
    it('closes only with the same fence marker and sufficient length', () => {
      const code = ['````markdown', '```', '~~~', table, '`````'].join('\n');
      expect(splitByTables(`${code}\n${table}`)).toEqual([code, table]);
    });

    // 【補足】~~~ で開いたフェンスは、同じ長さでも ``` では閉じない（記号の種類が一致する必要がある）。
    it('does not close a tilde fence with equally long backticks', () => {
      const code = ['~~~text', '```', table, '~~~'].join('\n');
      expect(splitByTables(`${code}\n${table}`)).toEqual([code, table]);
    });

    // 【補足】``` の後ろの情報文字列（言語名など）に ` が含まれる行は、CommonMark ではフェンスにならない。
    it('rejects backticks in a backtick fence info string', () => {
      const prose = '```invalid`info';
      expect(splitByTables(`${prose}\n${table}\nAfter`)).toEqual([
        prose,
        table,
        'After',
      ]);
    });

    // 【補足】リスト項目の中にインデント（空白 4 個やタブ）付きで置かれたコードブロックも、
    // フェンスとして認識して中の表を分割しないこと。
    it.each([
      { indent: '    ', fence: '```' },
      { indent: '\t', fence: '```' },
      { indent: '    ', fence: '~~~' },
      { indent: '\t', fence: '~~~' },
    ])(
      'preserves nested $fence fences with $indent indentation',
      ({ indent, fence }) => {
        const code = [
          '- item',
          `${indent}${fence}text`,
          ...table.split('\n').map((line) => `${indent}${line}`),
          `${indent}${fence}`,
        ].join('\n');
        expect(splitByTables(`${code}\n${table}`)).toEqual([code, table]);
        const card = buildCardContent(code) as unknown as CardStructure;
        expect(card.body.elements).toEqual([
          { tag: 'markdown', content: code },
        ]);
      },
    );

    // 【補足】行頭の空白（3 個まで）や、閉じフェンスの後ろの空白は許容される。
    it('accepts indentation spaces and closing whitespace', () => {
      const code = `   ~~~text\n${table}\n   ~~~~  `;
      expect(splitByTables(`${code}\n${table}`)).toEqual([code, table]);
    });

    // 【補足】閉じフェンスの候補行に後続テキストがあれば（``` still code）、閉じフェンスとはみなさない。
    it.each(['```', '~~~'])(
      'does not close a %s fence with trailing text',
      (fence) => {
        const code = [fence, `${fence} still code`, table, fence].join('\n');
        expect(splitByTables(`${code}\n${table}`)).toEqual([code, table]);
      },
    );

    // 【補足】リスト記号（- * + 1. 2)）やタスクリスト（- [ ] / - [x]）の直後に書かれたフェンスも開始として
    // 認識すること。全プレフィックス × 2 種類のフェンスの組み合わせを flatMap で作って網羅的に検証する。
    it.each(
      [
        '- ',
        '* ',
        '+ ',
        '1. ',
        '2) ',
        '\t-\t',
        '- 1. ',
        '- [ ] ',
        '- [x] ',
        '- [X] ',
        '- [\t] ',
        '* [ ] ',
        '+ [x] ',
        '1. [ ] ',
        '2) [X] ',
        '- [ ] - [x] ',
      ].flatMap((prefix) => ['```', '~~~'].map((fence) => ({ prefix, fence }))),
    )(
      'preserves $prefix / $fence list fences between tables',
      ({ prefix, fence }) => {
        const indent = ' '.repeat(prefix.replaceAll('\t', '    ').length);
        const code = [
          `${prefix}${fence}text`,
          ...table.split('\n').map((line) => `${indent}${line}`),
          `${indent}${fence}`,
        ].join('\n');
        const markdown = `${table}\n${code}\n${table}\nAfter`;
        const segments = [table, code, table, 'After'];
        expect(splitByTables(markdown)).toEqual(segments);
        const card = buildCardContent(markdown) as unknown as CardStructure;
        expect(card.body.elements).toEqual(
          segments.map((content) => ({ tag: 'markdown', content })),
        );
      },
    );

    // 【補足】フェンスの「中」ではリスト記号の除去をしないので、`- ```` のような行は閉じフェンスにならない
    // （フェンス内のテキストとして扱う）。
    it.each(
      ['- ', '- [ ] ', '1. [X] '].flatMap((prefix) =>
        ['```', '~~~'].map((fence) => ({ prefix, fence })),
      ),
    )(
      'does not close a $fence fence on a $prefix literal delimiter',
      ({ prefix, fence }) => {
        const code = [fence, `${prefix}${fence}`, table, fence].join('\n');
        expect(splitByTables(`${code}\n${table}`)).toEqual([code, table]);
      },
    );

    // 【補足】リスト記号付きでもフェンスにならない文字列（行中の ```、不正な情報文字列、記号の後に空白が無い、
    // 10 桁以上の番号、[ ] の中身が不正など）からはフェンスを開始しないこと。誤ってフェンス扱いすると
    // 後続の表が分割されず描画が崩れる。
    it.each([
      '- Use ``` literally.',
      '1. ```invalid`info',
      '-```',
      '1234567890. ```',
      '- [ ] Use ``` literally.',
      '- [x] ```invalid`info',
      '- [  ] ```',
      '- [✓] ```',
      '- [x]```',
      '[x] ```',
    ])('does not open a fence from %s', (prose) => {
      expect(splitByTables(`${prose}\n${table}\nAfter`)).toEqual([
        prose,
        table,
        'After',
      ]);
    });

    // 【補足】Windows 形式の改行（CRLF = \r\n）でもフェンスを正しく認識し、元の文字列（\r を含む）を変えずに返すこと。
    it.each(['```', '~~~'])(
      'preserves %s fences and table-like text with CRLF line endings',
      (fence) => {
        const code = `${fence}text\r\n${table.replaceAll('\n', '\r\n')}\r\n${fence}\r`;
        expect(splitByTables(code)).toEqual([code]);
        const card = buildCardContent(code) as unknown as CardStructure;
        expect(card.body.elements).toEqual([
          { tag: 'markdown', content: code },
        ]);
      },
    );

    // 【補足】LF と CRLF が混在していても閉じフェンスを認識し、その後の表を別セグメントにできること。
    it('recognizes a closing fence before a table with mixed line endings', () => {
      const code = `~~~text\r\n${table}\n~~~\r`;
      expect(splitByTables(`${code}\n${table}\nAfter`)).toEqual([
        code,
        table,
        'After',
      ]);
    });
  });

  // 【補足】カード JSON の組み立てを検証するグループ。options の各項目（isStreaming = 生成中表示、
  // statusLabel = 状態ラベル、showStopButton = 停止ボタン、title = ヘッダー、collapsible = 長文の折りたたみ）が
  // それぞれカードのどこに反映されるかを確認する。
  describe('buildCardContent', () => {
    it('returns a valid card structure', () => {
      const card = buildCardContent('Hello world') as unknown as CardStructure;
      expect(card.schema).toBe('2.0');
      expect(card.body.elements).toBeDefined();
      expect(card.body.elements[0]!.tag).toBe('markdown');
      expect(card.body.elements[0]!.content).toBe('Hello world');
    });

    // 【補足】ストリーミング中は本文に「生成中...」（中国語の UI 文言）が付く。
    it('adds streaming indicator when isStreaming is true', () => {
      const card = buildCardContent('text', {
        isStreaming: true,
      }) as unknown as CardStructure;
      expect(card.body.elements[0]!.content).toContain('生成中...');
    });

    it('uses a custom running status label', () => {
      const card = buildCardContent('text', {
        isStreaming: true,
        statusLabel: '运行中...',
      }) as unknown as CardStructure;

      expect(card.body.elements[0]!.content).toContain('运行中...');
      expect(card.body.elements[0]!.content).not.toContain('生成中...');
    });

    // 【補足】「已完成（完了）」のような終了状態のラベルだけを指定した場合、停止ボタンなどストリーミング用の部品は出さない。
    it('uses a terminal status label without enabling streaming controls', () => {
      const card = buildCardContent('text', {
        statusLabel: '已完成',
      }) as unknown as CardStructure;

      expect(card.body.elements[0]!.content).toContain('已完成');
      expect(card.body.elements.some((e) => e.tag === 'button')).toBe(false);
    });

    // 【補足】停止ボタンの value は { action: 'stop' }。ユーザーが押すと FeishuAdapter のカードアクション処理で生成を中止する。
    it('adds stop button when showStopButton is true', () => {
      const card = buildCardContent('text', {
        showStopButton: true,
      }) as unknown as CardStructure;
      const button = card.body.elements.find((e) => e.tag === 'button');
      expect(button).toBeDefined();
      expect(button!.value).toEqual({ action: 'stop' });
    });

    // 【補足】完了したカードのヘッダーは緑（green）、ストリーミング中は青（blue）でタイトル末尾に「 ...」が付く（次のテスト）。
    it('sets header with title', () => {
      const card = buildCardContent('text', {
        title: 'My Title',
      }) as unknown as CardStructure;
      expect(card.header!.title.content).toBe('My Title');
      expect(card.header!.template).toBe('green');
    });

    it('sets blue header when streaming', () => {
      const card = buildCardContent('text', {
        title: 'Title',
        isStreaming: true,
      }) as unknown as CardStructure;
      expect(card.header!.template).toBe('blue');
      expect(card.header!.title.content).toBe('Title ...');
    });

    it('uses collapsible panel for long content when enabled', () => {
      const longText = 'a'.repeat(600);
      const card = buildCardContent(longText, {
        collapsible: true,
        collapsibleThreshold: 500,
      }) as unknown as CardStructure;
      const panel = card.body.elements.find(
        (e) => e.tag === 'collapsible_panel',
      );
      expect(panel).toBeDefined();
    });

    // 【補足】長文を折りたたみパネルに入れる場合でも、状態ラベルはパネルの外（先頭要素）に出して常に見えるようにする。
    it('keeps terminal status label visible in long collapsible content', () => {
      const longText = 'a '.repeat(320);
      const card = buildCardContent(longText, {
        collapsible: true,
        collapsibleThreshold: 500,
        statusLabel: '已完成',
      }) as unknown as CardStructure;
      const panel = card.body.elements.find(
        (e) => e.tag === 'collapsible_panel',
      );

      expect(panel).toBeDefined();
      expect(card.body.elements[0]!.content).toContain('已完成');
      expect(panel?.elements?.[0]?.content).not.toContain('已完成');
    });

    it('does not use collapsible for short content', () => {
      const card = buildCardContent('short', {
        collapsible: true,
        collapsibleThreshold: 500,
      }) as unknown as CardStructure;
      const panel = card.body.elements.find(
        (e) => e.tag === 'collapsible_panel',
      );
      expect(panel).toBeUndefined();
    });
  });

  // 【補足】本文先頭行から Markdown 記号（# * > など）を除き、20 文字以内のタイトルを作る。空なら既定の 'Qwen Code'。
  describe('extractTitle', () => {
    it('extracts title from first line', () => {
      expect(extractTitle('Hello World\nmore text')).toBe('Hello World');
    });

    it('strips markdown heading markers', () => {
      expect(extractTitle('## My Title\ncontent')).toBe('My Title');
    });

    it('strips bold/list markers', () => {
      expect(extractTitle('* Item one')).toBe('Item one');
      expect(extractTitle('> Quote text')).toBe('Quote text');
    });

    it('truncates to 20 chars', () => {
      expect(
        extractTitle('This is a very long title that should be truncated')
          .length,
      ).toBeLessThanOrEqual(20);
    });

    it('returns default for empty text', () => {
      expect(extractTitle('')).toBe('Qwen Code');
      expect(extractTitle('###')).toBe('Qwen Code');
    });
  });

  // 【補足】Feishu の 1 メッセージあたりの上限（既定 4000 文字）に収まるよう長文を分割する関数のテスト。
  // 守るべき約束は 2 つ: (1) どのチャンクも上限を超えない、(2) 分割で文字（特にコード）が失われない。
  // コードブロックの途中で切るときは、前のチャンクで ``` を閉じ、次のチャンクで ``` を開き直す。
  describe('splitChunks', () => {
    it('returns single chunk for short text', () => {
      expect(splitChunks('short text')).toEqual(['short text']);
    });

    it('returns single chunk for empty text', () => {
      expect(splitChunks('')).toEqual(['']);
    });

    // 【補足】上限が小さすぎてフェンスの閉じ/開き直しだけで埋まってしまう場合、無限ループせず RangeError を投げる。
    it('rejects a code-fence limit that cannot make progress', () => {
      expect(() => splitChunks('```\nabc\n```', 4)).toThrow(RangeError);
    });

    it('splits long text into chunks', () => {
      const line = 'a'.repeat(100) + '\n';
      const text = line.repeat(50); // 5050 chars > 4000
      const chunks = splitChunks(text);
      expect(chunks.length).toBeGreaterThan(1);
      chunks.forEach((chunk) => {
        expect(chunk.length).toBeLessThanOrEqual(4000);
      });
    });

    it('closes and reopens code fences across boundaries', () => {
      const longCode = '```\n' + 'x\n'.repeat(2500) + '```';
      const chunks = splitChunks(longCode);
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks[0]).toContain('```');
      if (chunks.length > 1) {
        expect(chunks[1]!.trimStart().startsWith('```')).toBe(true);
      }
    });

    it('hard-splits a single line exceeding CHUNK_LIMIT', () => {
      const longLine = 'a'.repeat(5000);
      const chunks = splitChunks(longLine);
      expect(chunks.length).toBe(2);
      expect(chunks[0]!.length).toBe(4000);
      expect(chunks[1]!.length).toBe(1000);
    });

    // 【補足】絵文字はサロゲートペア（UTF-16 で 2 コード単位）なので、奇数の上限で単純に切ると文字が壊れる。
    // 各チャンクの末尾が上位サロゲート（0xD800〜0xDBFF）で終わらず、先頭が下位サロゲート（0xDC00〜0xDFFF）で
    // 始まらないこと、結合すれば元に戻ることを確認する。
    it('does not split surrogate pairs at an odd chunk boundary', () => {
      const text = '😀'.repeat(2500);
      const chunks = splitChunks(text, 3999);

      expect(chunks.join('')).toBe(text);
      chunks.forEach((chunk) => {
        expect(chunk.length).toBeLessThanOrEqual(3999);
        const last = chunk.charCodeAt(chunk.length - 1);
        const first = chunk.charCodeAt(0);
        expect(last < 0xd800 || last > 0xdbff).toBe(true);
        expect(first < 0xdc00 || first > 0xdfff).toBe(true);
      });
    });

    it('accounts for the closing fence when a code line lands near the limit', () => {
      // 3993 puts the buffer at CHUNK_LIMIT - 3 once the opening fence and
      // newline are counted, so appending the closing fence overshot by one.
      //
      // 日本語
      // 開始フェンスと改行を数に入れると、3993 文字でバッファがちょうど CHUNK_LIMIT - 3 になる。
      // そのため閉じフェンス（``` の 3 文字）を足すと 1 文字はみ出していた（修正前のバグの再現条件）。
      const longCode = '```\n' + 'x'.repeat(3993) + '\n```';
      const chunks = splitChunks(longCode);
      chunks.forEach((chunk) => {
        expect(chunk.length).toBeLessThanOrEqual(4000);
      });
    });

    it('reserves room for the closing fence on the line that opens a block', () => {
      // The opening fence arrives while `inCode` is still false, so the reserve
      // has to look at the fence state this line produces, not the one it found.
      //
      // 日本語
      // 開始フェンスの行を処理する時点では `inCode` はまだ false。したがって閉じフェンス用の予約分は、
      // 「この行を処理する前の状態」ではなく「この行を処理した後のフェンス状態」を見て決める必要がある。
      const text = 'a'.repeat(3991) + '\n```js\n' + 'z'.repeat(500) + '\n```';
      const chunks = splitChunks(text);
      chunks.forEach((chunk) => {
        expect(chunk.length).toBeLessThanOrEqual(4000);
      });
    });

    it('keeps every code character when splitting near the limit', () => {
      // Passes both before and after the fence-reserve fix, on purpose: the
      // chunks were oversized, not lossy. It pins the other half of the
      // contract so shrinking a chunk can never be achieved by dropping code.
      //
      // 日本語
      // このテストは、閉じフェンス予約の修正前でも修正後でも意図的に通る: 修正前の問題はチャンクが
      // 大きすぎることであって、内容が欠けることではなかったからだ。契約のもう半分（内容を失わないこと）を
      // 固定し、「コードを捨てることでチャンクを小さくする」ような修正が二度とできないようにしている。
      const body = 'x'.repeat(3993);
      const chunks = splitChunks('```\n' + body + '\n```');
      const recovered = chunks
        .join('\n')
        .split('\n')
        .filter((l) => !l.startsWith('```'))
        .join('');
      expect(recovered).toBe(body);
    });
  });

  describe('buildCardContent table splitting', () => {
    it('splits table and following content into separate elements', () => {
      const md = [
        'Before table',
        '| A | B |',
        '| --- | --- |',
        '| 1 | 2 |',
        'After table',
      ].join('\n');
      const card = buildCardContent(md) as unknown as CardStructure;
      const mdElements = card.body.elements.filter((e) => e.tag === 'markdown');
      expect(mdElements.length).toBeGreaterThanOrEqual(3);
    });

    it('keeps content without tables in one element', () => {
      const md = 'Hello\nWorld\nNo tables here';
      const card = buildCardContent(md) as unknown as CardStructure;
      const mdElements = card.body.elements.filter((e) => e.tag === 'markdown');
      expect(mdElements.length).toBe(1);
    });

    it('does not split tables inside code fences', () => {
      const md = ['```', '| A | B |', '| --- | --- |', '| 1 | 2 |', '```'].join(
        '\n',
      );
      const card = buildCardContent(md) as unknown as CardStructure;
      const mdElements = card.body.elements.filter((e) => e.tag === 'markdown');
      expect(mdElements.length).toBe(1);
    });
  });
});
