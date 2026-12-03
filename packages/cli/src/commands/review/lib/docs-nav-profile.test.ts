/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: lib/docs-nav-profile.ts の 2 つの関数を検証する。
// - isStaticDocsNavDiff(): 差分が「docs/**/_meta.ts（Nextra のナビゲーション定義）の表示名・表示/非表示だけを
//   変える小さな変更」かを判定する。true なら fetch-pr.ts が軽量な `docs-nav` レビュープロファイルを付ける。
// - automaticReviewRequested(): 環境変数 QWEN_REVIEW_AUTOMATIC が運用者によって "true" に設定されているかを判定する。
// 誤って true を返すとコード変更が軽量レビューで済まされるため、テストの大半は「false（通常の
// フルレビュー）に倒すべき入力」を列挙している。
import { createTwoFilesPatch } from 'diff';
import { describe, expect, it, vi } from 'vitest';
import { PROJECT_ENV_HARDCODED_EXCLUSIONS } from '../../../config/shared-env-keys.js';
import { parseDiff } from './diff-plan.js';
import {
  automaticReviewRequested,
  isStaticDocsNavDiff,
} from './docs-nav-profile.js';

// 【補足】テスト用の _meta.ts の変更前（BASE）と変更後（HEAD）。examples を非表示（display: 'hidden'）から
// 通常の表示名 'Examples' に変える、許可されるべき典型的な変更。
const PATH = 'docs/developers/_meta.ts';
const BASE = `export default {
  architecture: 'Architecture',
  examples: {
    display: 'hidden',
  },
};
`;
const HEAD = `export default {
  architecture: 'Architecture',
  examples: 'Examples',
};
`;

// 【補足】diff パッケージの createTwoFilesPatch で unified diff を作り、git diff 形式のヘッダー
// （`diff --git` と `index` 行）を前に付けて parseDiff() が読める形にする。
function diff(base = BASE, head = HEAD, path = PATH): string {
  const patch = createTwoFilesPatch(`a/${path}`, `b/${path}`, base, head);
  return `diff --git a/${path} b/${path}\nindex aaaaaaa..bbbbbbb 100644\n${patch.slice(patch.indexOf('---'))}`;
}

// 【補足】判定のヘルパー。第 2 引数は base/head 側のファイル内容を返す読み取り関数（本番では git show で取得する）。
function classify(base = BASE, head = HEAD, patch = diff(base, head)): boolean {
  return isStaticDocsNavDiff(patch, (side) => (side === 'base' ? base : head));
}

