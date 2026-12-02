import type {
  ClaudeMarketplaceConfig,
  ExtensionConfig,
  ExtensionRequestOptions,
  ExtensionWorkflowDefinition,
  SkillConfig,
  SubagentConfig,
} from '@qwen-code/qwen-code-core';
import type { ConfirmationRequest } from '../../ui/types.js';
import chalk from 'chalk';
import prompts from 'prompts';
import stripAnsi from 'strip-ansi';
import { t } from '../../i18n/index.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';

// 【補足】このファイルの役割: 拡張機能のインストール/更新時に利用者へ「同意（consent）」を求める処理と、
// マーケットプレイスからのプラグイン選択 UI をまとめたもの。
// - 非対話（`qwen extensions ...` コマンド）向け: requestConsentNonInteractive /
//   requestChoicePluginNonInteractive（標準入力・prompts ライブラリを直接使う）
// - 対話 UI（Ink の TUI）向け: requestConsentInteractive（画面に確認ダイアログを追加する）
// - 共通: extensionConsentString()（同意文の生成）と requestConsentOrFail()（差分があるときだけ尋ね、
//   拒否されたら例外）
// requestConsentOrFail は core の ExtensionManager にコールバックとして渡され、ExtensionManager が
// インストール準備中に呼ぶ。主な組み立て元: ./utils.ts の getExtensionManager()、./install.ts、
// ./link.ts、./uninstall.ts、packages/cli/src/ui/AppContainer.tsx、packages/cli/src/ui/opentui/*。
// 拡張機能は MCP サーバー（任意コマンドの実行）やワークフロースクリプトを持ち込めるため、
// 何がインストールされるかを明示して同意を得ることがセキュリティ上の要になる。

/**
 * Requests consent from the user to perform an action, by reading a Y/n
 * character from stdin.
 *
 * This should not be called from interactive mode as it will break the CLI.
 *
 * @param consentDescription The description of the thing they will be consenting to.
 * @returns boolean, whether they consented or not.
 */
// consentDescription に示した操作の許可を、標準入力から Y/n を読んで尋ねる。
// 戻り値は同意の有無。
// 対話モードで呼ぶと CLI の動作を妨げるので、そこでの呼び出しは避ける。
export async function requestConsentNonInteractive(
  consentDescription: string,
): Promise<boolean> {
  writeStdoutLine(consentDescription);
  const result = await promptForConsentNonInteractive(
    t('Do you want to continue? [Y/n]: '),
  );
  return result;
}

/**
 * Requests plugin selection from the user in non-interactive mode.
 * Displays an interactive list with arrow key navigation.
 *
 * This should not be called from interactive mode as it will break the CLI.
 *
 * @param marketplace The marketplace config containing available plugins.
 * @returns The name of the selected plugin.
 */
// 非対話モードの CLI で、marketplace の設定から利用可能なプラグインを一覧にし、矢印キーで選べるようにする。
// 選んだプラグインの名前を返す。
// 対話モードで呼ぶと CLI の表示を妨げる。
export async function requestChoicePluginNonInteractive(
  marketplace: ClaudeMarketplaceConfig,
): Promise<string> {
  const plugins = marketplace.plugins;

  if (plugins.length === 0) {
    throw new Error(t('No plugins available in this marketplace.'));
  }

  // Build choices for prompts select
  // 選択プロンプトに渡す選択肢を組み立てる。

  const choices = plugins.map((plugin) => ({
    title: chalk.green(chalk.bold(`[${plugin.name}]`)),
    value: plugin.name,
  }));

  // 【補足】prompts ライブラリの select 型で矢印キー選択リストを表示し、選ばれた choice の value
  // （プラグイン名）が response.plugin に入る。Ctrl+C で中断されると response.plugin は undefined。
  const response = await prompts({
    type: 'select',
    name: 'plugin',
    message: t('Select a plugin to install from marketplace "{{name}}":', {
      name: marketplace.name,
    }),
    choices,
    initial: 0,
  });

  // Handle cancellation (Ctrl+C)
  // Ctrl+C による取り消しを処理する。
  if (response.plugin === undefined) {
    throw new Error(t('Plugin selection cancelled.'));
  }

  return response.plugin;
}

