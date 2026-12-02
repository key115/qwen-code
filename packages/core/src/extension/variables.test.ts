/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, describe, it, beforeEach, afterEach } from 'vitest';
import {
  hydrateString,
  substituteHookVariables,
  performVariableReplacement,
  replacePluginRootInMarkdown,
} from './variables.js';
import { HookType, type HookDefinition } from '../hooks/types.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

// 【補足】このファイルの役割: packages/core/src/extension/variables.ts の変数置換関数群の単体テスト。
// - hydrateString(): `${extensionPath}` などのプレースホルダを context の値で置き換える
// - substituteHookVariables(): フック設定の command 内の `${CLAUDE_PLUGIN_ROOT}` を拡張機能パスに置換（ディープコピー）
// - performVariableReplacement() / replacePluginRootInMarkdown(): インストール時にステージング（仮置き）コピー上の
//   Markdown / シェルスクリプトを書き換え、Claude Code 向けプラグインを Qwen Code で動くよう互換変換する
// 本体の呼び出し元: packages/core/src/extension/extensionManager.ts（インストール処理・フック読み込み）、
// claude-converter.ts（Claude プラグイン変換時）。後半のテストは一時ディレクトリに実ファイルを書いて検証する。

// 【補足】最も基本的な置換: `${extensionPath}` が context の値で置き換わること。
describe('hydrateString', () => {
  it('should replace a single variable', () => {
    const context = {
      extensionPath: 'path/my-extension',
    };
    const result = hydrateString('Hello, ${extensionPath}!', context);
    expect(result).toBe('Hello, path/my-extension!');
  });
});

