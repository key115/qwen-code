/**
 * Functional parity matrix (M5-②): build a REAL Config from the user's
 * ~/.qwen/settings.json (loadSettings + loadCliConfig), load the interactive
 * command registry exactly as the OpenTUI dispatcher does, and assert the key
 * slash commands are present. This is the functional (command-surface) parity
 * guard. Run: bun packages/cli/scripts/opentui-command-parity.ts
 *
 * 日本語
 * 機能パリティ表（M5-②）: ユーザーの ~/.qwen/settings.json から本物の Config を組み立て
 * （loadSettings + loadCliConfig）、OpenTUI のディスパッチャーと全く同じ方法で対話用コマンドの
 * レジストリを読み込み、主要なスラッシュコマンドが揃っていることを確認する。
 * 機能面（使えるコマンドの範囲）でのパリティを守るためのガード。
 * 実行: bun packages/cli/scripts/opentui-command-parity.ts
 *
 * 【補足】このファイルの役割: 新しい TUI レンダラー OpenTUI（@opentui/*）への移植で、従来の Ink 版 UI と
 * 同じスラッシュコマンド（/help, /model など）が使えることを確かめる CI 用スクリプト。
 * 「パリティ（parity）」は「旧実装と同等であること」の意味。M5 は移植計画のマイルストーン番号。
 * scripts/tui-parity/component-parity.sh から他の opentui-*-parity スクリプトと一緒に実行され、
 * .github/workflows/tui-parity.yml の「Component parity snapshots」ステップで使われる。
 * vitest のテストではなく、bun で直接実行して終了コード（0=合格, 1=不合格）で結果を返す単体スクリプト。
 */
import { loadSettings } from '../src/config/settings.js';
import { loadCliConfig } from '../src/config/config.js';
import { loadInteractiveCommands } from '../src/ui/opentui/slash-dispatch.js';

// 【補足】存在を必須とする主要コマンド名（先頭の / は付けない）。ここに無いコマンドは検査対象外。
const KEY_COMMANDS = [
  'help',
  'stats',
  'skills',
  'model',
  'theme',
  'settings',
  'permissions',
  'approval-mode',
  'effort',
  'memory',
  'statusline',
  'clear',
];

async function main() {
  const cwd = process.cwd();
  const loaded = loadSettings(cwd);
  // 【補足】loadCliConfig は本来 CLI 引数（yargs の解析結果）なども受け取るが、ここではコマンド一覧さえ
  // 得られればよいので、引数は空オブジェクト、任意引数は undefined で埋めている。`as never` は
  // 型チェックを黙らせるための強制キャスト（Java の無検査キャストに近い）で、スクリプトなので厳密な型は諦めている。
  // 最後の { lspDisabled: true } は LSP（言語サーバー）の起動を止め、検査を速く・副作用なく済ませるため。
  const config = await loadCliConfig(
    loaded.merged as never,
    {} as never,
    cwd,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
    { lspDisabled: true },
  );
  // 【補足】OpenTUI 版の / 入力が実際に使うのと同じ関数（src/ui/opentui/slash-dispatch.ts）でコマンドを読み込む。
  // ここで組み込み・スキル・MCP・プロジェクト独自のコマンドがまとめて解決される。
  const cmds = await loadInteractiveCommands(config);
  const names = new Set(cmds.map((c) => c.name));
  console.log(`interactive commands loaded: ${names.size}`);
  let ok = true;
  for (const k of KEY_COMMANDS) {
    const present = names.has(k);
    console.log(`/${k.padEnd(14)} ${present ? 'Y' : 'N'}`);
    if (!present) ok = false;
  }
  console.log(ok ? 'COMMAND PARITY PASS' : 'COMMAND PARITY FAIL');
  // 【補足】終了コードで CI に合否を伝える（component-parity.sh は set -e なので 1 で即失敗になる）。
  process.exit(ok ? 0 : 1);
}

void main();
