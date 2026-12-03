/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createCliSettingsService } from '../config/createCliSettingsService.js';

import type { AppPlugin } from '../app-plugins/types.js';
import type { SettingsService } from '@qwen-code/resource';
import type { StartFramework } from '../startup/frameworkFactory.js';
import {
  registerAppPluginRootOptions,
  registerAppPluginTerminalCommands,
  resolveAppPluginTerminalCommands,
  isAppPluginTerminalCommand,
} from '../app-plugins/commands.js';
import * as path from 'node:path';
import { homedir } from 'node:os';
import process from 'node:process';
import {
  Command,
  CommanderError,
  Option,
  InvalidArgumentError,
  type CommandUnknownOpts,
} from '@commander-js/extra-typings';
import {
  BRAND_CLI_BIN,
  BRAND_CLI_NAME,
  BRAND_ENV_PREFIX,
  coreEvents,
  escapePath,
  getVersion,
  isHeadlessMode,
  runLogger,
  sessionLogger,
  writeToStderr,
} from '@qwen-code/core';
import { createMcpCommand } from './mcp/index.js';
import { createPluginsCommand } from './plugins/index.js';
import { createSkillsCommand } from './skills/index.js';
import { createHooksCommand } from './hooks/index.js';
import { createAgentsCommand } from './agents/index.js';
import {
  damerauLevenshtein,
  findClosestCommand,
} from '../utils/commandSuggestion.js';
import {
  coerceCommaSeparated,
  coerceOptionalStringFlag,
} from '../utils/coerce.js';
import { normalizePermissionModeValue } from '../config/permissionMode.js';
import {
  applyEnvironmentDefaults,
  getStringArg,
  getTrimmedEnv,
} from '../config/cliEnvironment.js';
import {
  RootCommandExecutionError,
  StartupInputError,
  reportStartupInputError,
} from '../config/startupInputError.js';
import type { CliArgs } from '../config/config.js';
import {
  clearSettingsCache,
  loadEnvironment,
  getSettingsResolveOptions,
  restoreLoadedEnvironment,
  type LoadedSettings,
  type SettingSource,
} from '../config/settings.js';
import { isMultiSessionHost } from '../startup/determineStartupMode.js';
import { selectBuiltinExitOption } from '../startup/selectBuiltinExitOption.js';
import {
  resolveStartupWorkspace,
  type StartupWorkspace,
  type StartupWorkspaceArgs,
} from '../startup/startupWorkspace.js';

// 【補足】このファイルの役割: CLI のルートコマンド（`qwen [query...] [options]`）を
// Commander で組み立てる中心モジュール。src/qwen.tsx の main 処理から createCommand() が呼ばれる。
// 主な責務:
//   1. 全ルートオプション（-m, -p, --resume, --permission-mode など）の定義
//   2. サブコマンド（mcp / plugins / skills / hooks / agents）と
//      アプリプラグイン由来の端末コマンド・ルートオプションの登録（app-plugins/commands.ts）
//   3. 起動時の設定（Settings）と .env の読み込み、起動ワークスペース（resume 先など）の解決
//   4. 解析結果を検証・正規化して CliArgs を作る（buildCliArgs）
//   5. ルートアクションで startup/rootCommandHandler.ts の handleRootCommand() に処理を渡す
// yargs から Commander へ移行した経緯があり、yargs 互換の挙動を再現している箇所がある。

// 【補足】本解析の前に「下見（probe）」として rawArgv を解析し、起動ワークスペースの
// 決定に必要な引数（--resume / --session-id / --cwd など）を取り出す。
// 次の場合は undefined を返し、ワークスペース解決をルートアクション内まで遅らせる:
// ヘルプ・バージョン表示、プラグインのアクション付きオプション指定、
// 位置引数がサブコマンド名の可能性がある場合など。
function readStartupWorkspaceArgs(
  program: CommandUnknownOpts,
  rawArgv: readonly string[],
  actionOptions: readonly Option[],
): StartupWorkspaceArgs | undefined {
  // 只复用 Commander 的参数名与参数个数，不执行校验回调、命令或环境默认值。
  // 单独的解析器避免污染正式解析的累加参数和 option 来源。
  // Commander の引数名と引数の個数だけを再利用し、検証コールバック・コマンド・環境変数の既定値は実行しない。
  // 別のパーサーを使うことで、本番の解析で値を累積する引数やオプションの由来（source）を汚さない。
  const probe = new Command()
    .enablePositionalOptions()
    .exitOverride()
    .configureOutput({ writeErr: () => {} })
    .option('-h, --help');
  for (const option of program.options)
    probe.addOption(new Option(option.flags));
  for (const command of program.commands) {
    probe.addCommand(new Command(command.name()).aliases(command.aliases()));
  }
  let hasPluginAction = false;
  for (const option of actionOptions) {
    probe.on(`option:${option.name()}`, () => {
      hasPluginAction = true;
    });
  }
  try {
    const { operands } = probe.parseOptions([...rawArgv]);
    const opts = probe.opts() as Omit<StartupWorkspaceArgs, 'resume'> & {
      resume?: string | boolean;
      help?: boolean;
      version?: boolean;
    };
    if (
      opts.help ||
      opts.version ||
      hasPluginAction ||
      // 外部命令依赖项目 .env 完成发现，此时无法区分子命令与位置 prompt。
      // 等 Commander 确认进入根 action 后再处理，不能预先消费其 --resume。
      // 外部コマンドはプロジェクトの .env を読んでから見つかるため、この時点ではサブコマンドと
      // 位置引数のプロンプトを区別できない。Commander がルートのアクションに入ると確定してから処理し、
      // その --resume を先に消費してはならない。
      (operands.length > 0 &&
        (!isMultiSessionHost(opts) ||
          program.commands.some((command) =>
            getCommandNames(command).includes(operands[0]),
          )))
    ) {
      return undefined;
    }
    return {
      ...opts,
      resume: coerceOptionalStringFlag(opts.resume),
      sessionId:
        opts.sessionId ?? getTrimmedEnv(`${BRAND_ENV_PREFIX}SESSION_ID`),
    };
  } catch {
    // 缺少必需参数等错误交给正式解析统一报告。
    // 必須引数の不足などのエラーは、本番の解析でまとめて報告させる。
    return undefined;
  }
}

