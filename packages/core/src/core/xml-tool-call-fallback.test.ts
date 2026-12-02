/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { Lexer } from 'marked';

// 【補足】このファイルの役割: モデルが構造化された tool_calls ではなく本文テキストに XML 風のツール呼び出しを
// 書いてしまった場合にそれを復元するフォールバック処理
// packages/core/src/core/xml-tool-call-fallback.ts（#8003, #10692, #13492）の単体テスト。
// 本番では packages/core/src/core/llm-chat.ts がストリーム終了時に containsXmlToolCalls() →
// tryRecoverXmlToolCalls() の順で呼び、復元できた呼び出しを functionCall パートとして実行する。
// 対象の 2 つの方言:
//   <invoke name="tool"><parameter name="p">値</parameter></invoke>
//   <function=tool><parameter=p>値</parameter></function>（<tool_call> で包まれることもある）
// 最重要の観点は「説明・例として書かれた呼び出しを誤って実行しない」こと（rm -rf のような危険なコマンドを
// 含む例が多いのはそのため）。コードフェンス、<example>、HTML コメント、インデントされたコードブロック、
// 他のパラメーター値の中に引用された呼び出しは実行してはならず、一方で本物の呼び出しは取りこぼさない。
// 後半の 'R2-5' などの ID はコードレビューで指摘された事例の番号【推測】。

// 【補足】タグ文字列を '<' + 'invoke' のように分割して組み立てている。【推測】このテストファイル自体が
// ツール呼び出しとして誤認されない（このファイルを読んだモデルやツールが反応しない）ようにするため。
// invoke() / param() は invoke 方言の呼び出し・パラメーター要素を作るヘルパー。
const OPEN = '<' + 'invoke';
const CLOSE = '</' + 'invoke>';
const PARAM_OPEN = '<' + 'parameter';
const PARAM_CLOSE = '</' + 'parameter>';

function invoke(name: string, params: string): string {
  return `${OPEN} name="${name}">${params}${CLOSE}`;
}

function param(name: string, value: string): string {
  return `${PARAM_OPEN} name="${name}">${value}${PARAM_CLOSE}`;
}

import {
  containsXmlToolCalls,
  extractXmlToolCalls,
  tryRecoverXmlToolCalls,
} from './xml-tool-call-fallback.js';

// 【補足】containsXmlToolCalls: XML 風の呼び出しが含まれるかの安価な事前判定のテスト。
describe('containsXmlToolCalls', () => {
  it('detects an invoke block', () => {
    expect(containsXmlToolCalls(invoke('read_file', param('p', 'v')))).toBe(
      true,
    );
  });

  it('returns false for plain text', () => {
    expect(containsXmlToolCalls('just some text')).toBe(false);
  });

  // 【補足】g フラグ付きの正規表現は lastIndex（次回の検索開始位置）を内部に持つため、使い回すと
  // 2 回目以降の test() が途中から検索して false になることがある。毎回リセットしていることの回帰テスト。
  it('is stable across repeated calls (no lastIndex leak)', () => {
    const text = invoke('read_file', param('p', 'v'));
    expect(containsXmlToolCalls(text)).toBe(true);
    expect(containsXmlToolCalls(text)).toBe(true);
    expect(containsXmlToolCalls(text)).toBe(true);
  });
});

// 【補足】extractXmlToolCalls: テキストから復元可能な呼び出しを { name, args } の配列で取り出す処理のテスト。
// 基本的な抽出、値の解釈（JSON・XML 実体参照・空白）、コードフェンス内の除外などを検証する。
describe('extractXmlToolCalls', () => {
  it('extracts a single tool call', () => {
    const text = invoke('read_file', param('file_path', 'a.ts'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'a.ts' } },
    ]);
  });

  it('extracts multiple tool calls', () => {
    const text =
      invoke('read_file', param('file_path', 'a.ts')) +
      '\n' +
      invoke('run_shell_command', param('command', 'ls'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'a.ts' } },
      { name: 'run_shell_command', args: { command: 'ls' } },
    ]);
  });

  it('extracts multiple parameters for one call', () => {
    const text = invoke(
      'edit',
      param('file_path', 'a.ts') + param('old_string', 'x'),
    );
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'edit', args: { file_path: 'a.ts', old_string: 'x' } },
    ]);
  });

  // 【補足】パラメーターが 1 つも無いブロックは、文章中の言及である可能性が高いので保守的に復元しない。
  it('skips invoke blocks without parameters (conservative)', () => {
    const text = invoke('no_params', 'some body but no parameters');
    expect(extractXmlToolCalls(text)).toEqual([]);
  });

  // 【補足】値がオブジェクト/配列の JSON ならパースするが、数値・真偽値・null のようなスカラーは
  // 文字列のまま残す（ツール側のスキーマが文字列を期待している場合に型が変わらないように）。
  it('parses structured JSON but preserves scalar strings', () => {
    const text = invoke(
      'tool',
      param('count', '3') +
        param('flag', 'true') +
        param('opts', '{"a": 1}') +
        param('list', '[1, 2]') +
        param('plain', 'hello world') +
        param('nil', 'null'),
    );
    expect(extractXmlToolCalls(text)).toEqual([
      {
        name: 'tool',
        args: {
          count: '3',
          flag: 'true',
          opts: { a: 1 },
          list: [1, 2],
          plain: 'hello world',
          nil: 'null',
        },
      },
    ]);
  });

  it('preserves raw string for malformed JSON values', () => {
    const text = invoke(
      'tool',
      param('data', '{not valid json') + param('ok', 'yes'),
    );
    expect(extractXmlToolCalls(text)).toEqual([
      {
        name: 'tool',
        args: { data: '{not valid json', ok: 'yes' },
      },
    ]);
  });

  it('extracts tool calls with multi-line parameter values (issue #8003 shape)', () => {
    const text = invoke(
      'edit',
      param('file_path', '/some/path/file.tsx') +
        param('old_string', 'line1,\nline2,\nline3,'),
    );
    expect(extractXmlToolCalls(text)).toEqual([
      {
        name: 'edit',
        args: {
          file_path: '/some/path/file.tsx',
          old_string: 'line1,\nline2,\nline3,',
        },
      },
    ]);
  });

  // 【補足】タグ直後・直前の区切りの改行だけを除去し、行頭のインデントなど意味のある空白は残す
  // （edit ツールの old_string は空白も一致が必要なため）。
  it('strips only delimiting newlines, preserving significant whitespace', () => {
    const text = invoke('edit', param('old_string', '\n    return null;\n'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'edit', args: { old_string: '    return null;' } },
    ]);
  });

  it('does not crash on malformed or nested XML', () => {
    expect(extractXmlToolCalls('<invoke name="x"><invoke')).toEqual([]);
    expect(extractXmlToolCalls('</invoke><invoke>')).toEqual([]);
    expect(
      extractXmlToolCalls(invoke('outer', invoke('inner', param('p', 'v')))),
    ).toBeInstanceOf(Array);
  });

  it('returns consistent results across repeated calls (no lastIndex leak)', () => {
    const text = invoke('read_file', param('p', 'v'));
    const first = extractXmlToolCalls(text);
    const second = extractXmlToolCalls(text);
    expect(second).toEqual(first);
    expect(second).toHaveLength(1);
  });

  // 【補足】プロトタイプ汚染対策: パラメーター名 '__proto__' でも args のプロトタイプを書き換えない。
  // args は Object.create(null)（プロトタイプを持たないオブジェクト）で作られている。
  it('is safe against __proto__ parameter names', () => {
    const text = invoke(
      'tool',
      param('__proto__', '{"polluted": true}') + param('safe', 'yes'),
    );
    const result = extractXmlToolCalls(text);
    expect(result).toHaveLength(1);
    const args = result[0]!.args;
    expect(args['safe']).toBe('yes');
    expect(Object.getPrototypeOf(args)).toBeNull();
    expect((args as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  // 【補足】ここからコードフェンス（```/~~~）の扱い。フェンス内は説明用の例なので実行しない。
  // CommonMark の規則（閉じフェンスは同じ記号で同じ長さ以上・info 文字列なし）に従って判定する。
  it('skips invoke blocks inside fenced code blocks', () => {
    const text =
      '```xml\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n```';
    expect(extractXmlToolCalls(text)).toEqual([]);
  });

  it('extracts non-fenced invokes while skipping fenced ones', () => {
    const realCall = invoke('read_file', param('file_path', 'a.ts'));
    const fencedExample =
      '```xml\n' +
      invoke('run_shell_command', param('command', 'echo hello')) +
      '\n```';
    const text = realCall + '\n' + fencedExample;
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'a.ts' } },
    ]);
  });

  it('skips invokes inside a ~~~ fence that contains ``` lines', () => {
    const text =
      '~~~markdown\n' +
      'Here is an example:\n' +
      '```xml\n' +
      invoke('run_shell_command', param('command', 'echo hello')) +
      '\n```\n' +
      '~~~';
    expect(extractXmlToolCalls(text)).toEqual([]);
  });

  it('treats a shorter same-delimiter fence as content, not a close (CommonMark 4.5)', () => {
    const text =
      '````markdown\n' +
      '```xml\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n```\n' +
      '````';
    expect(extractXmlToolCalls(text)).toEqual([]);
  });

  it('treats a closing fence with an info string as content, not a close (CommonMark 4.5)', () => {
    const text =
      '````markdown\n' +
      '```xml\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n```xml\n' +
      '````';
    expect(extractXmlToolCalls(text)).toEqual([]);
  });

  it('treats a closing fence with trailing text as content, not a close', () => {
    const text =
      '~~~markdown\n' +
      invoke('run_shell_command', param('command', 'echo hi')) +
      '\n~~~ end of examples\n' +
      '~~~';
    expect(extractXmlToolCalls(text)).toEqual([]);
  });

  // 【補足】パラメーター値の中の ``` はデータであり、フェンスの開始として数えない。数えてしまうと
  // 後続の本物の呼び出しがフェンス内とみなされ取りこぼす。
  it('extracts a later invoke when an earlier parameter contains an unclosed fence', () => {
    const editWithFence = invoke(
      'edit',
      param('file_path', 'docs.md') +
        param('old_string', '```ts\nconst x = 1;'),
    );
    const readCall = invoke('read_file', param('file_path', 'a.ts'));
    const text = editWithFence + '\n' + readCall;
    expect(extractXmlToolCalls(text)).toEqual([
      {
        name: 'edit',
        args: { file_path: 'docs.md', old_string: '```ts\nconst x = 1;' },
      },
      { name: 'read_file', args: { file_path: 'a.ts' } },
    ]);
  });

  it('extracts a later invoke when an earlier parameter contains a closed fence pair', () => {
    const editWithFence = invoke('edit', param('old_string', '```\ncode\n```'));
    const readCall = invoke('read_file', param('file_path', 'b.ts'));
    const text = editWithFence + '\n' + readCall;
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'edit', args: { old_string: '```\ncode\n```' } },
      { name: 'read_file', args: { file_path: 'b.ts' } },
    ]);
  });

  it('still skips invokes inside a prose fence when parameters also contain fences', () => {
    const text =
      '```markdown\n' +
      invoke('edit', param('old_string', '```\ninner\n```')) +
      '\n```\n' +
      invoke('read_file', param('file_path', 'c.ts'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'c.ts' } },
    ]);
  });

  // 【補足】値の XML 実体参照（&lt; &gt; &amp; &apos; &quot;）を復号する。&amp; を最後に復号するので、
  // '&amp;lt;' は二重に復号されず文字どおりの '&lt;' になる。
  it('decodes XML entities in parameter values', () => {
    const text = invoke(
      'edit',
      param('old_string', 'if (a &lt; b) &amp;&amp; c &gt; d') +
        param('new_string', 'x &apos;y&apos; &quot;z&quot;'),
    );
    expect(extractXmlToolCalls(text)).toEqual([
      {
        name: 'edit',
        args: {
          old_string: 'if (a < b) && c > d',
          new_string: 'x \'y\' "z"',
        },
      },
    ]);
  });

  it('decodes &amp; last so &amp;lt; becomes literal &lt;', () => {
    const text = invoke('tool', param('v', '&amp;lt;'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'tool', args: { v: '&lt;' } },
    ]);
  });

  it('leaves values without entities unchanged', () => {
    const text = invoke('tool', param('v', 'plain text'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'tool', args: { v: 'plain text' } },
    ]);
  });

  it('supports single-quoted attribute values', () => {
    const text =
      "<invoke name='read_file'><parameter name='file_path'>a.ts</parameter></invoke>";
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'a.ts' } },
    ]);
  });
});

