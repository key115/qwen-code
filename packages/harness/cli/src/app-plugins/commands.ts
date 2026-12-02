/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「アプリプラグイン（App Plugin: CLI を土台に製品固有の機能を
// 載せる仕組み）」が提供するコマンド類を、ホスト CLI に組み込む処理をまとめている。
// - スラッシュコマンド（対話 UI の /xxx）の合成: appendAppPluginSlashCommands()
//   → services/CommandService.ts から呼ばれる。
// - 端末コマンド（`qwen <subcommand>` 形式、Commander のコマンド）の登録・動的解決:
//   registerAppPluginTerminalCommands() / resolveAppPluginTerminalCommands()
// - ルートオプション（`qwen --xxx`）の登録と、そのオプションに紐づくアクション選択:
//   registerAppPluginRootOptions()
//   → いずれも commands/index.ts から呼ばれる。
// - 端末コマンドの実行ライフサイクル（フレームワーク起動 → アクション実行 → 出力 → 終了）:
//   runTerminalCommand()（commands/mcp/enable.ts などからも利用）
// Commander は Node.js 向けの CLI 引数パーサーライブラリ（Java の picocli に近い）。

import type {
  Command,
  Option,
  CommandUnknownOpts,
} from '@commander-js/extra-typings';
import { getAppPlugins } from './registry.js';
import type { BuiltinPluginContributions } from '@qwen-code/core';
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';
import type { SettingsService } from '@qwen-code/resource';
import type { StartFramework } from '../startup/frameworkFactory.js';
import type { CliArgs } from '../config/config.js';
import type {
  AppPlugin,
  AppTerminalCommandResolutionContext,
  BuiltinRootOptionContribution,
  AppTerminalCommandResult,
} from './types.js';

// Each command captures its own startup callback and Settings, never a global owner.
// 各コマンドは、自分用の起動コールバックと Settings を保持する。プロセス全体の所有者は参照しない。
const commandStarts = new WeakMap<
  CommandUnknownOpts,
  (components: 'plugins' | 'auth' | 'local') => ReturnType<StartFramework>
>();
const productTerminalCommands = new WeakSet<CommandUnknownOpts>();

// 【補足】commandStarts は「コマンドオブジェクト → フレームワーク起動関数」の対応表。
// WeakMap / WeakSet はキーへの弱参照で、コマンドが不要になれば GC で自動的に消える
// （Java の WeakHashMap に相当）。productTerminalCommands は製品（プラグイン）由来の
// 端末コマンドの集合で、同じコマンドを二重に置換しないための判定に使う。
//
// attachCommandStartup(): コマンドに「実行時にフレームワークを起動する関数」を紐づける。
// 起動時点のコマンドライン引数（optsWithGlobals: 親コマンドのオプションも含む）と
// カレントディレクトリに応じて解決した設定を渡す。--remote-control 指定時は
// 'remoteWorker' モード、通常は 'command' モードで起動する。
// settings.js は動的 import（`await import()`）で遅延読み込みし、起動コストを抑えている。
function attachCommandStartup(
  command: CommandUnknownOpts,
  settings: SettingsService,
  startFramework: StartFramework,
): void {
  commandStarts.set(command, async (components) => {
    const { getSettingsResolveOptions } = await import('../config/settings.js');
    const argv = command.optsWithGlobals() as unknown as CliArgs;
    return startFramework(
      command.optsWithGlobals()['remoteControl'] ? 'remoteWorker' : 'command',
      {
        argv,
        settings: settings.resolve(getSettingsResolveOptions(process.cwd())),
        command: components,
      },
    );
  });
}

// 【補足】そのコマンドがアプリプラグイン由来（起動関数が紐づいている）かを判定する。
// commands/index.ts で、ホスト側のコマンド前処理を適用するかの判断に使われる。
export function isAppPluginTerminalCommand(
  command: CommandUnknownOpts,
): boolean {
  return commandStarts.has(command);
}

