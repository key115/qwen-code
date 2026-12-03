// 【補足】このファイルの役割: web-shell 側の toolFormatting.ts が持つツール表示名マップ
// TOOL_DISPLAY_NAMES と、core 側（packages/core/src/tools/tool-names.ts）の ToolNames が
// ずれていないかを検査する「ドリフト（drift）検知」テスト。core にツールを追加したのに
// web-shell 側の表示名を足し忘れると、画面に内部名（run_shell_command など）が出てしまうのを防ぐ。
// あわせて、MCP ツール名をプロバイダー向けに正規化する処理の複製が core と一致していることも確認する。
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TOOL_DISPLAY_NAMES } from './toolFormatting';
import { getToolDescription } from './toolFormatting';

// The web-shell is a browser bundle and deliberately does not depend on
// `@qwen-code/qwen-code-core` (see the note in toolFormatting.ts), so we
// can't import core's `ToolNames` at runtime to compare against. Instead,
// read the wire names straight from core's source and assert this map
// covers each one — a build-time drift guard equivalent to the CLI's
// `tool-display-map.test.ts`, so a tool added to core can't silently leak a
// raw internal name (e.g. `run_shell_command`) into the web panel via the
// `?? name` / verbatim fallback.
//
// 日本語
// web-shell はブラウザ向けバンドルで、意図的に `@qwen-code/qwen-code-core` に依存していない
// （toolFormatting.ts の注記を参照）。そのため実行時に core の `ToolNames` を import して比較できない。
// 代わりに core のソースファイルから通信上のツール名（wire name）を直接読み取り、このマップが
// それぞれを網羅していることを検証する。CLI の `tool-display-map.test.ts` と同等のビルド時の
// ドリフト防止策で、core に追加されたツールが `?? name` や素通しのフォールバックによって
// 内部名（例: `run_shell_command`）のまま Web パネルに漏れ出すことを防ぐ。
// 【補足】new URL(相対パス, import.meta.url) は「このテストファイルからの相対パス」を URL として解決する
// ESM の定石（CommonJS の __dirname の代わり）。fileURLToPath でファイルシステムのパスに戻して読む。
const toolNamesSource = readFileSync(
  fileURLToPath(
    new URL('../../../../core/src/tools/tool-names.ts', import.meta.url),
  ),
  'utf8',
);
const toolFormattingSource = readFileSync(
  fileURLToPath(new URL('./toolFormatting.ts', import.meta.url)),
  'utf8',
);
const coreToolNameUtilsSource = readFileSync(
  fileURLToPath(
    new URL('../../../../core/src/utils/tool-name-utils.ts', import.meta.url),
  ),
  'utf8',
);

// 【補足】core の tool-names.ts のソース文字列から `export const ToolNames = { ... } as const;` の
// 中身を正規表現で抜き出し、各行の値（'wire_name'）を配列で返す。ソースを import せず文字列として
// 解析しているので、ToolNames の書き方が変わると throw してテストが失敗し、検査が黙って空振りしないようにしている。
function coreWireToolNames(): string[] {
  const block = toolNamesSource.match(
    /export const ToolNames = \{([\s\S]*?)\} as const;/,
  );
  if (!block) {
    throw new Error('could not locate `export const ToolNames` in core source');
  }
  // Each enumerated tool is a `KEY: 'wire_name',` line. Computer-use tools are
  // intentionally not enumerated in core's ToolNames, so they're out of scope
  // here too.
  // 列挙されたツールはそれぞれ `KEY: 'wire_name',` という 1 行になっている。Computer-use 系のツールは
  // core の ToolNames に意図的に列挙されていないため、ここでも対象外とする。
  return [...block[1].matchAll(/^\s*[A-Z0-9_]+:\s*'([^']+)',/gm)].map(
    (m) => m[1],
  );
}

describe('TOOL_DISPLAY_NAMES drift vs core ToolNames', () => {
  // 【補足】正規表現の解析が実際に機能しているかの健全性チェック。解析に失敗して空配列になると
  // 次のテストが「欠落なし」で素通りしてしまうので、既知の名前と件数の下限を確認する。
  it('sanity-checks that core wire names were parsed', () => {
    const wireNames = coreWireToolNames();
    expect(wireNames).toContain('run_shell_command');
    expect(wireNames.length).toBeGreaterThan(20);
  });

  // 【補足】core の全ツール名が TOOL_DISPLAY_NAMES のキーに存在すること。欠けている名前の配列を
  // 期待値 [] と比較するので、失敗時にはどのツールが足りないかがそのまま表示される。
  it('has a display-name entry for every core wire tool name', () => {
    const missing = coreWireToolNames().filter(
      (wire) => !(wire in TOOL_DISPLAY_NAMES),
    );
    expect(missing).toEqual([]);
  });

  // 【補足】長すぎる MCP ツール名の正規化処理（63 文字制限・使用可能文字の正規表現・FNV-1a ハッシュの
  // 定数 2166136261 / 16777619・36 進 7 桁の整形）が web-shell と core の両方のソースに同じ形で
  // 書かれていることを文字列一致で確認する。web-shell は core を import できず処理を複製しているため、
  // 片方だけ変更されるとツール名の照合がずれる。
  // 続けて、正規化後（末尾にハッシュ付き）のツール名でも getToolDescription が空引数の MCP タイトルから
  // 末尾の ": {}" を取り除いた説明文を返せることを確認する。
  it('keeps the provider-name mirror aligned for overlength MCP names', () => {
    for (const source of [toolFormattingSource, coreToolNameUtilsSource]) {
      expect(source).toContain('const MAX_TOOL_NAME_LENGTH = 63;');
      expect(source).toContain(
        'const PROVIDER_SAFE_TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;',
      );
      expect(source).toContain('2166136261');
      expect(source).toContain('16777619');
      expect(source).toContain(".toString(36).padStart(7, '0')");
      expect(source).toContain('MAX_TOOL_NAME_LENGTH - suffix.length');
    }
    const toolName =
      'mcp__github-enterprise_internal_example_com__list_pull__031yve4';
    expect(
      getToolDescription({
        callId: 'drift-test',
        toolName,
        title:
          'list_pull_request_review_comments (github-enterprise.internal.example.com MCP Server): {}',
        args: {},
        status: 'completed',
      }),
    ).toBe(
      'list_pull_request_review_comments (github-enterprise.internal.example.com MCP Server)',
    );
  });
});
