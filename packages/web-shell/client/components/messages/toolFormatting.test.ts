// 【補足】このファイルの役割: toolFormatting.ts（チャット画面のツール呼び出しカードに出す名前・説明文・
// 結果要約・JSON 整形などの表示用関数群）の単体テスト。
// 主な観点:
// - 表示名: CLI（ターミナル版 UI）と同じ表示名になるか、中国語などに翻訳されるか。
// - 説明文: デーモンが付けた title / 引数から説明文を作り、絶対パスをワークスペース相対に短縮するか。
// - 安全性: 制御文字や Unicode の双方向制御文字を可視化して、画面表示の偽装を防ぐか。
// - 結果要約: grep / glob / read_file / advisor などの結果を 1 行に要約できるか。
// - JSON 整形: 記録された値を書き換えずに安全に整形できる場合だけ整形するか。
// - サブエージェント: 詳細画面を開けない理由（作成中/失敗/キャンセル）を正しく判定するか。
import { describe, expect, it } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import {
  EXPANDED_TOOL_PAYLOAD_LENGTH,
  extractRawOutputText,
  formatJsonPayload,
  formatToolDisplayName,
  getAgentCurrentToolHint,
  getSubagentDetailsUnavailableReason,
  getToolDescription,
  getToolResultSummary,
  getToolSummaryDescription,
  localizeToolDisplayName,
  sanitizeControlChars,
  TOOL_DISPLAY_NAMES,
} from './toolFormatting';
import { getTranslator } from '../../i18n';

// 【補足】テスト用のツール呼び出し（ACPToolCall）を作るヘルパー。既定は完了済みの read_file で、
// テストごとに必要な項目（toolName / title / args / rawOutput など）だけを上書きする。
function tool(overrides: Partial<ACPToolCall>): ACPToolCall {
  return {
    callId: 'call-1',
    toolName: 'read_file',
    status: 'completed',
    ...overrides,
  };
}

