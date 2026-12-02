/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール呼び出し（Tool Calling）の引数・結果を、詳細表示用の内容に変換する
// 共通部品。TurnCallsPanel.tsx（ターンごとのツール呼び出し一覧）と TrajectoryDetail.tsx（軌跡の詳細）から使われる。
// - ToolCallDetail: 引数/結果テキストを表示する React コンポーネント（JSON ならコードブロック）
// - shellDetails: シェル実行ツールの結果からコマンド・出力・その他メタデータを取り出す
// - toolCallContent: ツール種別（シェル / 編集・書き込み / その他）に応じて表示内容を決める
// 表示前に sanitizeControlChars で制御文字を除去し、truncateText で長さを制限して DOM 肥大化を防ぐ。
import { useMemo } from 'react';
import type { DaemonToolTranscriptBlock } from '@qwen-code/sdk/daemon';
import { isShellResultDisplay } from '@qwen-code/sdk/daemon';
import type { ACPToolCall } from '../../adapters/types';
import {
  extractText,
  isShellToolName,
  MAX_TOOL_PAYLOAD_LENGTH,
  sanitizeControlChars,
  stringifyValue,
  truncateText,
} from '../messages/toolFormatting';
import { extractDiff, fencedCodeBlock } from '../messages/ToolGroup';
import { Markdown } from '../messages/Markdown';
import { parseShellLiveOutput } from '../messages/tools/shellLiveOutput';
import styles from './tool-call-content.module.css';

/** The longest stretch of one argument or result put in the DOM by default. （既定で DOM に出す、1 つの引数・結果あたりの最大長） */
export const MAX_DETAIL_LENGTH = MAX_TOOL_PAYLOAD_LENGTH;

export { stringifyValue };

// 【補足】差分（diff）として表示するファイル編集・書き込み系ツールの名前（小文字化して照合する）。
const EDIT_TOOL = /^(edit|editfile|write|write_file|writefile)$/;

/** Valid JSON renders as a code block; anything else stays plain text. （妥当な JSON はコードブロックとして描画し、それ以外はプレーンテキストのまま） */
// 【補足】JSON.parse の成否判定は text が変わった時だけ行う（useMemo でメモ化）。表示は limit 文字で切り詰める。
export function ToolCallDetail({
  text,
  limit = MAX_DETAIL_LENGTH,
}: {
  text: string;
  limit?: number;
}) {
  const json = useMemo(() => {
    try {
      JSON.parse(text);
      return text;
    } catch {
      return undefined;
    }
  }, [text]);
  const displayed = truncateText(json ?? text, limit);
  return json !== undefined ? (
    <div className={styles.json}>
      <Markdown content={fencedCodeBlock('json', displayed)} />
    </div>
  ) : (
    <pre className={styles.detailBody}>{displayed}</pre>
  );
}

// 【補足】シェルツールの結果（rawOutput）は形式が複数あるため、次の優先順で出力テキストを決める:
// 1. 構造化されたシェル結果（isShellResultDisplay が true）の output
// 2. 実行中のライブ出力（parseShellLiveOutput）なら各セグメントのテキストを連結
// 3. 文字列ならそのまま
// 4. type は 'shell_result' だが未知のバージョン（新しい daemon 等）なら text か JSON 文字列化
// 5. それ以外はツール呼び出しから抽出したテキスト、無ければ JSON 文字列化
// command 以外の引数と、結果の付随情報（終了コード等）は other に JSON 文字列としてまとめる。
export function shellDetails(tool: ACPToolCall) {
  const raw = tool.rawOutput;
  const result = isShellResultDisplay(raw) ? raw : undefined;
  const live = parseShellLiveOutput(raw);
  const command =
    typeof tool.args?.command === 'string' ? tool.args.command : '';
  const unknownVersion =
    raw &&
    typeof raw === 'object' &&
    'type' in raw &&
    raw.type === 'shell_result' &&
    !result;
  const output =
    result?.output ??
    (live
      ? (live.segments?.map((segment) => segment.text).join('') ?? '')
      : typeof raw === 'string'
        ? raw
        : unknownVersion
          ? 'text' in raw && typeof raw.text === 'string'
            ? raw.text
            : stringifyValue(raw)
          : (extractText(tool) ?? stringifyValue(raw)));
  const args = Object.fromEntries(
    Object.entries(tool.args ?? {}).filter(([key]) => key !== 'command'),
  );
  const metadata = result
    ? Object.fromEntries(
        Object.entries(result).filter(
          ([key]) => !['type', 'version', 'text', 'output'].includes(key),
        ),
      )
    : live
      ? Object.fromEntries(
          Object.entries(live).filter(
            ([key, value]) => key !== 'segments' && value !== undefined,
          ),
        )
      : undefined;
  const other = {
    ...(Object.keys(args).length ? { arguments: args } : {}),
    ...(metadata && Object.keys(metadata).length ? { result: metadata } : {}),
  };
  return {
    command: sanitizeControlChars(command),
    output: sanitizeControlChars(output),
    other: Object.keys(other).length
      ? truncateText(stringifyValue(other), MAX_DETAIL_LENGTH)
      : '',
  };
}

/**
 * What a tool call's arguments and result read as: a shell call as its command
 * and output, an edit or write as its diff, anything else as recorded.
 *
 * 日本語
 * ツール呼び出しの引数と結果を「どう読ませるか」を決める。シェル呼び出しはコマンドと出力として、
 * 編集・書き込みは差分として、それ以外は記録されたとおりに表示する。
 * 【補足】戻り値: diff（編集系なら差分文字列、それ以外は空）、shell（シェルなら shellDetails の結果）、
 * argumentsText（引数表示）、resultText（結果表示。差分がある場合は差分で代替するので空）。
 * `Pick<T, 'a' | 'b'>` は型 T から指定プロパティだけを抜き出した型（必要最小限の入力を明示する）。
 */
export function toolCallContent(
  tool: ACPToolCall,
  block: Pick<DaemonToolTranscriptBlock, 'rawInput' | 'rawOutput' | 'content'>,
) {
  const diff = EDIT_TOOL.test(tool.toolName.toLowerCase())
    ? extractDiff(tool)
    : '';
  const shell = isShellToolName(tool.toolName) ? shellDetails(tool) : undefined;
  return {
    diff,
    shell,
    argumentsText: shell ? shell.command : stringifyValue(block.rawInput),
    resultText: diff
      ? ''
      : shell
        ? shell.output
        : stringifyValue(block.rawOutput ?? block.content),
  };
}
