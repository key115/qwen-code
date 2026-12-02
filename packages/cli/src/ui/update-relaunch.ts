/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI を再起動（relaunch）する直前に自動更新を行う処理。
// packages/cli/src/llm.tsx の onUpdateRelaunch()（子プロセスが「更新して再起動して」を意味する
// UPDATE_RELAUNCH_EXIT_CODE で終わったときなどのコールバック）から動的 import で呼ばれ、戻り値 true なら呼び出し側が
// UPDATE_COMPLETE_EXIT_CODE を返して新しいバージョンで再起動する。
// 関連: ./utils/updateCheck.js（更新の有無の確認）、./handleAutoUpdate.js（npm 等での更新）、
// ./standalone-update.js（スタンドアロン版の更新）、../utils/installationInfo.js（導入方法の判定）。
// メッセージは標準エラー出力（stderr）に書く。TUI はすでに終了しているため Ink ではなく直接出力する【推測】。
import type { LoadedSettings } from '../config/settings.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';

// 【補足】以下のメッセージ定数は i18n の t() のキーを兼ねる英語原文。`{{reason}}` などは
// t() の第 2 引数で置換されるプレースホルダー。
const UPDATE_CHECK_FAILED_MESSAGE =
  'Failed to check for updates ({{reason}}). Please check your network or registry configuration.';
const UPDATE_FAILED_MESSAGE =
  'Automatic update failed. Please try updating manually.';
const UPDATE_FAILED_WITH_ERROR_MESSAGE =
  'Automatic update failed: {{error}}. Re-run the installer to update manually.';

// 【補足】更新の確認と適用を行い、「再起動すべきか」を返す。
// - settings: 自動更新の設定などを含む読み込み済み設定。handleAutoUpdate() に渡す。
// - projectRoot: インストール方法の判定に使う作業ディレクトリ（llm.tsx では process.cwd()）。
// - relaunchOnFailure: 更新できなかった場合にも再起動するかどうか（呼び出し元が決める）。
// 戻り値: true なら新しいバージョン（または失敗時でも同じバージョン）で再起動する。
// 流れ:
//   1. 必要なモジュールを Promise.all で並行して動的 import する（起動時に読み込まずに済む）。
//   2. checkForUpdatesDetailed() で更新を確認する。
//   3. 'update' の場合: スタンドアロン版なら自前で更新、更新コマンドが無ければ手動更新を促す、
//      それ以外は handleAutoUpdate() で更新する。
//   4. 'error' の場合は確認失敗を表示する。例外はすべて catch で表示し、relaunchOnFailure を返す。
export async function updateBeforeRelaunch(
  settings: LoadedSettings,
  projectRoot: string,
  relaunchOnFailure: boolean,
): Promise<boolean> {
  // The identity fallback must still substitute params: it serves the catch
  // below when one of the dynamic imports (including i18n itself) failed, and
  // printing the raw `{{error}}` template would hide the very failure the
  // message exists to surface.
  //
  // 日本語
  // 翻訳しないだけの代替関数（identity fallback）でもパラメータ置換は必要。この関数は、
  // 動的 import のいずれか（i18n 自体を含む）が失敗したときに下の catch で使われる。
  // `{{error}}` テンプレートをそのまま表示すると、まさにこのメッセージで伝えたい失敗内容が隠れてしまう。
  // 【補足】i18n の読み込みに成功したら translate は本物の t に差し替えられる（下の `translate = t`）。
  let translate: (key: string, params?: Record<string, string>) => string = (
    message,
    params,
  ) =>
    params
      ? message.replace(
          /\{\{(\w+)\}\}/g,
          (token, name: string) => params[name] ?? token,
        )
      : message;
  try {
    const [
      { checkForUpdatesDetailed, describeUpdateCheckFailure },
      { handleAutoUpdate },
      { getInstallationInfo },
      { performStandaloneUpdate },
      { t },
    ] = await Promise.all([
      import('./utils/updateCheck.js'),
      import('./handleAutoUpdate.js'),
      import('../utils/installationInfo.js'),
      import('./standalone-update.js'),
      import('../i18n/index.js'),
    ]);
    translate = t;
    const result = await checkForUpdatesDetailed();

    // 【補足】result.status は 'update'（新版あり）/ 'error'（確認失敗）/ それ以外（最新など）の
    // 判別可能ユニオン（discriminated union）。status を比較すると TypeScript が型を絞り込み、
    // 'update' のときだけ result.info、'error' のときだけ result.error に安全にアクセスできる。
    if (result.status === 'update') {
      writeStderrLine(result.info.message);
      const installationInfo = getInstallationInfo(projectRoot, true);
      if (installationInfo.isStandalone && installationInfo.standaloneDir) {
        const standaloneResult = await performStandaloneUpdate(
          installationInfo.standaloneDir,
          result.info.update.latest,
        );
        // 【補足】'deferred' はダウンロード済みだが実行中のファイルをすぐには置き換えられないため
        // （主に Windows。standalone-update.ts の .deferred マーカー参照）、セッション終了後に適用される状態。この場合は再起動しても新版にならないので false を返す。
        writeStderrLine(
          t(
            standaloneResult === 'deferred'
              ? 'Update downloaded. It will be applied after you exit this session.'
              : 'Update successful! The new version will be used on your next run.',
          ),
        );
        return standaloneResult !== 'deferred';
      }
      // 【補足】自動で実行できる更新コマンドが無い導入方法（手動インストールなど）では、
      // 手動更新の案内だけを出して更新はしない。
      if (!installationInfo.updateCommand) {
        writeStderrLine(
          installationInfo.updateMessage ??
            t('Manual update required. Please reinstall Qwen Code.'),
        );
        return relaunchOnFailure;
      }
      const success = await handleAutoUpdate(
        result.info,
        settings,
        projectRoot,
      );
      writeStderrLine(
        t(
          success
            ? 'Update successful! The new version will be used on your next run.'
            : UPDATE_FAILED_MESSAGE,
        ),
      );
      return success || relaunchOnFailure;
    } else if (result.status === 'error') {
      writeStderrLine(
        t(UPDATE_CHECK_FAILED_MESSAGE, {
          reason: describeUpdateCheckFailure(result.error),
        }),
      );
    }
  } catch (error) {
    writeStderrLine(
      translate(UPDATE_FAILED_WITH_ERROR_MESSAGE, {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  return relaunchOnFailure;
}
