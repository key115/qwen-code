/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 同梱の「Generated UI」機能（モデルが生成した UI ビューを表示する MCP サーバー
// `generated_ui_show` ツールと、その使い方を教えるスキル）の設定を準備する。
// - 呼び出し元: packages/cli/src/config/config.ts（Config 生成時に bundledGeneratedUi として渡す）。
// - 返す型 BundledGeneratedUiConfig は packages/core/src/config/generated-ui.ts で定義されている。
// - 同梱アセットの場所を探し、必要なファイルが揃っていれば MCP サーバーの起動設定を返す。
import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BundledGeneratedUiConfig } from '@qwen-code/qwen-code-core/config/generated-ui.js';
import { resolveBundleDir } from '@qwen-code/qwen-code-core/utils/bundlePaths.js';

// 【補足】引数: value は設定値（true / false / 未指定 / 不正値）、supported は実行環境が対応しているか。
// 戻り値の enabled が true でも、unavailableReason が付いていれば実際には使えない
// （explicit が付いていればユーザーが明示的に有効化したので、警告として報告される）。
export function prepareBundledGeneratedUi(
  value: unknown,
  supported: boolean,
): BundledGeneratedUiConfig {
  // On by default; only an explicit `false` (or an invalid value) turns it off.
  //
  // 日本語
  // 既定で有効。明示的な `false` または不正な値を指定した場合だけ無効にする。
  if (value !== undefined && value !== true) return { enabled: false };
  const requested = value === true ? { explicit: true } : {};
  if (!supported) {
    return {
      enabled: true,
      unavailableReason: 'unsupported-runtime',
      ...requested,
    };
  }
  // 【補足】アセットの場所を探す。
  // 1. 配布バンドル: バンドルのディレクトリ直下の generated-ui/ を使う。
  // 2. 無ければ（ソースからの実行など）親ディレクトリを順に遡り、リポジトリのルート
  //    （integrations/generated-ui/package.json と scripts/copy_bundle_assets.js がある場所）を探す。
  //    dist/generated-ui があればそれを、無ければ integrations/generated-ui/dist の bundled-main.js を使う。
  // `dirname(directory) !== directory` はファイルシステムのルートに達するまで繰り返すための条件。
  let directory = resolveBundleDir(import.meta.url);
  let assetsDir = join(directory, 'generated-ui');
  let entry = 'main.js';
  if (!existsSync(assetsDir)) {
    while (dirname(directory) !== directory) {
      if (
        existsSync(
          join(directory, 'integrations', 'generated-ui', 'package.json'),
        ) &&
        existsSync(join(directory, 'scripts', 'copy_bundle_assets.js'))
      ) {
        const productAssets = join(directory, 'dist', 'generated-ui');
        if (existsSync(productAssets)) {
          assetsDir = productAssets;
        } else {
          assetsDir = join(directory, 'integrations', 'generated-ui', 'dist');
          entry = 'bundled-main.js';
        }
        break;
      }
      directory = dirname(directory);
    }
  }
  // 【補足】必須ファイルが 1 つでも欠けていれば 'assets-missing' として使えない扱いにする。
  const required = [
    entry,
    'app.html',
    join('skills', 'generated-ui', 'SKILL.md'),
    'THIRD_PARTY_NOTICES.txt',
  ];
  if (
    !required.every((file) => {
      try {
        return statSync(join(assetsDir, file)).isFile();
      } catch {
        return false;
      }
    })
  ) {
    return { enabled: true, unavailableReason: 'assets-missing', ...requested };
  }
  // 【補足】MCP サーバーとして、現在の Node.js 実行ファイル（process.execPath）でエントリーファイルを起動する。
  // includeTools で公開するツールを generated_ui_show だけに絞り、trust: false でツール実行時の承認を省略しない。
  return {
    enabled: true,
    ...requested,
    skillsDir: join(assetsDir, 'skills'),
    server: {
      command: process.execPath,
      args: [join(assetsDir, entry)],
      includeTools: ['generated_ui_show'],
      trust: false,
      // Declared up front: the model should see the view as an option when it
      // decides how to answer, not only after searching for deferred tools.
      //
      // 日本語
      // 最初から宣言する。モデルが回答方法を決める時点でビューを選べるようにするため。
      // 遅延読み込み（deferred）ツールを検索した後にしか見えない状態を避ける。
      alwaysLoadTools: true,
      // When the CLI itself is the Electron binary launched by an IDE
      // companion, the ACP launch scrubs ELECTRON_RUN_AS_NODE from the
      // inherited environment (#16063): without it this child starts the
      // VS Code GUI, which opens the entry file in an editor.
      //
      // 日本語
      // CLI 自体が IDE コンパニオンから起動された Electron バイナリーである場合、
      // ACP の起動処理は継承した環境から ELECTRON_RUN_AS_NODE を除去する（#16063）。
      // この変数が無いと、この子プロセスは VS Code の GUI として起動し、
      // エントリーファイルをエディターで開いてしまう（そのため明示的に '1' を設定する）。
      ...(process.versions['electron']
        ? { env: { ELECTRON_RUN_AS_NODE: '1' } }
        : {}),
    },
  };
}
