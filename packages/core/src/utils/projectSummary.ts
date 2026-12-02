/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { atomicWriteFile } from './atomicFileWrite.js';

// 【補足】このファイルの役割: 「おかえりなさい（Welcome Back）」機能のためのデータ層。
// - `/summary` コマンド（packages/cli/src/ui/commands/summaryCommand.ts）が書き出した
//   `<cwd>/.qwen/PROJECT_SUMMARY.md` を読み、目標・計画・タスク数などを抽出する。
// - ユーザーが「最初から始める（restart）」を選んだことを `<cwd>/.qwen/welcome-back-state.json` に保存し、
//   同じサマリーに対してはダイアログを再表示しないようにする。
// 主な呼び出し元: packages/cli/src/ui/hooks/useWelcomeBack.ts（起動時のダイアログ表示判定と選択処理）。

// 【補足】サマリーの解析結果。hasHistory=false のときは他のフィールドは設定されない。
// `?:` はオプショナルプロパティ（Java で言えば null 許容フィールドだが、プロパティ自体が存在しないこともある）。
export interface ProjectSummaryInfo {
  hasHistory: boolean;
  content?: string;
  timestamp?: string;
  timeAgo?: string;
  goalContent?: string;
  planContent?: string;
  totalTasks?: number;
  doneCount?: number;
  inProgressCount?: number;
  todoCount?: number;
  pendingTasks?: string[];
  summaryFingerprint?: string;
}

// 【補足】`lastChoice: 'restart'` は文字列リテラル型（その文字列だけを許す型。Java の enum 定数 1 個に近い）。
export interface WelcomeBackProjectState {
  lastChoice: 'restart';
  summaryFingerprint: string;
}

// 【補足】JSON ファイルに永続化する形式。version を持たせ、将来の形式変更時に古いファイルを判別できるようにしている。
interface PersistedWelcomeBackStateV1 {
  version: 1;
  lastChoice: 'restart';
  summaryFingerprint: string;
}

const PROJECT_SUMMARY_FILENAME = 'PROJECT_SUMMARY.md';
const WELCOME_BACK_STATE_FILENAME = 'welcome-back-state.json';

function getProjectSummaryPath(): string {
  return path.join(process.cwd(), '.qwen', PROJECT_SUMMARY_FILENAME);
}

function getWelcomeBackStatePath(): string {
  return path.join(process.cwd(), '.qwen', WELCOME_BACK_STATE_FILENAME);
}

// 【補足】サマリーファイルの「指紋」を更新時刻とサイズから作る。サマリーが更新されると値が変わるので、
// 「restart を選んだ時と同じサマリーか」の判定（useWelcomeBack.ts）に使われる。
function buildSummaryFingerprint(stat: {
  mtimeMs: number;
  size: number;
}): string {
  return `${stat.mtimeMs}:${stat.size}`;
}

// 【補足】保存済みの Welcome Back 状態を読む。ファイルが無い・壊れている・形式が想定外の場合は null。
export async function getWelcomeBackState(): Promise<WelcomeBackProjectState | null> {
  try {
    const raw = await fs.readFile(getWelcomeBackStatePath(), 'utf-8');
    // 【補足】`as Partial<...>` は型アサーション（実行時チェックは無い）。Partial は全プロパティを任意にする
    // ユーティリティ型なので、直後の if で実際の値を検証してから使う。
    const parsed = JSON.parse(raw) as Partial<PersistedWelcomeBackStateV1>;

    if (
      parsed.version !== 1 ||
      parsed.lastChoice !== 'restart' ||
      typeof parsed.summaryFingerprint !== 'string'
    ) {
      return null;
    }

    return {
      lastChoice: parsed.lastChoice,
      summaryFingerprint: parsed.summaryFingerprint,
    };
  } catch {
    return null;
  }
}

// 【補足】ユーザーが「restart」を選んだことを保存する。atomicWriteFile（一時ファイルに書いてからリネーム）により、
// 書き込み途中でクラッシュしても壊れた JSON が残らない。
export async function saveWelcomeBackRestartChoice(
  summaryFingerprint: string,
): Promise<void> {
  const statePath = getWelcomeBackStatePath();
  await fs.mkdir(path.dirname(statePath), { recursive: true });

  const state: PersistedWelcomeBackStateV1 = {
    version: 1,
    lastChoice: 'restart',
    summaryFingerprint,
  };

  await atomicWriteFile(statePath, JSON.stringify(state, null, 2), {
    encoding: 'utf-8',
  });
}

