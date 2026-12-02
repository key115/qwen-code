// 【補足】このファイルの役割: チャネルの「出力モード（outputMode）」設定の既定値・設定画面用の項目定義・
// 設定値の検証を提供する。出力モードは、エージェントの応答をチャット側へいつ・どの単位で確定送信するかを決める:
//   - per_task: タスク全体で最終結果を 1 つだけ送る
//   - per_response: アシスタントの応答（response）が 1 つ完了するごとに送る
//   - per_turn（既定）: 各ターンの最後の返信を送る（バックグラウンドの後続処理を待たずにメイン応答を確定する）
// 主な利用箇所: CHANNEL_OUTPUT_MODE_FIELD は packages/cli/src/commands/channel/channel-registry.ts と
// packages/cli/src/serve/channel-settings-store.ts の設定項目一覧に追加される。parseChannelOutputMode() は
// packages/channels/dingtalk/src/DingtalkAdapter.ts の設定読み込みで使われる。実際の送信判断は output-turn.ts。
// `import type` は型情報だけを取り込む ESM 構文で、コンパイル後の JS には残らない（Java の import と違い実行時依存を作らない）。
import type {
  ChannelConfigEnumFieldDescriptor,
  ChannelOutputMode,
} from './types.js';

// 【補足】既定の出力モード。`const` 宣言なので型はリテラル型 'per_turn' に推論され、ChannelOutputMode に代入できる。
export const DEFAULT_CHANNEL_OUTPUT_MODE = 'per_turn';

// 【補足】設定 UI / CLI のチャネル設定一覧に表示される列挙型（enum）項目の記述子。
// description・label の文字列はユーザーに表示される文言なので変更しないこと。

export const CHANNEL_OUTPUT_MODE_FIELD: ChannelConfigEnumFieldDescriptor = {
  key: 'outputMode',
  label: 'Output Mode',
  kind: 'enum',
  default: DEFAULT_CHANNEL_OUTPUT_MODE,
  description:
    'Choose one final result for the complete task, each complete assistant response, or the last reply in each turn. Defaults to per turn: the main response finishes independently of background follow-ups. Applies to cards and ordinary messages.',
  options: [
    { value: 'per_task', label: 'Per task' },
    { value: 'per_response', label: 'Per response' },
    { value: 'per_turn', label: 'Per turn (default)' },
  ],
};

// 【補足】設定ファイルから読んだ outputMode の値（unknown 型: 型が未検証の値）を検証して返す。
//   - 値が未指定: そのチャネルが出力モードに対応していれば既定値、非対応なら undefined。
//   - 非対応チャネルで値が指定された: 設定ミスとしてエラーを投げる。
//   - 3 種類以外の値: エラーを投げる。
// 引数 name はエラーメッセージに出すチャネル名。if の比較を通過した後は TypeScript の型の絞り込み（narrowing）により
// value が ChannelOutputMode 型として扱われるため、キャストなしで return できる。
export function parseChannelOutputMode(
  name: string,
  value: unknown,
  supportsOutputMode: boolean,
): ChannelOutputMode | undefined {
  if (value === undefined) {
    return supportsOutputMode ? DEFAULT_CHANNEL_OUTPUT_MODE : undefined;
  }
  if (!supportsOutputMode) {
    throw new Error(`Channel "${name}" does not support outputMode.`);
  }
  if (
    value !== 'per_task' &&
    value !== 'per_response' &&
    value !== 'per_turn'
  ) {
    throw new Error(
      `Channel "${name}" outputMode must be "per_task", "per_response", or "per_turn".`,
    );
  }
  return value;
}
