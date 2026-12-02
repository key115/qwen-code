/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: トップレベルの `qwen update` サブコマンド（yargs の CommandModule）を定義する。
// - packages/cli/src/commands/register-top-level-commands.ts から遅延 import で登録される。
// - --target-version 指定時は npm に問い合わせず、その版を直接インストールする（スタンドアロン版のみ）。
// - 未指定時は ui/utils/updateCheck.ts の checkForUpdatesDetailed() で最新版を調べる。
// - スタンドアロン版は ui/standalone-update.ts の performStandaloneUpdate() で自己更新し、
//   npm/pnpm 等でのインストールは utils/installationInfo.ts の手順（コマンド文字列）を表示するだけ。
// 対話 UI 内の `/update` スラッシュコマンドは別実装（ui/commands/update-command.ts）。
import { commandMetadata } from './command-metadata.js';
import type { CommandModule } from 'yargs';
import { initializeI18n, resolveLanguageSetting, t } from '../i18n/index.js';

// 【補足】yargs がパースした引数の型。`--target-version` はキャメルケースの targetVersion として渡る。
interface UpdateArgs {
  targetVersion?: string;
}

/** Longest rejected --target-version value echoed to stderr. */
// 拒否した --target-version の値を標準エラーに表示する際の長さの上限。
const UPDATE_ERROR_ECHO_LIMIT = 500;

/**
 * Longest updater failure echoed to stderr. The updater's own rollback
 * failure carries a manual-recovery command, so the argv-sized bound above
 * would cut off the only actionable part of the message.
 */
// 更新処理の失敗を標準エラーに表示する際の長さの上限。
// ロールバック失敗のメッセージには手動復旧用のコマンドが含まれるため、引数用の上限では実際の復旧方法が切れてしまう。
const UPDATE_FAILURE_ECHO_LIMIT = 4096;

