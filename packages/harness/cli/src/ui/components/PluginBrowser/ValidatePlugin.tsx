/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ValidatePlugin — Validates a local plugin directory or manifest file.
 *
 * Renders the same structured report used by the CLI and SDK entry points.
 */
// ローカルのプラグインディレクトリまたはマニフェストファイルを検証し、CLI や SDK の入口と同じ構造のレポートを表示する。

// 【補足】このファイルの役割: `/plugins validate <path>` で開かれる検証結果画面。
// - 呼び出し元: PluginSettings.tsx（parseArgs.ts が type: 'validate' を返したとき）。
// - 実際の検証は core の validatePlugin() が行い、ここは非同期に結果を受け取って表示するだけ。
// - 画面状態は loading（検証中）/ no-path（パス未指定）/ done（結果あり）/ error（例外）の 4 通り。
import type React from 'react';
import { useState, useEffect } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import {
  validatePlugin,
  type PluginValidationReport,
} from '@qwen-code/core';

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------
// プロパティ

export interface ValidatePluginProps {
  /** Path to a plugin directory or plugin.json manifest file. */
  // プラグインディレクトリまたはマニフェスト plugin.json のパス。
  path?: string;
  /** Called when the user dismisses the view. */
  // ユーザーが画面を閉じたときに呼ぶ。
  onClose: () => void;
}

// ---------------------------------------------------------------------------
// Internal state
// ---------------------------------------------------------------------------
// 内部の状態

// 【補足】status の値で種類を判別する共用体型。`state.status === 'done'` を確認した後は
// TypeScript が自動的に state.report が存在すると推論してくれる（型の絞り込み narrowing）。
type ValidateState =
  | { status: 'loading' }
  | { status: 'no-path' }
  | { status: 'done'; report: PluginValidationReport }
  | { status: 'error'; message: string };

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------
// コンポーネント

export function ValidatePlugin({
  path: inputPath,
  onClose: _onClose,
}: ValidatePluginProps): React.JSX.Element {
  const [state, setState] = useState<ValidateState>(
    inputPath ? { status: 'loading' } : { status: 'no-path' },
  );

  // 【補足】非同期処理とキャンセルの定番パターン:
  //   1. 描画後に useEffect 内で async 関数 run() を起動する（useEffect 自体は async にできないため）
  //   2. 検証中に画面が閉じられたり path が変わったりすると cleanup で cancelled = true にする
  //   3. 完了時に cancelled なら setState しない（破棄済みコンポーネントの更新や古い結果の上書きを防ぐ）
  // `void run()` は Promise を意図的に待たないことを明示する書き方。`inputPath!` の `!` は
  // 「null/undefined ではない」とコンパイラに伝える非 null アサーション（直前の if で確認済み）。
  useEffect(() => {
    if (!inputPath) return;

    let cancelled = false;

    async function run(): Promise<void> {
      try {
        const report = await validatePlugin(inputPath!);
        if (!cancelled) {
          setState({ status: 'done', report });
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setState({
            status: 'error',
            message:
              err instanceof Error ? err.message : 'Unknown validation error',
          });
        }
      }
    }

    void run();
    return () => {
      cancelled = true;
    };
  }, [inputPath]);

  // -- No path --
  // パスが指定されていない場合
  if (state.status === 'no-path') {
    return (
      <Box flexDirection="column" paddingX={1}>
        <Text color={theme.status.warning} bold>
          Plugin Validation
        </Text>
        <Box marginTop={1} flexDirection="column">
          <Text>Usage: /plugins validate {'<path>'}</Text>
          <Text dimColor>
            Provide a path to a plugin directory or plugin.json file.
          </Text>
        </Box>
        <Box marginTop={1}>
          <Text dimColor>Press Esc to go back.</Text>
        </Box>
      </Box>
    );
  }

  if (state.status === 'loading') {
    return (
      <Box paddingX={1}>
        <Text color="cyan">Validating plugin…</Text>
      </Box>
    );
  }

  // -- Error --
  // エラー
  if (state.status === 'error') {
    return (
      <Box flexDirection="column" paddingX={1}>
        <Text color={theme.status.error} bold>
          Validation Error
        </Text>
        <Box marginTop={1}>
          <Text color={theme.status.error}>✗ {state.message}</Text>
        </Box>
        <Box marginTop={1}>
          <Text dimColor>Press Esc to go back.</Text>
        </Box>
      </Box>
    );
  }

  // -- Results --
  // 検証結果の表示
  // 【補足】各診断（diagnostic）を 1 行ずつ表示する。error は ✗、warning は ⚠。
  // location が '.'（プラグインのルート自体）なら場所の表示を省く。
  const { report } = state;
  const { errorCount, warningCount, componentCount } = report.summary;

  return (
    <Box flexDirection="column" paddingX={1}>
      <Text
        color={report.valid ? theme.status.success : theme.status.error}
        bold
      >
        Validation {report.valid ? 'Passed' : 'Failed'}
      </Text>

      <Box marginTop={1}>
        <Text>
          {errorCount} error{errorCount !== 1 ? 's' : ''}, {warningCount}{' '}
          warning{warningCount !== 1 ? 's' : ''}, {componentCount} component
          {componentCount !== 1 ? 's' : ''}
        </Text>
      </Box>

      {report.plugin && (
        <Box marginTop={1}>
          <Text>Plugin: {report.plugin.displayName ?? report.plugin.name}</Text>
        </Box>
      )}

      {report.diagnostics.map((diagnostic, index) => {
        const isError = diagnostic.severity === 'error';
        const location = diagnostic.location?.path;
        return (
          <Box key={`${diagnostic.code}-${index}`} marginTop={1} marginLeft={1}>
            <Text color={isError ? theme.status.error : theme.status.warning}>
              {isError ? '✗' : '⚠'} [{diagnostic.code}]{' '}
              {location && location !== '.' ? `${location}: ` : ''}
              {diagnostic.message}
            </Text>
          </Box>
        );
      })}

      <Box marginTop={1}>
        <Text dimColor>Press Esc to go back.</Text>
      </Box>
    </Box>
  );
}