describe('toolFormatting', () => {
  // 【補足】ユーザーが直接打ったシェルコマンド（'shell'）と、LLM が呼ぶシェルツール（'run_shell_command'）とで
  // CLI と同じく別の表示名になること。
  it('matches CLI-style user shell command display names', () => {
    expect(formatToolDisplayName('shell')).toBe('Shell Command');
    expect(formatToolDisplayName('run_shell_command')).toBe('Shell');
  });

  // 【補足】ツールの引数や出力に含まれる制御文字を `\r` や `\u001b` のような見える文字列に置き換える処理の検証。
  // 生のまま表示すると、キャリッジリターンでの上書きや ANSI エスケープで表示内容を偽装できてしまう。
  describe('sanitizeControlChars', () => {
    it('escapes bare C0 controls (CR, BS, BEL, ESC, DEL) to visible text', () => {
      expect(sanitizeControlChars('a\rb')).toBe('a\\rb');
      expect(sanitizeControlChars('a\bb')).toBe('a\\bb');
      expect(sanitizeControlChars('a\x07b')).toBe('a\\u0007b'); // BEL （ベル文字）
      expect(sanitizeControlChars('a\x1bb')).toBe('a\\u001bb'); // ESC （エスケープ文字）
      expect(sanitizeControlChars('a\x7fb')).toBe('a\\u007fb'); // DEL （削除文字）
    });

    // 【補足】ANSI の色指定シーケンスは先頭の ESC が可視化されるので、色が付かずただの文字列として見えること。
    it('neutralizes an ANSI color sequence via its ESC byte', () => {
      expect(sanitizeControlChars('\x1b[31mred\x1b[0m')).toBe(
        '\\u001b[31mred\\u001b[0m',
      );
    });

    // 【補足】タブと改行は正当な書式なので変換しないこと（変換しすぎると通常の出力が読みにくくなる）。
    it('leaves ordinary text, tabs, and newlines untouched', () => {
      expect(sanitizeControlChars('git log --oneline')).toBe(
        'git log --oneline',
      );
      expect(sanitizeControlChars('a\tb\nc')).toBe('a\tb\nc');
    });

    it('escapes Unicode bidi embedding/isolate controls', () => {
      // RLO/LRE (U+202A–202E) and LRI/PDI (U+2066–2069) can visually reorder
      // a filename to spoof its extension (mirrors the CLI-side coverage).
      // RLO/LRE（U+202A〜202E）や LRI/PDI（U+2066〜2069）は、ファイル名の表示順を視覚的に入れ替えて
      // 拡張子を偽装できる（CLI 側のテストと同じ範囲を検証している）。
      // 【補足】例: "photo\u202Egpj.exe" は画面上 "photoexe.jpg" のように見えてしまう。
      expect(sanitizeControlChars('a\u202eb')).toBe('a\\u202eb');
      expect(sanitizeControlChars('a\u202ab')).toBe('a\\u202ab');
      expect(sanitizeControlChars('a\u2066b')).toBe('a\\u2066b');
      expect(sanitizeControlChars('a\u2069b')).toBe('a\\u2069b');
    });
  });

  // 【補足】Web 取得ツールは呼び名の揺れ（web_fetch / webFetch / fetch）があっても同じ表示名に揃えること。
  it('normalizes web fetch display names', () => {
    expect(formatToolDisplayName('web_fetch')).toBe('WebFetch');
    expect(formatToolDisplayName('webFetch')).toBe('WebFetch');
    expect(formatToolDisplayName('fetch')).toBe('WebFetch');
  });

  // 【補足】ユーザーが直接打ったシェルコマンドでは、作業ディレクトリ（[in ...]）を説明文に付けないこと。
  it('does not show the cwd for user shell commands', () => {
    expect(
      getToolDescription(
        tool({
          toolName: 'shell',
          args: { command: 'pwd', directory: '/workspace/project' },
        }),
        '/workspace/project',
      ),
    ).toBe('pwd');
  });

  // 【補足】生成 UI（Generated UI）の MCP ツールは、プロトコル名を繰り返すだけの title ではなく、
  // 引数のカードタイトル（'Bill splitter'）を説明文にし、表示名は「Interactive view」（中国語では「交互视图」）にすること。
  it('names Generated UI calls by their card title', () => {
    const call = tool({
      toolName: 'mcp__generated-ui__generated_ui_show',
      title:
        'mcp__generated-ui__generated_ui_show ToolCall: mcp__generated-ui__generated_ui_show',
      args: { title: 'Bill splitter', summary: 'Each pays 154.' },
    });
    expect(getToolDescription(call)).toBe('Bill splitter');
    expect(localizeToolDisplayName(call.toolName, getTranslator('en'))).toBe(
      'Interactive view',
    );
    expect(localizeToolDisplayName(call.toolName, getTranslator('zh-CN'))).toBe(
      '交互视图',
    );
  });

  // 【補足】デーモンが付けた title（"ReadFile: README.md"）があれば、先頭のツール名を除いた部分を説明文に使うこと。
  it('uses the daemon title description when present', () => {
    expect(
      getToolDescription(
        tool({
          title: 'ReadFile: README.md',
          args: { file_path: '/workspace/project/README.md' },
        }),
        '/workspace/project',
      ),
    ).toBe('README.md');
  });

  // 【補足】引数が空の MCP ツールでは、title の末尾に ": {}" が付いて見苦しいので取り除く処理の表形式テスト。
  // ただし取り除くのは「引数が空と確認でき」「title のツール名・サーバー名が実際の toolName と一致する」場合だけ。
  // 正規化済み（末尾ハッシュ付き）のツール名も一致とみなす。文章の一部に "{}" が含まれる場合や、
  // 引数が空でない・不明な場合、MCP 以外のツールでは title をそのまま残すことを確認する。
  // `$name` はテスト名に各ケースの name を埋め込む vitest の書式。toolName 省略時は 'mcp__sample__ping'。
  it.each([
    { name: 'bare empty-object title', title: '{}', args: {}, expected: '' },
    {
      name: 'trimmed empty-object title',
      title: '  {}  ',
      args: {},
      expected: '',
    },
    {
      name: 'MCP display-name prefix',
      title: 'ping (sample MCP Server): {}',
      args: {},
      expected: 'ping (sample MCP Server)',
    },
    {
      name: 'provider-normalized MCP server key',
      title: 'ask_question (mcp.deepwiki.com MCP Server): {}',
      toolName: 'mcp__mcp_deepwiki_com__ask_question_0gk4gom',
      args: {},
      expected: 'ask_question (mcp.deepwiki.com MCP Server)',
    },
    {
      name: 'mismatched MCP tool name',
      title: 'ping (sample MCP Server): {}',
      toolName: 'mcp__sample__ping_other',
      args: {},
      expected: 'ping (sample MCP Server): {}',
    },
    {
      name: 'provider-normalized overlength MCP server key',
      title:
        'list_pull_request_review_comments (github-enterprise.internal.example.com MCP Server): {}',
      toolName:
        'mcp__github-enterprise_internal_example_com__list_pull__031yve4',
      args: {},
      expected:
        'list_pull_request_review_comments (github-enterprise.internal.example.com MCP Server)',
    },
    {
      name: 'meaningful title',
      title: 'Check server health',
      args: {},
      expected: 'Check server health',
    },
    {
      name: 'prose ending in an empty object',
      title: 'Expected response: {}',
      args: {},
      expected: 'Expected response: {}',
    },
    {
      name: 'nonempty input with a {} title',
      title: '{}',
      args: { target: 'health' },
      expected: '{}',
    },
    {
      name: 'prose containing an MCP display name',
      title: 'Expected response from ping (sample MCP Server): {}',
      args: {},
      expected: 'Expected response from ping (sample MCP Server): {}',
    },
    {
      name: 'missing input with a {} title',
      title: '{}',
      args: undefined,
      expected: '{}',
    },
    {
      name: 'non-MCP tool',
      toolName: 'custom_tool',
      title: '{}',
      args: {},
      expected: '{}',
    },
  ])(
    'renders the expected transcript description: $name',
    ({ toolName = 'mcp__sample__ping', title, args, expected }) => {
      const call = tool({ toolName, title, args });
      expect(getToolDescription(call)).toBe(expected);
      expect(getToolSummaryDescription(call)).toBe(expected);
    },
  );

  // 【補足】title に含まれる絶対パスも、ワークスペース配下ならワークスペース相対に短縮すること。
  it('normalizes absolute paths from daemon title descriptions', () => {
    expect(
      getToolDescription(
        tool({
          title: 'ReadFile  /workspace/project/README.md',
          args: { file_path: '/workspace/project/README.md' },
        }),
        '/workspace/project',
      ),
    ).toBe('README.md');
  });

  // 【補足】すでに相対パス・省略記号付きパス・~ 始まり・文章・grep の説明・URL になっている説明文は、
  // パス短縮の処理で '/' 区切りを壊さず、そのまま表示すること（誤ってベース名だけに削らないこと）。
  it.each([
    'packages/web-shell/client/messageTypes.ts (lines 161-200)',
    'packages/.../MessageList.dom.test.tsx (lines 277-298)',
    './src/index.ts',
    '../src/index.ts',
    '~/project/src/index.ts',
    'Writing to src/index.ts',
    "'TODO' in path 'src/components' (filter: '**/*.ts')",
    'https://example.com/docs/index.html',
  ])('preserves separators in title description %s', (description) => {
    const call = tool({ title: `ReadFile: ${description}` });
    expect(getToolDescription(call, '/workspace/project')).toBe(description);
    expect(getToolSummaryDescription(call, '/workspace/project')).toBe(
      description,
    );
  });

  it.each([
    ["'/workspace/project/src/index.ts'", "'src/index.ts'"],
    ['"/workspace/project/src/index.ts"', '"src/index.ts"'],
    ['(/workspace/project/src/index.ts)', '(src/index.ts)'],
    ['C:/workspace/project/src/index.ts', 'index.ts'],
  ])('normalizes an embedded absolute path %s', (path, expected) => {
    // 【補足】文章中にクォートや括弧で埋め込まれた絶対パスも短縮されること。ワークスペース外
    // （Windows 形式の C:/...）はワークスペース相対にできないのでベース名（index.ts）だけになる。
    expect(
      getToolDescription(
        tool({ title: `Writing to ${path}` }),
        '/workspace/project',
      ),
    ).toBe(`Writing to ${expected}`);
  });

  // 【補足】title が無いときは引数 file_path から説明文を作り、ワークスペース相対パスにすること。
  it('falls back to a workspace-relative file path', () => {
    expect(
      getToolDescription(
        tool({ args: { file_path: '/workspace/project/src/index.ts' } }),
        '/workspace/project',
      ),
    ).toBe('src/index.ts');
  });

  // 【補足】ファイルがワークスペース外にある場合は、長い絶対パスではなくファイル名（basename）だけを表示すること。
  it('falls back to the basename when workspace cwd does not match', () => {
    expect(
      getToolDescription(
        tool({
          args: {
            file_path:
              '/Users/ytahdn/Documents/Codes/alishu/qwen-code/README.md',
          },
        }),
        '/Users/ytahdn/Documents/Codes/qwen/qwen-code',
      ),
    ).toBe('README.md');
  });

  it('normalizes absolute paths embedded in title descriptions', () => {
    expect(
      getToolDescription(
        tool({
          title: 'WriteFile: Writing to /workspace/project/src/index.ts',
          toolName: 'write_file',
        }),
        '/workspace/project',
      ),
    ).toBe('Writing to src/index.ts');
  });

  // 【補足】grep / glob は引数から CLI と同じ形式の説明文（'パターン' in path 'パス' (filter: ...)）を作ること。
  it('matches CLI-style grep fallback descriptions', () => {
    expect(
      getToolDescription(
        tool({
          toolName: 'grep_search',
          args: {
            pattern: 'TODO',
            path: '/workspace/project/src',
            glob: '*.ts',
          },
        }),
        '/workspace/project',
      ),
    ).toBe("'TODO' in path '/workspace/project/src' (filter: '*.ts')");
  });

  it('matches CLI-style glob fallback descriptions', () => {
    expect(
      getToolDescription(
        tool({
          toolName: 'glob',
          args: { pattern: '**/*.ts', path: '/Users/ytahdn/.qwen' },
        }),
        '/workspace/project',
      ),
    ).toBe("'**/*.ts' in path '/Users/ytahdn/.qwen'");
  });

  // 【補足】ここから結果要約（getToolResultSummary）のテスト。glob は出力の行数からファイル件数を、
  // grep_search は一致行数を CLI と同じ文言で要約すること。
  it('matches CLI-style glob result summaries', () => {
    expect(
      getToolResultSummary(
        tool({
          toolName: 'glob',
          rawOutput: '/Users/ytahdn/.qwen/settings.json\n',
        }),
      ),
    ).toBe('Found 1 matching file(s)');
  });

  it('matches CLI-style grep_search result summaries', () => {
    expect(
      getToolResultSummary(
        tool({
          toolName: 'grep_search',
          rawOutput: 'src/a.ts:1:TODO\nsrc/b.ts:2:TODO\n',
        }),
      ),
    ).toBe('2 result(s)');
  });

  // 【補足】ツール側がすでに要約文（returnDisplay。例 "Found 2 matches"）を返している場合は、
  // それを行として数え直さずそのまま使うこと（切り詰め表記・0 件の文言も含む）。
  it('keeps grep_search returnDisplay summaries unchanged', () => {
    expect(
      getToolResultSummary(
        tool({
          toolName: 'grep_search',
          rawOutput: 'Found 2 matches',
        }),
      ),
    ).toBe('Found 2 matches');

    expect(
      getToolResultSummary(
        tool({
          toolName: 'grep_search',
          rawOutput: 'Found 1 match',
        }),
      ),
    ).toBe('Found 1 match');
  });

  it('keeps truncated grep_search returnDisplay summaries unchanged', () => {
    expect(
      getToolResultSummary(
        tool({
          toolName: 'grep_search',
          rawOutput: 'Found 12 matches (truncated)',
        }),
      ),
    ).toBe('Found 12 matches (truncated)');
  });

  it('keeps empty grep_search returnDisplay summaries unchanged', () => {
    expect(
      getToolResultSummary(
        tool({
          toolName: 'grep_search',
          rawOutput: 'No matches found',
        }),
      ),
    ).toBe('No matches found');
  });

  // 【補足】詳細な content（LLM に返した全文）があっても、要約には短い returnDisplay を優先すること。
  it('prefers grep_search returnDisplay when content is also present', () => {
    expect(
      getToolResultSummary(
        tool({
          toolName: 'grep_search',
          rawOutput: 'Found 2 matches',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: 'Found 2 matches for pattern "TODO" in path "./":\n---\nsrc/a.ts:1:TODO\nsrc/b.ts:2:TODO',
              },
            },
          ],
        }),
      ),
    ).toBe('Found 2 matches');
  });

  it('prefers empty grep_search returnDisplay when content is also present', () => {
    expect(
      getToolResultSummary(
        tool({
          toolName: 'grep_search',
          rawOutput: 'No matches found',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: 'No matches found for pattern "TODO" in path "./".',
              },
            },
          ],
        }),
      ),
    ).toBe('No matches found');
  });

  // 【補足】シェルツールの説明文は CLI と同じく「コマンド [in 相対ディレクトリ] [timeout: ミリ秒]」の形式になること。
  it('matches CLI-style shell fallback descriptions', () => {
    expect(
      getToolDescription(
        tool({
          toolName: 'run_shell_command',
          args: {
            command: 'npm test',
            directory: '/workspace/project/packages/web-shell',
            timeout: 1000,
          },
        }),
        '/workspace/project',
      ),
    ).toBe('npm test [in packages/web-shell] [timeout: 1000ms]');
  });

  // 【補足】LLM が付けた説明（引数 description）があれば、コマンドの後ろに括弧書きで付けること。
  it('includes shell descriptions in fallback descriptions', () => {
    expect(
      getToolDescription(
        tool({
          toolName: 'run_shell_command',
          args: {
            command: 'cat ~/.qwen/settings.json',
            description: '查看 ~/.qwen/settings.json 文件内容',
          },
        }),
      ),
    ).toBe('cat ~/.qwen/settings.json (查看 ~/.qwen/settings.json 文件内容)');
  });

  // 【補足】description が空白だけ・数値・オブジェクトなど不正な値なら無視し、ファイルパスだけを表示すること。
  // 引数は LLM が生成するため型が保証されず、こうした値でも表示が壊れないようにする。
  it('ignores blank or non-string file descriptions', () => {
    for (const description of ['   ', 42, {}]) {
      expect(
        getToolDescription(
          tool({
            toolName: 'read_file',
            args: { file_path: 'src/orders.ts', description },
          }),
        ),
      ).toBe('src/orders.ts');
    }
  });

  // 【補足】要約用（getToolSummaryDescription）ではシェルの意味的な説明（description）だけを使い、
  // 通常の説明文（getToolDescription）では title 由来のコマンド全体を表示すること。
  it('uses semantic shell descriptions for summaries', () => {
    const shellTool = tool({
      toolName: 'run_shell_command',
      title:
        'Shell: dataworks-infra workspace list [timeout: 30000ms] (查询用户工作空间列表)',
      args: {
        command: 'dataworks-infra workspace list',
        description: '查询用户工作空间列表',
        timeout: 30000,
      },
    });

    expect(getToolSummaryDescription(shellTool)).toBe('查询用户工作空间列表');
    expect(getToolDescription(shellTool)).toBe(
      'dataworks-infra workspace list [timeout: 30000ms] (查询用户工作空间列表)',
    );
  });

  // 【補足】description が無ければ要約にはコマンドを使うが、タイムアウトの表記は付けないこと。
  it('falls back to shell commands in summaries without timeout metadata', () => {
    expect(
      getToolSummaryDescription(
        tool({
          toolName: 'run_shell_command',
          args: {
            command: 'npm test',
            timeout: 1000,
          },
        }),
      ),
    ).toBe('npm test');
  });

  // 【補足】Skill ツールは引数 skill（スキル名）を説明文にすること。
  it('describes skill calls from raw input', () => {
    expect(
      getToolDescription(
        tool({
          toolName: 'skill',
          args: {
            skill: 'qc-helper',
            args: 'weather in Hangzhou next 5 days',
          },
        }),
      ),
    ).toBe('qc-helper');
  });

  // 【補足】read_file の結果は内容ではなく行数で要約すること（ファイル全文を要約欄に出さないため）。
  it('summarizes read_file rawOutput by line count', () => {
    expect(
      getToolResultSummary(
        tool({
          rawOutput: '# Title\n\nBody',
        }),
      ),
    ).toBe('3 line(s)');
  });

  // 【補足】Advisor（別モデルによる助言）ツールの自由形式の助言は、JSON の外枠を外して本文だけを取り出すこと。
  it('extracts free-form Advisor advice without JSON wrappers', () => {
    expect(
      extractRawOutputText({
        type: 'advisor_advice',
        model: 'advisor-model',
        text: 'Check the retry boundary.',
      }),
    ).toBe('Check the retry boundary.');
  });

  // 【補足】構造化された Advisor のレビュー結果は、項目ごとの見出し付き Markdown に変換し、
  // 要約には結論（verdict）を使うこと。
  it('formats structured Advisor output as readable markdown', () => {
    const advisor = tool({
      toolName: 'advisor',
      rawOutput: {
        type: 'advisor_review',
        verdict: 'Sound approach.',
        risks: 'Retry handling is unclear.',
        missingEvidence: 'No integration result.',
        recommendation: 'Run the integration test.',
      },
    });

    expect(extractRawOutputText(advisor.rawOutput)).toContain(
      '## Verdict\nSound approach.',
    );
    expect(getToolResultSummary(advisor)).toBe('Sound approach.');
  });

  // 【補足】長いコマンドでも 1 行分で切らず全文を保持すること（折りたたみ時の省略は CSS が行う）。
  it('keeps long shell commands in full instead of capping at one line', () => {
    const command = `echo ${'a'.repeat(200)}`;
    expect(
      getToolDescription(
        tool({ toolName: 'run_shell_command', args: { command } }),
      ),
    ).toBe(command);
  });

  // 【補足】ただし数千文字を超える異常な長さは上限で切り詰め、末尾を '...' にすること（DOM の肥大化防止）。
  it('still bounds a pathologically long description', () => {
    const result = getToolDescription(
      tool({
        toolName: 'run_shell_command',
        args: { command: 'x'.repeat(5000) },
      }),
    );
    expect(result.length).toBeLessThan(5000);
    expect(result.endsWith('...')).toBe(true);
  });

  // 【補足】ツール表示名の翻訳（i18n）の検証。getTranslator(言語) で得た翻訳関数 t を渡して使う。
  describe('localizeToolDisplayName', () => {
    it('translates known tool names in Chinese', () => {
      const t = getTranslator('zh-CN');
      expect(localizeToolDisplayName('todo_write', t)).toBe('任务清单');
      expect(localizeToolDisplayName('run_shell_command', t)).toBe('运行命令');
      expect(localizeToolDisplayName('read_file', t)).toBe('读取文件');
      expect(localizeToolDisplayName('agent', t)).toBe('智能体');
    });

    // 【補足】LSP のような略語は中国語でも英語のまま表示すること。
    it('keeps acronyms in English', () => {
      const t = getTranslator('zh-CN');
      expect(localizeToolDisplayName('lsp', t)).toBe('LSP');
    });

    // 【補足】grep 系の別名（grep / grep_search / search）がすべて同じ訳語になること。
    it('localizes grep tool aliases in Chinese', () => {
      const t = getTranslator('zh-CN');
      expect(localizeToolDisplayName('grep', t)).toBe('搜索内容');
      expect(localizeToolDisplayName('grep_search', t)).toBe('搜索内容');
      expect(localizeToolDisplayName('search', t)).toBe('搜索内容');
      expect(localizeToolDisplayName('glob', t)).toBe('查找文件');
    });

    // 【補足】翻訳が無い言語（ここでは英語）では TOOL_DISPLAY_NAMES の英語表示名を使うこと。
    it('falls back to the English display name when the locale has no entry', () => {
      const t = getTranslator('en');
      expect(localizeToolDisplayName('todo_write', t)).toBe('TodoList');
      expect(localizeToolDisplayName('grep_search', t)).toBe('Grep');
    });

    // 【補足】表示名マップにも翻訳にも無い未知のツールは、内部名（wire name）をそのまま表示すること。
    it('falls back to the raw wire name for unknown tools', () => {
      expect(
        localizeToolDisplayName('mystery_tool', getTranslator('zh-CN')),
      ).toBe('mystery_tool');
    });

    // 【補足】表示名マップの全ツールに中国語訳があること。訳が英語表示名と同じなら翻訳漏れとみなす
    // （翻訳漏れはエラーにならず英語が表示されるだけなので、テストで検出する）。
    it('has a zh translation for every tool in the display-name map', () => {
      const tZh = getTranslator('zh-CN');
      const untranslated = Object.keys(TOOL_DISPLAY_NAMES).filter(
        (wire) =>
          localizeToolDisplayName(wire, tZh) === formatToolDisplayName(wire),
      );
      expect(untranslated).toEqual([]);
    });

    // 【補足】サブエージェントの行に出す「現在実行中のツール」のヒントでも、ツール名が翻訳されること。
    it('localizes the tool name in the agent activity hint', () => {
      const agent = tool({
        toolName: 'agent',
        status: 'in_progress',
        subTools: [
          tool({ toolName: 'run_shell_command', status: 'in_progress' }),
        ],
      });
      expect(getAgentCurrentToolHint(agent, getTranslator('zh-CN'))).toContain(
        '运行命令',
      );
      expect(getAgentCurrentToolHint(agent, getTranslator('en'))).toContain(
        'Shell',
      );
    });
  });
});

