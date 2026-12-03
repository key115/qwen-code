/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CoreEvent,
  coreEvents,
  type Config,
  type Model,
} from '@qwen-code/core';
import { exitCli } from './exitCli.js';

// 【補足】このファイルの役割: `qwen --list-models` で利用可能なモデルの一覧を標準出力に表示して終了する。
// 主な呼び出し元: startup/options/modelList.ts。出力は "MODEL" ヘッダー + 1 行 1 モデルの単純な
// テキストで、シェルスクリプトから扱いやすい形式にしている（警告・エラーは stderr に分ける）。

// 【補足】モデルキーを括弧内に添えるときの最大表示幅。超えた分は末尾を "…" にして切り詰める。
const KEY_MAX_WIDTH = 40;

function truncateKey(key: string): string {
  return key.length <= KEY_MAX_WIDTH
    ? key
    : `${key.slice(0, KEY_MAX_WIDTH - 1)}…`;
}

/**
 * Built-in models show the display name only; provider/custom models append the
 * qualified key so the user can disambiguate or copy it.
 */
// 組み込みモデルは表示名だけを示す。プロバイダーのモデルやカスタムモデルには
// 修飾済みのキーを添え、識別やコピーをできるようにする。
function formatModelCell(model: Model): string {
  const name = model.displayName || model.key;
  return name === model.key ? name : `${name} (${truncateKey(model.key)})`;
}

export function formatModelListText(models: readonly Model[]): string {
  return ['MODEL', ...models.map(formatModelCell)].join('\n') + '\n';
}

export interface RunModelListOptions {
  config: Config;
}

function writeErr(line: string): void {
  process.stderr.write(line.endsWith('\n') ? line : line + '\n');
}

/** Entry point for the open-source `--list-models` route. Provider-agnostic. */
// オープンソース版の `--list-models` 処理の入口。プロバイダーには依存しない。
export async function runModelListCommand(
  options: RunModelListOptions,
): Promise<void> {
  // Keep --list-models script-friendly: suppress queued UserFeedback emitted
  // during config loading before the process exits.
  // --list-models をスクリプトから使えるよう、プロセスの終了前に、設定読み込みで
  // キューに積まれた UserFeedback の出力を抑える。
  coreEvents.on(CoreEvent.UserFeedback, () => {});

  // 【補足】ModelProviderManager から全モデルを取得し、設定で無効化（enabled: false）されたものを除く。
  // 0 件なら警告だけ出して正常終了、取得失敗なら終了コード 1。どの経路でも exitCli() でプロセスを終える。
  try {
    const models = (
      await options.config.getModelProviderManager().listModels()
    ).filter((model) => model.enabled !== false);

    if (models.length === 0) {
      writeErr('Warning: no models available.');
      await exitCli(0);
      return;
    }

    process.stdout.write(formatModelListText(models));
    await exitCli(0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeErr(`Failed to fetch model list: ${message}`);
    await exitCli(1);
  }
}