// 【補足】substituteHookVariables() の検証。フック設定はイベント名（PreToolUse 等）→ HookDefinition[] →
// 各定義の hooks[] という 3 階層構造で、その最下層の command フックの command 文字列だけが置換対象。
// `commandHook()` は command 型フックを作るヘルパーで、`as const` により type をリテラル型に固定している。
describe('substituteHookVariables', () => {
  const commandHook = (command: string) => ({
    type: HookType.Command as const,
    command,
  });

  /** The command of hook `hook` in definition `def` under `event`. （`event` 配下の定義 `def` にあるフック `hook` の command を返す） */
  function commandAt(result: unknown, event: string, def = 0, hook = 0) {
    const defs = (result as Record<string, HookDefinition[]>)[event]!;
    return (defs[def].hooks![hook] as { command: string }).command;
  }

  // 【補足】単一イベント・単一フックで `${CLAUDE_PLUGIN_ROOT}` がパスに置き換わる基本ケース。
  it('should substitute ${CLAUDE_PLUGIN_ROOT} with the actual path in hooks', () => {
    const hooks = {
      PreToolUse: [
        {
          description: 'Setup before start',
          hooks: [commandHook('${CLAUDE_PLUGIN_ROOT}/scripts/setup.sh')],
        },
      ],
    };

    const result = substituteHookVariables(hooks, '/path/to/plugin');

    expect(result).toBeDefined();
    expect(result!['PreToolUse']).toHaveLength(1);
    expect(commandAt(result, 'PreToolUse')).toBe(
      '/path/to/plugin/scripts/setup.sh',
    );
  });

  // 【補足】同一イベント内の複数定義すべてが置換され、変数が文字列の途中（chmod +x の引数）にあっても置換されること。
  it('should handle multiple hooks with variables', () => {
    const hooks = {
      PostToolUse: [
        {
          description: 'Post install hook 1',
          hooks: [commandHook('${CLAUDE_PLUGIN_ROOT}/bin/init.sh')],
        },
        {
          description: 'Post install hook 2',
          hooks: [
            commandHook('chmod +x ${CLAUDE_PLUGIN_ROOT}/bin/executable.sh'),
          ],
        },
      ],
    };

    const result = substituteHookVariables(hooks, '/project/plugins/my-plugin');

    expect(result).toBeDefined();
    expect(result!['PostToolUse']).toHaveLength(2);
    expect(commandAt(result, 'PostToolUse', 0)).toBe(
      '/project/plugins/my-plugin/bin/init.sh',
    );
    expect(commandAt(result, 'PostToolUse', 1)).toBe(
      'chmod +x /project/plugins/my-plugin/bin/executable.sh',
    );
  });

  // 【補足】複数のイベント種別（PreToolUse と UserPromptSubmit）にまたがって置換され、matcher 等の他フィールドは影響を受けないこと。
  it('should handle multiple event types with hooks', () => {
    const hooks = {
      PreToolUse: [
        {
          matcher: 'test-matcher',
          sequential: true,
          hooks: [commandHook('${CLAUDE_PLUGIN_ROOT}/scripts/pre-start.sh')],
        },
      ],
      UserPromptSubmit: [
        {
          matcher: 'another-matcher',
          sequential: false,
          hooks: [commandHook('${CLAUDE_PLUGIN_ROOT}/setup/install.py')],
        },
      ],
    };

    const result = substituteHookVariables(
      hooks,
      '/home/user/.qwen/extensions/my-extension',
    );

    expect(result).toBeDefined();
    expect(result!['PreToolUse']).toHaveLength(1);
    expect(commandAt(result, 'PreToolUse')).toBe(
      '/home/user/.qwen/extensions/my-extension/scripts/pre-start.sh',
    );
    expect(result!['UserPromptSubmit']).toHaveLength(1);
    expect(commandAt(result, 'UserPromptSubmit')).toBe(
      '/home/user/.qwen/extensions/my-extension/setup/install.py',
    );
  });

  // 【補足】type が 'command' 以外のフックは置換対象外であること。`'non-command' as HookType.Command` は
  // 型チェックを通すためのキャストで、実行時の値は 'non-command' のまま（本体の `hook.type === 'command'` 判定に引っかからない）。
  it('should not modify non-command hooks', () => {
    const hooks = {
      SessionStart: [
        {
          matcher: 'test-matcher',
          sequential: true,
          hooks: [
            commandHook('${CLAUDE_PLUGIN_ROOT}/scripts/run.sh'),
            {
              type: 'non-command' as HookType.Command,
              command: '${CLAUDE_PLUGIN_ROOT}/not-affected',
            },
          ],
        },
      ],
    };

    const result = substituteHookVariables(hooks, '/path/to/extension');

    expect(result).toBeDefined();
    expect(result!['SessionStart']).toHaveLength(1);
    expect(commandAt(result, 'SessionStart', 0, 0)).toBe(
      '/path/to/extension/scripts/run.sh',
    );
    // Non-command type won't be processed
    // command 以外の型は処理されない。
    expect(commandAt(result, 'SessionStart', 0, 1)).toBe(
      '${CLAUDE_PLUGIN_ROOT}/not-affected',
    );
  });

  // 【補足】フック設定が無い拡張機能（hooks が undefined）ではそのまま undefined を返すこと。
  it('should return undefined when hooks is undefined', () => {
    const result = substituteHookVariables(undefined, '/some/path');
    expect(result).toBeUndefined();
  });

  // 【補足】置換対象の変数が無い場合、内容は元と同じ（toEqual は値の深い比較）になること。
  it('should return original hooks when no ${CLAUDE_PLUGIN_ROOT} found', () => {
    const hooks = {
      Stop: [
        {
          matcher: 'test-matcher',
          sequential: true,
          hooks: [commandHook('echo "hello world"')],
        },
      ],
    };

    const result = substituteHookVariables(hooks, '/path/to/plugin');

    expect(result).toBeDefined();
    // 【補足】下の行末コメントの訳: 値としては等しいが同一オブジェクトではない（ディープコピー）はず。
    // 【注意: 実装との差異】toEqual は同一参照でないことまでは検証していない（`not.toBe(hooks)` は無い）。
    // 本体は JSON.parse(JSON.stringify(...)) で実際にディープコピーしているが、このテストではその点は保証されない。
    expect(result).toEqual(hooks); // Should be equal but not the same object (deep clone)
    expect(commandAt(result, 'Stop')).toBe('echo "hello world"');
  });
});

