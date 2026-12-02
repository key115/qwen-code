/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド `/import-config` の定義。
// Claude Code（~/.claude.json やその projects[<cwd>] 項目、.claude/settings.json 等）や
// Claude Desktop（claude_desktop_config.json）の設定ファイルから
// MCP サーバー定義を読み取り、Qwen Code の user / project 設定へ取り込む。
// - 実際の読み込み・書き込みは packages/cli/src/config/claudeMcpImport.ts の importClaudeMcpServers() が担当し、
//   このファイルは「引数の解析」「結果メッセージの整形」「実行可否のチェック」だけを行う。
// - コマンドは packages/cli/src/services/BuiltinCommandLoader.ts で組み込みコマンドとして登録される。
// - parseImportConfigArgs / formatClaudeMcpImportResult は export されておりテストからも直接呼ばれる。
import { t } from '../../i18n/index.js';
import {
  importClaudeMcpServers,
  type ClaudeMcpImportResult,
  type ClaudeMcpImportScope,
  type ClaudeMcpImportSource,
} from '../../config/claudeMcpImport.js';
import type {
  CommandContext,
  MessageActionReturn,
  SlashCommand,
} from './types.js';
import { CommandKind } from './types.js';

// 【補足】ユーザーが入力した取り込み元の別名 → 正式な取り込み元 ID の対応表。
// `Record<string, X>` は Java の Map<String, X> に相当するオブジェクト型。
// 未登録のキーを引くと undefined が返るので、parseSource() はそれを「不明な取り込み元」として扱う。
const SOURCE_ALIASES: Record<string, ClaudeMcpImportSource> = {
  all: 'all',
  claude: 'claude-code',
  'claude-code': 'claude-code',
  code: 'claude-code',
  desktop: 'claude-desktop',
  'claude-desktop': 'claude-desktop',
};

// 【補足】引数解析の結果。
// - sourceExplicit: ユーザーが取り込み元を明示したか（resolveImportSourceForScope() の既定値切り替えに使う）
// - help: ヘルプ表示が要求されたか
// - error: 解析エラー時のメッセージ（`?` は省略可能プロパティ。Java の nullable フィールドに近い）
interface ParsedImportConfigArgs {
  source: ClaudeMcpImportSource;
  sourceExplicit: boolean;
  scope: ClaudeMcpImportScope;
  help: boolean;
  error?: string;
}

function parseSource(value: string): ClaudeMcpImportSource | undefined {
  return SOURCE_ALIASES[value.toLowerCase()];
}

function parseScope(value: string): ClaudeMcpImportScope | undefined {
  if (value === 'user' || value === 'project') {
    return value;
  }
  return undefined;
}

// 【補足】`/import-config` の引数文字列を手書きのループで解析する。
// 対応する書式:
//   1. `--help` / `-h` / `help` → 即座に help: true を返す
//   2. `--from <src>` / `--from=<src>` → 取り込み元を指定
//   3. `--scope <user|project>` / `-s` / `--scope=<...>` → 書き込み先スコープを指定
//   4. 素の単語（例: `claude-code`）→ 取り込み元がまだ未指定なら取り込み元として扱う
// それ以外のトークンは「不明な引数」としてエラーを返す（例外は投げず、error フィールドで返す）。
// 既定値は source='all'（両方から取り込む）、scope='user'。
export function parseImportConfigArgs(args: string): ParsedImportConfigArgs {
  // 【補足】連続空白で分割し、filter(Boolean) で空文字列トークンを取り除く。
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  let source: ClaudeMcpImportSource = 'all';
  let sourceWasSet = false;
  let scope: ClaudeMcpImportScope = 'user';

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '--help' || token === '-h' || token === 'help') {
      return { source, sourceExplicit: sourceWasSet, scope, help: true };
    }

    if (token === '--from') {
      // 【補足】`tokens[++i]` で次のトークンを値として消費する（ループ変数を先に進める）。
      const value = tokens[++i];
      if (!value) {
        return {
          source,
          sourceExplicit: sourceWasSet,
          scope,
          help: false,
          error: t('Missing value for --from.'),
        };
      }
      const parsed = parseSource(value);
      if (!parsed) {
        return {
          source,
          sourceExplicit: sourceWasSet,
          scope,
          help: false,
          error: t('Unknown import source: {{source}}', { source: value }),
        };
      }
      source = parsed;
      sourceWasSet = true;
      continue;
    }

    if (token.startsWith('--from=')) {
      const value = token.slice('--from='.length);
      const parsed = parseSource(value);
      if (!parsed) {
        return {
          source,
          sourceExplicit: sourceWasSet,
          scope,
          help: false,
          error: t('Unknown import source: {{source}}', { source: value }),
        };
      }
      source = parsed;
      sourceWasSet = true;
      continue;
    }

    if (token === '--scope' || token === '-s') {
      const value = tokens[++i];
      const parsed = value ? parseScope(value) : undefined;
      if (!parsed) {
        return {
          source,
          sourceExplicit: sourceWasSet,
          scope,
          help: false,
          error: t('Expected --scope to be "user" or "project".'),
        };
      }
      scope = parsed;
      continue;
    }

    if (token.startsWith('--scope=')) {
      const value = token.slice('--scope='.length);
      const parsed = parseScope(value);
      if (!parsed) {
        return {
          source,
          sourceExplicit: sourceWasSet,
          scope,
          help: false,
          error: t('Expected --scope to be "user" or "project".'),
        };
      }
      scope = parsed;
      continue;
    }

    // 【補足】位置引数としての取り込み元指定。既に --from 等で指定済みなら、2 つ目はエラー扱いになる。
    const parsed = parseSource(token);
    if (parsed && !sourceWasSet) {
      source = parsed;
      sourceWasSet = true;
      continue;
    }

    return {
      source,
      sourceExplicit: sourceWasSet,
      scope,
      help: false,
      error: t('Unknown argument: {{arg}}', { arg: token }),
    };
  }

  return { source, sourceExplicit: sourceWasSet, scope, help: false };
}