/**
 * Requests consent from the user to perform an action, in interactive mode.
 *
 * This should not be called from non-interactive mode as it will not work.
 *
 * @param consentDescription The description of the thing they will be consenting to.
 * @param addExtensionUpdateConfirmationRequest A function to actually add a prompt to the UI.
 * @returns boolean, whether they consented or not.
 */
// 対話モードで consentDescription に示す操作の同意を求め、その結果を真偽値で返す。
// addExtensionUpdateConfirmationRequest が実際のプロンプトを画面に追加する。
// 非対話モードでは利用できない。
export async function requestConsentInteractive(
  consentDescription: string,
  addExtensionUpdateConfirmationRequest: (value: ConfirmationRequest) => void,
): Promise<boolean> {
  return promptForConsentInteractive(
    consentDescription + '\n\n' + t('Do you want to continue?'),
    addExtensionUpdateConfirmationRequest,
  );
}

/**
 * Asks users a prompt and awaits for a y/n response on stdin.
 *
 * This should not be called from interactive mode as it will break the CLI.
 *
 * @param prompt A yes/no prompt to ask the user
 * @returns Whether or not the user answers 'y' (yes). Defaults to 'yes' on enter.
 */
// prompt の質問を表示して標準入力から y/n を待つ。
// 「y」と答えたかを真偽値で返し、Enter だけなら「はい」とする。
// 対話モードで呼ぶと CLI の動作を妨げる。
async function promptForConsentNonInteractive(
  prompt: string,
): Promise<boolean> {
  // 【補足】node:readline を動的 import（必要になった時点で読み込む）し、1 行だけ入力を受け取る。
  // コールバック形式の rl.question() を new Promise で包んで await できるようにしている
  // （Java の CompletableFuture を手動で complete するのに近い）。
  // 入力を trim・小文字化し、"y" か空文字（Enter のみ）なら同意とみなす。"yes" は同意にならない点に注意。
  const readline = await import('node:readline');
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(['y', ''].includes(answer.trim().toLowerCase()));
    });
  });
}

/**
 * Asks users an interactive yes/no prompt.
 *
 * This should not be called from non-interactive mode as it will break the CLI.
 *
 * @param prompt A markdown prompt to ask the user
 * @param addExtensionUpdateConfirmationRequest Function to update the UI state with the confirmation request.
 * @returns Whether or not the user answers yes.
 */
// 対話モードで Markdown の質問 prompt を表示し、「はい」と答えたかを返す。
// addExtensionUpdateConfirmationRequest は確認要求を画面の状態に反映する。
// 非対話モードで呼ぶと CLI の動作を妨げる。
async function promptForConsentInteractive(
  prompt: string,
  addExtensionUpdateConfirmationRequest: (value: ConfirmationRequest) => void,
): Promise<boolean> {
  // 【補足】確認要求（prompt と onConfirm コールバック）を UI の状態に登録し、利用者がダイアログで
  // 応答して onConfirm が呼ばれた時点で Promise を解決する。つまり UI 操作の完了を await で待てる形にしている。
  return new Promise<boolean>((resolve) => {
    addExtensionUpdateConfirmationRequest({
      prompt,
      onConfirm: (resolvedConfirmed) => {
        resolve(resolvedConfirmed);
      },
    });
  });
}

/**
 * Builds a consent string for installing an extension based on it's
 * extensionConfig.
 */
