/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';
import { sanitizeLogText } from '@qwen-code/channel-base';
import stripAnsi from 'strip-ansi';
import { isCredentialName } from '../utils/credential-names.js';

// 【補足】このファイルの役割: チャネルワーカー子プロセスが出す診断文字列（stderr のログ行、
// 起動失敗メッセージ、エラー文など）を、デーモンのログ・HTTP 応答・`qwen channel status` 表示に
// 載せても安全な形へ正規化・秘匿化（redaction）する。
// 主な呼び出し元:
//   - channel-worker-supervisor.ts（ワーカーのログ行・起動失敗レポートの秘匿化）
//   - run-qwen-serve.ts（チャネル起動時のエラー表示）
//   - commands/channel/startup-failure-format.ts、channel-management-service.ts、
//     channel-restore-failures.ts、routes/workspace-channel-control.ts（normalizeWorkerDiagnostic のみ）
//   - commands/channel/daemon-worker.ts（ワーカー子プロセス側。sanitizeWorkerDiagnostic のみ）
// なぜ必要か: ワーカーの出力には API キー等の秘密情報や、端末を乗っ取る ANSI エスケープ・
// 制御文字・不可視文字が混入し得る。そのままログや画面へ出すと情報漏えいや表示偽装につながる。

// 【補足】不可視文字を除去する正規表現。\p{Cf} は Unicode の書式文字（ゼロ幅スペースや
// 双方向制御文字など）、U+2028/2029 は行区切り・段落区切り、Variation_Selector は異体字セレクタ。
// `u` フラグで Unicode プロパティエスケープ（\p{...}）を有効化している。
// 次の WORKER_LOG_CONTROL_RE は C0/C1 制御文字（改行・タブ・ESC など）を除去する。
// その直前の eslint-disable-next-line は制御文字を含む正規表現への lint 警告を抑止するためのもの。
const WORKER_LOG_INVISIBLE_RE = /[\p{Cf}\u2028\u2029]|\p{Variation_Selector}/gu;
// eslint-disable-next-line no-control-regex
const WORKER_LOG_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/g;

// 【補足】秘匿化の対象を決めるオプション。daemonToken はワーカーへ渡したデーモン認証トークン、
// workerEnv はワーカー子プロセスの環境変数（その中の認証情報らしき値を伏せ字対象にする）。
export interface WorkerDiagnosticRedactionOptions {
  daemonToken?: string;
  workerEnv: Readonly<NodeJS.ProcessEnv>;
}

// 【補足】秘密情報の文字列を正規表現リテラルとして安全に使うため、メタ文字をエスケープする。
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 【補足】環境変数のうち、名前が認証情報らしいもの（isCredentialName: *_TOKEN, *_API_KEY など）の値を集める。
// 複数行の値（PEM 形式の鍵など）は、ログが行単位で出ることを考慮して各行も個別に対象へ加える。
// 4 文字未満の短い値は、通常の文字列を誤って伏せ字にしてしまうのを避けるため除外する。
// `value!` の `!` は非 null アサーション（non-null assertion）で、直前の filter で undefined を
// 除いたことをコンパイラに伝えるだけ（実行時の検査はしない）。
function sensitiveEnvValues(env: Readonly<NodeJS.ProcessEnv>): string[] {
  return Object.entries(env)
    .filter(([key, value]) => isCredentialName(key) && value !== undefined)
    .flatMap(([, value]) => {
      const lines = value!.split('\n').filter((line) => line.length >= 4);
      return lines.length > 0 ? [value!, ...lines] : [value!];
    })
    .filter((value) => value.length >= 4);
}

// 【補足】ANSI エスケープシーケンス（色付けやカーソル移動）、不可視文字、制御文字を取り除く。
// 秘匿化の前に正規化することで、秘密情報の途中に制御文字を挟んで検出をすり抜けることを防ぐ。
export function normalizeWorkerDiagnostic(value: string): string {
  return stripAnsi(value)
    .replace(WORKER_LOG_INVISIBLE_RE, '')
    .replace(WORKER_LOG_CONTROL_RE, '');
}

// 【補足】秘密情報を `<redacted>` に置き換える関数（クロージャ）を生成する。
// 手順:
//   1. daemonToken と環境変数中の認証情報値を集める。
//   2. 各値について「正規化した形」と「タブを空白にしてから正規化した形」の両方を候補にする
//      （ログ側で同じ正規化が行われた後に一致させるため）。
//   3. Set で重複を除き、長い順に並べる（短い秘密が長い秘密の一部である場合に、
//      先に短い方を置換して長い方が部分的に残るのを防ぐ）。
//   4. 正規表現を事前に組み立てておき、返す関数では順に置換した後、
//      汎用の認証情報パターン除去（redactLogCredentials）もかける。
// ログ行ごとに呼ばれるため、正規表現の生成は 1 回だけで済むよう関数を返す設計になっている。
export function createWorkerDiagnosticRedactor(
  opts: WorkerDiagnosticRedactionOptions,
): (value: string) => string {
  const secretPatterns = [
    ...new Set(
      [
        ...(opts.daemonToken ? [opts.daemonToken] : []),
        ...sensitiveEnvValues(opts.workerEnv),
      ]
        .flatMap((secret) => [
          normalizeWorkerDiagnostic(secret),
          normalizeWorkerDiagnostic(secret.replace(/\t/gu, ' ')),
        ])
        .filter((secret) => secret.length >= 4),
    ),
  ]
    .sort((left, right) => right.length - left.length)
    .map((secret) => new RegExp(escapeRegExp(secret), 'g'));

  return (value: string): string => {
    let redacted = value;
    for (const secretPattern of secretPatterns) {
      redacted = redacted.replace(secretPattern, '<redacted>');
    }
    return redactLogCredentials(redacted);
  };
}

// 【補足】正規化 → 秘匿化 → 長さ制限・最終サニタイズ（sanitizeLogText）を一括で行う簡易関数。
// 単発の文字列（起動失敗メッセージなど）に使う。大量のログ行には createWorkerDiagnosticRedactor() を使い回す。
export function sanitizeWorkerDiagnostic(
  value: string,
  maxLength: number,
  opts: WorkerDiagnosticRedactionOptions,
): string {
  const normalized = normalizeWorkerDiagnostic(value);
  const redacted = createWorkerDiagnosticRedactor(opts)(normalized);
  return sanitizeLogText(redacted, maxLength);
}