export const updateCommand: CommandModule<object, UpdateArgs> = {
  ...commandMetadata.update,
  get describe() {
    return t(commandMetadata.update.describe);
  },
  builder: (yargs) =>
    yargs.option('target-version', {
      type: 'string',
      requiresArg: true,
      description: t('Install an exact version without querying npm'),
    }),
  // 【補足】handler はコマンド実行時に yargs から呼ばれる。依存モジュールを Promise.all と動的 import() で
  // 並列に読み込むのは、CLI 起動時（このコマンドを使わない場合）の読み込みコストを避けるため【推測】。
  // 配列の分割代入で、各モジュールから必要なエクスポートだけを取り出している。
  handler: async (argv) => {
    const [
      { loadSettings },
      { checkForUpdatesDetailed, describeUpdateCheckFailure },
      installationInfoModule,
      standaloneUpdate,
      stdioHelpers,
      { updateEventEmitter },
      { stripAnsiAndControl },
    ] = await Promise.all([
      import('../config/settings.js'),
      import('../ui/utils/updateCheck.js'),
      import('../utils/installationInfo.js'),
      import('../ui/standalone-update.js'),
      import('../utils/stdioHelpers.js'),
      import('../utils/updateEventEmitter.js'),
      import('@qwen-code/qwen-code-core/utils/textUtils.js'),
    ]);

    const { formatUpdateInstructions, getInstallationInfo } =
      installationInfoModule;
    const { performStandaloneUpdate, normalizeVersion } = standaloneUpdate;
    const { writeStdoutLine, writeStderrLine } = stdioHelpers;

    // Echoed text is untrusted: the rejected flag is raw argv, and the
    // updater's rollback message can carry mirror or filesystem text.
    // Collapse whitespace, strip terminal escapes, control and Unicode
    // format characters, then bound the length. Truncation runs after
    // stripping, so a cut cannot leave an escape sequence's tail behind.
    // 表示する文字列は信頼できない。拒否したフラグは生の引数で、ロールバックのメッセージにミラーやファイルシステム由来の文字列が入ることもある。
    // 表示前に連続する空白をまとめ、エスケープシーケンス、制御文字、Unicode の書式制御文字を除いてから長さを制限する。
    // この順序なら切り詰めた位置にエスケープシーケンスの断片が残らない。
    const sanitizeUpdateEcho = (text: string, limit: number): string => {
      const clean = stripAnsiAndControl(text.replace(/\s+/g, ' '))
        .replace(/\p{Cf}/gu, '')
        .trim();
      return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
    };

    // 【補足】設定を読むのは表示言語（general.language）を決めて i18n を初期化するためだけ。
    // t() による翻訳はこの初期化の後でないと正しい言語にならない。
    const cwd = process.cwd();
    const settings = loadSettings(cwd, false);
    await initializeI18n(
      resolveLanguageSetting(settings.merged.general?.language as string),
    );

    // 【補足】インストールする版を決める。
    // 1. --target-version 指定あり: normalizeVersion() で検証し、先頭の "v" を除いた形にする（不正なら終了コード 1）。
    // 2. 指定なし: レジストリに問い合わせ、up-to-date / error / skipped なら終了し、それ以外は最新版を採用する。
    let targetVersion: string;
    if (argv.targetVersion !== undefined) {
      try {
        targetVersion = normalizeVersion(argv.targetVersion).slice(1);
      } catch (err) {
        const reason = sanitizeUpdateEcho(
          err instanceof Error ? err.message : String(err),
          UPDATE_ERROR_ECHO_LIMIT,
        );
        writeStderrLine(t('Update failed: {{error}}', { error: reason }));
        process.exitCode = 1;
        return;
      }
    } else {
      const updateCheck = await checkForUpdatesDetailed();

      if (updateCheck.status === 'up-to-date') {
        writeStdoutLine(
          t('Qwen Code {{version}} is up to date!', {
            version: updateCheck.currentVersion,
          }),
        );
        return;
      }

      if (updateCheck.status === 'error') {
        writeStderrLine(
          t(
            'Failed to check for updates ({{reason}}). Please check your network or registry configuration.',
            { reason: describeUpdateCheckFailure(updateCheck.error) },
          ),
        );
        process.exitCode = 1;
        return;
      }

      if (updateCheck.status === 'skipped') {
        writeStderrLine(
          t('Unable to check for updates: {{reason}}', {
            reason: updateCheck.reason,
          }),
        );
        process.exitCode = 1;
        return;
      }

      targetVersion = updateCheck.info.update.latest;
      writeStdoutLine(updateCheck.info.message);
    }

    // 【補足】インストール方法（スタンドアロン / npm / pnpm 等）を判定する。
    // スタンドアロン版だけが CLI 自身でバイナリーを入れ替えられる。
    const installationInfo = getInstallationInfo(cwd, true);

    if (installationInfo.isStandalone && installationInfo.standaloneDir) {
      const handleUpdateInfo = (data: { message: string }) => {
        writeStdoutLine(data.message);
      };
      // 【補足】更新処理の進捗メッセージは updateEventEmitter（Node.js の EventEmitter）経由で届くので、
      // 処理中だけリスナーを登録し、finally で必ず解除する（リスナーのリーク防止）。
      // performStandaloneUpdate() が 'done' 以外を返すのは、実行中のバイナリーを今は置き換えられず、
      // セッション終了後に適用する場合。
      updateEventEmitter.on('update-info', handleUpdateInfo);
      try {
        writeStdoutLine(t('Downloading update...'));
        const result = await performStandaloneUpdate(
          installationInfo.standaloneDir,
          targetVersion,
        );
        if (result === 'done') {
          writeStdoutLine(
            t(
              'Update successful! The new version will be used on your next run.',
            ),
          );
        } else {
          writeStdoutLine(
            t(
              'Update downloaded. It will be applied after you exit this session.',
            ),
          );
        }
      } catch (err) {
        writeStderrLine(
          t('Update failed: {{error}}', {
            error: sanitizeUpdateEcho(
              err instanceof Error ? err.message : String(err),
              UPDATE_FAILURE_ECHO_LIMIT,
            ),
          }),
        );
        process.exitCode = 1;
      } finally {
        updateEventEmitter.off('update-info', handleUpdateInfo);
      }
      return;
    }

    // 【補足】パッケージマネージャー経由のインストールでは特定版の自動インストールに対応しないので、
    // 手動インストールを促してエラー終了する。
    if (argv.targetVersion !== undefined) {
      writeStderrLine(
        t(
          'Exact-version updates require a standalone installation. Install version {{version}} manually using your installation method.',
          { version: targetVersion },
        ),
      );
      process.exitCode = 1;
      return;
    }

    // 【補足】それ以外は、インストール方法に応じた更新手順（例: npm install -g ...）を表示するだけで、
    // 実際の更新はユーザーが行う。
    for (const line of formatUpdateInstructions(
      installationInfo,
      targetVersion,
    )) {
      writeStdoutLine(t(line));
    }
  },
};
