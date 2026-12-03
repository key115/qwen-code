/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-search.ts（ツール検索インデックス）の単体テスト。
// ToolSearchIndex は Okapi BM25 でツール名・説明・入力スキーマ・MCP サーバー情報を検索する。
// CodeMode の searchTools（host.ts）や mcp_list ツールがこの検索結果をモデルに返すため、
// 「意図したツールが上位に来るか」「サーバー名（namespace）指定の解釈が正しいか」がここで固定される。
// 外部依存がない純粋関数・クラスなので、モックは使わず実データで直接検証している。
import { describe, expect, it } from 'vitest';
import {
  ToolSearchIndex,
  schemaSearchText,
  tokenize,
} from './tool-search.js';

// 【補足】検索結果（ツールオブジェクトの配列）を名前の配列に変換するヘルパー。順序の比較を読みやすくする。
const names = (tools: ReadonlyArray<{ name: string }>) =>
  tools.map((tool) => tool.name);

describe('tool search', () => {
  // 【補足】tokenize() の分割規則を検証する。
  // 1. camelCase（searchIssues → search / issues）を単語境界として分割する
  // 2. 複数形を語幹化する（Issues → issue、Requests → request）
  // 3. ストップワード（for, the）を捨てる
  // 4. 空白で区切られない CJK（中国語・日本語など）は 2 文字ずつのバイグラムにする
  // これが崩れると、例えば「issue」で検索しても「searchIssues」がヒットしなくなる。
  it('tokenizes camelCase, stems plurals, drops stop words and splits CJK into bigrams', () => {
    expect(tokenize('searchIssues for the Pull Requests')).toEqual([
      'search',
      'issue',
      'pull',
      'request',
    ]);
    expect(tokenize('搜索问题')).toEqual(['搜索', '索问', '问题']);
  });

  // 【補足】schemaSearchText() が入力スキーマ（JSON Schema）からプロパティ名と description を
  // 再帰的に集めることを検証する。ネストした object の properties や、配列の items の中も対象。
  // 期待値の二重スペース（'filter  label'）は、description が無いプロパティでは
  // `${key} ${''}` となり末尾に空白が残るため。
  it('indexes nested input property names and descriptions', () => {
    expect(
      schemaSearchText({
        type: 'object',
        properties: {
          repo: { type: 'string', description: 'owner/name' },
          filter: {
            type: 'object',
            properties: { label: { description: 'issue label' } },
          },
          tags: { type: 'array', items: { properties: { color: {} } } },
        },
      }),
    ).toBe('repo owner/name filter  label issue label tags  color ');
  });

  // 【補足】単純な部分文字列フィルタでは拾えない複数語クエリを BM25 で順位付けできることを検証する。
  // 'github issue' は create_issue のツール名（issue）とサーバー説明（GitHub issues ...）に分散して
  // 含まれるが、単語単位のスコア合計で正しく 1 位になる。あわせて
  // - namespace 指定（'mcp__docs' のように接頭辞付きでも可）による絞り込み
  // - 空クエリはカタログ順の一覧（browse）を limit 件返す
  // - どこにも無い語（'zzz'）は空配列
  // を確認している。
  it('ranks multi-word queries that a substring filter would miss', () => {
    const index = new ToolSearchIndex(
      [
        { name: 'mcp__github__create_issue', description: 'Open a new ticket', namespace: 'github' },
        { name: 'mcp__github__get_file', description: 'Read repository contents', namespace: 'github' },
        { name: 'mcp__docs__search', description: 'Search pages', namespace: 'docs' },
      ],
      [{ name: 'github', description: 'GitHub issues and pull requests' }],
    );
    expect(names(index.search('github issue', { limit: 1 }))).toEqual([
      'mcp__github__create_issue',
    ]);
    expect(names(index.search('search', { namespace: 'mcp__docs' }))).toEqual([
      'mcp__docs__search',
    ]);
    expect(names(index.search('', { limit: 2 }))).toHaveLength(2);
    expect(index.search('zzz')).toEqual([]);
  });

  // 【補足】クエリがツールの呼び出し名と完全一致する場合は、スコアに関係なく最優先（score=Infinity）
  // になることを検証する。notes_search は同じ単語を持ち、説明にも target 文字列を含むため BM25 だけでは
  // 競合し得るが、完全一致の search_notes が先に来る必要がある。
  // また namespace='work' のときは、docs 側の完全一致ツールが結果に混ざらないこと（絞り込みが先に効く）も確認。
  it('puts an exact name first within the namespace even for identical tokens', () => {
    const target = 'mcp__docs__search_notes';
    const index = new ToolSearchIndex([
      { name: 'mcp__docs__notes_search', namespace: 'docs', description: target },
      { name: target, namespace: 'docs', description: 'Find a note. '.repeat(100) },
      { name: 'mcp__work__search_notes', namespace: 'work' },
    ]);
    expect(index.search(target, { namespace: 'docs', limit: 1 })[0].name).toBe(target);
    expect(names(index.search(target, { namespace: 'work' }))).toEqual(['mcp__work__search_notes']);
  });

  // 【補足】フィールドごとの重み付け（ツール名 5 > 説明 2 > スキーマ 1）と、サーバー共有テキストの
  // 低い加点（idf の 0.15 倍）が意図どおりに効くことを検証する。
  // 'search' の出現場所: search_documents=名前、find_documents=説明、filter_documents=パラメータ名、
  // list_documents=どこにも無い（サーバーの instructions にだけある）。この順で並ぶべき。
  // サーバー instructions を 80 回繰り返しているのは、共有テキストが大量でも順位を乱さないことを示すため。
  it('ranks tool names and purpose above parameter and shared service text', () => {
    const namespace = 'docs';
    const index = new ToolSearchIndex(
      [
        { name: 'mcp__docs__list_documents', namespace },
        { name: 'mcp__docs__filter_documents', namespace, definition: {
          description: 'Filter documents.', inputSchema: { properties: { search: {} } },
        } },
        { name: 'mcp__docs__find_documents', namespace, description: 'Search documents.' },
        { name: 'mcp__docs__search_documents', namespace },
      ],
      [{ name: namespace, instructions: 'Search documents. '.repeat(80) }],
    );
    expect(names(index.search('search', { namespace }))).toEqual([
      'mcp__docs__search_documents', 'mcp__docs__find_documents',
      'mcp__docs__filter_documents', 'mcp__docs__list_documents',
    ]);
  });

  // 【補足】ツール名もサーバー名もストップワード（'the' / 'and'）で検索語が 1 つも作れない場合でも、
  // namespace の解決はインデックスに登録されたツール側の情報から行われることを検証する。
  // 'mcp__AND' は接頭辞除去＋小文字化の正規化キーで 'and' に一致する。存在しないサーバー名は空配列。
  it('resolves namespaces from indexed tools even when they have no searchable terms', () => {
    const tool = { name: 'the', namespace: 'and' };
    const index = new ToolSearchIndex([tool]);
    expect(index.search('', { namespace: 'mcp__AND' })).toEqual([tool]);
    expect(index.search('', { namespace: 'missing' })).toEqual([]);
  });

  // 【補足】namespace の解決規則を検証する（tool-search.ts の resolveNamespaceName()）。
  // - 'my-docs' のように設定どおりの表記があれば、それを優先する
  // - 'mcp__my_docs' は接頭辞を外すと 'my_docs' に完全一致する
  // - 'MY_DOCS' は正規化すると my-docs / my_docs の両方に一致して曖昧なので、どちらも選ばず空配列
  // 曖昧な省略形で別サーバーのツールを誤って返さないための安全策。
  it('prefers exact namespaces and rejects ambiguous aliases', () => {
    const hyphen = { name: 'first', namespace: 'my-docs' };
    const underscore = { name: 'second', namespace: 'my_docs' };
    const index = new ToolSearchIndex([hyphen, underscore]);
    expect(index.search('', { namespace: 'my-docs' })).toEqual([hyphen]);
    expect(index.search('', { namespace: 'mcp__my_docs' })).toEqual([underscore]);
    expect(index.search('', { namespace: 'MY_DOCS' })).toEqual([]);
  });

  // 【補足】browseOnEmptyTerms オプションを検証する。検索語が作れないクエリ（空文字・ストップワードのみ・
  // 記号のみ）に対して、既定（true 相当）では一覧を返し、false では空配列を返す。
  // ただし false でも、呼び出し名の完全一致（'a' はストップワードだが名前が一致）は返す。
  // limit: 0 なら完全一致でも 0 件になる。
  // 【推測】false は「何か具体的に探している」呼び出し元（例: mcp_list の検索）で、無関係な一覧を
  // 返さないために使う。
  it('can disable browsing for tokenless queries while preserving exact matches', () => {
    const tools = [{ name: 'Read' }, { name: 'a' }];
    const index = new ToolSearchIndex(tools);
    for (const query of ['', 'the', '!!!']) {
      expect(index.search(query)).toEqual(tools);
      expect(index.search(query, { browseOnEmptyTerms: true })).toEqual(tools);
      expect(index.search(query, { browseOnEmptyTerms: false })).toEqual([]);
    }
    expect(index.search('a', { browseOnEmptyTerms: false })).toEqual([tools[1]]);
    expect(index.search('a', { browseOnEmptyTerms: false, limit: 0 })).toEqual([]);
  });

  // 【補足】説明文に現れない語でも、入力スキーマのパラメータ名（url）で検索できることを検証する。
  it('matches tools by their input parameters', () => {
    const index = new ToolSearchIndex([
      {
        name: 'Fetch',
        definition: {
          description: 'Fetch a page',
          inputSchema: { properties: { url: {} } },
        },
      },
      {
        name: 'Read',
        definition: {
          description: 'Read a file',
          inputSchema: { properties: { file_path: {} } },
        },
      },
    ]);
    expect(names(index.search('url'))).toEqual(['Fetch']);
  });
});