// extensionConfig に基づいて拡張機能のインストールに同意を求める文面を組み立てる。
export function extensionConsentString(
  extensionConfig: ExtensionConfig,
  commands: string[] = [],
  skills: SkillConfig[] = [],
  subagents: SubagentConfig[] = [],
  originSource: string = 'QwenCode',
  workflows: ExtensionWorkflowDefinition[] = [],
): string {
  // 【補足】同意文は行の配列 output に順に積み、最後に改行で連結する。構成:
  //  1. 他形式（Claude / Gemini 等）由来なら互換性の注意
  //  2. 拡張機能名・説明・「作者を信頼できるか確認せよ」という警告
  //  3. 起動される MCP サーバー（ローカルならコマンド、リモートなら URL）
  //  4. 追加されるコマンド / コンテキストファイル / スキル / サブエージェント / ワークフロー
  // 拡張機能とワークフローの説明文には stripAnsi() を適用し、第三者が ANSI エスケープで表示を偽装するのを防ぐ
  // （スキル・サブエージェントの説明文には適用していない）。
  // この文字列は requestConsentOrFail() で新旧比較にも使われるため、内容が同じなら再確認されない。
  const output: string[] = [];
  if (originSource !== 'QwenCode' && originSource !== 'AgentPlugins') {
    output.push(
      t(
        'You are installing an extension from {{originSource}}. Some features may not work perfectly with Qwen Code.',
        { originSource },
      ),
    );
  }
  const mcpServerEntries = Object.entries(extensionConfig.mcpServers || {});
  const displayLabel = extensionConfig.displayName ?? extensionConfig.name;
  output.push(t('Installing extension "{{name}}".', { name: displayLabel }));
  if (
    typeof extensionConfig.description === 'string' &&
    extensionConfig.description
  ) {
    output.push(stripAnsi(extensionConfig.description));
  }
  output.push(
    t(
      '**Extensions may introduce unexpected behavior. Ensure you have investigated the extension source and trust the author.**',
    ),
  );

  if (mcpServerEntries.length) {
    output.push(t('This extension will run the following MCP servers:'));
    for (const [key, mcpServer] of mcpServerEntries) {
      const isLocal = !!mcpServer.command;
      const source =
        mcpServer.httpUrl ??
        `${mcpServer.command || ''}${mcpServer.args ? ' ' + mcpServer.args.join(' ') : ''}`;
      output.push(
        `  * ${key} (${isLocal ? t('local') : t('remote')}): ${source}`,
      );
    }
  }
  if (commands && commands.length > 0) {
    output.push(
      t('This extension will add the following commands: {{commands}}.', {
        commands: commands.join(', '),
      }),
    );
  }
  if (extensionConfig.contextFileName) {
    const fileName = Array.isArray(extensionConfig.contextFileName)
      ? extensionConfig.contextFileName.join(', ')
      : extensionConfig.contextFileName;
    output.push(
      t(
        'This extension will append info to your QWEN.md context using {{fileName}}',
        { fileName },
      ),
    );
  }
  if (skills.length > 0) {
    output.push(t('This extension will install the following skills:'));
    for (const skill of skills) {
      output.push(`  * ${chalk.bold(skill.name)}: ${skill.description}`);
    }
  }
  if (subagents.length > 0) {
    output.push(t('This extension will install the following subagents:'));
    for (const subagent of subagents) {
      output.push(`  * ${chalk.bold(subagent.name)}: ${subagent.description}`);
    }
  }
  if (workflows.length > 0) {
    output.push(
      t(
        'This extension will install the following workflows (JavaScript scripts that can start subagents):',
      ),
    );
    for (const workflow of workflows) {
      // The description comes from a third-party script's meta block.
      // この説明文はサードパーティースクリプトのメタ情報から取得する。
      const description = stripAnsi(workflow.description).replace(/\s+/g, ' ');
      output.push(`  * ${chalk.bold(workflow.name)}: ${description}`);
    }
  }
  return output.join('\n');
}

/**
 * Names of the workflows present in both versions whose script content
 * differs, compared by {@link ExtensionWorkflowDefinition.contentDigest}.
 */