describe('static documentation navigation profile', () => {
  it('accepts a literal visibility change in either direction', () => {
    expect(classify()).toBe(true);
    expect(classify(HEAD, BASE)).toBe(true);
  });

  // 【補足】#11426 は実際の PR 番号。引用符付きキーや separator を含む実物に近い _meta.ts で true になること、
  // および separator の type 変更や '__proto__' キーへの置き換えでは false になることを確認する。
  it('accepts the quoted keys and separators from #11426', () => {
    const base = `export default {
  'Contribute to Qwen Code': {
    title: 'Contribute to Qwen Code',
    type: 'separator',
  },
  architecture: 'Architecture',
  roadmap: 'Roadmap',
  contributing: 'Contributing Guide',
  'Qwen Code SDK': {
    title: 'Agent SDK',
    type: 'separator',
  },
  'sdk-typescript': 'TypeScript SDK',
  'sdk-python': 'Python SDK (alpha)',
  'sdk-java': 'Java SDK (alpha)',
  'Dive Into Qwen Code': {
    title: 'Dive Into Qwen Code',
    type: 'separator',
  },

  'channel-plugins': 'Channel Plugin Guide',
  tools: 'Tools',
  'qwen-serve-protocol': 'qwen serve HTTP protocol',
  daemon: 'Daemon Mode (Developer Deep Dive)',

  examples: {
    display: 'hidden',
  },
};
`;
    const head = base.replace(
      "examples: {\n    display: 'hidden',\n  }",
      "examples: 'Examples'",
    );
    expect(classify(base, head)).toBe(true);
    expect(classify(head, base)).toBe(true);
    expect(
      classify(base, head.replace("type: 'separator'", "type: 'page'")),
    ).toBe(false);
    expect(
      classify(base, head.replace("'sdk-typescript':", "'__proto__':")),
    ).toBe(false);
  });

  it('accepts comments, quoted slugs and Unicode labels', () => {
    const base = `/* navigation */ export default {
  // Released versions
  '01-intro': 'Intro · 简介',
  "2026-roadmap": 'Roadmap — 2026',
}; // end
`;
    expect(
      classify(base, base.replace('Intro · 简介', 'Introduction · 简介')),
    ).toBe(true);
  });

  it('accepts literal labels and titles with unchanged other metadata', () => {
    const base = `export default { examples: { title: 'Old', type: 'page' } };`;
    expect(classify(base, base.replace('Old', 'New'))).toBe(true);
    expect(classify(HEAD, HEAD.replace('Examples', '示例'))).toBe(true);
  });

  // 【補足】U+2028/U+2029 は JavaScript では改行として扱われる。行コメントがそこで終わり、後ろのコードが
  // 実行されうるため、コメント内に隠したコードを見逃さず拒否することを確認する。
  it.each(['\u2028', '\u2029'])(
    'rejects code after a Unicode line-comment terminator on either side',
    (separator) => {
      const source = HEAD + '// comment' + separator + 'dangerousCall();\n';
      expect(classify(BASE, source)).toBe(false);
      expect(classify(source, HEAD)).toBe(false);
    },
  );

  // 【補足】プロトタイプ汚染（prototype pollution）につながる名前のキーは、引用の有無や入れ子の位置にかかわらず拒否する。
  it.each(['__proto__', 'constructor', 'prototype'])(
    'refuses a prototype-named entry on both sides: %s',
    (key) => {
      for (const property of [key, JSON.stringify(key)]) {
        const nav = (label: string) =>
          `export default { ${property}: '${label}' };\n`;
        expect(classify(nav('Old'), nav('New'))).toBe(false);
        expect(classify(nav('New'), nav('Old'))).toBe(false);
      }
      const base = `export default { examples: { title: 'Old', items: { '${key}': 'Unchanged' } } };\n`;
      expect(classify(base, base.replace("title: 'Old'", "title: 'New'"))).toBe(
        false,
      );
    },
  );

  // 【補足】関数呼び出し、変数参照、テンプレートリテラル、スプレッド構文、計算されたキー、getter、import、
  // 余分な文、エスケープを含む文字列など、静的なリテラルとして読めない JavaScript はすべて false
  // （フルレビューの経路）にする。
  it.each([
    "export default { architecture: 'Architecture', examples: getTitle() };",
    "export default { architecture: 'Architecture', examples: title };",
    "export default { architecture: 'Architecture', examples: `Examples` };",
    "export default { ...defaults, examples: 'Examples' };",
    "export default { ['examples']: 'Examples' };",
    "export default { get examples() { return 'Examples'; } };",
    "import x from './x'; export default { examples: 'Examples' };",
    "export default { examples: 'Examples' }; launch();",
    "export default { examples: 'Example\\s' };",
    "export default { __proto__: { examples: 'Examples' } };",
  ])('keeps unsupported JavaScript on the full path: %s', (source) => {
    expect(classify(BASE, source)).toBe(false);
    expect(classify(source, HEAD)).toBe(false);
  });

  // 【補足】表示名・表示状態以外の変更（リンク先 href、display の別値、type、キー名の変更、並べ替え）は
  // 構造の変更とみなし false にする。
  it.each([
    HEAD.replace(
      "examples: 'Examples'",
      "examples: { href: 'https://elsewhere.test' }",
    ),
    HEAD.replace("examples: 'Examples'", "examples: { display: 'children' }"),
    HEAD.replace("examples: 'Examples'", "examples: { type: 'menu' }"),
    HEAD.replace('examples:', 'newExamples:'),
    // A pure top-level reorder: key order is the sidebar order, and a
    // `type: 'separator'` groups the entries AFTER it, so order is
    // structure, not presentation.
    // 最上位の項目の並べ替えだけを行ったケース。
    // キーの順序はサイドバーの順序で、`type: 'separator'` は後ろに続く項目を一つのグループにするため、並び順は構造そのもの。
    `export default {
  examples: {
    display: 'hidden',
  },
  architecture: 'Architecture',
};
`,
  ])('retains full review for changes beyond labels/visibility', (source) => {
    expect(classify(BASE, source)).toBe(false);
  });

  it('retains full review for a reorder of a digit-shaped key', () => {
    // V8 hoists integer-index-shaped keys ahead of every string key in
    // ascending order, so Object.keys() reads ['2026', 'architecture'] on
    // BOTH sides of this pure reorder and the join compares equal — the
    // classifier must refuse the key shape, not compare the reorder away.
    // V8 は整数の添字に見えるキーを昇順で他の文字列キーの前に置く。
    // 並べ替えの前後で Object.keys() がどちらも ['2026', 'architecture'] となり、連結して比較しても同じになる。
    // この形式のキーは拒否し、並べ替えを見過ごさない。
    const base = `export default {
  '2026': { title: '2026' },
  architecture: 'Architecture',
};
`;
    const head = `export default {
  architecture: 'Architecture',
  '2026': { title: '2026' },
};
`;
    expect(classify(base, head)).toBe(false);
    expect(classify(head, base)).toBe(false);
  });

  it('retains full review for a reorder of a nested digit-shaped key', () => {
    // The refusal lives in the flat token loop, so it fires at every depth —
    // pin that: Object.keys hoists '2026' ahead of 'notes' inside `release`
    // on BOTH sides, and the order-sensitive JSON.stringify(rest) comparison
    // hoists it too, so narrowing the refusal to top-level keys would admit
    // this nested sidebar reorder as presentation-only.
    // 検査は全トークンを走査するループにあり、すべての深さで働く必要がある。
    // `release` 内でも Object.keys は '2026' を 'notes' の前に移動させ、順序を比較する JSON.stringify(rest) も同じ結果になる。
    // 最上位だけを拒否すると、入れ子のサイドバーの並べ替えを見た目だけの変更と誤判定してしまう。
    const base = `export default {
  release: {
    '2026': { title: '2026' },
    notes: 'Notes',
  },
};
`;
    const head = `export default {
  release: {
    notes: 'Notes',
    '2026': { title: '2026' },
  },
};
`;
    expect(classify(base, head)).toBe(false);
    expect(classify(head, base)).toBe(false);
  });

  // 【補足】変更行以外も含めてファイル全体を検査すること（変更されていない行に関数呼び出しがあれば false）を確認する。
  it('checks the entire files, including unchanged executable content', () => {
    expect(
      classify(
        BASE.replace("'Architecture'", 'getTitle()'),
        HEAD.replace("'Architecture'", 'getTitle()'),
      ),
    ).toBe(false);
  });

  // 【補足】_meta.ts 以外のファイル（ここでは認可コード）を含む差分は、ファイル内容を読み込む前に拒否されることを
  // vi.fn() のモックで確認する（read が一度も呼ばれない）。
  it('rejects a permission change and a mixed PR before reading contents', () => {
    const read = vi.fn(() => HEAD);
    const code = diff(
      'allow = false;\n',
      'allow = true;\n',
      'packages/core/src/auth.ts',
    );
    expect(isStaticDocsNavDiff(code, read)).toBe(false);
    expect(isStaticDocsNavDiff(diff() + code, read)).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  // 【補足】シンボリックリンク化（120000）、実行権限の付与、リネーム、新規作成、コピーといった
  // ファイルの同一性やモードの変更は、内容が同じでも拒否する。
  it.each([
    (patch: string) => patch.replace('100644', '120000'),
    (patch: string) =>
      patch.replace('index ', 'old mode 100644\nnew mode 100755\nindex '),
    (patch: string) =>
      patch.replace(
        'index ',
        'rename from docs/old.ts\nrename to docs/developers/_meta.ts\nindex ',
      ),
    (patch: string) => patch.replace('index ', 'new file mode 100644\nindex '),
    (patch: string) =>
      patch.replace(
        'index ',
        'copy from docs/old.ts\ncopy to docs/developers/_meta.ts\nindex ',
      ),
  ])('rejects file identity and mode changes', (change) => {
    expect(classify(BASE, HEAD, change(diff()))).toBe(false);
  });

  // 【補足】変更行数（追加 + 削除）の上限の境界テスト。13 行の書き換え（26 行）は false、
  // 12 行（24 行）は true、ちょうど 25 行でも false（「25 未満」が条件）であることを確認する。
  it('requires fewer than 25 changed lines', () => {
    const base = `export default {\n${Array.from({ length: 13 }, (_, i) => `  p${i}: 'old',`).join('\n')}\n};\n`;
    const head = base.replaceAll("'old'", "'new'");
    expect(classify(base, head)).toBe(false);
    const smaller = head.replace("p12: 'new'", "p12: 'old'");
    expect(classify(base, smaller)).toBe(true);
    const at25Base = base.replace('};', '  extra: {\n  },\n};');
    const at25Head = smaller.replace(
      '};',
      "  extra: {\n    title: 'Extra',\n  },\n};",
    );
    const [file] = parseDiff(diff(at25Base, at25Head)).files;
    expect(file.addedLines + file.removedLines).toBe(25);
    expect(classify(at25Base, at25Head)).toBe(false);
  });

  // 【補足】空の差分、内容の取得失敗（例外）、構文の壊れたファイル、大きすぎる入力（32 KiB 超のコメント）は
  // いずれも安全側（false）に倒す。
  it('keeps unknown, malformed and oversized inputs on the full path', () => {
    expect(isStaticDocsNavDiff('', () => HEAD)).toBe(false);
    expect(
      isStaticDocsNavDiff(diff(), () => {
        throw new Error('missing blob');
      }),
    ).toBe(false);
    expect(classify(BASE, HEAD.replace('};', '} broken'))).toBe(false);
    expect(classify(BASE, `/*${'x'.repeat(32_768)}*/${HEAD}`)).toBe(false);
  });
});

describe('automaticReviewRequested', () => {
  // 【補足】automaticReviewRequested の第 2 引数（ファイル由来かの判定関数）を常に false にするスタブ。
  const never = () => false;

  // 【補足】ワークフローが設定する "true" という文字列（前後の空白は許容）のときだけ true になる。
  it('is on for true alone — the literal the workflow welds', () => {
    expect(
      automaticReviewRequested({ QWEN_REVIEW_AUTOMATIC: 'true' }, never),
    ).toBe(true);
    expect(
      automaticReviewRequested({ QWEN_REVIEW_AUTOMATIC: ' true ' }, never),
    ).toBe(true);
  });

  // 【補足】'1' や 'TRUE' など "true" 以外の値は、すべて false として扱う（大文字小文字も区別する）。
  it('is off when unset and for every other value', () => {
    expect(automaticReviewRequested({}, never)).toBe(false);
    for (const value of ['', '0', '1', 'false', 'TRUE', 'True', 'yes']) {
      expect(
        automaticReviewRequested({ QWEN_REVIEW_AUTOMATIC: value }, never),
      ).toBe(false);
    }
  });

  it('is excluded from project .env files at load time', () => {
    // The load-time tier (config/environment.ts canApplyParsedEnvKey): the
    // key must not reach process.env from repository content at all,
    // because a child inherits it with an empty provenance registry.
    // environment.test.ts exercises the loader behavior; this pins the
    // membership with both real symbols, mirroring prebuild.test.ts.
    // 読み込み時の検査（config/environment.ts の canApplyParsedEnvKey）。
    // 子プロセスは値を取得元の記録なしに引き継ぐので、このキーをリポジトリの内容から process.env に入れないようにする。
    // ローダーの挙動は environment.test.ts が確かめ、ここでは prebuild.test.ts と同じ方法で二つの実物のシンボルを使い、除外対象に入っていることを検証する。
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain('QWEN_REVIEW_AUTOMATIC');
  });

  it('accepts a process-sourced value under the production default binding', () => {
    // No injected predicate: the default isFileSourcedEnvKey binding runs,
    // and in this test process nothing file-sourced the key.
    // 判定関数を差し替えず既定の isFileSourcedEnvKey を使う。
    // このテストプロセスでは、どのファイルからもこのキーを読み込んでいない。
    expect(automaticReviewRequested({ QWEN_REVIEW_AUTOMATIC: 'true' })).toBe(
      true,
    );
  });

  // 【補足】値が .env ファイルから読み込まれたもの（判定関数が true を返す）なら、"true" でも無視する。
  // リポジトリ側が自分のレビューの深さを選べないようにするための防御。
  it('ignores a value sourced from a .env file', () => {
    expect(
      automaticReviewRequested(
        { QWEN_REVIEW_AUTOMATIC: 'true' },
        (key) => key === 'QWEN_REVIEW_AUTOMATIC',
      ),
    ).toBe(false);
  });
});