// 【補足】performVariableReplacement() の検証。各テストで一時ディレクトリ（var-replace-test-XXXX）を作り、
// その中に拡張機能のファイルを書いてから置換を実行し、書き換え後のファイル内容を読んで確認する。
// 本体は extensionManager.ts のインストール処理で、Claude/Qoder 由来かつフックを持つプラグインに対して呼ばれる。
describe('performVariableReplacement', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'var-replace-test-'));
  });

  afterEach(() => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  /** Writes `files` (relative path to content) into `testDir/<dir>`. （`files`（相対パス → 内容）を `testDir/<dir>` に書き込む） */
  function writeExt(files: Record<string, string>, dir = 'ext'): string {
    const extDir = path.join(testDir, dir);
    fs.mkdirSync(extDir, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(extDir, rel)), { recursive: true });
      fs.writeFileSync(path.join(extDir, rel), content, 'utf-8');
    }
    return extDir;
  }

  /** Writes `files`, runs the replacement, and returns a reader for them. （`files` を書き込んで置換を実行し、それらを読むための関数を返す） */
  // 【補足】installedDir を渡すと「ステージングディレクトリを書き換えるが、埋め込むパスは最終的なインストール先」という
  // 本番のインストール処理（extensionManager.ts）と同じ状況を再現できる。省略時は extDir 自身が埋め込まれる。
  function replaceIn(
    files: Record<string, string>,
    { dir = 'ext', installedDir }: { dir?: string; installedDir?: string } = {},
  ) {
    const extDir = writeExt(files, dir);
    performVariableReplacement(extDir, installedDir);
    const read = (rel: string) =>
      fs.readFileSync(path.join(extDir, rel), 'utf-8');
    return { extDir, read };
  }

  // 【補足】Markdown 内の複数箇所の `${CLAUDE_PLUGIN_ROOT}` がすべて拡張機能ディレクトリのパスに置換されること。
  it('should replace ${CLAUDE_PLUGIN_ROOT} in markdown files', () => {
    const mdContent = [
      '# README',
      '',
      'Configuration file is at `${CLAUDE_PLUGIN_ROOT}/config.json`.',
      'Run `${CLAUDE_PLUGIN_ROOT}/scripts/setup.sh` to initialize.',
    ].join('\n');
    const { extDir, read } = replaceIn({ 'README.md': mdContent });

    const result = read('README.md');
    expect(result).toContain(`${extDir}/config.json`);
    expect(result).toContain(`${extDir}/scripts/setup.sh`);
    expect(result).not.toContain('${CLAUDE_PLUGIN_ROOT}');
  });

  // 【補足】書き換えるのは staging ディレクトリのファイルだが、埋め込まれるのは別の installedDir であること。
  // インストール完了後にファイルが移動しても正しいパスを指し続けるために必要。
  it('should edit a staging directory using a separate installed path', () => {
    const installedDir = path.join(testDir, 'installed');
    const { read } = replaceIn(
      { 'README.md': '${CLAUDE_PLUGIN_ROOT}/config.json' },
      { dir: 'staging', installedDir },
    );

    expect(read('README.md')).toBe(`${installedDir}/config.json`);
  });

  // 【補足】String.prototype.replace の置換文字列では `$&`（マッチ全体）、`` $` ``（マッチ前）、`$'`（マッチ後）が
  // 特殊パターンとして解釈される。パスにこれらが含まれても文字どおり埋め込まれること（本体は置換に関数を使って回避している）。
  it('should preserve replacement metacharacters in the installed path', () => {
    const installedDir = path.join(testDir, "installed-$&-$`-$'");
    const { read } = replaceIn(
      { 'README.md': '${CLAUDE_PLUGIN_ROOT}/config.json' },
      { dir: 'staging', installedDir },
    );

    expect(read('README.md')).toBe(`${installedDir}/config.json`);
  });

  // 【補足】Claude Code のシェル実行ブロック（```! ... ```）が Qwen Code のシェル実行構文 `!{...}` に変換されること。
  it('should convert ```! syntax to !{} in markdown files', () => {
    const mdContent = `## Commands

      \`\`\`!
      npm install
      npm run build
      \`\`\`

      Some text.

      \`\`\`!
      echo "Hello World"
      \`\`\`
      `;
    const { read } = replaceIn({ 'guide.md': mdContent });

    const result = read('guide.md');
    expect(result).toContain('!{');
    expect(result).toContain('npm install');
    expect(result).toContain('npm run build');
    expect(result).not.toContain('```!');
  });

  // 【補足】Markdown 内の `.claude/` ディレクトリ参照（相対・$HOME・./ いずれの形でも）が `.qwen/` に置き換わること。
  it('should replace .claude with .qwen in markdown files', () => {
    const mdContent = [
      '---',
      'description: "Cancel active loop"',
      '---',
      '',
      '# Cancel',
      '',
      'Check if `.claude/loop.local.md` exists.',
      'Remove the file: `rm .claude/loop.local.md`',
      'Path: `$HOME/.claude/cache`',
      'Local: `./.claude/local`',
    ].join('\n');
    const { read } = replaceIn({ 'cancel.md': mdContent });

    const result = read('cancel.md');
    expect(result).toContain('.qwen/loop.local.md');
    expect(result).toContain('rm .qwen/loop.local.md');
    expect(result).toContain('$HOME/.qwen/cache');
    expect(result).toContain('./.qwen/local');
    expect(result).not.toContain('.claude/');
  });

  // 【補足】シェルスクリプト内のトランスクリプト（会話記録）JSON の "role":"assistant" が Qwen Code 形式の
  // "type":"assistant" に変換され、"role":"user" など他のロールはそのまま残ること。
  it('should replace "role":"assistant" with "type":"assistant" in shell scripts', () => {
    const shContent = `#!/bin/bash
      # Process response
      echo '{"role":"assistant","content":"Hello"}'
      echo '{"role":"user","content":"Hi"}'
      echo '{"role":"assistant","content":"How can I help?"}'
      `;
    const { read } = replaceIn({ 'process.sh': shContent });

    const result = read('process.sh');
    expect(result).toContain('"type":"assistant"');
    expect(result).not.toContain('"role":"assistant"');
    // Should not affect other roles
    // 他のロールには影響しないはず。
    expect(result).toContain('"role":"user"');
  });

  // 【補足】jq によるトランスクリプト解析式が、Qwen Code のメッセージ構造（.message.parts）向けに書き換わること。
  it('should update transcript parsing in shell scripts', () => {
    const shContent = `#!/bin/bash
      # Parse transcript
      jq '.message.content | map(select(.type == "text"))' <<< "$response"
      `;
    const { read } = replaceIn({ 'parse.sh': shContent });

    const result = read('parse.sh');
    expect(result).toContain('.message.parts | map(select(has("text")))');
    expect(result).not.toContain('.message.content');
  });

  // 【補足】シェルスクリプトでの `.claude` → `.qwen` 置換の境界を検証する。本体の正規表現は `.claude` の直後が
  // `/` または文字列末尾の場合だけ置換するため、`"$HOME/.claude"`（直後が `"`）は置換されずに残る。
  it('should replace .claude with .qwen in shell scripts', () => {
    const shContent = [
      '#!/bin/bash',
      'HOME_CLAUDE="$HOME/.claude"',
      'CACHE_DIR="~/.claude/cache"',
      'LOCAL_DIR="./.claude/local"',
      'CONFIG="${CLAUDE_PLUGIN_ROOT}/.claude/config"',
      '# Not replaced: https://example.com/.claude/page',
    ].join('\n');
    const { read } = replaceIn({ 'setup.sh': shContent });

    const result = read('setup.sh');
    expect(result).toContain('$HOME/.claude');
    expect(result).toContain('~/.qwen/cache');
    expect(result).toContain('./.qwen/local');
    expect(result).toContain('.qwen/config');
    // Note: URLs are also being replaced in current implementation
    // 注意: 現在の実装では URL も置換されてしまう。
    // 【注意: 実装との差異】variables.ts 側のコメントは「URL にはマッチさせない」としているが、
    // 実際の正規表現は URL 中の `.claude/` も置換する。このテストは現状の挙動を固定している。
    expect(result).toContain('https://example.com/.qwen/page');
  });

  // 【補足】サブディレクトリ（docs/）を含む複数の Markdown ファイルが glob（**/*.md）で全部処理されること。
  it('should handle multiple markdown files', () => {
    const { extDir, read } = replaceIn({
      'README.md': 'Path: `${CLAUDE_PLUGIN_ROOT}/readme`',
      'docs/guide.md': 'Path: `${CLAUDE_PLUGIN_ROOT}/docs/guide`',
    });

    expect(read('README.md')).toContain(`${extDir}/readme`);
    expect(read('docs/guide.md')).toContain(`${extDir}/docs/guide`);
  });

  // 【補足】シェルスクリプト内の `${CLAUDE_PLUGIN_ROOT}` は置換されないこと（置換は Markdown のみ）。
  // 【推測】シェル側はフック実行時に環境変数として解決される想定のため、ファイルを書き換える必要が無い。
  it('should handle multiple shell script files', () => {
    const { read } = replaceIn({
      'setup.sh': 'echo "${CLAUDE_PLUGIN_ROOT}/setup"',
      'scripts/helper.sh': 'echo "${CLAUDE_PLUGIN_ROOT}/scripts/helper"',
    });

    expect(read('setup.sh')).toContain('${CLAUDE_PLUGIN_ROOT}/setup');
    expect(read('scripts/helper.sh')).toContain(
      '${CLAUDE_PLUGIN_ROOT}/scripts/helper',
    );
  });

  // 【補足】対象ファイルが無い空ディレクトリでも例外を投げないこと。
  it('should handle empty directories gracefully', () => {
    const extDir = writeExt({}, 'empty-ext');

    expect(() => performVariableReplacement(extDir)).not.toThrow();
  });

  it('should handle directories with no matching files', () => {
    const extDir = writeExt({
      'file.txt': 'content',
      'script.py': 'print("hello")',
    });

    expect(() => performVariableReplacement(extDir)).not.toThrow();
    // Files should remain unchanged
    // ファイルは変更されないままのはず（.md / .sh 以外は処理対象外）。
    expect(fs.readFileSync(path.join(extDir, 'file.txt'), 'utf-8')).toBe(
      'content',
    );
  });

  // 【補足】replacePluginRootInMarkdown() の検証。こちらはフックの有無に関係なく Claude/Qoder 由来の全インストールで
  // 実行される「Markdown の `${CLAUDE_PLUGIN_ROOT}` 置換だけ」の処理。```! 変換や .claude → .qwen 置換、
  // シェルスクリプトの書き換えは行わない（それらはフックがある場合の performVariableReplacement に限定＝hook-gated）。
  describe('replacePluginRootInMarkdown', () => {
    /** Writes `files`, runs the markdown-only plugin-root pass, returns a reader. （`files` を書き込み、Markdown 限定のプラグインルート置換を実行して、読み取り関数を返す） */
    function replaceRootIn(
      files: Record<string, string>,
      {
        dir = 'root-ext',
        installedDir,
      }: { dir?: string; installedDir?: string } = {},
    ) {
      const extDir = writeExt(files, dir);
      replacePluginRootInMarkdown(extDir, installedDir);
      const read = (rel: string) =>
        fs.readFileSync(path.join(extDir, rel), 'utf-8');
      return { extDir, read };
    }

    it('should replace ${CLAUDE_PLUGIN_ROOT} in markdown files', () => {
      const { extDir, read } = replaceRootIn({
        'skills/hello/SKILL.md':
          'Run `${CLAUDE_PLUGIN_ROOT}/scripts/hello.sh` to greet.',
      });

      expect(read('skills/hello/SKILL.md')).toBe(
        `Run \`${extDir}/scripts/hello.sh\` to greet.`,
      );
    });

    it('should edit a staging directory using a separate installed path', () => {
      const installedDir = path.join(testDir, 'installed-root');
      const { read } = replaceRootIn(
        { 'README.md': '${CLAUDE_PLUGIN_ROOT}/config.json' },
        { dir: 'root-staging', installedDir },
      );

      expect(read('README.md')).toBe(`${installedDir}/config.json`);
    });

    it('should preserve replacement metacharacters in the installed path', () => {
      const installedDir = path.join(testDir, "root-installed-$&-$`-$'");
      const { read } = replaceRootIn(
        { 'README.md': '${CLAUDE_PLUGIN_ROOT}/config.json' },
        { dir: 'root-meta', installedDir },
      );

      expect(read('README.md')).toBe(`${installedDir}/config.json`);
    });

    // 【補足】以下 3 つは「置換しないもの」の確認: シェルスクリプト、```! フェンス、.claude パスはこの関数では書き換えない。
    it('should leave shell scripts untouched', () => {
      const { read } = replaceRootIn({
        'scripts/hello.sh': 'echo "${CLAUDE_PLUGIN_ROOT}/scripts/hello"',
      });

      expect(read('scripts/hello.sh')).toContain(
        '${CLAUDE_PLUGIN_ROOT}/scripts/hello',
      );
    });

    it('should not rewrite ```! fences, which stay hook-gated', () => {
      const { read } = replaceRootIn({ 'README.md': '```!\nnpm install\n```' });

      expect(read('README.md')).toBe('```!\nnpm install\n```');
    });

    it('should not rewrite .claude paths, which stay hook-gated', () => {
      const { read } = replaceRootIn({
        'README.md': 'See ~/.claude/settings.json',
      });

      expect(read('README.md')).toBe('See ~/.claude/settings.json');
    });
  });

  // performVariableReplacement only processes .md files, so these all use one.
  // performVariableReplacement は（`${CLAUDE_PLUGIN_ROOT}` については）.md ファイルしか処理しないので、ここではすべて .md を使う。
  // 【補足】`${CLAUDE_PLUGIN_ROOT}` を探す正規表現の境界ケース（波括弧なし、$ の重複、Markdown の見出し内）を検証する。
  describe('regex boundary cases', () => {
    it('should not replace incomplete variable syntax (missing brace) in markdown', () => {
      const { read } = replaceIn(
        { 'test.md': 'Path: $CLAUDE_PLUGIN_ROOT/config.json' },
        { dir: 'ext-incomplete' },
      );

      // Should remain unchanged (no braces)
      // 変更されないままのはず（波括弧が無いため）。
      expect(read('test.md')).toBe('Path: $CLAUDE_PLUGIN_ROOT/config.json');
    });

    it('should replace double dollar sign but keep first dollar', () => {
      // The regex matches ${CLAUDE_PLUGIN_ROOT}, leaving first $ intact
      // 正規表現は ${CLAUDE_PLUGIN_ROOT} の部分にマッチするので、先頭の $ はそのまま残る。
      const { extDir, read } = replaceIn(
        { 'test.md': 'Path: $${CLAUDE_PLUGIN_ROOT}/config.json' },
        { dir: 'ext-double-dollar' },
      );

      expect(read('test.md')).toBe(`Path: $${extDir}/config.json`);
    });

    it('should replace variable in markdown comments', () => {
      const { extDir, read } = replaceIn(
        { 'test.md': '# TODO: Update ${CLAUDE_PLUGIN_ROOT} later' },
        { dir: 'ext-comment' },
      );

      // Should be replaced (comments in markdown are still processed)
      // 置換されるはず（Markdown のコメント行も処理対象）。【補足】ここでの `#` は Markdown の見出し記法。
      const result = read('test.md');
      expect(result).toContain(extDir);
      expect(result).not.toContain('${CLAUDE_PLUGIN_ROOT}');
    });
  });
});
