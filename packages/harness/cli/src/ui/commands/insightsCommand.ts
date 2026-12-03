/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /insights スラッシュコマンドの定義。
// 過去のセッション履歴（トランスクリプト）を分析した HTML レポートを生成し、既定のブラウザーで開く。
// 分析本体は @qwen-code/core の generateInsights()（LLM を使った集計を含む）で、ここは進捗表示・中断・結果表示を担う。
// 製品ごとの違い（表示名・フッターリンク・診断ログ）は createInsightsCommand() の options で差し替えられる設計で、
// 既定インスタンス insightsCommand は BuiltinCommandLoader.ts で組み込みコマンドとして登録される。

import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { platform, homedir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { CLI_DISPLAY_NAME } from '../../brand.js';
import {
  CommandKind,
  type SlashCommand,
  type CommandContext,
} from './types.js';

/** /insights 的产品注入点：品牌文案、报告页脚与诊断日志。 （/insights で製品ごとに差し替える項目: ブランドの文言、レポートのフッター、診断ログ） */
export interface InsightsCommandOptions {
  /** 报告标题/页脚与命令文案中的产品显示名；缺省用本包品牌。 （レポートのタイトル・フッターやコマンドの文言に使う製品の表示名。省略時はこのパッケージのブランド名） */
  productName?: string;
  /** 报告页脚的产品链接；缺省不渲染。 （レポートのフッターに載せる製品リンク。省略時は表示しない） */
  footerLink?: string;
  /** 在可执行文件旁写 htmlPath 诊断日志（Windows 路径问题取证用）。 （実行ファイルの隣に htmlPath の診断ログを書き出す。Windows のパス問題の調査用） */
  debugLog?: boolean;
}

/**
 * 完整实现归 cli；产品差异只有品牌与诊断，经 options 注入。
 * 内置命令用缺省品牌，插件传入自己的品牌与页脚。
 *
 * 日本語
 * 実装本体は cli パッケージに置き、製品ごとの違い（ブランドと診断）だけを options で注入する。
 * 組み込みコマンドは既定のブランドを使い、プラグインは独自のブランドとフッターを渡す。
 */
export function createInsightsCommand(
  options: InsightsCommandOptions = {},
): SlashCommand {
  const productName = options.productName ?? CLI_DISPLAY_NAME;
  return {
    name: 'insights',
    description: `Generate a report analyzing your ${productName} sessions`,
    kind: CommandKind.BUILT_IN,
    autoExecute: true,

    async action(context: CommandContext, _args: string) {
      const agentContext = context.services.agentContext;
      if (!agentContext) {
        return {
          type: 'message' as const,
          messageType: 'error' as const,
          content: 'Agent context is not available.',
        };
      }

      // The package root exposes this factory before --config-dir is applied.
      // この生成関数は、--config-dir の適用前にパッケージのルートから公開される。
      // 【補足】import() は実行時に読み込む動的インポート（dynamic import）。ファイル先頭の静的 import ではなく
      // コマンド実行時に読み込むことで、起動時の読み込みコストを避け、設定確定後のモジュール状態を使う【推測】。
      const [{ generateInsights }, { MessageType }] = await Promise.all([
        import('@qwen-code/core'),
        import('../types.js'),
      ]);
      const config = agentContext.config;
      // 始终扫描项目根的历史：worktree 会话的 transcript 也归属原项目。
      // 常にプロジェクトルートの履歴を走査する。ワークツリー（git worktree）で動いたセッションのトランスクリプトも元のプロジェクトに属するため。
      const cwd = config.getSessionArtifactProjectRoot();
      const { ui } = context;

      // 【補足】分析は時間がかかるため中断可能にする。registerCancellable() で Esc などのキャンセル操作に
      // abort() を結び付け、AbortSignal を generateInsights() に渡して処理を止められるようにする。
      // 戻り値 unregister は登録解除用の関数で、成功・失敗どちらの場合も必ず呼ぶ。
      const abortController = new AbortController();
      const unregister = ui.registerCancellable(() => {
        abortController.abort();
      });

      // 【補足】setPendingItem は「処理中」の一時表示。onProgress で段階ごとに文言を更新し、完了時に null で消す。
      ui.setPendingItem({
        type: MessageType.INFO,
        text: `Analyzing your ${productName} history...`,
      });

      try {
        const report = await generateInsights({
          config,
          cwd,
          productName,
          footerLink: options.footerLink,
          abortSignal: abortController.signal,
          onProgress: (phase, detail) => {
            ui.setPendingItem({
              type: MessageType.INFO,
              text: `${phase} ${detail}`,
            });
          },
        });

        ui.setPendingItem(null);
        unregister();

        // Ink 渲染带反斜杠的 Windows 路径会吞字符，展示层统一用正斜杠。
        // Ink（ターミナル用 React レンダラー）でバックスラッシュを含む Windows パスを描画すると文字が欠けるため、表示用にはスラッシュに統一する。
        const htmlPath = normalize(report.htmlPath);
        const displayPath = htmlPath.split('\\').join('/');

        if (options.debugLog) {
          writeDebugLog(htmlPath);
        }

        openInBrowser(htmlPath);

        ui.addItem(
          {
            type: MessageType.INFO,
            text: `Insights report generated: ${displayPath}`,
          },
          Date.now(),
        );
      } catch (err) {
        ui.setPendingItem(null);
        unregister();
        const message =
          err instanceof Error ? err.message : 'Unknown error occurred';
        ui.addItem(
          {
            type: MessageType.ERROR,
            text: `Insights generation failed: ${message}`,
          },
          Date.now(),
        );
      }

      return undefined;
    },
  };
}

// 【補足】options.debugLog が true のときだけ呼ばれる。実行ファイル（process.execPath）と同じディレクトリに
// insights-debug.log を追記し、レポートのパス・ホームディレクトリ・OS を記録する（Windows のパス不具合の調査用）。
function writeDebugLog(htmlPath: string): void {
  const execDir = dirname(process.execPath);
  const debugLogPath = join(execDir, 'insights-debug.log');
  const debugContent = `[${new Date().toISOString()}]\nreport.htmlPath: ${JSON.stringify(htmlPath)}\nos.homedir(): ${JSON.stringify(homedir())}\nplatform: ${platform()}\n\n`;
  try {
    appendFileSync(debugLogPath, debugContent, 'utf-8');
  } catch {
    /* ignore write errors */
    // 書き込みエラーは無視する。
  }
}

/** 内置命令：本包品牌的缺省实例。 （組み込みコマンド: このパッケージのブランドを使う既定のインスタンス） */
export const insightsCommand: SlashCommand = createInsightsCommand();

// 【補足】OS ごとの「既定のアプリで開く」コマンドで HTML を開く（macOS: open、Windows: cmd /c start、その他: xdg-open）。
// Windows の start は最初の引用符付き引数をウィンドウタイトルとみなすため、空文字 '' をタイトルとして渡している。
// detached + stdio: 'ignore' + unref() により、ブラウザー起動プロセスの終了を待たず CLI 側は処理を続けられる。
function openInBrowser(filePath: string): void {
  const os = platform();
  let command: string;
  let args: string[];

  if (os === 'darwin') {
    command = 'open';
    args = [filePath];
  } else if (os === 'win32') {
    command = 'cmd';
    args = ['/c', 'start', '', filePath];
  } else {
    command = 'xdg-open';
    args = [filePath];
  }

  const child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
}
