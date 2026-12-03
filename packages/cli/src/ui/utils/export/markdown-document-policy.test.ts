// 【補足】このファイルの役割: エクスポート用 Markdown の無害化ポリシー
// （./markdown-document-policy.ts）のテスト。sanitizeMarkdownDocument() はリンク・画像の URL を
// 呼び出し側のポリシーで検査/置換し、transformRichMarkdownTasks() は mermaid などリッチ描画対象の
// コードブロックを上限超過時に text ブロックへ降格する。どちらも export-transcript-document.ts から
// 呼ばれ、HTML エクスポートに危険な URL や、ブラウザを固まらせる巨大な Markdown が混入するのを防ぐ。
// テストの多くは「悪意ある入力で解析が爆発する前に安全側へ倒れる（fail closed）」ことを検証している。
import { describe, expect, it, vi } from 'vitest';
import {
  countRichMarkdownTasks,
  sanitizeMarkdownDocument,
  transformRichMarkdownTasks,
} from './markdown-document-policy.js';

// 【補足】テスト用のポリシーを毎回新しく作るファクトリ。https:// だけを許可し、画像は固定文言に置換する。
// onUrlChange / onComplexityLimit は vi.fn()（呼び出しを記録するモック関数）で、呼ばれた回数を検証に使う。
const policy = () => ({
  normalizeUrl: (source: string) =>
    source.startsWith('https://') ? source : undefined,
  replaceImage: () => '[image omitted]',
  onUrlChange: vi.fn(),
  onComplexityLimit: vi.fn(),
});