/** Plugin builtins replace host builtins; other sources use the common resolver. */
// プラグインの組み込みコマンドはホストの組み込みコマンドに優先する。その他の読み込み元には共通の解決処理を使う。
export function appendAppPluginSlashCommands(
  commands: readonly SlashCommand[],
  contributions?: BuiltinPluginContributions,
): SlashCommand[] {
  // 【補足】処理の流れ（プラグインのスラッシュコマンド 1 件ごと）:
  //   1. 組み込み（BUILT_IN）かつ fallback でなければ、同名のホスト組み込みコマンドを取り除く。
  //   2. DYNAMIC（動的）コマンドは名前検査をせず末尾に追加する。
  //   3. それ以外は名前（別名 altNames を含む）が小文字英数字とハイフンの形式か、
  //      既存の組み込み名と重複しないかを検査し、違反なら例外を投げる。
  //   4. 組み込みコマンドは「組み込みの並びの末尾（スキル等の前）」に挿入し、
  //      それ以外は末尾に追加する。
  // fallback コマンドは「同名が無いときだけ使われる控え」なので重複検査の対象外。
  const merged = [...commands];
  const hostCommands = new Set(commands);
  for (const command of getAppPlugins(
    contributions,
  )?.getAppPluginSlashCommands() ?? []) {
    if (command.kind === CommandKind.BUILT_IN && !command.fallback) {
      const index = merged.findIndex(
        (existing) =>
          hostCommands.has(existing) &&
          existing.kind === CommandKind.BUILT_IN &&
          existing.name === command.name,
      );
      if (index >= 0) merged.splice(index, 1);
    }
    if (command.kind === CommandKind.DYNAMIC) {
      merged.push(command);
      continue;
    }
    // Skills and other non-builtin sources must reach SlashCommandResolver.
    // スキルなどの組み込み以外の読み込み元は SlashCommandResolver まで渡す必要がある。
    const names = new Set(
      merged
        .filter(
          (entry) =>
            entry.kind === CommandKind.BUILT_IN &&
            (hostCommands.has(entry) || !entry.fallback),
        )
        .flatMap((entry) => [entry.name, ...(entry.altNames ?? [])]),
    );
    for (const name of [command.name, ...(command.altNames ?? [])]) {
      if (
        !/^[a-z][a-z0-9-]*$/.test(name) ||
        (!command.fallback && names.has(name))
      ) {
        throw new Error(
          `Invalid or duplicate app plugin slash command: ${name}`,
        );
      }
      if (!command.fallback) names.add(name);
    }
    if (command.kind === CommandKind.BUILT_IN && !command.fallback) {
      // Reserve plugin builtin names before Skills without reordering host entries.
      // ホスト側の並びを変えず、スキルより先にプラグインの組み込み名を予約する。
      const index = merged.findIndex(
        (entry) => entry.kind !== CommandKind.BUILT_IN || entry.fallback,
      );
      merged.splice(index < 0 ? merged.length : index, 0, command);
    } else {
      merged.push(command);
    }
  }
  return merged;
}

// 【補足】アプリプラグインが静的に宣言した端末コマンドを Commander のルート（program）に登録する。
// 各コマンドについて:
//   1. 同名のホストコマンドがあれば置換対象にする（主名一致のみ）。
//   2. reserveCommandNames() で名前・別名の形式と重複を検査する（子コマンドも再帰的に）。
//   3. startup が 'local' 以外なら、コマンドと全子孫に起動関数を紐づけ、
//      実行直前（preAction フック）に出力リスナーを初期化して溜めた出力を流す。
//   4. 置換対象を取り除いてから追加する。
// declarations の型 `Pick<AppPlugin, ...>` は AppPlugin から指定メソッドだけを抜き出した型。
export function registerAppPluginTerminalCommands(
  program: Command,
  declarations: ReadonlyArray<
    Pick<
      AppPlugin,
      'getTerminalCommands' | 'getRootOptions' | 'resolveTerminalCommands'
    >
  > = [],
  settingsService?: SettingsService,
  startFramework?: StartFramework,
): void {
  const hostCommands = new Set(program.commands);
  for (const entry of declarations.flatMap(
    (entry) => entry.getTerminalCommands?.() ?? [],
  )) {
    const { command, hidden, startup } =
      'name' in entry ? { command: entry } : entry;
    // Trusted product declarations replace a complete host command tree. Only
    // matching primary names can replace; alias collisions remain errors.
    // 信頼済み製品の宣言は、ホストのコマンドツリー全体を置き換えられる。
    // 置換できるのは主名が一致する場合だけ。エイリアスの衝突はエラーにする。
    const replaced = program.commands.find(
      (existing) =>
        hostCommands.has(existing) &&
        !productTerminalCommands.has(existing) &&
        existing.name() === command.name(),
    );
    const names = new Set(
      program.commands
        .filter((existing) => existing !== replaced)
        .flatMap((existing) => [existing.name(), ...existing.aliases()]),
    );
    reserveCommandNames(command, names);
    const attach = (node: CommandUnknownOpts) => {
      if (settingsService && startFramework && startup !== 'local')
        attachCommandStartup(node, settingsService, startFramework);
      for (const child of node.commands) attach(child);
    };
    attach(command);
    if (startup !== 'local')
      command.hook('preAction', async () => {
        const { initializeOutputListenersAndFlush } = await import(
          '../utils/outputListeners.js'
        );
        initializeOutputListenersAndFlush();
      });
    if (replaced) {
      // Commander has no removeCommand API; its runtime array is mutable even
      // though extra-typings exposes a readonly view.
      // Commander に removeCommand API はない。extra-typings は
      // 読み取り専用の型として公開しているが、実行時の配列は変更できる。
      (program.commands as CommandUnknownOpts[]).splice(
        program.commands.indexOf(replaced),
        1,
      );
    }
    program.addCommand(command, { hidden });
    productTerminalCommands.add(command);
  }
}