// 新旧どちらの版にもあるワークフローのうち、ExtensionWorkflowDefinition.contentDigest で比較してスクリプトの内容が異なるものの名前。
function changedWorkflowScripts(
  workflows: ExtensionWorkflowDefinition[],
  previousWorkflows: ExtensionWorkflowDefinition[],
): string[] {
  // 【補足】旧版の「ワークフロー名 → 内容ダイジェスト（ハッシュ）」の Map を作り、新版で同名かつ
  // ダイジェストが異なるものだけを抽出する。新規追加（旧版に無い）や削除されたものは対象外。
  const previousDigests = new Map(
    previousWorkflows.map((workflow) => [
      workflow.name,
      workflow.contentDigest,
    ]),
  );
  return workflows
    .filter((workflow) => {
      const previous = previousDigests.get(workflow.name);
      return previous !== undefined && previous !== workflow.contentDigest;
    })
    .map((workflow) => workflow.name);
}

/**
 * Requests consent from the user to install an extension (extensionConfig), if
 * there is any difference between the consent string for `extensionConfig` and
 * `previousExtensionConfig`.
 *
 * Always requests consent if previousExtensionConfig is null.
 *
 * Throws if the user does not consent.
 */
// extensionConfig と previousExtensionConfig の同意文が異なれば、拡張機能のインストールに同意を求める。
// previousExtensionConfig が null なら必ず尋ね、同意が得られなければ例外を出す。
export const requestConsentOrFail = async (
  requestConsent: (consent: string) => Promise<boolean>,
  options?: ExtensionRequestOptions,
) => {
  // 【補足】第 1 引数 requestConsent は「同意文を表示して真偽値を返す」関数で、呼び出し側が
  // `.bind(null, requestConsentNonInteractive)` 等で固定する。第 2 引数 options は ExtensionManager が渡す。
  // 処理の流れ:
  //  1. options が無ければ何もしない（確認対象が無い呼び出し）。
  //  2. 新版の同意文を作る。分割代入の `= []` などは undefined 時の既定値。
  //  3. 旧版（更新時）があれば旧版の同意文も作り、文面が同一かつワークフローのコード変更も無ければ確認を省略。
  //  4. コードが変わったワークフローがあればその名前を同意文に追記して尋ね、拒否なら例外でインストールを中止。
  if (!options) return;
  const {
    extensionConfig,
    originSource = 'QwenCode',
    commands = [],
    skills = [],
    subagents = [],
    workflows = [],
    previousExtensionConfig,
    previousCommands = [],
    previousSkills = [],
    previousSubagents = [],
    previousWorkflows = [],
  } = options;
  const extensionConsent = extensionConsentString(
    extensionConfig,
    commands,
    skills,
    subagents,
    originSource,
    workflows,
  );
  // The consent text lists names and descriptions only, so an update that
  // changes nothing but a script's code would otherwise install silently.
  // 同意文に載るのは名前と説明だけ。
  // このままだとコードだけを書き換えたスクリプトの更新が確認なしでインストールされてしまう。
  const changedScripts = previousExtensionConfig
    ? changedWorkflowScripts(workflows, previousWorkflows)
    : [];
  if (previousExtensionConfig) {
    const previousExtensionConsent = extensionConsentString(
      previousExtensionConfig,
      previousCommands,
      previousSkills,
      previousSubagents,
      originSource,
      previousWorkflows,
    );
    if (
      previousExtensionConsent === extensionConsent &&
      changedScripts.length === 0
    ) {
      return;
    }
  }
  const consent =
    changedScripts.length > 0
      ? `${extensionConsent}\n${t(
          'These workflow scripts changed since the installed version: {{names}}.',
          { names: changedScripts.join(', ') },
        )}`
      : extensionConsent;
  if (!(await requestConsent(consent))) {
    throw new Error(
      t('Installation cancelled for "{{name}}".', {
        name: extensionConfig.name,
      }),
    );
  }
};