describe('markdown document policy', () => {
  // 【補足】同じ定義 [shared] を画像とリンクの両方が参照している場合、画像だけ置換し、
  // リンクがまだ使う定義行は消さないこと（消すとリンクが壊れる）。
  it('keeps a shared link definition after replacing its image reference', () => {
    const input = [
      '![image][shared] and [link][shared]',
      '',
      '[shared]: https://example.com/resource',
    ].join('\n');

    expect(sanitizeMarkdownDocument(input, policy())).toBe(
      [
        '[image omitted] and [link][shared]',
        '',
        '[shared]: https://example.com/resource',
      ].join('\n'),
    );
  });

  // 【補足】`> ` を 6000 段ネストした引用は再帰処理でスタックを使い果たし得るため、
  // パース前に固定文言へ置き換え、onComplexityLimit が 1 回だけ呼ばれることを確認する。
  it('fails closed before deeply nested markdown can exhaust the stack', () => {
    const activePolicy = policy();
    const result = sanitizeMarkdownDocument(
      `${'> '.repeat(6_000)}[link](https://example.com)`,
      activePolicy,
    );

    expect(result).toBe('[markdown omitted: complexity limit exceeded]');
    expect(activePolicy.onComplexityLimit).toHaveBeenCalledOnce();
  });

  // 【補足】強調記号 `*` の大量出現や、極端に深い行頭インデントはパーサーの計算量を
  // 膨らませる（強調の対応付けは組み合わせ爆発しやすい）。これも事前に打ち切ること。
  it('fails closed before emphasis or indentation can amplify parse cost', () => {
    for (const input of [
      `${'a*'.repeat(10_000)}]`,
      `${' '.repeat(1_025)}- nested\n]`,
    ]) {
      const activePolicy = policy();

      expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(
        '[markdown omitted: complexity limit exceeded]',
      );
      expect(activePolicy.onComplexityLimit).toHaveBeenCalledOnce();
    }
  });

  // 【補足】parser/scanner divergence = 自前の軽量スキャナー（事前の上限判定）と本物のパーサー
  // （remark）でコードブロックの範囲の解釈がずれるケース。スキャナーが「コードブロック内なので数えない」
  // と誤判定すると、上限判定をすり抜けて重いパースが走ってしまうため、ずれ得る入力でも安全側に倒す。
  it.each([
    ['pseudo fence', ['```a`', `${'a*'.repeat(3_000)}]`, '```'].join('\n')],
    ['strikethrough delimiters', `${'a~'.repeat(3_000)}]`],
    ['math delimiters', `${'a$'.repeat(3_000)}]`],
    [
      'comment-wrapped fence',
      ['<!--', '```', '-->', `${'a*'.repeat(3_000)}]`].join('\n'),
    ],
  ])('fails closed for parser/scanner divergence: %s', (_name, input) => {
    const activePolicy = policy();

    expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(
      '[markdown omitted: complexity limit exceeded]',
    );
    expect(activePolicy.onComplexityLimit).toHaveBeenCalledOnce();
  });

  // 【補足】上と同種の divergence を、より大きな入力で検証し、2 秒以内に打ち切られること
  // （処理時間が爆発しないこと）も確かめる。HTML コメント、コードスパン、CR 改行、HTML ブロック、
  // 引用内の HTML ブロックなど、フェンス（```）の開始/終了の解釈がずれやすいパターンを網羅している。
  it.each([
    ['abrupt-closing comment', `<!-->\n${'a*'.repeat(20_000)}]`],
    ['comment marker in code span', `\`<!--\`\n${'a*'.repeat(20_000)}]`],
    ['carriage-return fence model', `~~~\r~~~\r${'a*'.repeat(20_000)}]`],
    [
      'fence marker in an HTML block',
      `<div>\n\`\`\`\n\n${'a*'.repeat(20_000)}]`,
    ],
    [
      'fence marker in a blockquoted HTML block',
      `> <div>\n> \`\`\`\n>\n> ${'a*'.repeat(20_000)}]`,
    ],
    [
      'deeper fence marker in a blockquoted HTML block',
      `> <div>\n> > \`\`\`\n> > ${'a*'.repeat(2_100)}]`,
    ],
    [
      'fence marker before leaving a blockquoted HTML block',
      `> <div>\n> \`\`\`\n${'a*'.repeat(2_100)}]`,
    ],
    [
      'fence marker after an unterminated HTML block tag',
      `<div\n\`\`\`\n\n${'a*'.repeat(20_000)}]`,
    ],
  ])('rejects parser/scanner divergence promptly: %s', (_name, input) => {
    const activePolicy = policy();
    const startedAt = performance.now();

    expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(
      '[markdown omitted: complexity limit exceeded]',
    );
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(activePolicy.onComplexityLimit).toHaveBeenCalledOnce();
  });

  // 【補足】逆に、ネストしていない `[...]` が大量にあるだけのログ出力は複雑ではないので
  // 打ち切ってはいけない（誤検知で普通の内容が消えるのを防ぐ回帰テスト）。
  it('keeps flat bracketed logs above the old raw-marker limit', () => {
    const input = Array.from(
      { length: 342 },
      (_, index) =>
        `[2026-01-01 12:00:${String(index % 60).padStart(2, '0')}] [INFO] [worker-${index}] ok`,
    ).join('\n');
    const activePolicy = policy();

    expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(input);
    expect(activePolicy.onComplexityLimit).not.toHaveBeenCalled();
  });

  // 【補足】コードブロック内の `> ```` は引用でもフェンス終了でもない。中身の `a*` も
  // コード扱いなので強調として数えず、入力はそのまま残ること。
  it('keeps blockquote-like content inside an unquoted fence', () => {
    const activePolicy = policy();
    const input = ['```text', '> ```', 'a*'.repeat(3_000), '```'].join('\n');

    expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(input);
    expect(activePolicy.onComplexityLimit).not.toHaveBeenCalled();
  });

  // 【補足】引用（`> `）の中で始まったコードブロックは、引用が終わった時点で終わる
  // （CommonMark の仕様）。よって 2 行目はコード外となり、`a*` の大量出現として打ち切られる。
  it('ends a fenced block when its blockquote container ends', () => {
    const activePolicy = policy();
    const input = ['> ```text', `${'a*'.repeat(3_000)}]`].join('\n');

    expect(sanitizeMarkdownDocument(input, activePolicy)).toBe(
      '[markdown omitted: complexity limit exceeded]',
    );
    expect(activePolicy.onComplexityLimit).toHaveBeenCalledOnce();
  });

  // 【補足】transformRichMarkdownTasks() 側でも、パースが上限超過なら固定文言に置き換え、
  // その事実をコールバックで呼び出し側に通知すること（黙って内容を失わない）。
  it('reports complexity loss from rich-task transformation', () => {
    const onComplexityLimit = vi.fn();
    const input = ['```mermaid', 'graph TD', '```', '['.repeat(513)].join('\n');

    expect(
      transformRichMarkdownTasks(input, () => true, onComplexityLimit),
    ).toBe('[markdown omitted: complexity limit exceeded]');
    expect(onComplexityLimit).toHaveBeenCalledOnce();
  });

  // 【補足】URL を書き換えた結果を Markdown に書き戻すとき、`)` を含む URL も `<...>` で囲んで
  // 正しく往復（round-trip）できる形にすること。ここではポリシーがクエリ文字列を除去する。
  it('writes sanitized links and definitions with round-trip-safe destinations', () => {
    const queryStrippingPolicy = policy();
    queryStrippingPolicy.normalizeUrl = (source: string) => {
      const url = new URL(source);
      url.search = '';
      return url.toString();
    };

    expect(
      sanitizeMarkdownDocument(
        '[docs](<https://example.com/report)v2?q=1>)',
        queryStrippingPolicy,
      ),
    ).toBe('[docs](<https://example.com/report)v2>)');
    expect(
      sanitizeMarkdownDocument(
        ['[docs][ref]', '', '[ref]: <https://example.com/report)v2?q=1>'].join(
          '\n',
        ),
        queryStrippingPolicy,
      ),
    ).toBe(
      ['[docs][ref]', '', '[ref]: <https://example.com/report)v2>'].join('\n'),
    );
  });

  // 【補足】`~~~` フェンスでは言語名（info string）にバッククォートを含めても合法。
  // keepTask が false を返したとき、そうしたブロックも text に降格され、リッチ描画対象から外れること。
  it('demotes legal tilde fences with backticks in the info string', () => {
    const input = ['~~~`javascript', 'alert(1)', '~~~'].join('\n');
    const transformed = transformRichMarkdownTasks(input, () => false);

    expect(transformed).toContain('~~~text');
    expect(countRichMarkdownTasks(transformed)).toBe(0);
  });
});