/** Dynamic commands cannot replace any command or alias already mounted. */
// 動的コマンドは、登録済みのコマンドやエイリアスを置き換えられない。
export async function resolveAppPluginTerminalCommands(
  program: Command,
  declarations: ReadonlyArray<
    Pick<
      AppPlugin,
      'getTerminalCommands' | 'getRootOptions' | 'resolveTerminalCommands'
    >
  >,
  context: Omit<AppTerminalCommandResolutionContext, 'reservedCommandNames'>,
  settingsService?: SettingsService,
  startFramework?: StartFramework,
): Promise<void> {
  // 【補足】静的登録の後に、プラグインが実行時に決める（例: 設定やサインイン状態に依存する）
  // 端末コマンドを非同期で問い合わせて登録する。既に使われている名前一覧
  // （reservedCommandNames）をプラグインへ渡し、衝突しない名前を選べるようにしている。
  // Command 単体で返された場合は startup: 'local'（フレームワーク起動なし）として扱う。
  const names = new Set(
    program.commands.flatMap((command) => [
      command.name(),
      ...command.aliases(),
    ]),
  );
  for (const declaration of declarations) {
    const commands =
      (await declaration.resolveTerminalCommands?.({
        ...context,
        reservedCommandNames: new Set(names),
      })) ?? [];
    for (const entry of commands) {
      const { command, hidden, startup } =
        'name' in entry ? { command: entry, startup: 'local' } : entry;
      reserveCommandNames(command, names);
      if (settingsService && startFramework && startup !== 'local')
        attachCommandStartup(command, settingsService, startFramework);
      program.addCommand(command, { hidden });
    }
  }
}