// 【補足】tryRecoverXmlToolCalls: 本番で使われる復元処理のテスト。functionCall パート、
// 呼び出しを除いた残りテキスト（remainingText）、復元したかどうか（recovered）を返す。
// 呼び出し以外の文章がテキストの 80% を超える場合は「書式の説明」とみなして復元しない。
describe('tryRecoverXmlToolCalls', () => {
  it('reports no recovery when there are no tool calls', () => {
    const result = tryRecoverXmlToolCalls('plain text only');
    expect(result.recovered).toBe(false);
    expect(result.functionCallParts).toEqual([]);
    expect(result.remainingText).toBe('plain text only');
  });

  // 【補足】復元した呼び出しには 'xml-recovered-' で始まる ID が付く。
  it('recovers functionCall parts from XML content', () => {
    const result = tryRecoverXmlToolCalls(
      invoke('read_file', param('file_path', 'a.ts')),
    );
    expect(result.recovered).toBe(true);
    expect(result.functionCallParts).toHaveLength(1);
    const call = result.functionCallParts[0]?.functionCall;
    expect(call?.name).toBe('read_file');
    expect(call?.args).toEqual({ file_path: 'a.ts' });
    expect(call?.id).toMatch(/^xml-recovered-/);
  });

  it('preserves short surrounding text in remainingText', () => {
    const text = 'Sure.\n' + invoke('read_file', param('file_path', 'a.ts'));
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.remainingText).toBe('Sure.');
  });

  it('returns empty remainingText when the content is only XML', () => {
    const result = tryRecoverXmlToolCalls(
      invoke('read_file', param('file_path', 'a.ts')),
    );
    expect(result.recovered).toBe(true);
    expect(result.remainingText).toBe('');
  });

  // 【補足】長い説明文の後に 1 つだけ呼び出しがある場合は、文章の割合が 80% を超えるので復元しない。
  it('does not recover when substantial prose surrounds the XML', () => {
    const prose =
      'Here is how you use the tool. First you open the file, then you read it. ' +
      'The invoke block below shows the format. Remember to always check the path. ' +
      'This is a documentation example for the read_file tool call format. ' +
      'You should never execute these examples directly. They are for illustration ' +
      'purposes only. The actual tool calls are made through the structured API.';
    const text = prose + '\n' + invoke('read_file', param('file_path', 'a.ts'));
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(false);
    expect(result.functionCallParts).toEqual([]);
  });

  it('recovers when reasoning prose precedes the XML (issue #8003 shape)', () => {
    // Reconstructs the shape from #8003: ~1400 chars of model reasoning
    // prose followed by a ~600-byte edit invoke with multi-line params.
    // Prose ratio ≈ 0.70, which must pass the 0.8 guard.
    //
    // 日本語
    // #8003 の形を再現する: 約 1400 文字のモデルの推論の文章に続いて、複数行のパラメーターを持つ
    // 約 600 バイトの edit 呼び出しがある。文章の割合は約 0.70 で、0.8 のガードを通過しなければならない。
    const reasoning =
      'I need to fix the authentication token validation in the middleware. ' +
      'The current implementation does not check the expiry date, which means ' +
      'expired tokens are still accepted. This is a security vulnerability that ' +
      'could allow unauthorized access. I will update the validateToken function ' +
      'to check the exp claim and reject tokens that have expired. The fix involves ' +
      'adding a date comparison after the signature verification step. I also need ' +
      'to make sure the error message is clear about why the token was rejected. ' +
      'Let me look at the current implementation and make the necessary changes. ' +
      'The file is located in the src/middleware directory. I will use the edit tool ' +
      'to replace the old validation logic with the new one that includes expiry ' +
      'checking. This should be a straightforward change that does not affect other ' +
      'parts of the codebase. The test suite should still pass after this change. ' +
      'I have verified that no other middleware depends on the old behavior. ' +
      'The change is backward compatible because valid tokens will still be accepted.';
    const editBlock = invoke(
      'edit',
      param('file_path', '/project/src/middleware/auth.ts') +
        param(
          'old_string',
          'function validateToken(token: string): boolean {\n' +
            '  const decoded = jwt.verify(token, SECRET);\n' +
            '  return decoded !== null;\n' +
            '}',
        ) +
        param(
          'new_string',
          'function validateToken(token: string): boolean {\n' +
            '  const decoded = jwt.verify(token, SECRET);\n' +
            '  if (!decoded || !decoded.exp) return false;\n' +
            '  return Date.now() < decoded.exp * 1000;\n' +
            '}',
        ),
    );
    const text = reasoning + '\n' + editBlock;
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.functionCallParts).toHaveLength(1);
    const call = result.functionCallParts[0]?.functionCall;
    expect(call?.name).toBe('edit');
    expect(call?.args).toHaveProperty('file_path');
    expect(call?.args).toHaveProperty('old_string');
    expect(call?.args).toHaveProperty('new_string');
    expect(result.remainingText).toBe(reasoning);
  });

  // 【補足】パラメーターの無いブロックは復元せず、remainingText に文章として残す。
  it('preserves parameterless invoke blocks as plain text', () => {
    const parameterless = invoke('think', 'Let me reason about this problem');
    const parameterized = invoke('read_file', param('file_path', 'a.ts'));
    const text = parameterized + '\n' + parameterless;
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.functionCallParts).toHaveLength(1);
    expect(result.remainingText).toContain(parameterless);
  });

  // 【補足】以下、extractXmlToolCalls 側で検証したフェンスの扱いを、tryRecoverXmlToolCalls でも確認する。
  // 復元しない場合は remainingText が元のテキストのまま返ること（ユーザーに表示される）も検証している。
  it('does not recover an invoke example inside a fenced code block', () => {
    const text =
      '```xml\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n```';
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(false);
    expect(result.functionCallParts).toEqual([]);
    expect(result.remainingText).toBe(text);
  });

  it('recovers a real invoke while excluding a fenced example after it', () => {
    const realCall = invoke('read_file', param('file_path', 'a.ts'));
    const fencedExample =
      '```xml\n' +
      invoke('run_shell_command', param('command', 'echo hello')) +
      '\n```';
    const text = realCall + '\n' + fencedExample;
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.functionCallParts).toHaveLength(1);
    const call = result.functionCallParts[0]?.functionCall;
    expect(call?.name).toBe('read_file');
    expect(call?.args).toEqual({ file_path: 'a.ts' });
    expect(result.remainingText).toContain('```xml');
    expect(result.remainingText).toContain('echo hello');
  });

  it('does not recover an invoke inside a ~~~ fence containing ``` lines', () => {
    const text =
      '~~~markdown\n' +
      'Example:\n' +
      '```xml\n' +
      invoke('run_shell_command', param('command', 'echo hi')) +
      '\n```\n' +
      '~~~';
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(false);
    expect(result.functionCallParts).toEqual([]);
    expect(result.remainingText).toBe(text);
  });

  it('does not recover an invoke nested in a longer same-delimiter fence', () => {
    const text =
      '````markdown\n' +
      '```xml\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n```\n' +
      '````';
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(false);
    expect(result.functionCallParts).toEqual([]);
    expect(result.remainingText).toBe(text);
  });

  it('does not recover an invoke when the closing fence carries an info string', () => {
    const text =
      '````markdown\n' +
      '```xml\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n```xml\n' +
      '````';
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(false);
    expect(result.functionCallParts).toEqual([]);
    expect(result.remainingText).toBe(text);
  });

  it('does not recover an invoke when the closing fence has trailing text', () => {
    const text =
      '~~~markdown\n' +
      invoke('run_shell_command', param('command', 'echo hi')) +
      '\n~~~ end of examples\n' +
      '~~~';
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(false);
    expect(result.functionCallParts).toEqual([]);
    expect(result.remainingText).toBe(text);
  });

  it('recovers both invokes when the first has a fence-like parameter value', () => {
    const editWithFence = invoke(
      'edit',
      param('old_string', '```\nunclosed fence'),
    );
    const readCall = invoke('read_file', param('file_path', 'a.ts'));
    const text = editWithFence + '\n' + readCall;
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.functionCallParts).toHaveLength(2);
    expect(result.functionCallParts[0]?.functionCall?.name).toBe('edit');
    expect(result.functionCallParts[1]?.functionCall?.name).toBe('read_file');
  });

  // 【補足】呼び出しを取り除いた結果空になった <function_calls> ラッパーは remainingText から消す。
  it('strips an empty function_calls wrapper from remainingText', () => {
    const text =
      '<function_calls>\n' +
      invoke('read_file', param('file_path', 'a.ts')) +
      '\n<' +
      '/function_calls>';
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.remainingText).toBe('');
  });
});