// 【補足】ツールの引数・結果を JSON として整形表示するかを決める formatJsonPayload の検証。
// 整形してよいのは「コンパクト形または 2 スペースインデント形の正規 JSON」だけで、それ以外は
// json: false で記録どおりの文字列を返す（整形で値・キー順・エスケープが書き換わるのを防ぐため）。
describe('formatJsonPayload', () => {
  it('pretty-prints a compact object', () => {
    expect(formatJsonPayload('{"a":1,"b":[2]}')).toEqual({
      text: '{\n  "a": 1,\n  "b": [\n    2\n  ]\n}',
      json: true,
    });
  });

  it('pretty-prints an array of objects', () => {
    const formatted = formatJsonPayload('[{"id":1}]');
    expect(formatted.json).toBe(true);
    expect(formatted.text).toBe('[\n  {\n    "id": 1\n  }\n]');
  });

  it('keeps an already indented document as JSON', () => {
    expect(formatJsonPayload('{\n  "a": 1\n}')).toEqual({
      text: '{\n  "a": 1\n}',
      json: true,
    });
  });

  // 【補足】1 行 1 JSON の JSON Lines や、JSON とテキストが混ざったログは整形しないこと。
  it('leaves JSON Lines exactly as recorded', () => {
    const text = '{"a":1}\n{"b":2}';
    expect(formatJsonPayload(text)).toEqual({ text, json: false });
  });

  it('leaves a mixed JSON-lines payload untouched', () => {
    const text = '{"a":1}\nnot json';
    expect(formatJsonPayload(text)).toEqual({ text, json: false });
  });

  // 【補足】プレーンテキスト、数値・文字列・null などのプリミティブ値、途中で切れた JSON は整形しないこと。
  it.each(['hello', '42', '"text"', 'null', '{"a":'])(
    'leaves %s untouched',
    (text) => {
      expect(formatJsonPayload(text)).toEqual({ text, json: false });
    },
  );

  // 【補足】JSON.parse → stringify すると値が変わる数値（精度落ちする小数・巨大整数・-0・指数表記・
  // 末尾 0 付き小数・アンダーフロー/オーバーフロー）を含む場合は整形しないこと。
  it('leaves non-canonical number literals as recorded', () => {
    const text =
      '{"n":1.2345678901234567890,"id":12345678901234567890,"neg":-0,"exp":1e3,"amount":1.10,"tiny":1e-400,"huge":1e400}';
    expect(formatJsonPayload(text)).toEqual({ text, json: false });
  });

  // 【補足】重複キーは parse で後勝ちになり消えてしまい、数値風のキーは JS のオブジェクトでは昇順に並び替わる。
  // どちらも記録内容が変わるので整形しないこと。
  it('leaves duplicate keys and their order as recorded', () => {
    const text = '{"a":1,"a":2,"500":"server error","200":"ok"}';
    expect(formatJsonPayload(text)).toEqual({ text, json: false });
  });

  // 【補足】文字列中のエスケープされた引用符や括弧は保ったまま整形できること。
  it('preserves escaped string contents', () => {
    const text = '{"s":"a\\"b}{","n":1}';
    expect(formatJsonPayload(text)).toEqual({
      text: '{\n  "s": "a\\"b}{",\n  "n": 1\n}',
      json: true,
    });
  });

  // 【補足】サイズは小さくても、ネストが深すぎる（40 段）JSON は整形しないこと（深さ上限 32）。
  it('leaves deeply nested small JSON unformatted', () => {
    const text = '{"a":'.repeat(40) + '1' + '}'.repeat(40);
    expect(JSON.stringify(JSON.parse(text), null, 2).length).toBeLessThan(
      EXPANDED_TOOL_PAYLOAD_LENGTH,
    );
    expect(formatJsonPayload(text)).toEqual({ text, json: false });
  });

  // 【補足】整形後の文字列が描画上限（第 2 引数。ここでは 5 文字）を超えるなら整形しないこと。
  it('falls back when formatted output exceeds the render cap', () => {
    const text = '{"a":1}';
    expect(formatJsonPayload(text, 5)).toEqual({ text, json: false });
  });

  // 【補足】入力自体が上限を超える巨大なペイロードは、JSON.parse すら行わずそのまま返すこと（処理コスト削減）。
  it('leaves an oversized payload alone instead of parsing it', () => {
    const text = JSON.stringify({
      value: 'x'.repeat(EXPANDED_TOOL_PAYLOAD_LENGTH),
    });
    expect(text.length).toBeGreaterThan(EXPANDED_TOOL_PAYLOAD_LENGTH);
    expect(formatJsonPayload(text)).toEqual({ text, json: false });
  });
});