// 【補足】アプリプラグインが提供するルートオプション（例: `qwen --some-flag`）を登録し、
// 解析後に使うヘルパーを返す。戻り値のオブジェクト:
// - valueOptionFlags: 値を取るオプションのフラグ一覧（位置引数の解釈で値を誤認しないため）
// - actionOptions / hasAction(): アクション（そのオプション指定時に実行する処理）付きのオプション
// - replacedRootOptions: プラグインに置き換えられたホストのオプション属性名
// - validate(): 実際に指定され、検証を通過したアクション付きオプションを返す
// - selectAction(): 選ばれたアクションを runTerminalCommand() 経由で実行する関数を返す
//   （複数指定は衝突としてエラー終了）
// 呼び出し元: commands/index.ts（ルートコマンド構築時）。
export function registerAppPluginRootOptions(
  program: CommandUnknownOpts,
  declarations: ReadonlyArray<
    Pick<
      AppPlugin,
      'getTerminalCommands' | 'getRootOptions' | 'resolveTerminalCommands'
    >
  > = [],
  settingsService?: SettingsService,
  startFramework?: StartFramework,
) {
  const contributions: BuiltinRootOptionContribution[] = declarations
    .flatMap((entry) => entry.getRootOptions?.() ?? [])
    .map((entry) => ('option' in entry ? entry : { option: entry }));
  if (settingsService && startFramework)
    attachCommandStartup(program, settingsService, startFramework);
  // Attribute names of host root options a product contribution took over.
  // Matching the primary long flag replaces the host option; short/alias
  // collisions remain errors below.
  // 製品側の定義が置き換えた、ホストのルートオプションの属性名。
  // 主となる長いフラグが一致する場合はホストのオプションを置き換える。短いフラグや別名が
  // 衝突する場合は後段でエラーにする。
  const replacedRootOptions = new Set<string>();
  for (const { option } of contributions) {
    if (!option.long) continue;
    const index = program.options.findIndex(
      (existing) => existing.long === option.long,
    );
    if (index < 0) continue;
    const [removed] = (program.options as Option[]).splice(index, 1);
    replacedRootOptions.add(removed.attributeName());
  }
  const flags = new Set(program.options.flatMap(optionFlags));
  for (const { option } of contributions) {
    for (const flag of optionFlags(option)) {
      if (flags.has(flag)) {
        throw new Error(`Duplicate app plugin root option: ${flag}`);
      }
      flags.add(flag);
    }
    program.addOption(option);
  }
  const actionContributions = contributions.filter((entry) => entry.action);

  // Commander emits distinct CLI and environment events. Track actual Options,
  // not attribute keys: --feature and --no-feature share one parsed attribute.
  // Commander replaces rawArgs for each parse, but omits it from its typings.
  // Commander は CLI と環境変数で異なるイベントを発行する。--feature と
  // --no-feature は解析後に同じ属性に入るため、属性キーではなく実際の Option を追跡する。
  // Commander は解析のたびに rawArgs を置き換えるが、そのプロパティは型定義に含まれていない。
  // 【補足】rawArgs の参照が変わったら「新しい解析が始まった」とみなして
  // explicitOptions をリセットする。これにより、同じ program で再解析しても
  // 前回指定されたオプションが残らない。`A & {...}` は交差型（両方の型を併せ持つ型）。
  const parsedCommand = program as CommandUnknownOpts & {
    readonly rawArgs: readonly string[];
  };
  let parsedArgs: readonly string[] | undefined;
  const explicitOptions = new Set<Option>();
  for (const { option } of contributions) {
    program.on(`option:${option.name()}`, () => {
      if (parsedArgs !== parsedCommand.rawArgs) {
        explicitOptions.clear();
        parsedArgs = parsedCommand.rawArgs;
      }
      explicitOptions.add(option);
    });
  }
  const selectedActions = () =>
    parsedArgs === parsedCommand.rawArgs
      ? actionContributions.filter(({ option }) => explicitOptions.has(option))
      : [];

  return {
    valueOptionFlags: contributions
      .filter(({ option }) => option.required || option.optional)
      .flatMap(({ option }) => optionFlags(option)),
    actionOptions: actionContributions.map((entry) => entry.option),
    hasAction: () => selectedActions().length > 0,
    replacedRootOptions,
    validate(
      parsedOptions: Readonly<Record<string, unknown>>,
    ): readonly BuiltinRootOptionContribution[] {
      const options = Object.freeze({ ...parsedOptions });
      return contributions.filter(({ option }) =>
        parsedArgs === parsedCommand.rawArgs && explicitOptions.has(option),
      ).filter((contribution) => contribution.validate?.(options) !== false && Boolean(contribution.action));
    },
    selectAction(
      selected: readonly BuiltinRootOptionContribution[],
      parsedOptions: Readonly<Record<string, unknown>>,
    ): ((positionalArgs: readonly string[]) => Promise<void>) | undefined {
      const options: Readonly<Record<string, unknown>> = Object.freeze({
        ...parsedOptions,
      });
      if (selected.length > 1) {
        program.error(
          `Conflicting root option actions: ${selected.map(({ option }) => option.long ?? option.short).join(', ')}.`,
        );
      }
      const action = selected[0]?.action;
      if (!action) return undefined;

      return async (positionalArgs) => {
        const positionals = Object.freeze([...positionalArgs]);
        const { initializeOutputListenersAndFlush } = await import(
          '../utils/outputListeners.js'
        );
        initializeOutputListenersAndFlush();
        await runTerminalCommand(program, (signal) =>
          action({
            options,
            positionalArgs: positionals,
            signal,
          }),
        );
      };
    },
  };
}

// 【補足】オプションの短いフラグ（-x）と長いフラグ（--xxx）のうち定義済みのものを返す。
// `(flag): flag is string =>` は型述語（type predicate）で、filter 後の型を string[] に絞り込む。
function optionFlags(option: Option): string[] {
  return [option.short, option.long].filter(
    (flag): flag is string => flag !== undefined,
  );
}

// 【補足】コマンド名と別名が形式（小文字始まりの英数字・ハイフン）に合い、names と重複しないかを
// 検査して names に登録する。子コマンドは親とは別の名前空間（childNames）で再帰的に検査する。
function reserveCommandNames(
  command: CommandUnknownOpts,
  names: Set<string>,
): void {
  for (const name of [command.name(), ...command.aliases()]) {
    if (!/^[a-z][a-z0-9-]*$/.test(name) || names.has(name)) {
      throw new Error(`Invalid or duplicate app plugin command: ${name}`);
    }
    names.add(name);
  }
  const childNames = new Set<string>();
  for (const child of command.commands) reserveCommandNames(child, childNames);
}