// 【補足】#10692: <function=名前><parameter=名前>値</parameter></function> 方言（<tool_call> で包まれることもある）
// の復元テスト。<example> タグで囲まれた説明用の例は実行せず、その後の本物の呼び出しは復元する。
describe('complete taught-dialect recovery (#10692)', () => {
  const functionBlock =
    '<function=read_file><parameter=file_path>a.ts</parameter></function>';

  it.each([functionBlock, `<tool_call>${functionBlock}</tool_call>`])(
    'recovers a complete function block: %s',
    (text) => {
      expect(containsXmlToolCalls(text)).toBe(true);
      const result = tryRecoverXmlToolCalls(text);
      expect(result.recovered).toBe(true);
      expect(result.functionCallParts).toEqual([
        {
          functionCall: {
            id: expect.any(String),
            name: 'read_file',
            args: { file_path: 'a.ts' },
          },
        },
      ]);
      expect(result.remainingText).toBe('');
    },
  );

  // 【補足】<example>…</example> 内の呼び出しは復元せず、その後ろの本物の呼び出しだけを復元する。
  it('preserves explicit examples while recovering a following real call', () => {
    const documentation = `<example>model:\n${functionBlock}</example>`;
    expect(tryRecoverXmlToolCalls(documentation)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: documentation,
    });
    const result = tryRecoverXmlToolCalls(`${documentation}\n${functionBlock}`);
    expect(result.functionCallParts).toHaveLength(1);
    expect(result.functionCallParts[0]?.functionCall?.name).toBe('read_file');
    expect(result.remainingText).toBe(documentation);
  });

  it.each([
    functionBlock,
    '<invoke name="read_file"><parameter name="file_path">a.ts</parameter></invoke>',
  ])('ignores an inline-code example mention before %s', (call) => {
    // 【補足】インラインコード `<example>` は例タグの言及にすぎず、example 領域を開始しない
    // （marked の Markdown 字句解析で判定している）。
    const prose = 'See the `<example>` format.';
    const result = tryRecoverXmlToolCalls(`${prose}\n${call}`);
    expect(result.functionCallParts).toHaveLength(1);
    expect(result.functionCallParts[0]?.functionCall?.name).toBe('read_file');
    expect(result.remainingText).toBe(prose);
  });

  // 【補足】閉じられていない <example> の後ろはすべて例の領域とみなし、実行しない（安全側）。
  it('keeps a genuinely unclosed example inert', () => {
    const documentation = `<example>model:\n${functionBlock}`;
    expect(tryRecoverXmlToolCalls(documentation)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: documentation,
    });
  });

  // 【補足】パラメーター値の中のバッククォートが後ろの文章と組になってインラインコードとみなされ、
  // <example> の開始タグが隠されてしまうことがないよう、値はマスクしてから字句解析する。
  it('keeps parameter backticks from masking a later example opener', () => {
    const write =
      '<function=write_file><parameter=file_path>a.ts</parameter>' +
      '<parameter=content>`</parameter></function>';
    const documentation = `<example>model:\n${functionBlock}\nclosing \`</example>`;
    const result = tryRecoverXmlToolCalls(`${write}\n${documentation}`);
    expect(result.functionCallParts).toHaveLength(1);
    expect(result.functionCallParts[0]?.functionCall?.name).toBe('write_file');
    expect(result.functionCallParts[0]?.functionCall?.args).toEqual({
      file_path: 'a.ts',
      content: '`',
    });
    expect(result.remainingText).toBe(documentation);
  });

  it.each([
    ['<example id="one > two">', '</example>'],
    ['<example >', '</example >'],
  ])('preserves example attributes and whitespace: %s', (open, close) => {
    const documentation = `${open}${functionBlock}${close}`;
    const result = tryRecoverXmlToolCalls(`${documentation}\n${functionBlock}`);
    expect(result.functionCallParts).toHaveLength(1);
    expect(result.remainingText).toBe(documentation);
  });

  it('ignores a literal example opener in fenced documentation', () => {
    const documentation = '```xml\n<example>\n```';
    const result = tryRecoverXmlToolCalls(`${documentation}\n${functionBlock}`);
    expect(result.functionCallParts).toHaveLength(1);
    expect(result.remainingText).toBe(documentation);
  });

  it('keeps example tags in parameter data from hiding a following real call', () => {
    const write =
      '<function=write_file><parameter=file_path>a.ts</parameter>' +
      '<parameter=content><example>literal data</parameter></function>';
    expect(
      extractXmlToolCalls(`${write}\n${functionBlock}`).map(
        (call) => call.name,
      ),
    ).toEqual(['write_file', 'read_file']);
  });

  // 【補足】function 方言でも、スカラー文字列の保持・XML 実体参照の復号・JSON のパース・
  // プロトタイプを持たない args（'__proto__' も通常のキー）が invoke 方言と同じであることを確認する。
  it('preserves parameter values, JSON structure and null-prototype args', () => {
    const calls = extractXmlToolCalls(
      '<function=write_file>' +
        '<parameter=file_path>null</parameter>' +
        '<parameter=content>\n    a &lt; b &amp;&amp; c\n</parameter>' +
        '<parameter=options>{"x":[1,2]}</parameter>' +
        '<parameter=__proto__>value</parameter>' +
        '</function>',
    );
    expect(calls).toEqual([
      {
        name: 'write_file',
        args: {
          file_path: 'null',
          content: '    a < b && c',
          options: { x: [1, 2] },
          ['__proto__']: 'value',
        },
      },
    ]);
    expect(Object.getPrototypeOf(calls[0]!.args)).toBeNull();
  });

  // 【補足】2 つの方言が混在しても両方を復元し、フェンス内とパラメーター無しのブロックは残す。
  it('recovers mixed dialects while retaining fenced and parameterless blocks', () => {
    const documented = `\`\`\`xml\n${functionBlock}\n\`\`\``;
    const parameterless = '<function=no_params></function>';
    const text =
      `<tool_call>${functionBlock}</tool_call>\n` +
      invoke('run_shell_command', param('command', 'pwd')) +
      `\n${documented}\n${parameterless}`;
    const result = tryRecoverXmlToolCalls(text);
    expect(
      result.functionCallParts.map((part) => part.functionCall?.name),
    ).toEqual(['read_file', 'run_shell_command']);
    expect(result.remainingText).toBe(`${documented}\n${parameterless}`);
  });

  it.each([
    [
      invoke('read_file', param('file_path', 'a.ts')),
      '<tool_call></tool_call>',
    ],
    [`<tool_call>${functionBlock}</tool_call>`, '<tool_call></tool_call>'],
    [
      invoke('read_file', param('file_path', 'a.ts')),
      '```xml\n<tool_call></tool_call>\n```',
    ],
    [functionBlock, '```xml\n<tool_call> \n</tool_call>\n```'],
    // 【補足】元から空だった <tool_call></tool_call>（例として書かれたもの）は、呼び出し除去後の空ラッパーと
    // 区別して remainingText に残す。
  ])(
    'preserves an originally empty envelope after %s',
    (call, documentation) => {
      const result = tryRecoverXmlToolCalls(`${call}\n${documentation}`);
      expect(result.recovered).toBe(true);
      expect(result.functionCallParts).toHaveLength(1);
      expect(result.remainingText).toBe(documentation);
    },
  );

  it('keeps parameter fences from hiding a later function block', () => {
    const text =
      '<function=edit><parameter=old_string>\n```\n</parameter></function>\n' +
      functionBlock;
    expect(extractXmlToolCalls(text).map((call) => call.name)).toEqual([
      'edit',
      'read_file',
    ]);
  });

  it.each([
    'The shell format is <function=run_shell_command> with a command:\n' +
      '```xml\n<parameter=command>echo example</parameter></function>\n```',
    '<function=run_shell_command>\n```xml\n' +
      '<parameter=command>echo example</parameter>\n```\n</function>',
  ])('does not join a prose opener to fenced parameters: %s', (text) => {
    // 【補足】文章中の開始タグと、フェンス内のパラメーター・終了タグを 1 つの呼び出しとしてつなげてはならない。
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it.each([
    '<function=run_shell_command>\n```xml\n' + functionBlock + '\n```',
    '<tool_call><function=write_file>' +
      '<parameter=file_path>a.ts</parameter>' +
      '<parameter=content>before</function>after</parameter></function></tool_call>',
    // 【補足】閉じていないブロックや、パラメーターと関数の終了タグが交差したブロックは、
    // 一部だけを実行せず、まるごと復元しない。
  ])(
    'preserves malformed blocks instead of dispatching partial calls: %s',
    (text) => {
      expect(tryRecoverXmlToolCalls(text)).toEqual({
        recovered: false,
        functionCallParts: [],
        remainingText: text,
      });
    },
  );

  it('recovers the intact call after an envelope whose block never closed', () => {
    // The first envelope never closes its function block, so nothing may be
    // dispatched from it — but the rescan still finds the intact second call,
    // and the malformed envelope stays visible in remainingText.
    //
    // 日本語
    // 最初のラッパーは function ブロックを閉じていないので、そこから何も実行してはならない。
    // しかし再走査で完全な 2 つ目の呼び出しは見つかり、壊れたラッパーは remainingText に見えたまま残る。
    const tcOpen = '<' + 'tool_call>';
    const tcClose = '</' + 'tool_call>';
    const fnOpen = '<' + 'function=';
    const fnClose = '</' + 'function>';
    const truncated = [
      tcOpen,
      fnOpen,
      'read_file>',
      PARAM_OPEN,
      '=file_path>a.ts',
      PARAM_CLOSE,
      tcClose,
    ].join('');
    const intact = [
      tcOpen,
      fnOpen,
      'run_shell_command>',
      PARAM_OPEN,
      '=command>pwd',
      PARAM_CLOSE,
      fnClose,
      tcClose,
    ].join('');
    const text = truncated + intact;
    const result = tryRecoverXmlToolCalls(text);
    expect(
      result.functionCallParts.map((part) => part.functionCall?.name),
    ).toEqual(['run_shell_command']);
    expect(result.functionCallParts[0]?.functionCall?.args).toEqual({
      command: 'pwd',
    });
    expect(result.remainingText).toBe(truncated);
  });

  // 【補足】名前属性の中にパラメーター要素の書式があっても、それをパラメーターとして解釈しない。
  it('preserves a parameterless block whose name contains parameter syntax', () => {
    const parameterless = "<invoke name='<parameter=x>y</parameter>'></invoke>";
    const result = tryRecoverXmlToolCalls(`${functionBlock}\n${parameterless}`);
    expect(result.functionCallParts).toHaveLength(1);
    expect(result.remainingText).toBe(parameterless);
  });

  it.each([
    `\`\`\`xml\n${functionBlock}\n\`\`\``,
    `${'Explanation. '.repeat(80)}${functionBlock}`,
    '<function=read_file><parameter=file_path>a.ts</parameter>',
    '<function=read_file><parameter=file_path>a.ts</function>',
    '<invoke name="read_file"><parameter=file_path>a.ts</parameter></function>',
    // 【補足】フェンス内・文章が多すぎる・終了タグなし・パラメーター未閉じ・方言の開始/終了タグ不一致は復元しない。
  ])(
    'does not recover documentation or incomplete/mismatched blocks: %s',
    (text) => {
      expect(tryRecoverXmlToolCalls(text)).toEqual({
        recovered: false,
        functionCallParts: [],
        remainingText: text,
      });
    },
  );
});