// 【補足】resourceRoot（プロジェクトディレクトリ等）を基準に設定を解決し、設定ファイルの
// エラーは警告フィードバックとして UI に流す（起動は止めない）。
// settingSources で読み込む層（user / project / local）を絞れる。
function loadStartupSettings(
  resourceRoot: string,
  settingsService: SettingsService,
  settingSources?: readonly SettingSource[],
): LoadedSettings {
  const settings = settingsService.resolve(
    getSettingsResolveOptions(resourceRoot, settingSources),
  );
  settings.errors.forEach((error) =>
    coreEvents.emitFeedback('warning', error.message),
  );
  return settings;
}

const PUBLIC_PERMISSION_MODE_VALUES = [
  'default',
  'accept_edits',
  'bypass_permissions',
  'dont_ask',
  'auto',
] as const;

// 【補足】PUBLIC_PERMISSION_MODE_VALUES はヘルプに表示する権限モードの一覧（'plan' は含めない）。
// `as const` で各要素を文字列リテラル型として固定し、読み取り専用のタプルにする。
//
// collect(): 同じオプションを複数回指定したとき値を配列に累積する Commander の引数パーサー。
// 例: `--allowed-tools a --allowed-tools b` → ['a', 'b']
function collect(val: string, prev: string[] | undefined): string[] {
  return prev ? [...prev, val] : [val];
}