// 【補足】project スコープに取り込む場合の取り込み元の既定値を補正する。
// Claude Desktop の設定はユーザー単位（プロジェクトの概念が無い）なので、
// `--scope project` で取り込み元を明示しなかった場合は 'all' ではなく 'claude-code' に絞る。
// ユーザーが明示的に 'all' を指定した場合はそのまま尊重する。
export function resolveImportSourceForScope(
  source: ClaudeMcpImportSource,
  scope: ClaudeMcpImportScope,
  sourceExplicit: boolean,
): ClaudeMcpImportSource {
  if (scope === 'project' && source === 'all' && !sourceExplicit) {
    return 'claude-code';
  }
  return source;
}

function usage(): string {
  return [
    t('Import MCP servers from Claude configs.'),
    '',
    t(
      'Usage: /import-config [all|claude-code|claude-desktop] [--scope user|project]',
    ),
    '',
    t('Examples:'),
    '  /import-config',
    '  /import-config claude-code',
    '  /import-config claude-desktop --scope user',
    '  /import-config --scope project',
  ].join('\n');
}

// 【補足】サーバー名の一覧を表示用に整形する。6 件を超える分は「+N more」に省略して表示を短く保つ。
function formatNameList(names: string[]): string {
  if (names.length <= 6) {
    return names.join(', ');
  }
  return `${names.slice(0, 6).join(', ')} +${names.length - 6} more`;
}

// 【補足】importClaudeMcpServers() の結果を、ユーザー向けの複数行メッセージ（MessageActionReturn）に変換する。
// 表示内容: 取り込んだサーバー / 既存のためスキップ / 予約名のためスキップ / 警告 /
// （何も見つからなかった場合のみ）確認したファイルパス一覧。
// スキップや警告が 1 件でもあれば messageType を 'warning' にして注意を促す。
export function formatClaudeMcpImportResult(
  result: ClaudeMcpImportResult,
): MessageActionReturn {
  const target = result.scope === 'user' ? 'user' : 'project';
  const importedNames = result.imported.map((entry) => entry.name);
  const skippedExisting = result.skipped
    .filter((entry) => entry.reason === 'already-exists')
    .map((entry) => entry.name);
  const skippedReserved = result.skipped
    .filter((entry) => entry.reason === 'reserved-name')
    .map((entry) => entry.name);
  const checkedPaths = result.scanned.map((entry) => entry.path);
  const lines: string[] = [];

  if (result.imported.length > 0) {
    lines.push(
      t('Imported {{count}} MCP server(s) to {{scope}} settings: {{names}}', {
        count: String(result.imported.length),
        scope: target,
        names: formatNameList(importedNames),
      }),
    );
  } else {
    lines.push(
      t('No new Claude MCP servers imported into {{scope}} settings.', {
        scope: target,
      }),
    );
  }

  if (skippedExisting.length > 0) {
    lines.push(
      t('Skipped existing server(s): {{names}}', {
        // 【補足】`[...new Set(arr)]` は重複除去の定番イディオム（複数の取り込み元に同名がある場合への対策）。
        names: formatNameList([...new Set(skippedExisting)]),
      }),
    );
  }

  if (skippedReserved.length > 0) {
    lines.push(
      t('Skipped unsupported server name(s): {{names}}', {
        names: formatNameList([...new Set(skippedReserved)]),
      }),
    );
  }

  if (result.errors.length > 0) {
    lines.push('', t('Warnings:'));
    lines.push(...result.errors.map((error) => `  - ${error}`));
  }

  if (
    result.imported.length === 0 &&
    result.skipped.length === 0 &&
    result.errors.length === 0
  ) {
    lines.push('', t('Checked:'));
    lines.push(...checkedPaths.map((filePath) => `  - ${filePath}`));
  }

  const messageType =
    result.errors.length > 0 || result.skipped.length > 0 ? 'warning' : 'info';

  return {
    type: 'message',
    messageType,
    content: lines.join('\n'),
  };
}

