// 【補足】このファイルの役割: チャット入力欄（composer）にある「Workflow モード」トグルの
// 表示状態（無効化するか・説明文・短い要約文）を、デーモンから届くモード状態と言語設定から計算する。
// - 主な呼び出し元: client/components/ChatEditor.tsx と client/components/composer/AddMenu.tsx
//   （どちらも getWorkflowModeControlState() を呼び、戻り値でボタン/メニュー項目を描画する）。
// - 文言は ./workflow-mode-messages.ts の getWorkflowModeMessages() から取得する。
// - 状態型 DaemonWorkflowMode / DaemonWorkflowModeStatus の定義は client/daemon/session/types.ts。
// React に依存しない純粋関数なので、ブラウザなしで単体テストできる。
import type {
  DaemonWorkflowMode,
  DaemonWorkflowModeStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { WebShellLanguage } from '../i18n';
import { getWorkflowModeMessages } from './workflow-mode-messages';

// 【補足】呼び出し元から渡される入力。すべてオプショナル（`?:`）なのは、
// セッション未接続などで情報が揃っていない段階でも呼べるようにするため。
// - workflowMode: requested（ユーザーが ON を要求したか）/ available（今使えるか）/
//   effective（実際に有効か）/ reason（使えない理由）を持つ。
// - workflowModeStatus: 'unbound' | 'unknown' | 'syncing' | 'ready' | 'unsupported' のユニオン型
//   （Java の enum に近いが、実体はただの文字列リテラル）。
// - workflowModePending: 切り替えリクエストをデーモンへ送信中かどうか。
// - onWorkflowModeChange: トグル操作時のコールバック。未指定ならトグルは無効化される。
export interface WorkflowModeControlOptions {
  workflowMode?: DaemonWorkflowMode;
  workflowModeStatus?: DaemonWorkflowModeStatus;
  workflowModePending?: boolean;
  onWorkflowModeChange?: (requested: boolean) => void;
}

// 【補足】トグル表示に必要な派生状態を返す。戻り値が null のときは「コントロール自体を表示しない」。
// 引数の第 1 引数はオブジェクトの分割代入（destructuring）で受け取り、
// `workflowModeStatus: status` は「プロパティ名を別名 status として受け取る」、
// `= false` は未指定時のデフォルト値（Java にはない構文）。
export function getWorkflowModeControlState(
  {
    workflowMode,
    workflowModeStatus: status,
    workflowModePending: pending = false,
    onWorkflowModeChange,
  }: WorkflowModeControlOptions,
  language: WebShellLanguage,
) {
  const messages = getWorkflowModeMessages(language);
  // 【補足】状態不明（undefined）または非対応セッションではコントロールを出さない。
  if (!status || status === 'unsupported') return null;
  // 【補足】セッション未バインド（unbound）時の mode は古い値の可能性があるため無視する。
  const mode = status === 'unbound' ? undefined : workflowMode;

  // 【補足】トグルを押せない条件: 同期が完了していない / 送信中 / モード情報なし /
  // コールバックなし / 「使えない かつ ON 要求もない」。
  // ON 要求中で使えない場合は、OFF に戻す操作は許可するため disabled にしない。

  const disabled =
    status !== 'ready' ||
    pending ||
    !mode ||
    !onWorkflowModeChange ||
    (!mode.available && !mode.requested);
  // 【補足】ネストした三項演算子で、優先順位の高い順に状態文言を 1 つ選ぶ:
  // unbound → 送信中 → 同期中 → 不明 → ON（有効/ON だが無効）→ OFF（利用可/利用不可）。
  const state =
    status === 'unbound'
      ? messages.unbound
      : pending
        ? messages.updating
        : status === 'syncing'
          ? messages.syncing
          : status === 'unknown' || !mode
            ? messages.unknown
            : mode.requested
              ? mode.effective
                ? messages.on
                : messages.onUnavailable
              : mode.available
                ? messages.off
                : messages.unavailable;
  // 【補足】利用不可の理由コードを表示文言に変換する。既知のコード以外は
  // デーモンから届いた reason 文字列をそのまま表示する。
  // `mode?.available` はオプショナルチェーン（mode が undefined なら全体が undefined）。
  const reason =
    mode?.available === false
      ? mode.reason === 'initializing'
        ? messages.initializing
        : mode.reason === 'workflow_unavailable'
          ? messages.workflowUnavailable
          : mode.reason === 'unsupported'
            ? messages.unsupported
            : mode.reason
      : undefined;
  // 【補足】詳細説明（ツールチップ等用）は「状態 + 理由 + 次ターンから適用される旨」を空白で連結。
  // filter(Boolean) で undefined/空文字を除外している。
  const description = [state, reason, mode ? messages.nextTurn : undefined]
    .filter(Boolean)
    .join(' ');

  // 【補足】メニュー項目の下に出す短い要約。利用可能なら通常の説明文（menuDescription）を出す。
  const short = messages.short;
  const summary =
    status === 'unbound'
      ? short.unbound
      : pending
        ? short.updating
        : status === 'syncing'
          ? short.syncing
          : status === 'unknown' || !mode
            ? short.unknown
            : mode.available
              ? messages.menuDescription
              : mode.requested
                ? short.onUnavailable
                : short.unavailable;

  return { mode, disabled, description, summary, messages, status, pending };
}