// 【補足】サブエージェントの詳細画面（そのエージェントの会話）をまだ開けない理由を返す
// getSubagentDetailsUnavailableReason の検証。戻り値は i18n キー（'subagent.creating' 作成中 /
// 'subagent.failed' 失敗 / 'subagent.cancelled' キャンセル）で、開ける場合は undefined。
describe('subagent detail availability', () => {
  // 【補足】表の各列は [subagentSessionReady, status, wasCancelled, 期待値]。
  // 準備完了フラグが明示的に false のときだけ理由を返し、true / undefined なら常に undefined。
  // キャンセルは失敗より優先し、完了済み（teammate 起動など準備通知の無い成功）は undefined。
  it.each([
    [false, 'pending', false, 'subagent.creating'],
    [false, 'in_progress', false, 'subagent.creating'],
    [false, 'failed', false, 'subagent.failed'],
    [false, 'failed', true, 'subagent.cancelled'],
    [false, 'completed', true, 'subagent.cancelled'],
    [false, 'completed', false, undefined],
    [true, 'failed', false, undefined],
    [true, 'in_progress', false, undefined],
    [undefined, 'in_progress', false, undefined],
  ] as const)(
    'readiness=%s status=%s cancelled=%s gives %s',
    (subagentSessionReady, status, wasCancelled, expected) => {
      expect(
        getSubagentDetailsUnavailableReason(
          tool({
            toolName: 'agent',
            status,
            subagentSessionReady,
            wasCancelled,
          }),
        ),
      ).toBe(expected);
    },
  );

  // 【補足】ツールの status だけでなく rawOutput（タスク実行記録）の status / reason からも判定すること。
  // 'Cancel handler registration failed' は "cancel" を含むが失敗であり、キャンセル扱いにしないことにも注意。
  // status の大文字小文字や綴りの揺れ（cancelled / CANCELED）も吸収する。
  it.each([
    [
      'failed',
      { reason: 'Cancel handler registration failed' },
      'subagent.failed',
    ],
    [
      'pending',
      {
        type: 'task_execution',
        status: 'failed',
        terminateReason: 'Cancelled during registration',
      },
      'subagent.failed',
    ],
    ['failed', { status: 'cancelled' }, 'subagent.cancelled'],
    ['failed', { status: 'CANCELED' }, 'subagent.cancelled'],
    ['completed', { reason: 'Cancelled by user' }, 'subagent.cancelled'],
  ] as const)(
    'resolves %s with output %j as %s',
    (status, rawOutput, expected) => {
      expect(
        getSubagentDetailsUnavailableReason(
          tool({
            toolName: 'agent',
            status,
            subagentSessionReady: false,
            rawOutput,
          }),
        ),
      ).toBe(expected);
    },
  );
});

// 【補足】ツールの status がまだ pending のままでも、rawOutput のタスク実行記録が failed なら
// 先に「失敗」と表示すること（ツール状態の更新が遅れて届く場合に「作成中」のまま固まらないため）。
it('reports launch failure before the tool status catches up', () => {
  expect(
    getSubagentDetailsUnavailableReason(
      tool({
        toolName: 'agent',
        status: 'pending',
        subagentSessionReady: false,
        rawOutput: { type: 'task_execution', status: 'failed' },
      }),
    ),
  ).toBe('subagent.failed');
});
