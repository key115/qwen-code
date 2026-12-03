/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from 'chalk';
import { Command } from '@commander-js/extra-typings';
import type { CliArgs } from '../../config/config.js';
import {
  getDisplayString,
  PermissionManager,
  runLogger,
  type AgentSource,
  type AgentDefinition,
  type Config,
  type PluginManagerFactory,
} from '@qwen-code/core';

// 【補足】このファイルの役割: `qwen agents list` の実装。設定と CLI 用 Config を読み込んで
// エージェントレジストリを初期化し、発見したエージェント（サブエージェント定義）を
// 読み込み元ごとにグループ化して標準出力へ表示する。
// 呼び出し元: commands/agents/index.ts（親コマンドの既定アクションと list サブコマンド）。
// 同名エージェントは優先度の高い読み込み元が勝ち、負けた側は「shadowed by ...」と表示される。

// 【補足】表示順（= 優先度の高い順）。flag は CLI 引数で渡された定義、built-in は組み込み。
const SOURCE_ORDER: AgentSource[] = [
  'flag',
  'project',
  'user',
  'plugin',
  'built-in',
];

// 【補足】1 行分の表示文字列「名前 · モデル表示名」を作る。ローカル実行エージェントで
// モデル指定がある場合だけ、モデルプロバイダーにモデル情報を問い合わせて表示名を得る
// （取得失敗時は undefined を渡し、getDisplayString がキーをそのまま使う）。
async function formatAgent(
  session: Config,
  agent: AgentDefinition,
): Promise<string> {
  const parts: string[] = [agent.name];

  if (agent.kind === 'local' && agent.modelConfig?.model) {
    const key = agent.modelConfig.model;
    const model = await session
      .getModelProviderManager()
      .getModel(key)
      .catch((err: unknown) => {
        runLogger.debug('[agents:list] model query failed:', err);
        return undefined;
      });
    parts.push(getDisplayString(model, key));
  }

  return parts.join(' · ');
}