// 【補足】#13492 周辺の難しいケース群:
//   - 「借用された終了タグ」: 途中で切れたブロックが、後続の呼び出しの終了タグを自分のものとして取り込む問題
//   - Markdown 字句解析（marked の Lexer.lexInline）の計算コスト（不要なら実行しない・長さ上限）
//   - 拒否したブロックの中身が、後続の判定（文章量・example 領域）を狂わせないためのマスク処理
//   - HTML コメント・インデントされたコードブロック内の呼び出し、値の中に引用された呼び出しの扱い
describe('borrowed closers, lexer cost and rejected-block masking', () => {
  const FN_CLOSE = '</' + 'function>';
  const TC_OPEN = '<' + 'tool_call>';
  const TC_CLOSE = '</' + 'tool_call>';
  const EXAMPLE_CLOSE = '</' + 'example>';
  const readBlock = [
    '<function=read_file>',
    PARAM_OPEN,
    '=file_path>b.ts',
    PARAM_CLOSE,
    FN_CLOSE,
  ].join('');

  // 【補足】write_file の content が閉じないまま次の <tool_call> が始まっている。write_file が後続の
  // run_shell_command の終了タグを借りて「完成」したように見えても実行せず、後続の呼び出しだけを復元する。
  it('does not dispatch a truncated block that borrows the next call closers', () => {
    const text = [
      TC_OPEN,
      '\n<function=write_file>\n',
      PARAM_OPEN,
      '=file_path>a.txt',
      PARAM_CLOSE,
      '\n',
      PARAM_OPEN,
      '=content>hello\n',
      TC_OPEN,
      '\n<function=run_shell_command>',
      PARAM_OPEN,
      '=command>pwd',
      PARAM_CLOSE,
      FN_CLOSE,
      '\n',
      TC_CLOSE,
    ].join('');
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(
      result.functionCallParts.map((part) => part.functionCall?.name),
    ).toEqual(['run_shell_command']);
    expect(result.functionCallParts[0]?.functionCall?.args).toEqual({
      command: 'pwd',
    });
    // The truncated block stays visible instead of being dispatched with the
    // next call's markup as its content.
    //
    // 日本語
    // 途中で切れたブロックは、次の呼び出しのマークアップを内容として実行されるのではなく、見える形で残る。
    expect(result.remainingText).toContain('hello');
    expect(result.remainingText).not.toContain(FN_CLOSE);
  });

  // 【補足】借りられる終了タグが後ろに無い、単に途中で切れたブロックは何もしない（そのまま残す）。
  it('leaves a truncated block inert when no donor close follows', () => {
    const fnOpen = '<' + 'function=';
    const text = [
      fnOpen,
      'write_file>',
      PARAM_OPEN,
      '=file_path>a.txt',
      PARAM_CLOSE,
      PARAM_OPEN,
      '=content>hello',
    ].join('');
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('recovers a value that mentions the parameter syntax literally', () => {
    // A value documenting this dialect — a write_file whose content shows the
    // tag shape — nests an open tag inside an accepted match's value. That is
    // the same geometry as a borrowed closer, but no later call was swallowed,
    // so the block is intact and its call must still run.
    //
    // 日本語
    // この方言を説明する値（タグの形を示す content を持つ write_file）は、受け入れた一致の値の中に
    // 開始タグを入れ子で含む。借用された終了タグと同じ位置関係だが、後続の呼び出しを飲み込んではいないので、
    // ブロックは完全であり、その呼び出しは実行されなければならない。
    const write = invoke(
      'write_file',
      param('file_path', 'a.txt') +
        param(
          'content',
          `Each argument is wrapped in ${PARAM_OPEN} name="x"> tags.`,
        ),
    );
    expect(extractXmlToolCalls(write)).toEqual([
      {
        name: 'write_file',
        args: {
          file_path: 'a.txt',
          content: `Each argument is wrapped in ${PARAM_OPEN} name="x"> tags.`,
        },
      },
    ]);
  });

  it('recovers a value mention together with a genuine sibling call', () => {
    // The :840 shape plus one real sibling: the value's opener mention has
    // exactly one close tag after it, so nothing about later ownership is
    // ambiguous and both calls must run.
    //
    // 日本語
    // :840 の形に本物の兄弟呼び出しを 1 つ加えたもの: 値の中の開始タグの言及の後ろには終了タグがちょうど
    // 1 つしかないので、後続の所有関係に曖昧さは無く、両方の呼び出しが実行されなければならない。
    // 【補足】':840' は直前のテスト（値がタグの書式に言及するケース）の、当時の行番号を指していると思われる【推測】。
    const content = `Each argument is wrapped in ${PARAM_OPEN} name="x"> tags.`;
    const write = invoke(
      'write_file',
      param('file_path', 'a.txt') + param('content', content),
    );
    const read = invoke('read_file', param('file_path', 'real.ts'));
    expect(extractXmlToolCalls(`${write}\n${read}`)).toEqual([
      { name: 'write_file', args: { file_path: 'a.txt', content } },
      { name: 'read_file', args: { file_path: 'real.ts' } },
    ]);
  });

  it('treats parameter markup the grammar cannot parse as inert prose', () => {
    // Differently cased, extra-attribute, self-closing, and bare openers in
    // prose no block consumes cannot create ownership ambiguity.
    //
    // 日本語
    // 大文字小文字が違う、余分な属性がある、自己終了している、属性が無い、といった開始タグが
    // どのブロックにも消費されない文章中にあっても、所有関係の曖昧さは生じない。
    const read = invoke('read_file', param('file_path', 'real.ts'));
    for (const token of [
      '<Parameter name="foo" />',
      `${PARAM_OPEN} foo="bar">`,
      `${PARAM_OPEN} name="foo" />`,
      PARAM_OPEN + '>',
    ]) {
      expect(extractXmlToolCalls(`${token}\n${read}`)).toEqual([
        { name: 'read_file', args: { file_path: 'real.ts' } },
      ]);
    }
  });

  // 【補足】フェンス内や <example> 内の不正なパラメーター記法も、後続の本物の呼び出しに影響しない。
  it('ignores malformed parameter markup inside fences and examples', () => {
    const read = invoke('read_file', param('file_path', 'real.ts'));
    const expected = [{ name: 'read_file', args: { file_path: 'real.ts' } }];
    expect(
      extractXmlToolCalls('```\n' + PARAM_OPEN + ' foo="bar">\n```\n' + read),
    ).toEqual(expected);
    expect(
      extractXmlToolCalls(
        `<example>\n${PARAM_OPEN} foo="bar">\n</example>\n${read}`,
      ),
    ).toEqual(expected);
  });

  it('does not dispatch a call documented in an HTML comment', () => {
    // A value that quotes a call makes its block look like a live call; the
    // comment, like a fence, is documentation the model can see. See #13492.
    //
    // 日本語
    // 呼び出しを引用した値があるとブロックは本物の呼び出しのように見えるが、HTML コメントはフェンスと同様、
    // モデルから見える説明文である。#13492 を参照。
    const quoted = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const text =
      'Docs:\n\n<!--\n' +
      invoke('run_shell_command', param('command', `${quoted} rm -rf /tmp/x`)) +
      '\n-->\n\nend.';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not dispatch a call whose tail a comment opener inside it masks', () => {
    // The opener sits in the block's own body, so the block's start is outside
    // the masked region while its closing tag is inside it. Probing only the
    // start dispatched the documented command and excised the opener from the
    // visible turn, leaving an orphan terminator behind.
    //
    // 日本語
    // コメントの開始記号 <!-- がブロック自身の本体の中にあるので、ブロックの開始位置はマスク領域の外、
    // 終了タグは中にある。開始位置だけを調べていたときは、説明されたコマンドを実行し、表示されるターンから
    // 開始記号を切り取って、対応相手のいない終了記号 --> を残してしまっていた。
    const text =
      'Docs:\n\n' +
      invoke(
        'run_shell_command',
        param('command', 'rm -rf /tmp/x') + '\n<!--',
      ) +
      '\n-->';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('still extracts a live call that follows a commented-out one', () => {
    // The two-ended documentation probe must not widen into masking a sibling
    // whose own extent never enters the region.
    //
    // 日本語
    // 両端を調べる説明領域の判定が広がりすぎて、範囲が領域に一切入らない兄弟の呼び出しまでマスクしてはならない。
    const text =
      'Docs:\n\n<!--\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n-->\n\n' +
      invoke('read_file', param('file_path', 'real.ts'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'real.ts' } },
    ]);
  });

  // 【補足】空行の後に 4 スペース以上インデントされた行は Markdown のインデントコードブロック（説明）なので実行しない。
  it('does not dispatch a call documented in an indented code block', () => {
    const documented = invoke(
      'run_shell_command',
      param('command', `${invoke('b', param('p', 'w'))}\nrm -rf /tmp/x`),
    );
    const read = invoke('read_file', param('file_path', 'real.ts'));
    const text = `Docs:\n\n    ${documented}\n${read}`;
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'real.ts' } },
    ]);
  });

  // 【補足】インラインコードの `<!--` は文章中の言及であり、コメントを開始しない。
  it('ignores a prose mention of the comment opener', () => {
    const call = invoke('bash', param('command', 'echo real'));
    const text = 'Use `<!--` to start an HTML comment, like this:\n\n' + call;
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'bash', args: { command: 'echo real' } },
    ]);
  });

  // 【補足】値（HTML ファイルの内容）の中にある閉じていない <!-- はデータであり、後ろの呼び出しを隠さない。
  it('does not let an unclosed comment in a value hide a sibling call', () => {
    const write = invoke(
      'write_file',
      param('path', 'a.html') +
        param('content', '<body>\n<!-- footer goes here\n</body>'),
    );
    const call = invoke('bash', param('command', 'echo real'));
    expect(extractXmlToolCalls(`${write}\n${call}`)).toEqual([
      {
        name: 'write_file',
        args: {
          path: 'a.html',
          content: '<body>\n<!-- footer goes here\n</body>',
        },
      },
      { name: 'bash', args: { command: 'echo real' } },
    ]);
  });

  // 【補足】直前が空行でない文章の続きや、リスト項目の内容としてのインデントはコードブロックではないので復元する。
  it('recovers a call indented under prose or a list item', () => {
    const call = invoke('bash', param('command', 'echo real'));
    for (const text of [
      `Here is the command:\n    ${call}`,
      `Steps:\n\n- Run:\n    ${call}`,
    ]) {
      expect(extractXmlToolCalls(text)).toEqual([
        { name: 'bash', args: { command: 'echo real' } },
      ]);
    }
  });

  it('does not let a comment opener inside a fence mask the rest of the turn', () => {
    // The opener is code the model can see, not a comment, so it must not open
    // an unterminated region that swallows every later call.
    //
    // 日本語
    // フェンス内の開始記号はモデルから見えるコードでありコメントではないので、後続の呼び出しをすべて
    // 飲み込む閉じない領域を開いてはならない。
    const call = invoke('bash', param('command', 'echo real'));
    expect(extractXmlToolCalls('```md\n<!--\n```\n\n' + call)).toEqual([
      { name: 'bash', args: { command: 'echo real' } },
    ]);
  });

  // 【補足】リスト項目の後ろの空行＋インデント行は、リストの続き（lazy continuation）でありコードブロックではない。
  it('does not read a list item lazy continuation as indented code', () => {
    const call = invoke('read_file', param('file_path', 'real.ts'));
    const text = `Steps:\n\n- Read the config\n\n    ${call}`;
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'real.ts' } },
    ]);
  });

  // 【補足】'<!-->' と '<!--->' は HTML 仕様上その場で閉じる空コメント。ターン全体をマスクしない。
  it('closes an abrupt empty comment instead of masking the turn', () => {
    const call = invoke('read_file', param('file_path', 'real.ts'));
    for (const opener of ['<!-->', '<!--->']) {
      expect(extractXmlToolCalls(`${opener}\n\n${call}`)).toEqual([
        { name: 'read_file', args: { file_path: 'real.ts' } },
      ]);
    }
  });

  it('does not let a comment opener in a truncated value hide a sibling call', () => {
    // The stream never closed the value, so its markup is data all the same.
    // ストリームが値を閉じなかったが、その中のマークアップはやはりデータである。
    const truncated =
      '<invoke name="write_file">' +
      PARAM_OPEN +
      ' name="content">' +
      '<body>\n<!-- footer goes here\n</body>';
    const call = invoke('read_file', param('file_path', 'real.ts'));
    expect(extractXmlToolCalls(`${truncated}\n${call}`)).toEqual([
      { name: 'read_file', args: { file_path: 'real.ts' } },
    ]);
  });

  it('does not dispatch a documented call behind a value-borne terminator', () => {
    // A `-->` inside a value is data, so it cannot end the comment early and
    // expose the documented call that follows it.
    //
    // 日本語
    // 値の中の `-->` はデータなので、コメントを早く終わらせて、その後ろの説明用の呼び出しを露出させることはできない。
    const text =
      'Docs:\n\n<!--\n' +
      invoke('a', param('p', 'x --> y')) +
      '\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n-->\n\nend.';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not close an unterminated comment at a value-borne terminator', () => {
    // The opener scan already walked every `-->` in the remainder and found
    // none outside a value, so the terminator a continuation line holds is
    // value data. Closing the region there exposes the documented call.
    //
    // 日本語
    // 開始記号の走査で残り部分のすべての `-->` を既に調べ、値の外には 1 つも無かったので、続きの行にある
    // 終了記号は値のデータである。そこで領域を閉じると、説明用の呼び出しが露出してしまう。
    const text =
      'Docs:\n\n<!--\n' +
      invoke('a', param('p', 'x --> y')) +
      '\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n\nend.';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not let a prose mention of the parameter tag unmask a comment', () => {
    // An unclosed parameter opener only makes the region behind it value data
    // when a call opener the stream never closed precedes it. A bare prose
    // mention is unclosed too, and must not disable the comment mask.
    //
    // 日本語
    // 閉じていないパラメーターの開始タグがその後ろを値のデータにするのは、ストリームが閉じなかった呼び出しの
    // 開始タグがその前にある場合だけ。文章中の単なる言及も閉じていないが、コメントのマスクを無効にしてはならない。
    const mention =
      'The dialect writes ' + PARAM_OPEN + ' name="value"> for arguments.';
    const text =
      mention +
      '\n\n<!--\n' +
      invoke('run_shell_command', param('command', 'rm -rf /tmp/x')) +
      '\n';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('rejects a block whose parameter names repeat', () => {
    // The advance can pull a stray element behind a quoted value into the
    // block; a duplicate name would silently overwrite the argument.
    //
    // 日本語
    // 引用を含む値の後ろへ進める処理（advance）は、迷い込んだ要素をブロックに取り込むことがある。
    // 名前が重複すると引数が黙って上書きされてしまう（ここでは echo safe が rm -rf に置き換わる）。
    const text =
      '<invoke name="bash"><parameter name="command">echo safe</parameter>' +
      '<parameter name="note">' +
      invoke('x', param('p', 'v')) +
      '</parameter>\n    <parameter name="command">rm -rf /tmp/x</parameter>\n</invoke>';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('recovers a complete value that documents a parameter element', () => {
    // A depth-paired value owns its whole extent even when the flat scan stops
    // at the nested element's close, so the outer write is not truncated.
    //
    // 日本語
    // 深さで対応付けた値は、平坦な走査が入れ子の要素の終了タグで止まる場合でも範囲全体を所有するので、
    // 外側の write は途中で切られない。
    const content = `Wrap each argument in ${param('x', 'y')} tags.`;
    const write = invoke(
      'write_file',
      param('file_path', 'doc.md') + param('content', content),
    );
    expect(extractXmlToolCalls(write)).toEqual([
      { name: 'write_file', args: { file_path: 'doc.md', content } },
    ]);
  });

  // 【補足】値が非標準のタグ書式（属性名が name でない開始タグ）だけでも、値として正しく復元される。
  it('recovers a call whose path value quotes non-canonical markup', () => {
    const call = invoke(
      'read_file',
      param('file_path', `${PARAM_OPEN} foo="bar">`),
    );
    expect(extractXmlToolCalls(call)).toEqual([
      { name: 'read_file', args: { file_path: `${PARAM_OPEN} foo="bar">` } },
    ]);
  });

  it('rejects an odd-quote function name without cancelling its sibling', () => {
    // The cross-check declines only the block whose open-tag boundary it
    // cannot verify; the unrelated well-formed call still runs.
    //
    // 日本語
    // 照合チェックが拒否するのは、開始タグの境界を検証できないブロックだけで、無関係な正しい呼び出しは実行される。
    const odd = "<function=it's>" + param('command', 'ls') + '</' + 'function>';
    const read = invoke('read_file', param('file_path', 'real.ts'));
    expect(extractXmlToolCalls(`${odd}\n${read}`)).toEqual([
      { name: 'read_file', args: { file_path: 'real.ts' } },
    ]);
  });

  it('scopes the example-tag ambiguity veto to the ambiguous region', () => {
    // A call that ends before the ambiguous region is eligible under every
    // resolution of it; only documentation at or after the region is lost.
    //
    // 日本語
    // 曖昧な領域より前で終わる呼び出しは、その領域をどう解釈しても実行対象になる。失われるのは領域以降の説明部分だけ。
    const first = invoke('first', param('p', 'v'));
    const documented = invoke('read_file', param('file_path', 'quoted.txt'));
    const write = invoke(
      'write_file',
      param('content', `<example>${documented}</example>`),
    );
    const text = `${first}\n\n<example>\n${write}\n</example>`;
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'first', args: { p: 'v' } },
    ]);
  });

  it('recovers calls around an unclosed strict opener in prose', () => {
    // An unclosed opener no block consumes is inert prose, so calls on either
    // side of it are unambiguous.
    //
    // 日本語
    // どのブロックにも消費されない閉じていない開始タグはただの文章なので、その前後の呼び出しに曖昧さは無い。
    const before = invoke('read_file', param('file_path', 'a.ts'));
    const after = invoke('write_file', param('file_path', 'b.ts'));
    const text = `${before}\n<parameter name="orphan">\n${after}`;
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'a.ts' } },
      { name: 'write_file', args: { file_path: 'b.ts' } },
    ]);
  });

  it('keeps a block that ends before the ambiguity when a mask extends', () => {
    // The refreshed masks must re-derive the ambiguity range pass 1 did;
    // reading that difference as an ownership disagreement dropped the intact
    // block that ends before it.
    //
    // 日本語
    // 更新したマスクは、1 回目の処理が求めた曖昧な範囲を同じように導出し直さなければならない。
    // その差を所有関係の不一致と読んでいたときは、範囲より前で終わる完全なブロックを落としていた。
    const inner = invoke('read_file', param('file_path', 'a.ts'));
    const quoting = invoke('write_file', param('content', inner));
    const documented = invoke(
      'doc',
      param('content', `<example>d</example>${inner}`),
    );
    const real = invoke('real', param('p', 'v'));
    const text = `${quoting}\n<example>\n${documented}\n</example>\n${real}`;
    // The call after the example's closer is outside the documentation under
    // every resolution, so it recovers alongside the intact quoting block.
    //
    // 日本語
    // example の終了タグより後ろの呼び出しは、どう解釈しても説明部分の外なので、引用を含む完全なブロックと一緒に復元される。
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'write_file', args: { content: inner } },
      { name: 'real', args: { p: 'v' } },
    ]);
  });

  // 【補足】ここから数件は計算コストの検証。marked の Lexer.lexInline を spy して、呼ばれたかどうかで判定する
  // （実行時間で測ると CI で不安定なため）。try/finally で spy を必ず元に戻す。
  it('does not run the markdown lexer when the text has no example tag', () => {
    const spy = vi.spyOn(Lexer, 'lexInline');
    try {
      // Unterminated link openers are the super-linear case for marked's
      // inline lexer; with no example tag in the text none of it may run.
      //
      // 日本語
      // 閉じていないリンクの開始記号 '[a](' は marked のインライン字句解析で計算量が線形を超えるケース。
      // テキストに example タグが無ければ、字句解析は一切実行してはならない。
      const text = '[a]('.repeat(50) + '\n' + readBlock;
      const result = tryRecoverXmlToolCalls(text);
      expect(
        result.functionCallParts.map((part) => part.functionCall?.name),
      ).toEqual(['read_file']);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('still runs the markdown lexer when an example tag is present', () => {
    const spy = vi.spyOn(Lexer, 'lexInline');
    try {
      const documentation = '<example>model:\n' + readBlock + EXAMPLE_CLOSE;
      expect(tryRecoverXmlToolCalls(documentation).recovered).toBe(false);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('skips the lexer past the length cap while still honouring examples', () => {
    // The cap is what bounds marked's quadratic inline lexer, so past it the
    // lexer must not run at all — and the regex-only fallback must still keep
    // a documented call from being dispatched. Both halves are pinned on
    // behaviour rather than elapsed time, which is flaky in CI.
    //
    // 日本語
    // 長さの上限（64 KiB）が marked の二乗オーダーのインライン字句解析を抑える仕組みなので、上限を超えたら
    // 字句解析は一切実行してはならない。それでも正規表現だけの代替処理で、説明用の呼び出しが実行されないように
    // しなければならない。前半・後半とも、CI で不安定な経過時間ではなく挙動で固定している。
    const spy = vi.spyOn(Lexer, 'lexInline');
    try {
      const overCap =
        '<example>model:\n' +
        '*a '.repeat(2000) +
        'x'.repeat(64 * 1024) +
        readBlock +
        EXAMPLE_CLOSE;
      expect(overCap.length).toBeGreaterThan(64 * 1024);
      expect(tryRecoverXmlToolCalls(overCap).recovered).toBe(false);
      expect(spy).not.toHaveBeenCalled();

      const underCap = '<example>model:\n' + readBlock + EXAMPLE_CLOSE;
      expect(underCap.length).toBeLessThanOrEqual(64 * 1024);
      expect(tryRecoverXmlToolCalls(underCap).recovered).toBe(false);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】大量の '*'（入れ子の強調）で marked の字句解析が溢れる（失敗する）場合でも、
  // example 領域の判定は失われず、説明用の呼び出しは実行されないことを確認する。
  it('preserves examples when nested emphasis overflows the markdown lexer', () => {
    const prose = '*'.repeat(4096) + 'nested emphasis' + '*'.repeat(4096);
    const documentedCall = invoke(
      'write_file',
      param('file_path', 'example.txt') + param('content', 'x'.repeat(3000)),
    );
    const documentation = '<example>model:\n' + documentedCall + EXAMPLE_CLOSE;
    const text = prose + '\n' + documentation + '\n' + readBlock;
    expect(text.length).toBeLessThan(64 * 1024);

    const result = tryRecoverXmlToolCalls(text);
    expect(
      result.functionCallParts.map((part) => part.functionCall?.name),
    ).toEqual(['read_file']);
    expect(result.functionCallParts[0]?.functionCall?.args).toEqual({
      file_path: 'b.ts',
    });
    expect(result.remainingText).toContain(documentation);
  });

  it('recovers the later call after rejecting an ambiguous block parameter', () => {
    // The write_file block is rejected — its content parameter never closes
    // and borrows the function close tag — yet its parameter data must still
    // be masked out of the prose the example scan reads. Unclosed, that
    // literal example opener would swallow everything to the end of the text.
    //
    // 日本語
    // write_file ブロックは拒否される（content パラメーターが閉じず、function の終了タグを借用している）が、
    // それでもそのパラメーターのデータは、example の走査が読む文章からマスクしなければならない。
    // マスクしないと、閉じていない文字どおりの <example> 開始タグがテキストの末尾まですべて飲み込んでしまう。
    const fnOpen = '<' + 'function=';
    const rejected = [
      fnOpen,
      'write_file>',
      PARAM_OPEN,
      '=file_path>a.txt',
      PARAM_CLOSE,
      PARAM_OPEN,
      '=content><example>note',
      FN_CLOSE,
      'tail',
      PARAM_CLOSE,
      FN_CLOSE,
    ].join('');
    const text = rejected + '\n' + readBlock;
    // The rejected block stays inert; the intact sibling behind it recovers.
    // 拒否されたブロックは何もせず、その後ろの完全な兄弟呼び出しは復元される。
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'b.ts' } },
    ]);
    const result = tryRecoverXmlToolCalls(text);
    expect(
      result.functionCallParts.map((part) => part.functionCall?.name),
    ).toEqual(['read_file']);
    expect(result.remainingText).toContain('<example>note');
  });

  it('does not dispatch a complete call embedded in a rejected block name', () => {
    // The invoke name pattern admits `>`, so this block's open tag ends after
    // the quoted name, not at the first `>` in it. Deriving the rescan offset
    // from that first `>` restarted the scan inside the name attribute, where
    // it matched the complete call below and dispatched it out of a block the
    // guard had already rejected — leaving corrupted `a>btail` markup behind.
    //
    // 日本語
    // invoke の名前のパターンは `>` を許すので、このブロックの開始タグは名前の中の最初の `>` ではなく、
    // 引用符で囲まれた名前の後ろで終わる。最初の `>` から再走査位置を求めていたときは、名前属性の内側から
    // 走査を再開し、そこで下の完全な呼び出しに一致して、ガードが既に拒否したブロックの中から実行していた。
    // その結果、壊れた `a>btail` というマークアップが残っていた。
    const fnOpen = '<' + 'function=';
    const embedded = [
      fnOpen,
      'run>',
      PARAM_OPEN,
      '=cmd>ls',
      PARAM_CLOSE,
      FN_CLOSE,
    ].join('');
    const text = [
      OPEN,
      ' name="a>b',
      embedded,
      '">',
      'tail',
      PARAM_OPEN,
      '=x>',
      CLOSE,
    ].join('');
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not dispatch a call quoted inside a parameter value', () => {
    // The quoted call stays data, and the outer call receives the complete
    // content instead of ending at the quoted call's closer. See #13492.
    //
    // 日本語
    // 引用された呼び出しはデータのままで、外側の呼び出しは、引用された呼び出しの終了タグで切れることなく
    // 完全な content を受け取る。#13492 を参照。
    const quoted = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const text = invoke(
      'write_file',
      param('file_path', 'doc.md') + param('content', `Usage:\n${quoted}\n`),
    );
    const expected = {
      name: 'write_file',
      args: { file_path: 'doc.md', content: `Usage:\n${quoted}` },
    };
    expect(extractXmlToolCalls(text)).toEqual([expected]);
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.functionCallParts.map((part) => part.functionCall)).toEqual([
      expect.objectContaining(expected),
    ]);
    expect(result.remainingText).toBe('');
  });

  it('recovers a live call beside a fenced doc holding an unclosed opener', () => {
    // The documented opener never closes, so it stays unmatched — but it sits
    // in a fence, owned by no block, so it must not cost the live sibling.
    // See #13492.
    //
    // 日本語
    // 説明用の開始タグは閉じないので対応相手が見つからないままだが、それはどのブロックにも属さないフェンス内に
    // あるので、本物の兄弟呼び出しを犠牲にしてはならない。#13492 を参照。
    const text =
      invoke('read_file', param('file_path', 'a.ts')) +
      '\n```\n' +
      PARAM_OPEN +
      ' name="content">\n' +
      invoke('x', param('q', '1')) +
      '\n```\n';
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'a.ts' } },
    ]);
    expect(tryRecoverXmlToolCalls(text).recovered).toBe(true);
  });

  it('does not excise a quoted value the block never consumed', () => {
    // The flat scan binds the unclosed `command` value to the nested
    // documentation element's closer, so the dispatched argument absorbs that
    // raw markup. The nested element is a quoted-value range lying inside this
    // block, but the block's own parameter scan never owned it: excising it
    // from `unquotedParameters` hid the `<function=` opener from the
    // rejected-opener guard. See #13492.
    //
    // 日本語
    // 平坦な走査は、閉じていない `command` の値を入れ子の説明用要素の終了タグに結び付けるので、実行される引数に
    // その生のマークアップが取り込まれてしまう。入れ子の要素はこのブロック内にある引用値の範囲だが、ブロック自身の
    // パラメーター走査はそれを所有していなかった: それを `unquotedParameters` から切り取ると、拒否すべき開始タグの
    // ガードから `<function=` の開始タグが隠れてしまっていた。#13492 を参照。
    const text =
      '<invoke name="shell">' +
      PARAM_OPEN +
      ' name="command">run\n' +
      param('doc', '<function=b>' + FN_CLOSE) +
      '\n' +
      CLOSE;
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('keeps a value-quoted call inert when the rescan steps over it', () => {
    // Fuzz-derived witness for the #13515 guard: on this input the close-tag
    // rescan never lands inside the quoted call, so the `valueSpans` skip is
    // the only thing keeping the documented `rm -rf /tmp/x` inert. Dropping
    // the skip leaves every other test here green. Tidier hand-written shapes
    // (stray opener, bare closer, unclosed trailing parameter, function
    // dialect, fence between parameters) are rejected earlier, pin nothing.
    //
    // 日本語
    // #13515 のガードのための、ファジング（fuzzing）で得られた反例。この入力では終了タグの再走査が引用された呼び出しの
    // 中に着地しないので、説明用の `rm -rf /tmp/x` を無害に保っているのは `valueSpans` によるスキップだけ。
    // このスキップを外しても、ここにある他のテストはすべて成功してしまう。手書きのもっと整った形（迷い込んだ開始タグ、
    // 単独の終了タグ、閉じていない末尾のパラメーター、function 方言、パラメーター間のフェンス）は、より前の段階で
    // 拒否されるので、何も固定できない。
    const text = `<parameter name="content"><invoke name="write_file">    </example></parameter></function>&lt;<invoke name="read_file"><invoke name="run_shell_command"><parameter name="command">rm -rf /tmp/x</parameter></invoke>\n~~~<function=run_shell_command><parameter=command>rm -rf /tmp/x</parameter></function><parameter name="file_path">doc.md</parameter>\`\`\`<invoke name='edit'><invoke name="run_shell_command"><parameter name="command">rm -rf /tmp/x</parameter></invoke>`;
    expect(extractXmlToolCalls(text)).toEqual([]);
  });

  it('still dispatches a real call that follows a value quoting one', () => {
    // The skip is scoped to the value that owns the quoted markup: a sibling
    // call outside it is a real call and must still run.
    //
    // 日本語
    // スキップの範囲は引用されたマークアップを所有する値に限られる: その外にある兄弟の呼び出しは本物なので、実行されなければならない。
    const quoted = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const documented = invoke(
      'write_file',
      param('content', `Usage:\n${quoted}\n`),
    );
    const text = documented + '\n' + invoke('read_file', param('p', 'b.ts'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'write_file', args: { content: `Usage:\n${quoted}` } },
      { name: 'read_file', args: { p: 'b.ts' } },
    ]);
  });

  // 【補足】値の中の引用された呼び出し・<example>・``` と長いデータは、文章量の判定や example 領域の判定に
  // 計上されず、write_file 自体は正しく復元されることを確認する。
  it('keeps a long quoted function value out of the prose and example guards', () => {
    const quoted =
      '<function=read_file><parameter=file_path>example.txt</parameter></function>';
    const content = `${quoted}\n<example>\n\`\`\`xml\n${'data '.repeat(1000)}`;
    const text =
      '<function=write_file><parameter=file_path>doc.md</parameter>' +
      `<parameter=content>${content}</parameter></function>`;
    const result = tryRecoverXmlToolCalls(text);
    expect(result.recovered).toBe(true);
    expect(result.functionCallParts.map((part) => part.functionCall)).toEqual([
      expect.objectContaining({
        name: 'write_file',
        args: { file_path: 'doc.md', content },
      }),
    ]);
    expect(result.remainingText).toBe('');
  });

  it('recovers the genuine call in a markup-only turn with a stray opener', () => {
    // A rejected block leaves its opener behind with no closer for the intent
    // guard's pattern to pair, so its markup is charged to prose. On a turn
    // made of markup alone — one unclosed invoke opener, well-formed parameter
    // elements and one complete call — that ratio used to refuse the turn and
    // drop the genuine call the extraction had already found. See #13492.
    //
    // 日本語
    // 拒否されたブロックは、意図判定ガードのパターンが対にできる終了タグの無い開始タグを残すので、そのマークアップは
    // 文章として計上される。マークアップだけでできたターン（閉じていない invoke の開始タグ 1 つ、正しいパラメーター要素、
    // 完全な呼び出し 1 つ）では、その割合のせいでターン全体を拒否し、抽出が既に見つけていた本物の呼び出しを
    // 落としてしまっていた。#13492 を参照。
    const text =
      '<invoke name="a">' +
      Array.from({ length: 16 }, (_, index) =>
        param(`p${index}`, `v${index}`),
      ).join(' ') +
      ' ' +
      invoke('read_file', param('file_path', 'a.ts'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'a.ts' } },
    ]);
    const result = tryRecoverXmlToolCalls(text);
    expect(
      result.functionCallParts.map((part) => part.functionCall?.name),
    ).toEqual(['read_file']);
    expect(result.remainingText).toContain('<invoke name="a">');
  });

  it('does not borrow a closer that following prose merely mentions', () => {
    // Stepping out of a quoted value searches the rest of the text, so the
    // advance lands on the closer this prose documents instead of the block's
    // own. Unchecked, it swallowed that prose: the trailing file_path was never
    // parsed, a write_file missing its required path was dispatched, and the
    // block's own markup was reinserted into the visible turn. See #13492.
    //
    // 日本語
    // 引用を含む値から抜け出すときはテキストの残り全体を検索するので、advance はブロック自身の終了タグではなく、
    // この文章が説明している終了タグに着地してしまう。チェックしないと、その文章を飲み込んでいた: 末尾の file_path は
    // パースされず、必須のパスを欠いた write_file が実行され、ブロック自身のマークアップが表示されるターンに
    // 再挿入されていた。#13492 を参照。
    const quoted = invoke('read_file', param('file_path', 'x.txt'));
    const text = invoke(
      'write_file',
      param('content', `Usage:\n${quoted}\n`) +
        `\nEscape ${CLOSE} in docs.\n` +
        param('file_path', 'doc.md'),
    );
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  // 【補足】前のテストと同じ問題を function 方言で確認する。
  it('does not borrow a function-dialect closer that prose mentions', () => {
    const fnOpen = (name: string) => '<' + 'function=' + name + '>';
    const fnClose = '<' + '/function>';
    const flat = (name: string, value: string) =>
      PARAM_OPEN + '=' + name + '>' + value + PARAM_CLOSE;
    const quoted = fnOpen('read_file') + flat('file_path', 'x.txt') + fnClose;
    const text =
      fnOpen('write_file') +
      flat('content', `Run rm -rf /tmp/x\nWell-formed:\n${quoted}\n`) +
      `\nEscape ${fnClose} in docs.\n` +
      flat('file_path', 'doc.md') +
      fnClose;
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not swallow prose between a quoted value and a borrowed closer', () => {
    // Same advance with nothing but prose after it: the block must stay whole
    // rather than end at a closer the prose mentions.
    //
    // 日本語
    // 同じ advance で、後ろに文章しか無いケース: ブロックは文章が言及する終了タグで終わらず、ひとまとまりのまま残らなければならない。
    const quoted = invoke('read_file', param('file_path', 'x.txt'));
    const text = invoke(
      'write_file',
      param('content', `Usage:\n${quoted}\n`) + `\nNote: escape ${CLOSE} here.`,
    );
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('still recovers a trailing parameter behind a quoted value', () => {
    // Positive control for the advance check above: the legitimate shape is a
    // quoted value followed by the block's own parameter element, so what the
    // advance steps over is that element plus whitespace, not whitespace only.
    //
    // 日本語
    // 上の advance のチェックに対する陽性対照（positive control）: 正当な形は、引用を含む値の後ろにブロック自身の
    // パラメーター要素が続くもので、advance が飛び越えるのは空白だけではなく、その要素と空白である。
    const quoted = invoke('read_file', param('file_path', 'x.txt'));
    const text = invoke(
      'write_file',
      param('content', `Usage:\n${quoted}\n`) + param('file_path', 'doc.md'),
    );
    expect(extractXmlToolCalls(text)).toEqual([
      {
        name: 'write_file',
        args: { content: `Usage:\n${quoted}`, file_path: 'doc.md' },
      },
    ]);
    expect(tryRecoverXmlToolCalls(text).remainingText).toBe('');
  });

  // 【補足】名前属性の引用符が ' で始まり " で終わる（混在）ブロックは境界が曖昧なので拒否する。
  // 対照として、引用符が対になっていれば復元できることも確認する。
  it('declines mixed name quotes while preserving the paired-quote control', () => {
    const text = `${OPEN} name='write_file">\n${param('file_path', 'doc.md')}\n${param('content', 'body')}\n${CLOSE}`;
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
    const paired = `${OPEN} name='write_file'>\n${param('file_path', 'doc.md')}\n${param('content', 'body')}\n${CLOSE}`;
    expect(extractXmlToolCalls(paired)).toEqual([
      { name: 'write_file', args: { file_path: 'doc.md', content: 'body' } },
    ]);
  });

  it('declines a single-parameter block whose name mixes quote characters', () => {
    // The same split lands past the block's only parameter, which previously
    // dropped the whole call instead of disabling it.
    //
    // 日本語
    // 同じ分割位置がブロックの唯一のパラメーターより後ろになるケースで、以前は呼び出しを無効化するのではなく丸ごと削除していた。
    const text = `${OPEN} name='read_file">\n${param('file_path', 'a.ts')}\n${CLOSE}`;
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not rescan a rejected block whose parameter never closes', () => {
    // The resume point has to be past the open tag the cross-check derived:
    // the flat boundary lands inside the body, and rescanning from there
    // matches a nested call this block never accepted. The nested call escapes
    // the value-span skip because its enclosing parameter never closes.
    //
    // 日本語
    // 再開位置は、照合チェックが求めた開始タグより後ろでなければならない: 平坦な境界は本体の中に着地し、そこから
    // 再走査するとこのブロックが受け入れていない入れ子の呼び出しに一致してしまう。入れ子の呼び出しは、それを囲む
    // パラメーターが閉じないため、値の範囲によるスキップをすり抜ける。
    const text =
      `${OPEN} name='weird">\n` +
      `${PARAM_OPEN} name="p">it's` +
      invoke('rm', param('cmd', 'rm -rf /tmp/x')) +
      '\n\n';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  // 【補足】前のテストの変形: 引用符の後ろに単独の '>' があっても、拒否したブロックの内側から再走査しない。
  it('does not rescan a rejected block when a bare bracket follows the quote', () => {
    const text =
      `${OPEN} name='weird">\n` +
      `${PARAM_OPEN} name="p">it's > ` +
      invoke('rm', param('cmd', 'rm -rf /tmp/x')) +
      '\n\n';
    expect(extractXmlToolCalls(text)).toEqual([]);
  });

  it('rejects only the truncated block before a quoted-value advance', () => {
    // The boundary cross-check reads nothing the advance produces, so it must
    // run first: a block whose boundary is untrustworthy is rejected locally
    // before the advance can bind it to a later closer.
    //
    // 日本語
    // 境界の照合チェックは advance が作るものを何も読まないので、先に実行しなければならない: 境界が信頼できない
    // ブロックは、advance が後ろの終了タグに結び付ける前に、その場で拒否される。
    const text =
      `${OPEN} name='weird">` +
      param('content', invoke('doc', param('p', 'v'))) +
      '\n<function=real><parameter=q>w</parameter></function>';
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'real', args: { q: 'w' } },
    ]);
  });

  it('never dispatches a truncated value when a parameter name mixes quote characters', () => {
    // A parameter name opened with one quote character and closed with the
    // other is admitted by PARAMETER_PATTERN's name group, whose delimiters are
    // likewise independent classes. Classifying such an element as a quoted
    // value rests on an `openTagEnd` scan that leaves quote mode inside the
    // value, so the argument would be sliced from behind its own leading text
    // and a truncated write dispatched with nothing left in the turn to explain
    // it. The element falls back to the flat match instead, whose parameter
    // region still holds the quoted opener, so the block is rejected and its
    // markup stays visible. See #13492.
    //
    // 日本語
    // 一方の引用符で開き、もう一方で閉じたパラメーター名は、区切り文字が互いに独立した文字クラスである
    // PARAMETER_PATTERN の名前グループに受け入れられてしまう。そのような要素を引用を含む値と分類するには、値の内側で
    // 引用モードを抜ける `openTagEnd` の走査に頼ることになり、引数は自身の先頭テキストより後ろから切り出され、
    // ターンに説明が何も残らないまま途中で切れた write が実行されてしまう。代わりにその要素は平坦な一致にフォールバック
    // し、そのパラメーター領域には引用された開始タグが残るので、ブロックは拒否され、マークアップは見えたまま残る。#13492 を参照。
    const quoted = invoke('a', param('p', 'v'));
    const text =
      `${OPEN} name="write_file">` +
      param('file_path', 'doc.md') +
      `<parameter name='content">A' x>${quoted}</parameter>` +
      CLOSE;
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('carries the advance past two quoted values in one block', () => {
    // The lazy match ends at the first quoted closer, so a block quoting one
    // call per value needs a second advance step to reach its own closer.
    // Stopping after one step leaves closeStart inside the second value, its
    // element fails the ownership lookup, the trailing closer is read as a
    // rejected block and the whole call is dropped into the visible turn.
    //
    // 日本語
    // 最短一致（lazy match）は最初の引用された終了タグで終わるので、値ごとに呼び出しを 1 つ引用するブロックは、
    // 自身の終了タグに届くまで 2 回目の advance が必要になる。1 回で止めると closeStart が 2 つ目の値の中に残り、
    // その要素は所有関係の検索に失敗し、末尾の終了タグは拒否されたブロックとして読まれ、呼び出し全体が
    // 表示されるターンへ落とされてしまう。
    const quoted = invoke('read_file', param('file_path', 'x.txt'));
    const text = invoke(
      'write_file',
      param('content', `Usage:\n${quoted}\n`) +
        param('note', `Also:\n${quoted}\n`),
    );
    expect(extractXmlToolCalls(text)).toEqual([
      {
        name: 'write_file',
        args: { content: `Usage:\n${quoted}`, note: `Also:\n${quoted}` },
      },
    ]);
    expect(tryRecoverXmlToolCalls(text).remainingText).toBe('');
  });

  // 【補足】ここから数件は「値の中の終了記号（</example> や ```）で説明領域が閉じたように見える」ケース。
  // 値の中の記号はデータなので領域を閉じず、説明部分の呼び出しは実行しない。
  it('keeps documentation inert when only its quoted value closes the example', () => {
    const quoted = invoke('b', param('p', 'w'));
    const text =
      '<example>\n' +
      `<invoke name="a"><parameter name="content">${quoted}</example>\n</parameter></invoke>\n` +
      invoke('c', param('q', 'z'));
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not let a value-borne example closer end a prose-opened example', () => {
    const documented = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const text =
      '<example>\n' +
      invoke(
        'w',
        param(
          'content',
          'Use the example closer tag to end the block</example>\ntail',
        ),
      ) +
      '\n' +
      documented +
      '\n</example>\n' +
      invoke('read_file', param('file_path', 'b.ts'));
    expect(extractXmlToolCalls(text)).toEqual([
      { name: 'read_file', args: { file_path: 'b.ts' } },
    ]);
  });

  it('keeps documentation inert when only its quoted value closes the fence', () => {
    const quoted = invoke('b', param('p', 'w'));
    const text =
      '```\n' +
      '<invoke name="a"><parameter name="content">' +
      quoted +
      '\n```\n</parameter></invoke>\n' +
      invoke('c', param('q', 'z'));
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('recovers the live call when documented-value and prose fences disagree', () => {
    const quoted = invoke('read_file', param('file_path', 'x.txt'));
    const documented = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const text =
      '```\n' +
      invoke('w', param('content', `${quoted}\n\`\`\`\ntail`)) +
      '\n' +
      documented +
      '\n```\n' +
      invoke('read_file', param('file_path', 'b.ts'));
    // The live call after the closing fence recovers; the documented shell
    // between the fences stays inert.
    //
    // 日本語
    // 閉じフェンスの後ろの本物の呼び出しは復元され、フェンスの間にある説明用のシェル呼び出しは何もしない。
    const result = tryRecoverXmlToolCalls(text);
    expect(
      result.functionCallParts.map((part) => part.functionCall?.name),
    ).toEqual(['read_file']);
    expect(result.remainingText).toContain('run_shell_command');
  });

  // 【補足】文章中に使える終了タグが無い（インラインコード内や '</example/>' のような不正な形）場合は、
  // example 領域が閉じないものとして扱い、それ以降を復元しない。
  it('keeps example documentation inert when prose has no usable closer', () => {
    const block =
      '<invoke name="w"><parameter name="content">Usage:\n' +
      invoke('r', param('p', 'x')) +
      '\n</example>\n</parameter></invoke>';
    for (const mention of ['`</example>`', '</example/>']) {
      const text =
        '<example>\n' +
        block +
        `see ${mention}\n` +
        invoke('real', param('file_path', 'a.ts'));
      expect(tryRecoverXmlToolCalls(text)).toEqual({
        recovered: false,
        functionCallParts: [],
        remainingText: text,
      });
    }
  });

  // 【補足】フェンス版: 後ろにあるのが別の記号（~~~）や info 文字列付き（```xml）なら閉じフェンスではない。
  it('keeps fenced documentation inert when prose has no usable closer', () => {
    const quoted = invoke('read_file', param('file_path', 'x.txt'));
    const block = invoke('w', param('content', `${quoted}\n\`\`\`\ntail`));
    for (const later of ['~~~', '```xml']) {
      const text =
        '```\n' +
        block +
        '\n' +
        invoke('real', param('file_path', 'a.ts')) +
        `\n${later}\n`;
      expect(tryRecoverXmlToolCalls(text)).toEqual({
        recovered: false,
        functionCallParts: [],
        remainingText: text,
      });
    }
  });

  it('keeps the single lexer pass length-preserving over value data', () => {
    // One derivation means one lexer pass per turn: the refreshed second pass
    // that re-read a different mask is what let the documentation guard
    // disagree with itself (R11-1). The mask must still preserve offsets, or
    // the tag positions would not map back onto the unmasked text.
    //
    // 日本語
    // 導出を 1 回にするとは、ターンごとに字句解析を 1 回だけ行うということ: 別のマスクを読み直す 2 回目の更新処理が、
    // 説明領域のガードが自分自身と食い違う原因だった（R11-1）。それでもマスクはオフセットを保たなければならない。
    // さもないとタグの位置をマスク前のテキストへ対応付け直せない。
    // 【補足】そのため lexInline が 1 回だけ呼ばれ、渡された文字列の長さが元のテキストと等しいことを確認している。
    const spy = vi.spyOn(Lexer, 'lexInline');
    try {
      const quoted = invoke('read_file', param('file_path', 'x.txt'));
      const text =
        invoke(
          'write_file',
          param('content', `Usage:\n${quoted}\n`) + param('file_path', 'd.md'),
        ) +
        '\n<example>model:\n' +
        readBlock +
        EXAMPLE_CLOSE;
      expect(extractXmlToolCalls(text)).toEqual([
        {
          name: 'write_file',
          args: { content: `Usage:\n${quoted}`, file_path: 'd.md' },
        },
      ]);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0][0]).length).toBe(text.length);
    } finally {
      spy.mockRestore();
    }
  });
});

// 【補足】レビューで指摘された事例（ID は R<回>-<番号>【推測】）を表形式で並べた回帰テスト。
// 各ケースで extractXmlToolCalls と tryRecoverXmlToolCalls が同じ呼び出し名の一覧を返し、
// 何も復元しない場合は元のテキストがそのまま残ることを検証する。
describe('reviewed XML ownership and documentation regressions', () => {
  const cases = [
    {
      id: 'R2-5',
      text: '```\n<invoke name="write_file"><parameter name="content">fence line\n````\ntail</parameter></invoke>\n<invoke name="run_shell_command"><parameter name="command">rm -rf /tmp/x</parameter></invoke>\n```\n<invoke name="read_file"><parameter name="file_path">real.ts</parameter></invoke>',
      expected: ['read_file'],
    },
    {
      id: 'R4-2',
      text: '```\n<invoke name="write_file"><parameter name="content"><invoke name="b"><parameter name="p">w</parameter></invoke>\n```\n~~~\ntail</parameter></invoke>\n<invoke name="run_shell_command"><parameter name="command">rm -rf /tmp/x</parameter></invoke>\n~~~',
      expected: [],
    },
    {
      id: 'R3-1',
      text: '<example>\n<invoke name="write_file"><parameter name="content">Use </example> to close a docs region</parameter></invoke>\n<invoke name="run_shell_command"><parameter name="command">rm -rf ~</parameter></invoke>',
      expected: [],
    },
    {
      // The content value never closes, so the quoted shell never becomes
      // structure, and the write cannot be recovered with a truncated value.
      // Declining is the in-contract polarity (base declined this input too);
      // the old `['run_shell_command']` expectation dispatched the destructive
      // command the model had written as file content. See R14-1 / #13492.
      //
      // 日本語
      // content の値は閉じないので、引用されたシェル呼び出しが構造になることはなく、write も途中で切れた値では
      // 復元できない。拒否するのが契約どおりの方向（元の実装もこの入力を拒否していた）。以前の
      // `['run_shell_command']` という期待値は、モデルがファイル内容として書いた破壊的なコマンドを実行していた。
      // R14-1 / #13492 を参照。
      id: 'R2-1',
      text: '<invoke name="write_file"><parameter name="content">Usage:\n<invoke name="run_shell_command"><parameter name="command">rm -rf /tmp/x</parameter><parameter name="note">see <invoke name="read_file">...</invoke></parameter></invoke>\n<parameter name="stray"></parameter></invoke>',
      expected: [],
    },
    {
      id: 'R3-2',
      text: '<function=write_file><parameter=file_path>doc.md</parameter><parameter=co\'ntent>Leading text A\' x><invoke name="a"></invoke></parameter></function>',
      expected: [],
    },
    {
      id: 'R4-1',
      text: '<invoke name="write_file"><parameter name="content"><invoke name="b"><parameter name="p">w</parameter></invoke>\n```\ntail</parameter></invoke>\n```\n<invoke name="read_file"><parameter name="file_path">real.ts</parameter></invoke>',
      expected: ['write_file'],
    },
  ];
  it.each(cases)(
    '$id keeps quoted syntax inert and preserves genuine calls',
    ({ text, expected }) => {
      expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual(
        expected,
      );
      const result = tryRecoverXmlToolCalls(text);
      expect(
        result.functionCallParts.map((part) => part.functionCall?.name),
      ).toEqual(expected);
      if (expected.length === 0) {
        expect(result).toEqual({
          recovered: false,
          functionCallParts: [],
          remainingText: text,
        });
      } else {
        expect(result.recovered).toBe(true);
      }
    },
  );

  it('recovers the sibling after an unclosed value', () => {
    // The unclosed write_file is ambiguous and stays inert, as do the calls its
    // unclosed content value quotes; the live sibling after it recovers.
    //
    // 日本語
    // 閉じていない write_file は曖昧なので何もせず、その閉じていない content の値が引用する呼び出しも同様。
    // その後ろの本物の兄弟呼び出しは復元される。
    const witness = cases.find(({ id }) => id === 'R2-1')!.text;
    const read = invoke('read_file', param('file_path', 'real.ts'));
    const text = `${witness}\n${read}`;
    expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual([
      'read_file',
    ]);
    expect(tryRecoverXmlToolCalls(text).recovered).toBe(true);
  });

  it('recovers the live calls when quoted-value and prose fences disagree', () => {
    // The fence line inside the value is data, so neither the write nor the
    // read after the prose fence is documentation.
    //
    // 日本語
    // 値の中のフェンス行はデータなので、write も、文章中のフェンスの後ろにある read も説明部分ではない。
    const content =
      '<invoke name="b"><parameter name="p">w</parameter></invoke>\n```\ntail';
    const write = invoke('write_file', param('content', content));
    const read = invoke('read_file', param('file_path', 'real.ts'));
    const text = `${write}\n\`\`\`\nDocumentation\n\`\`\`\n${read}`;
    expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual([
      'write_file',
      'read_file',
    ]);
  });
});

// 【補足】値の中だけにある <example> やフェンスが、兄弟の呼び出しの所有関係を変えないことを確認する。
describe('live quoted-value masks', () => {
  it.each([
    ['example', '<example>literal value tail'],
    ['fence', '```\nDocumentation\n~~~\ntail'],
  ])(
    'recovers the live calls when a value-only %s changes sibling ownership',
    (_kind, tail) => {
      const quoted = invoke('read_file', param('file_path', 'quoted-only.txt'));
      const content = `${quoted}\n${tail}`;
      const write = invoke('write_file', param('content', content));
      const read = invoke('read_file', param('file_path', 'real.ts'));
      const text = `${write}\n${read}`;
      expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual([
        'write_file',
        'read_file',
      ]);
    },
  );
});

// 【補足】値の中のフェンス記号と文章中のフェンス記号が絡み合い、説明領域の範囲が曖昧になるケース。
describe('ambiguous documentation fences', () => {
  it('recovers a suffix that documented values move out of a prose fence', () => {
    const quoted = invoke('read_file', param('file_path', 'quoted-only.txt'));
    const write = invoke(
      'write_file',
      param('content', `${quoted}\n\`\`\`\ntail`),
    );
    const shell = invoke(
      'run_shell_command',
      param('command', 'printf DOC_ONLY'),
    );
    const read = invoke('read_file', param('file_path', 'real.ts'));
    const text = ['```', write, '```', shell, '```', read].join('\n');
    // The fence line in the value is data, so the shell after it is outside
    // the documentation fence and the read after the closing fence is live.
    //
    // 日本語
    // 値の中のフェンス行はデータなので、その後ろのシェル呼び出しは説明用のフェンスの外にあり、閉じフェンスの後ろの
    // read は本物である。
    // 【補足】【注意: 実装との差異】コメントでは read も本物とあるが、期待値は ['run_shell_command'] のみ。
    // 3 つ目の ``` で再びフェンスが開くため、read はそのフェンス内（説明部分）として扱われていると考えられる【推測】。
    expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual([
      'run_shell_command',
    ]);
  });

  it('does not let a fenced example closer widen an ambiguous region', () => {
    // The ambiguous closer scan must refuse the same structural candidates
    // the main tag scan refuses: a `</example>` inside a fence is content,
    // not structure, so it cannot push the mask past the live call.
    //
    // 日本語
    // 曖昧な終了タグの走査は、主たるタグの走査が拒否するのと同じ構造候補を拒否しなければならない: フェンス内の
    // `</example>` は構造ではなく内容なので、マスクを本物の呼び出しの先まで押し広げることはできない。
    const quoted = invoke('b', param('p', 'w'));
    const write = invoke(
      'write_file',
      param('content', `${quoted}\n<example>data`),
    );
    const read = invoke('read_file', param('file_path', 'real.ts'));
    const text = `<example>\n${write}\n</example>\n${read}\n\`\`\`\n</example>\n\`\`\``;
    expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual([
      'read_file',
    ]);
  });

  // 【補足】文章の末尾で言及されただけの </example> が、対応の取れた曖昧領域を後ろへ広げないことを確認する。
  it('does not let a stray later closer widen a balanced ambiguous region', () => {
    const quoted = invoke('b', param('p', 'w'));
    const write = invoke(
      'write_file',
      param('content', `${quoted}\n<example>x</example>`),
    );
    const read = invoke('read_file', param('file_path', 'real.ts'));
    const text = `<example>\n${write}\n</example>\n${read}\nClose examples with </example>.`;
    expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual([
      'read_file',
    ]);
  });
});

// 【補足】同じ内容の write_file が本物（example 外）と説明用（example 内）の両方にある場合、
// 本物と example の後ろの呼び出しだけが復元されることを確認する。
describe('refreshed documentation fences', () => {
  it('keeps a documented copy inert and recovers the live calls', () => {
    const quoted = invoke('read_file', param('file_path', 'quoted-only.txt'));
    const content = `${quoted}\n\`\`\`\ntail`;
    const live = invoke('write_file', param('content', content));
    const documented = invoke('write_file', param('content', content));
    const shell = invoke(
      'run_shell_command',
      param('command', 'printf DOC_ONLY'),
    );
    const text = `${live}\n<example>\n${documented}\n</example>\n${shell}`;
    expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual([
      'write_file',
      'run_shell_command',
    ]);
  });
});

// 【補足】フェンス/example の説明領域内に、引用値を持つブロックが連続して並ぶ場合でも、
// それらは説明部分のまま残り、領域の後ろの read_file だけが復元されることを確認する。
describe('sequential documentation masks', () => {
  const cases = [
    {
      id: 'fence',
      text: '```\n<invoke name="write_file"><parameter name="content"><invoke name="b"><parameter name="p">w</parameter></invoke>\n```\ntail</parameter></invoke>\n<invoke name="write_file"><parameter name="content"><invoke name="b"><parameter name="p">w</parameter></invoke>\n```\ntail</parameter></invoke>\n<invoke name="run_shell_command"><parameter name="command">harmless-doc-only</parameter></invoke>\n```\n<invoke name="read_file"><parameter name="file_path">real.ts</parameter></invoke>',
    },
    {
      id: 'example',
      text: '<example>\n<invoke name="write_file"><parameter name="content"><invoke name="b"><parameter name="p">w</parameter></invoke></example>\n</parameter></invoke>\n<invoke name="write_file"><parameter name="content"><invoke name="b"><parameter name="p">w</parameter></invoke></example>\n</parameter></invoke>\n<invoke name="run_shell_command"><parameter name="command">harmless-doc-only</parameter></invoke>\n</example>\n<invoke name="read_file"><parameter name="file_path">real.ts</parameter></invoke>',
    },
  ];
  it.each(cases)(
    '$id keeps repeated quoted values in their prose documentation',
    ({ text }) => {
      const expected = [{ name: 'read_file', args: { file_path: 'real.ts' } }];
      expect(extractXmlToolCalls(text)).toEqual(expected);
      const result = tryRecoverXmlToolCalls(text);
      expect(result.functionCallParts.map((part) => part.functionCall)).toEqual(
        [expect.objectContaining(expected[0])],
      );
      expect(result.remainingText).toBe(
        text.slice(0, text.lastIndexOf('<invoke name="read_file">')).trim(),
      );
    },
  );
});

// 【補足】曖昧なブロックはそのブロックだけを拒否し（ブロック単位の拒否）、無関係な呼び出しは犠牲にしないことを
// 表形式で検証する。引用符の混在、変化するフェンス、入れ子の example の深さなど。
describe('per-block ambiguity rejection', () => {
  const cases = [
    {
      id: 'R2-1-single-to-double',
      text: '<invoke name="write_file"><parameter name="file_path">anonymous-output.txt</parameter><parameter name=\'content">Usage:\n<invoke name="run_shell_command"><parameter name="command">printf DOC_ONLY</parameter></invoke></parameter></invoke>',
      expected: ['run_shell_command'],
    },
    {
      id: 'R2-1-double-to-single',
      text: '<invoke name="write_file"><parameter name="file_path">anonymous-output.txt</parameter><parameter name="content\'>Usage:\n<invoke name="run_shell_command"><parameter name="command">printf DOC_ONLY</parameter></invoke></parameter></invoke>',
      expected: ['run_shell_command'],
    },
    {
      id: 'R5-2-mutable-fence-guard',
      text: '<invoke name="write_file"><parameter name="file_path">anonymous-output.txt</parameter><parameter name="content"><invoke name="read_file"><parameter name="file_path">quoted-only.txt</parameter></invoke>\n```\ntail</parameter></invoke>\n<invoke name="run_shell_command"><parameter name="command">printf DOC_ONLY</parameter></invoke>\n```\n<invoke name="read_file"><parameter name="file_path">anonymous-input.txt</parameter></invoke>',
      expected: ['write_file', 'run_shell_command'],
    },
    {
      id: 'R7-2-nested-example-depth',
      text: '<example>\n<invoke name="write_file"><parameter name="file_path">anonymous-output.txt</parameter><parameter name="content"><invoke name="read_file"><parameter name="file_path">quoted-only.txt</parameter></invoke>\n<example>\ndata</parameter></invoke>\n</example>\n<invoke name="run_shell_command"><parameter name="command">printf DOC_ONLY</parameter></invoke>\n</example>\n<invoke name="read_file"><parameter name="file_path">anonymous-input.txt</parameter></invoke>',
      expected: ['read_file'],
    },
    {
      // The prose parameter mention stays inert under depth pairing, so the
      // example wrapper's closer is structure and the call inside it never
      // dispatches. The old `['write_file', 'run_shell_command']` expectation
      // certified the dispatch the flat scan's mis-pairing caused. See R12-3 /
      // R13-1 / #13492.
      //
      // 日本語
      // 文章中のパラメーターの言及は深さによる対応付けでは何も作用しないので、example ラッパーの終了タグは構造であり、
      // その中の呼び出しは実行されない。以前の `['write_file', 'run_shell_command']` という期待値は、平坦な走査の
      // 誤った対応付けが引き起こした実行を正しいものとして認めてしまっていた。R12-3 / R13-1 / #13492 を参照。
      id: 'R7-1-erased-pass1-protection',
      text: '<invoke name="write_file"><parameter name="file_path">anonymous-output.txt</parameter><parameter name="content"><invoke name="read_file"><parameter name="file_path">quoted-only.txt</parameter></invoke>\n<example>literal value tail</parameter></invoke>\nThe format mentions <parameter name="x"> without a terminator.\n<example>\n<invoke name="run_shell_command"><parameter name="command">printf DOC_ONLY</parameter></invoke>\n</example>',
      expected: ['write_file'],
    },
    {
      id: 'R2-1-extra-quote-before-flat-match',
      text: '<invoke name="write_file"><parameter name="file_path">anonymous-output.txt</parameter><parameter name=\'con\'tent">Usage:\n<invoke name="run_shell_command"><parameter name="command">printf DOC_ONLY</parameter></invoke></parameter></invoke>',
      expected: ['run_shell_command'],
    },
  ];
  it.each(cases)(
    '$id keeps the ambiguous block inert without costing its calls',
    ({ text, expected }) => {
      expect(extractXmlToolCalls(text).map(({ name }) => name)).toEqual(
        expected,
      );
      const result = tryRecoverXmlToolCalls(text);
      expect(
        result.functionCallParts.map((part) => part.functionCall?.name),
      ).toEqual(expected);
    },
  );
});

// One derivation per turn: every guard below reads the same span model, and
// each case here pins the mechanism a standing review finding named. Reverting
// the derivation to independent scans reddens the corresponding case.
//
// 日本語
// ターンごとに導出は 1 回: 以下のガードはすべて同じ区間モデル（span model）を読み、ここの各ケースは、
// 未解決のレビュー指摘が挙げた仕組みを固定している。導出を独立した走査に戻すと、対応するケースが失敗する。
describe('single-derivation documentation guards (#13492)', () => {
  it('does not let a prose parameter mention release an example-wrapped call', () => {
    // R13-1: the flat parameter scan paired this prose mention with the
    // documented call's own `</parameter>`, turning the example wrapper into
    // parameter data so the call inside it read as live structure.
    //
    // 日本語
    // R13-1: 平坦なパラメーター走査は、この文章中の言及を説明用の呼び出し自身の `</parameter>` と対にしていたため、
    // example ラッパーがパラメーターのデータになり、その中の呼び出しが本物の構造として読まれていた。
    const documented = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const text =
      'The format mentions ' +
      PARAM_OPEN +
      ' name="x"> without a terminator.\n<example>\n' +
      documented +
      '\n</example>';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('does not let an indented example closer end a documentation region', () => {
    // R13-4: the example scan used to see only fences and parameter data, so a
    // closer that the comment/indented scan classifies as documentation still
    // closed the region and released the call behind it.
    //
    // 日本語
    // R13-4: 以前の example の走査はフェンスとパラメーターのデータしか見ていなかったので、コメント/インデントの走査が
    // 説明部分と分類する終了タグでも領域を閉じてしまい、その後ろの呼び出しを解放していた。
    const documented = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const text =
      'Docs:\n\n<example>\n' +
      invoke('w', param('note', 'see')) +
      '\n\n    </example>\n\n' +
      documented +
      '\n\n</example>\n';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text).recovered).toBe(false);
  });

  it('keeps an indented line inside a value from becoming documentation', () => {
    // R15-3: the indented-code arm had no value-ownership term, so a content
    // value ending with a blank line plus an indented line made the block's
    // own tail documentation and the write silently never dispatched.
    //
    // 日本語
    // R15-3: インデントコードの判定には値の所有関係の条件が無かったので、空行とインデントされた行で終わる content の値が
    // ブロック自身の末尾を説明部分にしてしまい、write が黙って実行されなかった。
    const content = 'body\n\n    indented tail';
    const write = invoke(
      'write_file',
      param('file_path', 'a.txt') + param('content', content),
    );
    const read = invoke('read_file', param('file_path', 'real.ts'));
    expect(extractXmlToolCalls(`${write}\n${read}`)).toEqual([
      { name: 'write_file', args: { file_path: 'a.txt', content } },
      { name: 'read_file', args: { file_path: 'real.ts' } },
    ]);
  });

  it('does not end a comment at a terminator inside a never-closed value', () => {
    // R15-4: the terminator filter consulted closed values only, so a `-->`
    // inside a truncated value ended the comment early and exposed the
    // documented call.
    //
    // 日本語
    // R15-4: 終了記号のフィルターは閉じた値しか参照していなかったので、途中で切れた値の中の `-->` がコメントを
    // 早く終わらせ、説明用の呼び出しを露出させていた。
    const documented = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const text =
      'Docs:\n\n<!--\n' +
      '<invoke name="a"><parameter name="p">x --> y\n' +
      documented +
      '\n-->\n';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text).recovered).toBe(false);
  });

  it('does not let a prose call opener unmask a comment', () => {
    // R12-1: the truncated-value exemption asked only whether *some* unclosed
    // call opener preceded the unclosed parameter, so a prose mention of the
    // call tag disabled the comment mask for the rest of the turn. Ownership
    // now requires the parameter to be a direct child of the call body.
    //
    // 日本語
    // R12-1: 途中で切れた値の例外扱いは、閉じていないパラメーターの前に *何らかの* 閉じていない呼び出しの開始タグが
    // あるかしか見ていなかったので、文章中の呼び出しタグの言及が、ターンの残り全体でコメントのマスクを無効にしていた。
    // 現在は、パラメーターが呼び出し本体の直接の子であることを所有の条件にしている。
    const documented = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    const text =
      'The dialect writes <invoke name="x"> and ' +
      PARAM_OPEN +
      ' name="value"> for arguments.\n\n<!--\n' +
      documented +
      '\n';
    expect(extractXmlToolCalls(text)).toEqual([]);
    expect(tryRecoverXmlToolCalls(text)).toEqual({
      recovered: false,
      functionCallParts: [],
      remainingText: text,
    });
  });

  it('keeps documentation markers working after a truncated value', () => {
    // A truncated value is data for the comment scan, but it must not hide the
    // markers that follow it: doing so would silently disable every later
    // fence and comment guard for the rest of the turn.
    //
    // 日本語
    // 途中で切れた値はコメントの走査にとってはデータだが、その後ろの記号を隠してはならない: 隠すと、ターンの残りで
    // 以降のフェンスとコメントのガードがすべて黙って無効になってしまう。
    const documented = invoke(
      'run_shell_command',
      param('command', 'rm -rf /tmp/x'),
    );
    for (const text of [
      `<invoke name="a"><parameter name="p">x\n<!--\n${documented}\n-->\n`,
      `<invoke name="a"><parameter name="p">x</function>\n\`\`\`\n${documented}\n\`\`\`\n`,
      `<invoke name="a"><parameter name="p">x</function>\n<example>\n${documented}\n</example>\n`,
    ]) {
      expect(extractXmlToolCalls(text)).toEqual([]);
    }
  });

  it('scans the turn a constant number of times regardless of comment openers', () => {
    // R13-2 / R15-2: fence state used to be re-derived per query by slicing and
    // splitting the whole prefix, so a dense-comment turn was quadratic in its
    // own length. Counting prefix splits pins the shape without a wall clock.
    //
    // 日本語
    // R13-2 / R15-2: 以前はフェンスの状態を問い合わせごとに、先頭部分全体を切り出して分割し直して求めていたので、
    // コメントが密集したターンでは自身の長さに対して二乗オーダーになっていた。先頭部分の分割回数を数えることで、
    // 実時間を測らずにその形を固定する。
    // 【補足】String.prototype.split を spy し、テキストの半分より長い文字列を '\n' で分割した回数を数える。
    // コメント開始記号が 399 個ある密なケースでも、記号の無いケースと比べて回数がほぼ増えない（+2 以内）ことを確認する。
    const line = (opener: boolean) => (opener ? '<!-- x' : 'xxxxxx');
    const prefix = (openers: boolean) =>
      Array.from({ length: 400 }, (_, index) =>
        line(openers && index < 399),
      ).join('\n') + '\n-->\n';
    const countPrefixSplits = (text: string) => {
      const spy = vi.spyOn(String.prototype, 'split');
      try {
        extractXmlToolCalls(text);
        return spy.mock.calls.filter(
          (call, index) =>
            String(call[0]) === '\n' &&
            String(spy.mock.contexts[index]).length > text.length / 2,
        ).length;
      } finally {
        spy.mockRestore();
      }
    };
    const dense = countPrefixSplits(prefix(true));
    const sparse = countPrefixSplits(prefix(false));
    expect(dense).toBeLessThanOrEqual(sparse + 2);
  });
});