export async function clearWelcomeBackState(): Promise<void> {
  try {
    await fs.rm(getWelcomeBackStatePath(), { force: true });
  } catch {
    // Treat cleanup as best-effort so welcome back remains non-critical.
    // 後片付けはベストエフォートとし、Welcome Back を致命的でない機能のままにしておく。
  }
}

/**
 * Reads and parses the project summary file to extract structured information
 *
 * 日本語
 * プロジェクトサマリーファイルを読み込んで解析し、構造化された情報を取り出す。
 *
 * 【補足】PROJECT_SUMMARY.md の想定形式（summaryCommand.ts が生成）:
 * `**Update time**: <日時>` 行、`## Overall Goal` 節、`## Current Plan` 節（各行に [DONE] / [IN PROGRESS] / [TODO]）。
 * ファイルが無い、または読み取り・解析で例外が出た場合は `{ hasHistory: false }` を返す（例外は投げない）。
 */
export async function getProjectSummaryInfo(): Promise<ProjectSummaryInfo> {
  const summaryPath = getProjectSummaryPath();

  try {
    await fs.access(summaryPath);
  } catch {
    return {
      hasHistory: false,
    };
  }

  try {
    const summaryStat = await fs.stat(summaryPath);
    const content = await fs.readFile(summaryPath, 'utf-8');
    const summaryFingerprint = buildSummaryFingerprint(summaryStat);

    // Extract timestamp if available
    // タイムスタンプがあれば取り出す（無ければ現在時刻を使う）。
    const timestampMatch = content.match(/\*\*Update time\*\*: (.+)/);

    const timestamp = timestampMatch
      ? timestampMatch[1]
      : new Date().toISOString();

    // Calculate time ago
    // 「何分前／何時間前／何日前」の表示文字列を計算する。
    const getTimeAgo = (timestamp: string) => {
      const date = new Date(timestamp);
      const now = new Date();
      const diffMs = now.getTime() - date.getTime();
      const diffMinutes = Math.floor(diffMs / (1000 * 60));
      const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
      const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

      if (diffDays > 0) {
        return `${diffDays} day${diffDays > 1 ? 's' : ''} ago`;
      } else if (diffHours > 0) {
        return `${diffHours} hour${diffHours > 1 ? 's' : ''} ago`;
      } else if (diffMinutes > 0) {
        return `${diffMinutes} minute${diffMinutes > 1 ? 's' : ''} ago`;
      } else {
        return 'just now';
      }
    };

    const timeAgo = getTimeAgo(timestamp);

    // Parse Overall Goal section
    // 「Overall Goal」節を解析する。
    // 【補足】正規表現の `(?=\n## |$)` は先読み（lookahead）で、次の `## ` 見出しまたは末尾の手前までを本文として取る。
    const goalSection = content.match(
      /## Overall Goal\s*\n?([\s\S]*?)(?=\n## |$)/,
    );
    const goalContent = goalSection ? goalSection[1].trim() : '';

    // Parse Current Plan section
    // 「Current Plan」節を解析し、状態マーカーごとに行数を数える。
    const planSection = content.match(
      /## Current Plan\s*\n?([\s\S]*?)(?=\n## |$)/,
    );
    const planContent = planSection ? planSection[1] : '';
    const planLines = planContent.split('\n').filter((line) => line.trim());
    const doneCount = planLines.filter((line) =>
      line.includes('[DONE]'),
    ).length;
    const inProgressCount = planLines.filter((line) =>
      line.includes('[IN PROGRESS]'),
    ).length;
    const todoCount = planLines.filter((line) =>
      line.includes('[TODO]'),
    ).length;
    const totalTasks = doneCount + inProgressCount + todoCount;

    // Extract pending tasks
    // 未完了タスクを取り出す（先頭の "1. " などの番号を除去し、最大 3 件）。
    const pendingTasks = planLines
      .filter(
        (line) => line.includes('[TODO]') || line.includes('[IN PROGRESS]'),
      )
      .map((line) => line.replace(/^\d+\.\s*/, '').trim())
      .slice(0, 3);

    return {
      hasHistory: true,
      content,
      timestamp,
      timeAgo,
      goalContent,
      planContent,
      totalTasks,
      doneCount,
      inProgressCount,
      todoCount,
      pendingTasks,
      summaryFingerprint,
    };
  } catch (_error) {
    return {
      hasHistory: false,
    };
  }
}