/**
 * Start the framework of an attached terminal command without running a
 * terminal action. Shared subcommands that inherit their action still need the
 * command host when the action resolves product identity.
 */
// 登録された端末コマンドのフレームワークだけを起動し、
// 端末アクションは実行しない。アクションを親から継承した共有サブコマンドも、
// 製品を識別するときにコマンドホストを必要とする。
export async function startTerminalCommand(
  command: CommandUnknownOpts,
  components: 'plugins' | 'auth' | 'local' = 'plugins',
) {
  const start = commandStarts.get(command);
  if (!start)
    throw new Error('Terminal command is not attached to an application');
  return start(components);
}

export interface TerminalCommandOptions {
  /**
   * Application components the action needs: `plugins` (the default) starts
   * the app plugins and what they use; `auth` starts only the sign-in
   * state, as the CLI does for its own account commands; `local` prepares the
   * command host without signing in or starting app plugins/background sync.
   */
  // アクションに必要なアプリの構成要素。`plugins`（既定値）はアプリの
  // プラグインとその依存先を起動する。`auth` は CLI のアカウント
  // コマンドと同様、サインイン状態だけを準備する。`local` はサインイン、
  // アプリのプラグイン、バックグラウンド同期を開始せずにコマンドホストを準備する。
  components?: 'plugins' | 'auth' | 'local';
}

/**
 * Run a Commander action with the CLI terminal-command lifecycle.
 * Omitting the action displays group help without initializing plugins.
 */
// CLI の端末コマンドのライフサイクルに従って、Commander のアクションを実行する。
// アクションを省略すると、プラグインを初期化せずにグループのヘルプを表示する。
export async function runTerminalCommand(
  command: CommandUnknownOpts,
  action?: (signal: AbortSignal) => Promise<AppTerminalCommandResult>,
  { components = 'plugins' }: TerminalCommandOptions = {},
): Promise<void> {
  // 【補足】実行手順:
  //   1. action が無ければヘルプを出して終了コード 0 で終了する。
  //   2. AbortController を用意し、SIGINT/SIGHUP/SIGTERM（Ctrl+C 等）で中断シグナルを発火させる。
  //      action には abort.signal（AbortSignal）が渡り、長い処理を協調的にキャンセルできる。
  //   3. フレームワークを起動し、'plugins' ならアプリプラグインの準備完了を待って
  //      ホスト準備完了を通知する（`!` は「null/undefined ではない」と型検査に伝える非 null 表明）。
  //   4. action の結果（文字列 or {output, errorOutput, exitCode, showHelp}）を stdout/stderr に書く。
  //   5. finally でシグナルハンドラを必ず外し、exitCli() でプロセスを終了する。
  // 第 3 引数の `{ components = 'plugins' }: ... = {}` は分割代入＋デフォルト値の構文。
  if (!action) {
    command.outputHelp();
    const { exitCli } = await import('../utils/exitCli.js');
    await exitCli(0);
    return;
  }
  const abort = new AbortController();
  const onInterrupt = () => abort.abort();
  const signals = ['SIGINT', 'SIGHUP', 'SIGTERM'] as const;
  for (const signal of signals) process.once(signal, onInterrupt);
  let result: AppTerminalCommandResult = { exitCode: 0 };
  try {
    const framework = await startTerminalCommand(command, components);
    if (components === 'plugins') {
      await framework.appPlugins!.whenReady();
      framework.appPlugins!.get().markHostReady();
    }
    result = await action(abort.signal);
    if (typeof result !== 'string' && result.showHelp) command.outputHelp();
    writeTerminalResult(result);
  } finally {
    for (const signal of signals) process.off(signal, onInterrupt);
  }
  const { exitCli } = await import('../utils/exitCli.js');
  await exitCli(typeof result === 'string' ? 0 : result.exitCode);
}
// 【補足】結果を標準出力・標準エラーに書く。末尾に改行が無ければ補う。
function writeTerminalResult(result: AppTerminalCommandResult): void {
  const output = typeof result === 'string' ? result : result.output;
  const errorOutput =
    typeof result === 'string' ? undefined : result.errorOutput;
  if (output)
    process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
  if (errorOutput)
    process.stderr.write(
      errorOutput.endsWith('\n') ? errorOutput : `${errorOutput}\n`,
    );
}
