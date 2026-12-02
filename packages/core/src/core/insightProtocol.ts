/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/insight` コマンド（使用状況のインサイトレポート生成）の進捗・完了・失敗を、
// 通常の info メッセージ本文に JSON 文字列として埋め込んで伝えるための小さな通信プロトコル。
//   - エンコード側: packages/cli/src/ui/commands/insightCommand.ts が encode*Message() で JSON を作り、
//     pushMessage() の content に入れて流す。
//   - デコード側: packages/vscode-ide-companion/src/webview/providers/WebViewProvider.ts が
//     parseInsightMessage() で解析し、WebView に進捗表示（insightProgress など）として転送する。
// 専用のイベント型を増やさずに既存のメッセージ経路へ載せるための仕組み（【推測】）。

// 【補足】JSON のキー名（snake_case）がそのままワイヤー形式になる。以下 3 つは送信時のペイロード形状。
export interface InsightProgressPayload {
  insight_progress: {
    stage: string;
    progress: number;
    detail?: string;
  };
}

export interface InsightReadyPayload {
  insight_ready: {
    path: string;
  };
}

export interface InsightErrorPayload {
  insight_error: {
    error: string;
  };
}

// 【補足】解析結果は `type` プロパティで種類を判別する「判別可能なユニオン型（discriminated union）」。
// `if (parsed.type === 'insight_ready')` と書くと、その分岐内で path プロパティが使える型に自動で絞り込まれる。
// Java のシールドクラス + パターンマッチに近い。
export type ParsedInsightMessage =
  | {
      type: 'insight_progress';
      stage: string;
      progress: number;
      detail?: string;
    }
  | {
      type: 'insight_ready';
      path: string;
    }
  | {
      type: 'insight_error';
      error: string;
    };

export function encodeInsightProgressMessage(
  stage: string,
  progress: number,
  detail?: string,
): string {
  const payload: InsightProgressPayload = {
    insight_progress: { stage, progress, detail },
  };
  return JSON.stringify(payload);
}

export function encodeInsightReadyMessage(path: string): string {
  const payload: InsightReadyPayload = {
    insight_ready: { path },
  };
  return JSON.stringify(payload);
}

export function encodeInsightErrorMessage(error: string): string {
  const payload: InsightErrorPayload = {
    insight_error: { error },
  };
  return JSON.stringify(payload);
}

// 【補足】任意のメッセージ文字列を解析し、インサイトプロトコルのメッセージなら ParsedInsightMessage を、
// そうでなければ（JSON でない・形が合わない・型が違う）null を返す。通常のテキストメッセージも
// ここを通るため、例外を投げずに null で「該当なし」を表す設計。
// 判定順は progress → ready → error。各フィールドは unknown として受け、typeof で実行時に型検証する。
export function parseInsightMessage(
  message: string,
): ParsedInsightMessage | null {
  try {
    const parsed = JSON.parse(message) as {
      insight_progress?: {
        stage?: unknown;
        progress?: unknown;
        detail?: unknown;
      };
      insight_ready?: { path?: unknown };
    };

    if (parsed.insight_progress) {
      const { stage, progress, detail } = parsed.insight_progress;
      if (typeof stage === 'string' && typeof progress === 'number') {
        return {
          type: 'insight_progress',
          stage,
          progress,
          detail: typeof detail === 'string' ? detail : undefined,
        };
      }
    }

    if (parsed.insight_ready) {
      const { path } = parsed.insight_ready;
      if (typeof path === 'string') {
        return { type: 'insight_ready', path };
      }
    }

    const insightError = (parsed as { insight_error?: { error?: unknown } })
      .insight_error;
    if (insightError && typeof insightError.error === 'string') {
      return { type: 'insight_error', error: insightError.error };
    }
  } catch {
    return null;
  }

  return null;
}