// 【補足】`/import-config` コマンド本体。
// - description は getter にしている。t() による翻訳を「参照された時点の言語設定」で評価するため
//   （/language で UI 言語を切り替えた後も正しい言語で表示される）。
// - supportedModes: 対話モード（TUI）だけでなく、非対話モード（-p）や ACP（エディタ連携）でも使える。
//   `as const` はリテラル型として固定する TypeScript の指定。
export const importConfigCommand: SlashCommand = {
  name: 'import-config',
  get description() {
    return t('Import MCP servers from Claude configs');
  },
  argumentHint: '[all|claude-code|claude-desktop] [--scope user|project]',
  examples: [
    '/import-config',
    '/import-config claude-code',
    '/import-config claude-desktop --scope user',
    '/import-config --scope project',
  ],
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<MessageActionReturn> => {
    const parsed = parseImportConfigArgs(args);
    if (parsed.help) {
      return {
        type: 'message',
        messageType: 'info',
        content: usage(),
      };
    }

    if (parsed.error) {
      return {
        type: 'message',
        messageType: 'error',
        content: `${parsed.error}\n\n${usage()}`,
      };
    }

    // 【補足】実行ポリシーでワークスペース設定への書き込みが禁止されているセッション
    // （例: SSH ワークスペースや ACP のスタンドアロン実行。acp-integration/ssh-workspace-guards.ts の
    // SSH_SLASH_COMMAND_POLICY、acp-integration/session/Session.ts の STANDALONE_SLASH_COMMAND_POLICY）では
    // project スコープへの取り込みを拒否する。
    // `?.` はオプショナルチェーン。executionPolicy が undefined なら比較結果は false になり、制限しない。
    if (
      parsed.scope === 'project' &&
      context.executionPolicy?.allowWorkspaceSettingsWrite === false
    ) {
      return {
        type: 'message',
        messageType: 'error',
        content: t(
          'Project configuration imports are not available in this session.',
        ),
      };
    }

    try {
      const importSource = resolveImportSourceForScope(
        parsed.source,
        parsed.scope,
        parsed.sourceExplicit,
      );
      // 【補足】同期処理で設定ファイルを読み、settings（LoadedSettings）経由で user / project 設定に書き込む。
      // cwd はプロジェクト単位の Claude 設定（projects[<cwd>] や <cwd>/.claude/settings.json）を探す基準
      // ディレクトリ（config 未初期化時は process.cwd()）。
      const result = importClaudeMcpServers({
        source: importSource,
        scope: parsed.scope,
        settings: context.services.settings,
        cwd: context.services.config?.getTargetDir() ?? process.cwd(),
      });
      return formatClaudeMcpImportResult(result);
    } catch (error) {
      return {
        type: 'message',
        messageType: 'error',
        content:
          error instanceof Error
            ? error.message
            : t('Import failed: {{error}}', {
                error: String(error),
              }),
      };
    }
  },
  // 【補足】入力補完。入力途中の文字列で前方一致する候補を返す（Tab 補完の候補一覧に使われる）。
  completion: async (_context, partialArg) => {
    const current = partialArg.trimStart();
    const candidates = [
      'all',
      'claude-code',
      'claude-desktop',
      '--scope user',
      '--scope project',
    ];
    return candidates.filter((candidate) => candidate.startsWith(current));
  },
};
