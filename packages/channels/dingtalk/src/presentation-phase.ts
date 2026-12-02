// 【補足】このファイルの役割: エージェントの作業状況（思考中・ファイル読み取り中・コマンド実行中など）を
// DingTalk のステータス表示用「フェーズ」に分類し、英語／簡体字中国語のラベルに変換する。
// - lifecyclePresentationPhase: タスクのライフサイクルイベント（ツール呼び出し・テキスト出力）→ フェーズ。
//   DingtalkAdapter.ts のライフサイクル処理から呼ばれる。
// - presentationPhaseLabel: フェーズ → 表示ラベル。status-card-controller.ts（ステータスカード）と
//   DingtalkAdapter.ts から呼ばれる。
// - markPartialOutput: 途中で打ち切られた出力に「(partial)」接頭辞を付ける（interaction-presenter.ts 等）。
// 【補足】`import type` は型情報だけを読み込み、コンパイル後の JS には残らない（実行時依存を作らない）。
import type { ChannelTaskLifecycleEvent } from '@qwen-code/channel-base';

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列で、
// これ以外の値を代入するとコンパイルエラーになる。

export type DingtalkPresentationPhase =
  | 'thinking'
  | 'reading'
  | 'searching'
  | 'running'
  | 'editing'
  | 'deleting'
  | 'moving'
  | 'fetching'
  | 'switching'
  | 'working'
  | 'failed'
  | 'replying';

// 【補足】Record<K, V> は「K のすべてのキーを持つオブジェクト」型。フェーズを追加したのに
// ラベルを書き忘れるとコンパイルエラーになるので、表の漏れを防げる。
export const DINGTALK_PRESENTATION_PHASE_LABELS: Record<
  DingtalkPresentationPhase,
  string
> = {
  thinking: '🤔 Thinking',
  reading: '📖 Reading',
  searching: '🔎 Searching',
  running: '🖥️ Running',
  editing: '🛠️ Editing',
  deleting: '🗑️ Deleting',
  moving: '📦 Moving',
  fetching: '🌐 Fetching',
  switching: '🔄 Switching mode',
  working: '🛠️ Working',
  failed: '⚠️ Tool failed',
  replying: '✍️ Replying',
};

const DINGTALK_ZH_PRESENTATION_PHASE_LABELS: Record<
  DingtalkPresentationPhase,
  string
> = {
  thinking: '🤔 思考中',
  reading: '📖 读取中',
  searching: '🔎 搜索中',
  running: '🖥️ 执行中',
  editing: '🛠️ 编辑中',
  deleting: '🗑️ 删除中',
  moving: '📦 移动中',
  fetching: '🌐 获取中',
  switching: '🔄 切换模式中',
  working: '🛠️ 处理中',
  failed: '⚠️ 工具失败',
  replying: '✍️ 回复中',
};

// 【補足】言語コードを正規化（前後空白除去・小文字化・`_`→`-`）して zh / zh-cn か判定する。
// `language?.trim()` はオプショナルチェーンで、language が undefined なら全体が undefined になる。
export function isChinesePresentationLanguage(language?: string): boolean {
  const normalized = language?.trim().toLowerCase().replaceAll('_', '-');
  // Only Simplified Chinese has a label table; zh-TW and other Traditional
  // locales fall back to English rather than mislabeled Simplified text.
  // 簡体字中国語のラベル表しか無いため、zh-TW などの繁体字ロケールは
  // 簡体字の誤ったラベルを出すのではなく英語にフォールバックする。
  return normalized === 'zh' || normalized === 'zh-cn';
}

export function partialOutputLabel(language?: string): string {
  return isChinesePresentationLanguage(language) ? '（部分）' : '(partial)';
}

// 【補足】空文字や、既にラベルが付いているテキストには付け直さない（冪等）。
export function markPartialOutput(text: string, language?: string): string {
  const label = partialOutputLabel(language);
  return !text.trim() || text.startsWith(label) ? text : `${label}\n\n${text}`;
}

export function presentationPhaseLabel(
  phase: DingtalkPresentationPhase,
  language?: string,
): string {
  return (
    isChinesePresentationLanguage(language)
      ? DINGTALK_ZH_PRESENTATION_PHASE_LABELS
      : DINGTALK_PRESENTATION_PHASE_LABELS
  )[phase];
}

// 【補足】ツール呼び出しの kind（core 側のツール種別: read / edit / execute など）をフェーズに対応付ける。
// 既知の kind 以外（MCP ツール等の任意名）は、名前に含まれる単語から推定し、どれにも当たらなければ 'working'。
function toolPresentationPhase(kind: string): DingtalkPresentationPhase {
  switch (kind.trim().toLowerCase()) {
    case 'read':
      return 'reading';
    case 'edit':
      return 'editing';
    case 'delete':
      return 'deleting';
    case 'move':
      return 'moving';
    case 'search':
      return 'searching';
    case 'execute':
      return 'running';
    case 'think':
      return 'thinking';
    case 'fetch':
      return 'fetching';
    case 'switch_mode':
      return 'switching';
    case 'other':
      return 'working';
    default:
      if (/read/iu.test(kind)) return 'reading';
      if (/search|browser|web/iu.test(kind)) return 'searching';
      if (/shell|exec|command|run/iu.test(kind)) return 'running';
      if (/edit|write|patch/iu.test(kind)) return 'editing';
      return 'working';
  }
}

// 【補足】判定順:
// 1. テキストの断片（text_chunk）が来たら「返信中」。
// 2. tool_call 以外のイベントはフェーズを変えない（undefined を返す）。
// 3. ツールの status が失敗系なら 'failed'、完了系なら次の思考に戻るので 'thinking'。
// 4. それ以外（実行中）はツール種別からフェーズを決める。
export function lifecyclePresentationPhase(
  event: ChannelTaskLifecycleEvent,
): DingtalkPresentationPhase | undefined {
  if (event.type === 'text_chunk') return 'replying';
  if (event.type !== 'tool_call') return undefined;
  if (/fail|error/iu.test(event.toolCall.status)) return 'failed';
  if (/complete|success/iu.test(event.toolCall.status)) return 'thinking';
  return toolPresentationPhase(event.toolCall.kind);
}