function parseMaxTurns(value: string): number {
  const normalized = value.trim();
  const parsed = Number(normalized);
  if (!/^\d+$/.test(normalized) || !Number.isSafeInteger(parsed)) {
    throw new InvalidArgumentError(
      '--max-turns must be a non-negative integer (0 disables the limit)',
    );
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Command assembly helpers (moved from config.ts)
// ---------------------------------------------------------------------------
// コマンドの組み立て用の補助関数（config.ts から移動）。

function getCommandNames(cmd: CommandUnknownOpts): string[] {
  const names = [cmd.name()];
  for (const alias of cmd.aliases()) {
    names.push(alias);
  }
  return names;
}

// 【補足】値を取るルートオプションのフラグ一覧。プラグインが rawArgv から
// サブコマンド名を探すとき、`-m foo` の foo をコマンド名と誤認しないために使う
// （resolveAppPluginTerminalCommands() の valueOptionFlags として渡される）。
const GLOBAL_OPTIONS_WITH_VALUE = new Set([
  '-m',
  '--model',
  '--proxy',
  '--reasoning-effort',
  '--context-window',
  '-i',
  '--prompt-interactive',
  '-w',
  '--cwd',
  '--config-dir',
  '--workspace',
  '--worktree',
  '--permission-mode',
  '--allowed-mcp-server-names',
  '--tools',
  '--allowed-tools',
  '--disallowed-tools',
  '--permission-prompt-tool',
  '--attachment',
  '-e',
  '--extensions',
  '-o',
  '--output-format',
  '-f',
  '--input-format',
  '--max-output-tokens',
  '--fake-responses',
  '--record-responses',
  '--agent',
  '--agents',
  '--append-system-prompt',
  '--append-system-prompt-file',
  '--system-prompt',
  '--system-prompt-file',
  '--output-style',
  '--max-turns',
  '--max-model-request-retries',
  '--mcp-config',
  '--setting-sources',
  '--enable-builtin-skills',
  '--settings',
  '-r',
  '--resume',
  '--resume-session-at',
  '--resume-drops-turn',
  '-n',
  '--name',
  '--session-id',
  '--remote',
  '--delete-session',
  '--add-dir',
]);

// 【補足】-p/--print、--prompt、--input-format stream-json のいずれかがあれば
// 「明示的なヘッドレス（非対話）実行」と判定する。true の場合はサブコマンドを登録せず、
// 位置引数がサブコマンド名と同じでもプロンプトとして扱う（createCommand() 参照）。
function isExplicitHeadlessArgv(
  program: CommandUnknownOpts,
  rawArgv: readonly string[],
): boolean {
  // Parse option arity without dispatching commands or invoking option callbacks.
  // This also keeps flag-looking option values and tokens after `--` as data.
  // コマンドを振り分けたりオプションのコールバックを呼んだりせず、各オプションが取る引数の数を解析する。
  // フラグに見えるオプション値や `--` より後のトークンも、引数のデータとして扱う。
  const probe = new Command()
    .exitOverride()
    .configureOutput({ writeErr: () => {} });
  for (const option of program.options) {
    probe.addOption(new Option(option.flags));
  }
  try {
    probe.parseOptions([...rawArgv]);
    const options = probe.opts() as {
      print?: boolean;
      prompt?: string;
      inputFormat?: string;
    };
    return Boolean(
      options['print'] ||
        options['prompt'] !== undefined ||
        options['inputFormat'] === 'stream-json',
    );
  } catch {
    // Report invalid argv through the real parser.
    // 不正な引数は本来のパーサーを通じて報告する。
    return false;
  }
}

// 【補足】--attachment で渡されたファイルを、プロンプト先頭に付ける `@<パス>` 参照の列に変換する。
// 相対パスは baseDir 基準で絶対パス化し、重複を除き、最大 5 件まで（超過は例外）。
// escapePath() で空白などをエスケープし、@ 参照の解析で途切れないようにする。
// prependLegacyAttachments(): 既存プロンプトの前にこの接頭辞を連結する。
function buildAttachmentPrefix(
  attachments: string[] | undefined,
  baseDir: string,
): string {
  if (!attachments || attachments.length === 0) return '';

  const unique = new Set<string>();
  for (const attachment of attachments) {
    const trimmed = attachment.trim();
    if (!trimmed) continue;
    unique.add(
      path.isAbsolute(trimmed) ? trimmed : path.resolve(baseDir, trimmed),
    );
  }

  const MAX_LEGACY_ATTACHMENTS = 5;
  if (unique.size > MAX_LEGACY_ATTACHMENTS) {
    throw new Error(
      `too many attachments, only ${MAX_LEGACY_ATTACHMENTS} allowed`,
    );
  }

  return Array.from(unique)
    .map((attachment) => `@${escapePath(attachment)}`)
    .join(' ');
}

function prependLegacyAttachments(
  text: string | undefined,
  attachmentPrefix: string,
): string | undefined {
  if (!attachmentPrefix) return text;
  if (!text) return attachmentPrefix;
  return `${attachmentPrefix} ${text}`.trim();
}

/**
 * Builds validated `CliArgs` from the raw Commander parse result.
 */
// Commander の生の解析結果から、検証済みの `CliArgs` を組み立てる。
// 【補足】主な処理順:
//   1. 未知の --flag 拒否、コマンド名の打ち間違いの提案（編集距離 1 以内）
//   2. CLI で明示されたオプション名・環境変数から補ったオプション名の記録
//   3. --output-format / --permission-mode の値検証（不正なら reportStartupInputError で終了）
//   4. 位置引数（query）を対話モードなら promptInteractive、非対話なら prompt に振り分け
//   5. worktree / resume / name / カンマ区切り配列などの値の正規化
//   6. --attachment の @ 参照をプロンプトへ付加
//   7. --dangerously-skip-permissions / --yolo を bypass_permissions に変換
// parsedResult を直接書き換えてから CliArgs として返す（`as unknown as` は型を強制変換する二段キャスト）。
async function buildCliArgs(
  parsedResult: Record<string, unknown>,
  program: CommandUnknownOpts,
  rawArgv: readonly string[],
  suggestionCandidates: Array<{ name: string; aliases: readonly string[] }>,
): Promise<CliArgs> {
  const startupMessages: string[] = [];
  const deprecationWarnings: string[] = [];

  // Simulate yargs .strict() — reject unknown --flags that ended up in the
  // query positional due to allowUnknownOption(true).
  // yargs の .strict() と同様に、allowUnknownOption(true)
  // により位置引数のクエリに入った未知の --flags を拒否する。
  const queryRaw = parsedResult['query'] as string[] | undefined;
  if (queryRaw) {
    const unknownFlag = queryRaw.find(
      (arg) => arg.startsWith('--') && arg !== '--',
    );
    if (unknownFlag) {
      const flagName = unknownFlag.split('=')[0];
      await reportStartupInputError(`error: unknown option '${flagName}'`);
    }
  }

  // A single bare command-shaped token that matched no subcommand is likely a
  // mistyped command. When it is within edit distance 1 of a known command,
  // suggest the closest match and exit instead of silently sending the typo
  // to the model.
  // 単独のトークンがコマンド名のように見え、どのサブコマンドにも一致しなければ、
  // 入力ミスの可能性がある。既知のコマンドとの編集距離が
  // 1 以内なら最も近い候補を案内して終了し、誤入力をそのままモデルへ
  // 送信しない。
  const token = queryRaw?.length === 1 ? queryRaw[0] : undefined;
  const noCompetingIntent =
    !parsedResult['print'] &&
    !parsedResult['prompt'] &&
    !parsedResult['promptInteractive'] &&
    !parsedResult['continue'] &&
    !parsedResult['resume'] &&
    process.stdout.isTTY &&
    !rawArgv.includes('--');
  if (
    token !== undefined &&
    /^[a-zA-Z][a-zA-Z-]*$/.test(token) &&
    noCompetingIntent
  ) {
    const knownNames = new Set(
      suggestionCandidates.flatMap((candidate) => [
        candidate.name,
        ...candidate.aliases,
      ]),
    );
    const lower = token.toLowerCase();
    const match =
      lower !== token && knownNames.has(lower)
        ? lower
        : findClosestCommand(lower, suggestionCandidates, {
            maxEditDistance: 1,
          });
    if (match) {
      sessionLogger.event({
        level: 'info',
        kind: 'cli',
        type: 'cli.unknown_command_suggestion',
        data: {
          input_length: token.length,
          suggestion: match,
          distance: damerauLevenshtein(lower, match),
        },
      });
      const cliBin = BRAND_CLI_BIN;
      writeToStderr(
        `✖ unknown command "${token}"\n` +
          `  └ Did you mean ${cliBin} ${match}?\n\n` +
          `Run ${cliBin} --help to list commands, or ` +
          `${cliBin} -i "${token}" to send as a prompt.\n`,
      );
      sessionLogger.setExitContext({
        reason: 'input_error',
        exit_code: 1,
        message: `Unknown command: ${token}`,
        source: 'config.parseArgs',
      });
      throw new StartupInputError(`Unknown command: ${token}`);
    }
  }

  // Validate parsed options
  // 解析したオプションを検証する。
  const opts = parsedResult;
  opts['explicitCliOptionNames'] = program.options
    .filter(
      (option) =>
        program.getOptionValueSource(option.attributeName()) === 'cli',
    )
    .map((option) => option.attributeName())
    .sort();
  opts['environmentOptionNames'] = applyEnvironmentDefaults(opts);

  if (opts['f'] && !opts['outputFormat']) {
    opts['outputFormat'] = opts['f'];
  }
  const outputFormat = opts['outputFormat'] as string | undefined;
  if (
    typeof outputFormat === 'string' &&
    !['text', 'json', 'stream-json'].includes(outputFormat)
  ) {
    await reportStartupInputError(
      `Invalid values:\n  Argument: output-format, Given: "${outputFormat}", Choices: "text", "json", "stream-json"`,
    );
  }

  const VALID_PERMISSION_MODES = [
    'default',
    'plan',
    'auto',
    'bypass_permissions',
    'accept_edits',
    'dont_ask',
  ];
  const rawPermissionMode = opts['permissionMode'];
  if (typeof rawPermissionMode === 'string') {
    opts['permissionMode'] = normalizePermissionModeValue(rawPermissionMode);
  }
  const permissionModeArg = opts['permissionMode'] as string | undefined;
  if (
    typeof permissionModeArg === 'string' &&
    !VALID_PERMISSION_MODES.includes(permissionModeArg)
  ) {
    await reportStartupInputError(
      `Invalid values:\n  Argument: permission-mode, Given: "${permissionModeArg}", Choices: ${VALID_PERMISSION_MODES.map((v) => `"${v}"`).join(', ')}`,
    );
  }

  const isProvided = (value: unknown) =>
    value !== undefined && value !== false && value !== '';
  const remoteModeCount = [
    opts['resume'],
    opts['continue'],
  ].filter(isProvided).length;
  if (remoteModeCount > 1) {
    await reportStartupInputError(
      'Cannot combine --continue, --resume, --remote, and --remote-session.',
    );
  }

  const queryArr = opts['query'] as string[] | undefined;
  const q: string | undefined =
    queryArr && queryArr.length > 0 ? queryArr.join(' ') : undefined;
  const promptArg = getStringArg(opts, 'prompt');
  const inputFormatArg = getStringArg(opts, 'inputFormat');
  const cwdArg = getStringArg(opts, 'cwd') || getStringArg(opts, 'workspace');
  if (cwdArg) {
    opts['cwd'] = cwdArg;
  }

  if (promptArg && q) {
    await reportStartupInputError(
      'Cannot use both a positional prompt and the --prompt flag together',
    );
  }

  if (promptArg && opts['promptInteractive']) {
    await reportStartupInputError(
      'Cannot use both --prompt and --prompt-interactive (-i) together',
    );
  }

  const shouldUseInteractivePrompt = !isHeadlessMode({
    prompt: promptArg,
    inputFormat: inputFormatArg,
    print: !!opts['print'],
  });

  if (q && !opts['prompt']) {
    if (shouldUseInteractivePrompt) {
      startupMessages.push(
        'Positional arguments now default to interactive mode. To run in non-interactive mode, use -p/--print.',
      );
      opts['promptInteractive'] = q;
    } else {
      opts['prompt'] = q;
    }
  }

  opts['query'] = q || undefined;
  opts['startupMessages'] = startupMessages;
  const usedDeprecatedPromptFlag = rawArgv.some(
    (arg) => arg === '--prompt' || arg.startsWith('--prompt='),
  );
  if (usedDeprecatedPromptFlag) {
    deprecationWarnings.push(
      'The --prompt flag is deprecated. Use -p/--print with a positional prompt or stdin.',
    );
  }
  opts['deprecationWarnings'] = deprecationWarnings;

  // Handle worktree coercion
  // worktree の値を正規化する。
  if (opts['worktree'] !== undefined) {
    const worktreeVal = opts['worktree'];
    if (worktreeVal === true || worktreeVal === '') {
      opts['worktree'] = Math.random().toString(36).substring(2, 10);
    } else if (typeof worktreeVal === 'string') {
      opts['worktree'] =
        worktreeVal.trim() || Math.random().toString(36).substring(2, 10);
    }
  }

  // Handle resume coercion: Commander returns true for --resume without value
  // resume の値を正規化する。値なしの --resume に対して Commander は true を返す。
  opts['resume'] = coerceOptionalStringFlag(opts['resume']);
  // Handle name coercion
  // name の値を正規化する。
  const rawName = opts['name'];
  if (rawName !== undefined && typeof rawName === 'string') {
    opts['name'] = rawName.trim();
  }
  // Coerce comma-separated arrays
  // カンマ区切りの値を配列に変換する。
  if (opts['allowedMcpServerNames']) {
    opts['allowedMcpServerNames'] = coerceCommaSeparated(
      opts['allowedMcpServerNames'] as string[],
    );
  }
  if (opts['extensions']) {
    opts['extensions'] = coerceCommaSeparated(opts['extensions'] as string[]);
  }
  if (opts['addDir']) {
    opts['addDir'] = coerceCommaSeparated(opts['addDir'] as string[]);
  }
  if (opts['settingSources']) {
    opts['settingSources'] = coerceCommaSeparated(
      opts['settingSources'] as string[],
    );
  }
  if (opts['enableBuiltinSkills']) {
    opts['enableBuiltinSkills'] = coerceCommaSeparated(
      opts['enableBuiltinSkills'] as string[],
    );
  }

  const attachmentBaseDir = cwdArg ?? process.cwd();
  const effectivePromptInteractiveArg = getStringArg(opts, 'promptInteractive');
  const effectivePromptArg = getStringArg(opts, 'prompt');
  const attachmentPrefix = buildAttachmentPrefix(
    (opts['attachment'] as string[] | undefined) ?? undefined,
    attachmentBaseDir,
  );
  if (attachmentPrefix) {
    if (!opts['prompt'] && !opts['promptInteractive'] && !q) {
      if (shouldUseInteractivePrompt) {
        opts['promptInteractive'] = attachmentPrefix;
      } else {
        opts['prompt'] = attachmentPrefix;
      }
    } else if (effectivePromptInteractiveArg) {
      opts['promptInteractive'] = prependLegacyAttachments(
        effectivePromptInteractiveArg,
        attachmentPrefix,
      );
      opts['query'] = prependLegacyAttachments(
        opts['query'] as string | undefined,
        attachmentPrefix,
      );
    } else if (effectivePromptArg) {
      opts['prompt'] = prependLegacyAttachments(
        effectivePromptArg,
        attachmentPrefix,
      );
    }
  }

  if (opts['dangerouslySkipPermissions'] || opts['yolo']) {
    opts['permissionMode'] = 'bypass_permissions';
  }

  return opts as unknown as CliArgs;
}

// 【補足】子孫コマンドすべてに、親の出力先設定・ヘルプ設定・exitOverride（エラー時に
// process.exit せず例外を投げる設定）を再帰的に引き継ぐ。理由は createCommand() 末尾のコメント参照。
function propagateExitAndOutputSettings(cmd: CommandUnknownOpts): void {
  for (const child of cmd.commands) {
    child.configureOutput(cmd.configureOutput());
    child.configureHelp(cmd.configureHelp());
    child.exitOverride();
    propagateExitAndOutputSettings(child);
  }
}

/**
 * Builds the candidate pool for unknown-command typo suggestions from the
 * commands a user can actually discover: everything commander itself would
 * list in help (registered subcommands plus the implicit `help` command).
 * Internal commands are registered hidden, so they are excluded here for free
 * and can never be suggested.
 */
// 不明なコマンドの入力ミスに対する提案候補を、ユーザーが実際に
// 見つけられるコマンドから作る。Commander がヘルプに
// 表示する登録済みサブコマンドと暗黙の `help` を含める。
// 内部コマンドは非表示として登録されるため、ここでも自動的に除外され、
// 提案されることはない。
export function buildSuggestionCandidates(
  program: CommandUnknownOpts,
): Array<{ name: string; aliases: readonly string[] }> {
  const candidates = program
    .createHelp()
    .visibleCommands(program)
    .map((cmd) => ({ name: cmd.name(), aliases: cmd.aliases() as string[] }));
  // The root owns an action handler, so commander adds no implicit `help`
  // command to it; add the name explicitly so `hlep` still gets a suggestion.
  // ルートには独自のアクションがあるので、Commander は暗黙の `help` を
  // 追加しない。`hlep` にも候補を返せるよう、名前を明示的に追加する。
  candidates.push({ name: 'help', aliases: [] });
  return candidates;
}

// ---------------------------------------------------------------------------
// Root command factory
// ---------------------------------------------------------------------------
// ルートコマンドの生成

// 【補足】createCommand() の全体の流れ（コード上の記述順と実行順が異なる点に注意）:
//   A. ルートコマンドと全オプションを定義し、.action() にルートアクションを登録する
//      （アクション本体は parse 時に実行されるため、後で定義する builtinRootOptions や
//       startupWorkspace をクロージャ経由で参照できる）。
//   B. プラグインのルートオプションを登録し、明示的ヘッドレスでなければサブコマンドを登録する。
//   C. preAction フックで、通常のサブコマンド実行前にフレームワークを 'local' 構成で起動する。
//   D. 起動 Settings と .env を読み、起動ワークスペースを解決する（resume 等で別ディレクトリなら読み直し）。
//   E. 動的なプラグイン端末コマンドを解決し、最後に出力・終了設定を子孫へ伝播する。
// 呼び出し元の src/qwen.tsx が返された Command に対して parseAsync() を呼ぶ【推測】。
export async function createCommand(
  settingsService: SettingsService = createCliSettingsService({
    environmentPolicy: 'session',
  }),
  declarations: ReadonlyArray<
    Pick<
      AppPlugin,
      'getTerminalCommands' | 'getRootOptions' | 'resolveTerminalCommands'
    >
  > = [],
  startFramework?: StartFramework,
): Promise<Command> {
  // --- Block A: root command creation ---
  // --- A：ルートコマンドの作成 ---

  const rawArgv = process.argv.slice(2);

  const program = new Command()
    .name(BRAND_CLI_BIN)
    .description(
      `${BRAND_CLI_NAME} - Defaults to interactive mode. Use -p/--print for non-interactive output.`,
    )
    .exitOverride()
    .configureOutput({
      writeErr: (str) => runLogger.error(str),
      writeOut: (str) => process.stdout.write(str),
    })
    .enablePositionalOptions()
    .allowExcessArguments(true)
    .allowUnknownOption(true)
    .argument('[query...]', 'Initial prompt.')
    .option('-d, --debug', 'Run in debug mode', false)
    .option(
      '-m, --model <model>',
      'Model for the current session. Default and New Models use model name; Custom uses modelID',
    )
    .addOption(
      new Option(
        '--proxy <url>',
        'Use an explicit proxy supplied by an SDK host',
      ).hideHelp(),
    )
    .option('--reasoning-effort <level>', 'Set reasoning effort level')
    .option(
      '--thinking <mode>',
      'Set thinking mode (auto, adaptive, enabled, or disabled)',
    )
    .option(
      '--thinking-budget <tokens>',
      'Set a fixed thinking token budget (implies --thinking enabled)',
    )
    .option(
      '--context-window <size>',
      'Explicit context window for supported models',
    )
    .addOption(
      new Option('--list-models', 'List available models for the current user'),
    )
    .addOption(
      new Option(
        '--prompt <text>',
        'Provide a prompt as an option value',
      ).hideHelp(),
    )
    .option(
      '-i, --prompt-interactive <text>',
      'Execute prompt and continue in interactive mode',
    )
    .option('-w, --cwd <dir>', 'Change working directory before startup')
    .option(
      '--config-dir <dir>',
      'Use a custom user-level config root for this run',
    )
    .addOption(new Option('--workspace <dir>').hideHelp())
    .option('--worktree [name]', 'Start in a new git worktree')
    .option(
      '--permission-mode <mode>',
      `Set the permission mode (choices: ${PUBLIC_PERMISSION_MODE_VALUES.join(', ')})`,
    )
    .option('--dangerously-skip-permissions', 'Bypass all permission checks')
    .addOption(
      new Option(
        '--messaging-socket-path <path>',
        'Bind cross-session peer messaging to a specific Unix socket path',
      ).hideHelp(),
    )
    .addOption(new Option('--yolo').hideHelp())
    .addOption(new Option('--acp', 'Starts the agent in ACP mode').hideHelp())
    .addOption(
      new Option(
        '--sdk',
        'Start the private SDK daemon protocol server',
      ).hideHelp(),
    )
    .option(
      '--allowed-mcp-server-names <name>',
      'Allowed MCP server names',
      collect,
    )
    .option(
      '--tools <tools...>',
      'Restrict available built-in tools ("" to disable all, "default" for all; use -p or -- to separate from query)',
    )
    .option('--allowed-tools <tool>', 'Tools to allow', collect)
    .option('--disallowed-tools <tool>', 'Tools to deny', collect)
    .addOption(
      new Option(
        '--permission-prompt-tool <tool>',
        'MCP tool or "stdio" for permission prompts',
      ).hideHelp(),
    )
    .option(
      '--attachment <file>',
      'Attach files to the initial prompt',
      collect,
    )
    .addOption(
      new Option('-e, --extensions <ext>', 'Extensions to use')
        .argParser(collect)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '-l, --list-extensions',
        'List all available extensions and exit',
      ).hideHelp(),
    )
    .option('--plugin-dir <dir>', 'Plugin directories to load', collect)
    .option('-c, --continue', 'Continue the most recent session')
    .option(
      '--fork-session',
      'Create a new session from a resumed conversation',
    )
    .option('-r, --resume [id]', 'Resume a previous session by identifier')
    .addOption(
      new Option(
        '--resume-session-at <uuid>',
        'Resume the conversation through a specific message UUID',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--resume-drops-turn <uuid>',
        'Guard a truncating resume against discarding another turn',
      ).hideHelp(),
    )
    .option('-n, --name <name>', 'Set a display name for this session')
    .option('--session-id <id>', 'Use a specific session ID')
    .option('--list-sessions', 'List available sessions and exit')
    .option('--delete-session <index>', 'Delete a session by index number')
    .option(
      '--add-dir <dir>',
      'Additional directories to include in the workspace',
      collect,
    )
    .addOption(new Option('--screen-reader').hideHelp())
    .addOption(new Option('--alternate-buffer').hideHelp())
    .option('-o, --output-format <format>', 'The format of the CLI output')
    .addOption(new Option('-f <format>').hideHelp())
    .option('--input-format <format>', 'The format of the CLI input')
    .addOption(new Option('-q, --quiet').default(false).hideHelp())
    .option('--max-output-tokens <size>', 'Set maximum model output tokens')
    .option(
      '-p, --print',
      'Print response and exit (non-interactive)',
      () => true,
    )
    .addOption(
      new Option(
        '--fake-responses <path>',
        'Path to fake model responses',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--record-responses <path>',
        'Path to record model responses',
      ).hideHelp(),
    )
    .addOption(new Option('--raw-output').hideHelp())
    .addOption(new Option('--accept-raw-output-risk').hideHelp())
    .addOption(
      new Option(
        '--include-partial-messages',
        'Include partial messages in stream-json',
      )
        .default(false)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--include-hook-events',
        'Include hook lifecycle events in stream-json output',
      )
        .default(false)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--session-mirror',
        'Emit transcript mirror frames for the Agent SDK',
      )
        .default(false)
        .hideHelp(),
    )
    .option(
      '--no-session-persistence',
      'Disable session persistence - sessions will not be saved to disk and cannot be resumed (only works with --print)',
    )
    .addOption(
      new Option(
        '--emit-reference-content',
        'Emit expanded @file reference content in stream-json user output',
      )
        .default(false)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--headless-fast-hooks',
        'Skip user hooks for this headless run',
      )
        .default(false)
        .hideHelp(),
    )
    .addOption(
      new Option('--bare', 'Start a minimal headless control session')
        .default(false)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--replay-user-messages',
        'Replay user messages in stream-json',
      )
        .default(false)
        .hideHelp(),
    )
    .option('--agent <name>', 'Agent for the current session')
    .option('--agents <json>', 'JSON object defining custom agents')
    .option(
      '--append-system-prompt <text>',
      'Append to the default system prompt',
    )
    .addOption(new Option('--append-system-prompt-file <path>').hideHelp())
    .option('--system-prompt <text>', 'System prompt for the session')
    .addOption(new Option('--system-prompt-file <path>').hideHelp())
    .option('--output-style <style>', 'Output style for this session')
    .addOption(
      new Option('--max-turns <count>', 'Maximum turns per query')
        .argParser(parseMaxTurns)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--max-model-request-retries <count>',
        'Maximum retries for Provider model requests',
      ),
    )
    .option(
      '--mcp-config <config>',
      'Load MCP servers from JSON file(s) or inline JSON',
      collect,
    )
    .option(
      '--strict-mcp-config',
      'Only use MCP servers from --mcp-config',
      false,
    )
    .addOption(
      new Option(
        '--allow-plugin-mcp',
        'Allow MCP servers from enabled plugins when using --strict-mcp-config',
      )
        .default(false)
        .hideHelp(),
    )
    .option(
      '--setting-sources <source>',
      'Setting sources to load (user, project, local)',
      collect,
    )
    .addOption(
      new Option(
        '--disable-builtin-skills',
        'Skip loading bundled/built-in skills',
      )
        .default(false)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--enable-builtin-skills <skills>',
        'Load only the named bundled/built-in skills (comma-separated or repeatable)',
      )
        .argParser(collect)
        .hideHelp(),
    )
    .option(
      '--settings <json>',
      'Load additional settings from a JSON file path or inline JSON string',
    )
    .version(await getVersion(), '-v, --version')
    .action(async (query, options) => {
      // 【補足】ルートアクション（サブコマンドに一致しなかった場合に実行される）:
      //   1. プラグインのアクション付きオプションが指定されていれば、検証して該当アクションを実行し終了。
      //      ただし --list-models のような組み込みの「表示して終了」オプションがあり、
      //      それを製品側が置き換えていない場合は通常経路に任せる。
      //   2. 起動ワークスペースが未解決なら、ここで resume 先などを解決し、必要なら設定を読み直す。
      //   3. buildCliArgs() で CliArgs を作り、handleRootCommand() で TUI/ヘッドレス等の起動へ進む。
      // `??=` は左辺が null/undefined のときだけ代入する演算子。
      if (!builtinRootOptions.hasAction()) builtinRootOptions.validate(options);
      let cliArgs: CliArgs | undefined;
      if (builtinRootOptions.hasAction()) {
        const multiSessionHost = isMultiSessionHost(options);
        if (multiSessionHost) {
          // Discovery may have loaded project defaults before a plugin yields
          // to SDK/ACP. Validate these routes against the user environment.
          // プラグインが処理を SDK/ACP に委ねる前に、コマンド探索がすでにプロジェクトの
          // 既定値を読み込んでいる場合がある。これらの経路はユーザー環境で検証する。
          restoreLoadedEnvironment();
          loadStartupSettings(homedir(), settingsService, ['user']);
        }
        const validationOptions = { ...options };
        applyEnvironmentDefaults(validationOptions);
        const candidates = builtinRootOptions.validate(validationOptions);
        if (candidates.length > 0) {
          if (multiSessionHost) {
            // An eligible plugin (such as Worker) keeps its original workspace.
            // 起動条件を満たすプラグイン（Worker など）は元のワークスペースを維持する。
            restoreLoadedEnvironment();
            loadEnvironment(initialSettings.merged, initialResourceRoot);
          }
          // Normalize only after the action's environment has been selected.
          // アクションの実行環境を選んだ後にだけ正規化する。
          cliArgs = await buildCliArgs(
            { ...options, query },
            program,
            rawArgv,
            buildSuggestionCandidates(program),
          );
          const builtinExit = selectBuiltinExitOption(cliArgs);
          const productOwnsBuiltinExit =
            builtinExit !== undefined &&
            builtinRootOptions.replacedRootOptions.has(builtinExit);
          if (builtinExit === undefined || productOwnsBuiltinExit) {
            const action = builtinRootOptions.selectAction(candidates, {
              ...cliArgs,
            });
            if (action) {
              try {
                await action(query);
              } catch (error) {
                if (error instanceof CommanderError) throw error;
                throw new RootCommandExecutionError(error);
              }
              return;
            }
          }
        }
      }
      if (!startupWorkspace) {
        // 环境仅用于命令发现。位置 prompt 确认属于根命令后，先撤销注入再解析
        // 会话，避免旧目录的环境值或 Settings 缓存泄漏到 Resume。
        // 環境変数はコマンド探索のためだけに読み込んだもの。位置引数のプロンプトがルートコマンドに
        // 属すると確定したら、注入した環境を先に取り消してからセッションを解決し、
        // 古いディレクトリの環境変数値や Settings のキャッシュが Resume に漏れないようにする。
        restoreLoadedEnvironment();
        startupWorkspace = await resolveStartupWorkspace({
          ...options,
          resume: coerceOptionalStringFlag(options.resume),
          sessionId:
            options.sessionId ?? getTrimmedEnv(`${BRAND_ENV_PREFIX}SESSION_ID`),
        });
        if (
          path.resolve(startupWorkspace.resourceRoot) ===
          path.resolve(initialResourceRoot)
        ) {
          // 归属未变，只恢复解析期间撤销的环境；复用 Settings，避免重复迁移和告警。
          // 所属ディレクトリが変わらないなら、解決中に取り消した環境変数を戻すだけにする。
          // Settings は再利用し、設定移行や警告が重複して実行されるのを避ける。
          loadEnvironment(initialSettings.merged, initialResourceRoot);
        } else {
          clearSettingsCache();
          loadStartupSettings(
            startupWorkspace.resourceRoot,
            settingsService,
            isMultiSessionHost(options) ? ['user'] : undefined,
          );
          // A yielded action must not retain defaults from the previous workspace.
          // 委譲先のアクションに、以前のワークスペースの既定値を残さない。
          cliArgs = undefined;
        }
      }
      const parsedResult = { ...options } as Record<string, unknown>;
      parsedResult['query'] = query;
      cliArgs ??= await buildCliArgs(
        parsedResult,
        program,
        rawArgv,
        buildSuggestionCandidates(program),
      );
      // argv is fully known here; the root command's startup tail follows.
      // The startup tail is imported lazily so subcommand routes never pay for
      // the root command's module graph. Failures are tagged so main()'s
      // parse-error epilogue cannot mistake them for bad argv and drop their
      // exit code.
      // この時点で argv はすべて確定している。続いてルートコマンドの残りの起動処理が走る。
      // サブコマンドがルートコマンドの依存モジュールを読み込まずに済むよう、
      // 残りの起動処理は必要時にインポートする。起動の失敗には印を付け、
      // main() の解析エラー処理が不正な argv と取り違えて終了コードを失わないように
      // する。
      const { handleRootCommand } = await import(
        '../startup/rootCommandHandler.js'
      );
      try {
        // main supplies the startup callback; parser-only callers stub the root handler.
        // main は起動用のコールバックを渡す。パーサーだけを使う呼び出し元では、ルートのハンドラーをスタブにする。
        await handleRootCommand(
          cliArgs,
          startupWorkspace,
          settingsService,
          startFramework!,
        );
      } catch (error) {
        throw new RootCommandExecutionError(error);
      }
    });

  const builtinRootOptions = registerAppPluginRootOptions(
    program,
    declarations,
    settingsService,
    startFramework,
  );
  const explicitHeadless = isExplicitHeadlessArgv(program, rawArgv);
  // Commander selects subcommands before the root action. Explicit headless
  // input must reach that action even when the positional prompt is `login`.
  // Commander はルートのアクションより先にサブコマンドを選ぶ。明示的なヘッドレス入力では、
  // 位置引数のプロンプトが `login` であってもルートのアクションに届ける。
  if (!explicitHeadless) {
    program
      .addCommand(createMcpCommand())
      .addCommand(createPluginsCommand())
      .addCommand(createSkillsCommand())
      .addCommand(createHooksCommand())
      .addCommand(createAgentsCommand());
    registerAppPluginTerminalCommands(
      program as unknown as Command,
      declarations,
      settingsService,
      startFramework,
    );
  }
  program.hook('preAction', async (_root, command) => {
    if (
      !startFramework ||
      command === program ||
      isAppPluginTerminalCommand(command)
    )
      return;
    // 普通子命令也进入同一个 Framework，但本地操作不启动登录或后台服务。
    // 通常のサブコマンドも同じ Framework を通るが、ローカル操作なのでログインや
    // バックグラウンドサービスは起動しない（command: 'local'）。
    // 【補足】ルート自身・プラグイン由来のコマンド（独自に起動する）・startFramework 未指定
    // （パーサーだけを使うテスト等）の場合は何もしない。
    const options = command.optsWithGlobals() as unknown as CliArgs;
    const input = {
      argv: options,
      settings: settingsService.resolve(
        getSettingsResolveOptions(process.cwd()),
      ),
      command: 'local' as const,
    };
    await startFramework('command', input);
  });

  const workspaceArgs = readStartupWorkspaceArgs(
    program,
    rawArgv,
    builtinRootOptions.actionOptions,
  );
  // CLI 负责启动设置及 .env；先读取，才能让会话探测看到环境中的 SESSION_ID。
  // 多会话宿主只读用户来源，不先加载启动目录的项目环境。
  // 起動時の設定と .env の読み込みは CLI が担う。先に読み込んでおくことで、セッションの探索が
  // 環境変数の SESSION_ID を参照できる。
  // マルチセッションのホスト（SDK/ACP など）はユーザー設定だけを読み、起動ディレクトリの
  // プロジェクト環境は先に読み込まない。
  const settingSources =
    workspaceArgs && isMultiSessionHost(workspaceArgs)
      ? (['user'] as const)
      : undefined;
  const launchResourceRoot = settingSources ? homedir() : process.cwd();
  const launchSettings = loadStartupSettings(
    launchResourceRoot,
    settingsService,
    settingSources,
  );
  if (workspaceArgs) {
    workspaceArgs.sessionId ??= getTrimmedEnv(`${BRAND_ENV_PREFIX}SESSION_ID`);
  }
  let startupWorkspace: StartupWorkspace | undefined = workspaceArgs
    ? await resolveStartupWorkspace(workspaceArgs)
    : undefined;
  const initialResourceRoot =
    startupWorkspace?.resourceRoot ?? launchResourceRoot;
  let initialSettings = launchSettings;
  if (path.resolve(initialResourceRoot) !== path.resolve(launchResourceRoot)) {
    // Resume / Worktree 换了归属，撤销旧目录环境后再加载；同目录直接复用。
    // Resume や Worktree によって所属ディレクトリが変わった場合は、古いディレクトリの環境を
    // 取り消してから読み込み直す。同じディレクトリならそのまま再利用する。
    restoreLoadedEnvironment();
    clearSettingsCache();
    initialSettings = loadStartupSettings(
      initialResourceRoot,
      settingsService,
      settingSources,
    );
  }

  // Resolve product commands only after startup Settings and .env are loaded.
  // 製品のコマンドを解決するのは、起動時の Settings と .env を読み込んだ後。
  await resolveAppPluginTerminalCommands(
    program as unknown as Command,
    declarations,
    {
      rawArgv: Object.freeze([...rawArgv]),
      explicitHeadless,
      valueOptionFlags: [
        ...GLOBAL_OPTIONS_WITH_VALUE,
        ...builtinRootOptions.valueOptionFlags,
      ],
    },
    settingsService,
    startFramework,
  );

  // commander's addCommand() — unlike the .command() factory — does not
  // propagate root settings to mounted commands, and the root is deliberately
  // lenient (allowUnknownOption, allowExcessArguments) so a full
  // copyInheritedSettings would leak that leniency to subcommands. After the
  // whole tree is assembled, one pass propagates only the exit and output
  // configuration from each parent to its descendants.
  // Commander の addCommand() は .command() と
  // 違って登録したコマンドにルートの設定を引き継がない。ルートは意図的に
  // allowUnknownOption と allowExcessArguments を
  // 許可しているため、copyInheritedSettings の
  // 全量コピーではサブコマンドまで検証が緩くなる。ツリーを組み立て終えてから
  // 1 回だけたどり、終了と出力の設定だけを親から子孫に渡す。
  propagateExitAndOutputSettings(program);

  return program as unknown as Command;
}
