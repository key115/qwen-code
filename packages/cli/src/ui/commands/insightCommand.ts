/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド `/insight` の定義。
// 過去のチャット履歴（<ランタイム基準ディレクトリ>/projects 配下のセッション記録）を
// packages/cli/src/services/insight/generators/StaticInsightGenerator.ts で分析し、
// 個人向けのプログラミング傾向レポート（静的 HTML）を生成する。
// 実行モードごとに結果の返し方が異なる:
//   - non_interactive（-p 等）: 同期的に生成を待ち、出力パスを 1 つのメッセージで返す
//   - acp（エディタ連携）: 'stream_messages' で進捗を逐次ストリーミングする
//     （進捗は packages/core/src/core/insightProtocol.ts の JSON 形式で埋め込み、IDE 側で解析される）
//   - interactive（TUI）: setPendingItem で進捗バーを更新し、完了後にブラウザで HTML を開く
import type { CommandContext, SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import { MessageType } from '../types.js';
import type { HistoryItemInsightProgress } from '../types.js';
import { t } from '../../i18n/index.js';
import { join } from 'path';
import { pathToFileURL } from 'node:url';
import { StaticInsightGenerator } from '../../services/insight/generators/StaticInsightGenerator.js';
import {
  createDebugLogger,
  encodeInsightErrorMessage,
  encodeInsightProgressMessage,
  encodeInsightReadyMessage,
  openBrowserSecurely,
  Storage,
} from '@qwen-code/qwen-code-core';

const logger = createDebugLogger('DataProcessor');

export const insightCommand: SlashCommand = {
  name: 'insight',
  get description() {
    return t(
      'generate personalized programming insights from your chat history',
    );
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (context: CommandContext) => {
    try {
      context.ui.setDebugMessage(t('Generating insights...'));

      const projectsDir = join(Storage.getRuntimeBaseDir(), 'projects');
      if (!context.services.config) {
        if (context.executionMode !== 'interactive') {
          return {
            type: 'message',
            messageType: 'error',
            content: 'Config service is not available.',
          };
        }
        throw new Error('Config service is not available');
      }
      const insightGenerator = new StaticInsightGenerator(
        context.services.config,
      );

      if (context.executionMode === 'non_interactive') {
        // non_interactive: run synchronously and return a single message
        // 非対話モード: 生成完了まで待ち（同期的に実行し）、結果を 1 つのメッセージで返す。
        try {
          const outputPath = await insightGenerator.generateStaticInsight(
            projectsDir,
            () => {
              // progress callback is no-op in non_interactive mode
              // 非対話モードでは進捗コールバックは何もしない。
            },
          );
          return {
            type: 'message',
            messageType: 'info',
            content: t('Insight report generated at: {{path}}', {
              path: outputPath,
            }),
          };
        } catch (error) {
          return {
            type: 'message',
            messageType: 'error',
            content: t('Failed to generate insights: {{error}}', {
              error: (error as Error).message,
            }),
          };
        }
      }

      // 【補足】ACP モード: 「生産者（バックグラウンドの生成処理）」と「消費者（async generator）」を
      // 単純なキュー + 待機用 resolve 関数でつなぐ仕組み。
      //   1. pushMessage() がキュー（pendingMessages）に積み、待機中の消費者がいれば flushResume() で起こす
      //   2. streamMessages() はキューが空なら Promise で待機し、溜まった分を yield で 1 件ずつ返す
      //   3. 生成処理が終わったら finally で isComplete=true にし、最後に消費者を起こしてループを終わらせる
      // Java でいえば BlockingQueue + 終了フラグに近いが、JS はシングルスレッドなので Promise で待機を表現する。
      if (context.executionMode === 'acp') {
        const pendingMessages: Array<{
          messageType: 'info' | 'error';
          content: string;
        }> = [];
        let isComplete = false;
        let resume: (() => void) | null = null;

        const flushResume = () => {
          const resolve = resume;
          if (!resolve) {
            return;
          }
          resume = null;
          resolve();
        };

        const pushMessage = (message: {
          messageType: 'info' | 'error';
          content: string;
        }) => {
          pendingMessages.push(message);
          flushResume();
        };

        // 【補足】`async function*` は非同期ジェネレーター。呼び出し側は `for await (const m of ...)` で
        // メッセージを順に受け取る（packages/cli/src/acp-integration/session/Session.ts 等が消費する）。
        const streamMessages = async function* (): AsyncGenerator<
          { messageType: 'info' | 'error'; content: string },
          void,
          unknown
        > {
          while (!isComplete || pendingMessages.length > 0) {
            if (pendingMessages.length === 0) {
              await new Promise<void>((resolve) => {
                resume = resolve;
              });
            }

            while (pendingMessages.length > 0) {
              const message = pendingMessages.shift();
              if (message) {
                yield message;
              }
            }
          }
        };

        // 【補足】`void (async () => {...})()` は即時実行の非同期関数を「待たずに」起動する書き方。
        // ここで await しないので、action はすぐに stream_messages を返し、生成は裏で進む。
        // `void` は「戻り値の Promise を意図的に無視する」ことを示し、lint の floating promise 警告を避ける。
        void (async () => {
          try {
            pushMessage({
              messageType: 'info',
              content: t('This may take a couple minutes. Sit tight!'),
            });
            pushMessage({
              messageType: 'info',
              content: encodeInsightProgressMessage(
                t('Starting insight generation...'),
                0,
              ),
            });

            const outputPath = await insightGenerator.generateStaticInsight(
              projectsDir,
              (stage, progress, detail) => {
                pushMessage({
                  messageType: 'info',
                  content: encodeInsightProgressMessage(
                    stage,
                    progress,
                    detail,
                  ),
                });
              },
            );

            pushMessage({
              messageType: 'info',
              content: encodeInsightReadyMessage(outputPath),
            });
          } catch (error) {
            const errorText = (error as Error).message;
            // 【補足】IDE 側の進捗表示を止めるためのプロトコル用エラー通知（info 扱い）と、
            // 人が読むためのエラーメッセージ（error 扱い）の 2 通を送る。
            pushMessage({
              messageType: 'info',
              content: encodeInsightErrorMessage(errorText),
            });
            pushMessage({
              messageType: 'error',
              content: t('Failed to generate insights: {{error}}', {
                error: errorText,
              }),
            });
            logger.error('Insight generation error:', error);
          } finally {
            isComplete = true;
            flushResume();
          }
        })();

        return {
          type: 'stream_messages',
          messages: streamMessages(),
        };
      }

      // 【補足】以下は interactive（TUI）モード。進捗は「保留中アイテム（pending item）」として
      // 履歴の末尾に 1 つだけ表示され、更新のたびに差し替えられる（履歴に積み上がらない）。
      const updateProgress = (
        stage: string,
        progress: number,
        detail?: string,
      ) => {
        const progressItem: HistoryItemInsightProgress = {
          type: MessageType.INSIGHT_PROGRESS,
          progress: {
            stage,
            progress,
            detail,
          },
        };
        context.ui.setPendingItem(progressItem);
      };

      context.ui.addItem(
        {
          type: MessageType.INFO,
          text: t('This may take a couple minutes. Sit tight!'),
        },
        Date.now(),
      );

      updateProgress(t('Starting insight generation...'), 0);

      const outputPath = await insightGenerator.generateStaticInsight(
        projectsDir,
        updateProgress,
      );

      context.ui.setPendingItem(null);

      context.ui.addItem(
        {
          type: MessageType.INFO,
          text: t('Insight report generated successfully!'),
        },
        Date.now(),
      );

      context.ui.addItem(
        {
          type: MessageType.INFO,
          text: t(
            'Insights generated at: {{path}}. If the browser does not open automatically, open this file manually.',
            {
              path: outputPath,
            },
          ),
        },
        Date.now(),
      );

      // 【補足】生成した HTML をブラウザで開く。openBrowserSecurely は file: URL を既定で拒否するため、
      // allowFile と allowedFilePaths で「今生成したこのファイルだけ」を明示的に許可する（セキュリティ対策）。
      // 開けなくてもレポート自体は生成済みなので、ログに残すだけで処理は成功扱いにする。
      try {
        await openBrowserSecurely(pathToFileURL(outputPath).href, {
          allowFile: true,
          allowedFilePaths: [outputPath],
        });
      } catch (browserError) {
        logger.error('Failed to open browser automatically:', browserError);
      }

      context.ui.setDebugMessage(t('Insights ready.'));
      return;
    } catch (error) {
      context.ui.setPendingItem(null);

      if (context.executionMode !== 'interactive') {
        return {
          type: 'message',
          messageType: 'error',
          content: `Failed to generate insights: ${(error as Error).message}`,
        };
      }

      context.ui.addItem(
        {
          type: MessageType.ERROR,
          text: t('Failed to generate insights: {{error}}', {
            error: (error as Error).message,
          }),
        },
        Date.now(),
      );

      logger.error('Insight generation error:', error);
      return;
    }
  },
};