export async function handleList(
  args: { settingSources?: string[] },
  pluginManagerFactory?: PluginManagerFactory,
) {
  const { getFlagSettingsInput, restoreLoadedEnvironment } = await import(
    '../../config/settings.js'
  );
  const { createCliSettingsService } = await import(
    '../../config/createCliSettingsService.js'
  );
  const { eagerParseSettingSourcesFlag } = await import(
    '../../config/flagSettings.js'
  );
  const { loadCliConfig } = await import('../../config/config.js');
  const { AGENT_SOURCE_LABELS } = await import('../../utils/agentUtils.js');

  const workspaceDir = process.cwd();
  restoreLoadedEnvironment();
  // A subcommand option with the same flag name as its parent loses the value
  // to the parent during parsing, so `agents list --setting-sources x` arrives
  // here empty. Fall back to the raw-argv scan the settings loader already
  // uses, which sees the flag wherever it was written.
  // 親と同名のフラグをサブコマンドでも定義すると、解析時に親が値を受け取るため、
  // `agents list --setting-sources x` の
  // 値はここでは空になる。設定ローダーでも使う生の引数の走査を
  // 利用し、フラグがどこに書かれていても見つける。
  const settingSources = args.settingSources ?? eagerParseSettingSourcesFlag();
  const service = await createCliSettingsService({ sessionProjection: true });
  // Load every settings layer: folder trust is recorded in user settings
  // (`permissions.trustDirectories`), so filtering the projection here makes a
  // trusted workspace look untrusted and silently drops its project agents.
  // The flag only selects which agent sources are listed.
  // 設定層はすべて読み込む。フォルダーの信頼状態はユーザー設定（
  // `permissions.trustDirectories`）にあるため、ここで層を絞ると信頼済みの
  // ワークスペースが未信頼とみなされ、プロジェクトのエージェントが通知なく除外される。
  // このフラグで選ぶのは、一覧に載せるエージェントの読み込み元だけ。
  const settings = service.resolve({
    projectPath: workspaceDir,
    flagSettings: getFlagSettingsInput(),
  });

  // 【補足】一覧表示専用の Config を作る。第 2 引数はセッション ID、第 3 引数は CLI 引数相当の
  // 最小限の値（`as Partial<CliArgs> as CliArgs` は不足プロパティを承知で型を合わせる二段キャスト）。
  // PermissionManager は即時実行関数 `(() => {...})()` で生成と初期化を 1 式にまとめている。
  const config = await loadCliConfig(
    settings,
    'agents-list-session',

    {
      debug: false,
      settingSources,
    } as Partial<CliArgs> as CliArgs,
    {
      cwd: workspaceDir,
      pluginManagerFactory,
      permissionManager: (() => {
        const manager = new PermissionManager(service);
        manager.initialize();
        return manager;
      })(),
    },
  );

  // Initialize to trigger agent loading
  // 初期化してエージェントの読み込みを開始する。
  await config.initialize();

  const registry = config.getAgentRegistry();
  const agents = registry.getAllDiscoveredDefinitions();

  if (agents.length === 0) {
    process.stdout.write('No agents discovered.\n');
    return;
  }

  // 【補足】読み込み元（source）ごとにグループ化する。source 不明は built-in 扱い。
  // `grouped.get(source)!` の `!` は直前で必ず set 済みなので undefined ではないという表明。
  const grouped = new Map<AgentSource, AgentDefinition[]>();
  for (const agent of agents) {
    const source = agent.metadata?.source ?? 'built-in';
    if (!grouped.has(source)) {
      grouped.set(source, []);
    }
    grouped.get(source)!.push(agent);
  }

  let totalActive = 0;
  const lines: string[] = [];

  for (const source of SOURCE_ORDER) {
    const group = grouped.get(source);
    if (!group || group.length === 0) continue;

    // Sort alphabetically within group
    // グループ内は名前順に並べる。
    group.sort((a, b) => a.name.localeCompare(b.name));

    lines.push(`${AGENT_SOURCE_LABELS[source]}:`);

    for (const agent of group) {
      // 【補足】getDefinition() は同名の中で実際に有効な定義を返す。その読み込み元が
      // 現在のエージェントと異なれば、このエージェントは他の定義に隠されて（shadowed）いる。
      const activeAgent = registry.getDefinition(agent.name);
      const isShadowed =
        activeAgent && activeAgent.metadata?.source !== agent.metadata?.source;

      // For non-shadowed agents, use the merged active definition so that
      // settings.agents.overrides (e.g. modelConfig.model) are reflected in
      // the listing. Shadowed agents keep their original definition because
      // overrides only apply to the active agent of that name.
      // 有効なエージェントの一覧には、settings.agents.overrides（例：
      // modelConfig.model）を反映した
      // マージ済みの定義を使う。上書きは同名の有効なエージェントにだけ適用されるため、
      // 他の定義に隠れたエージェントは元の定義を表示する。
      const displayAgent = !isShadowed && activeAgent ? activeAgent : agent;
      const formatted = await formatAgent(config, displayAgent);

      if (isShadowed) {
        const shadowSource =
          AGENT_SOURCE_LABELS[activeAgent.metadata?.source ?? 'built-in'];
        lines.push(
          `  ${chalk.dim(`(shadowed by ${shadowSource}) ${formatted}`)}`,
        );
      } else {
        lines.push(`  ${formatted}`);
        totalActive++;
      }
    }

    lines.push('');
  }

  process.stdout.write(`${totalActive} active agents\n\n`);
  process.stdout.write(lines.join('\n').trimEnd() + '\n');
}

export function createListCommand(): Command {
  return new Command('list')
    .description('Lists discovered agents.')
    .option(
      '--setting-sources <sources...>',
      'Comma-separated list of setting sources to filter (user, project, local)',
    )
    .action(async (options) => {
      const { coerceCommaSeparated } = await import('../../utils/coerce.js');
      const { exitCli } = await import('../../utils/exitCli.js');
      const settingSources = options.settingSources
        ? coerceCommaSeparated(options.settingSources)
        : undefined;
      await handleList({ settingSources });
      await exitCli();
    });
}
