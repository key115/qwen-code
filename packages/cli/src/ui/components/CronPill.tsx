/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useEffect, useState } from 'react';
import { Text } from 'ink';
import type { Config } from '@qwen-code/qwen-code-core';
import { useConfig } from '../contexts/ConfigContext.js';
import { ICON } from '../constants.js';
import { theme } from '../semantic-colors.js';

// 【補足】このファイルの役割: フッターに「◎ 2 scheduled tasks」のような、cron（定期実行）で
// 登録されているスケジュール済みタスク数のピル（小さなバッジ）を表示する。
// タスク数はイベント通知ではなく 1 秒ごとのポーリング（setInterval）で Config から取得する。
// 主な呼び出し元: components/Footer.tsx（useFooterCronTaskCount で数を取り、CronPill を右側に並べる）。

const POLL_INTERVAL_MS = 1000;

// 【補足】cron 機能が無効、または Config/スケジューラーが無いときは 0。
// `config?.isCronEnabled?.()` はオプショナルチェーンで、config やメソッド自体が無い場合も例外にせず undefined になる
// （テスト用の部分的な Config モックでも落ちないようにしていると思われる【推測】）。
function getScheduledTaskCount(config: Config | undefined): number {
  if (!config?.isCronEnabled?.()) return 0;
  return config.getCronScheduler?.()?.size ?? 0;
}

// 【補足】独自フック（custom hook）。useState の初期値に関数を渡すと初回描画時だけ評価される（遅延初期化）。
// useEffect の戻り値（クリーンアップ関数）でアンマウント時や config 変更時に setInterval を止め、タイマーのリークを防ぐ。
function useScheduledTaskCount(config: Config | undefined): number {
  const [count, setCount] = useState(() => getScheduledTaskCount(config));

  useEffect(() => {
    const id = setInterval(() => {
      setCount(getScheduledTaskCount(config));
    }, POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [config]);

  return count;
}

export function useFooterCronTaskCount(): number {
  return useScheduledTaskCount(useConfig());
}

type CronPillProps = {
  count: number;
};

export const CronPill: React.FC<CronPillProps> = ({ count }) => {
  if (count <= 0) return null;

  // 【補足】単数/複数で名詞を切り替えるだけで、この文字列は i18n（t()）を通していない。

  const noun = count === 1 ? 'scheduled task' : 'scheduled tasks';
  return (
    <Text color={theme.text.accent}>
      {ICON.BULLSEYE} {count} {noun}
    </Text>
  );
};
