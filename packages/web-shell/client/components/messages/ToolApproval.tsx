// 【補足】このファイルの役割: エージェントがツールを実行する前に出す「権限確認（permission request）」の
// パネル UI。ユーザーが「一度だけ許可 / 常に許可（ユーザー・プロジェクト・サーバー・ツール単位）/ 拒否」
// などの選択肢から選ぶと onConfirm(requestId, optionId) でバックエンド（ACP 経由のエージェント）に回答を返す。
// 主な呼び出し元: chat-core/ChatSurface.tsx（チャット画面のインライン/フローティング表示）、
// ProjectHooksApprovalCard.tsx（プロジェクトフックの信頼確認）、
// workspace-agents/session-agent-live-runs.tsx（サブセッションの承認）。
// 特殊な種類として、目標提案（propose_goal）、計画モード終了（exit_plan_mode）の計画レビュー、
// エージェント起動、シェル実行（コマンド表示 + 説明ボタン）、ファイル編集（差分表示）を扱う。
// セキュリティ上、モデル由来の文字列は sanitizeControlChars() で不可視制御文字を無害化してから表示し、
// キーボード操作は誤承認を防ぐため「安全な既定の選択肢」とフォーカス制御に注意を払っている。
import {
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useRef,
  useMemo,
  useId,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { ChevronDown } from 'lucide-react';
import { isAgentTool } from '../../constants/toolNames.js';
import type { PermissionRequest, TodoItem } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { GoalApprovalContent } from './GoalApprovalContent';
import { PlanExecutionView } from './PlanExecutionView';
import { isExitPlanApprovalRequest } from '../../utils/todos';
import { getShadowAwareActiveElement, isEditableTarget } from '../../utils/dom';
import {
  getEmptyMcpToolTitleDescription,
  localizeToolDisplayName,
  sanitizeControlChars,
} from './toolFormatting';
import {
  ThinkingTranslateButton,
  type SessionContentGenerator,
} from './AssistantMessage';
import styles from './ToolApproval.module.css';
import { buildUnifiedDiff } from '../../utils/unifiedDiff';
import { DiffView } from './tools/DiffView';
import { useWebShellCustomization } from '../../customization';
import { BrowserNotificationControl } from './BrowserNotificationControl';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';

// 【補足】ToolApproval の props。
// - request: 承認対象の権限リクエスト（ツール名・タイトル・選択肢・入力内容など。adapters/types.ts）。
// - onConfirm: 選択肢が押されたときに呼ぶ。Promise を返した場合、reject されたら再度押せる状態に戻す。
// - variant: 'inline'（メッセージ列内）か 'floating'（入力欄の上に重ねる）か。
// - planTodos / planExecutionMode: 計画モード終了の承認で、計画の TODO と承認後の実行モードを表示するため。
// - generateContent: シェルコマンドの「説明」ボタン（LLM にコマンドを解説させる）に使う生成関数。
interface ToolApprovalProps {
  request: PermissionRequest;
  onConfirm: (id: string, selectedOption: string) => void | Promise<void>;
  variant?: 'inline' | 'floating';
  disabled?: boolean;
  showBrowserNotifications?: boolean;
  /**
   * Whether this approval should pull keyboard focus to its safe-default option
   * when it becomes the topmost (visible) one — on appearance, or when a panel/
   * dialog that was covering it closes. Defaults to true. Split-view panes pass
   * false: each pane's approval stays visible side-by-side, so auto-focusing one
   * would steal focus from the pane the user is working in. Keyboard handling
   * itself is focus-scoped (an onKeyDown on the panel), so a keyboardActive=false
   * approval is still fully operable by keyboard once the user tabs/clicks into
   * it — it just never grabs focus on its own.
   *
   * 日本語
   * この承認パネルが最前面（見えている）になったとき — 出現時、または覆っていたパネル/ダイアログが
   * 閉じたとき — キーボードフォーカスを安全な既定の選択肢に引き寄せるかどうか。既定は true。
   * 分割ビューの各ペインは false を渡す: 各ペインの承認パネルは横並びで同時に見えているので、
   * 1 つを自動フォーカスするとユーザーが作業中のペインからフォーカスを奪ってしまう。
   * キーボード処理自体はフォーカス範囲に限定されている（パネルの onKeyDown）ので、
   * keyboardActive=false の承認パネルも、ユーザーが Tab/クリックで入ればキーボードで完全に操作できる。
   * 自分からフォーカスを奪わないだけである。
   */
  keyboardActive?: boolean;
  /**
   * Escape dismisses without recording a decision (the TUI approval dialog's
   * defer semantics). Default false keeps the tool-approval behavior where
   * Escape rejects the pending request. A persistent trust decision must
   * not be recordable by a habitual Escape.
   *
   * 日本語
   * Escape で判断を記録せずに閉じる（TUI の承認ダイアログの「保留」の意味）。既定の false は、
   * Escape で保留中のリクエストを拒否する従来のツール承認の挙動を保つ。
   * 永続的な信頼の判断（例: プロジェクトフックの信頼）が、癖で押した Escape によって記録されてはならない。
   */
  escapeDismisses?: boolean;
  /** Called when Escape dismisses; only meaningful with escapeDismisses. （Escape で閉じたときに呼ばれる。escapeDismisses が true のときのみ意味がある。） */
  onDismiss?: () => void;
  /**
   * Id of an extra description the caller renders beside this panel, added to
   * `aria-describedby`. The Managed approvals card states there that the tool
   * arguments are unavailable, which is exactly the case where the panel's own
   * description (tool name only) would let a screen-reader user confirm blind.
   * Pass it only while that element is mounted, so no IDREF dangles.
   *
   * 日本語
   * 呼び出し側がこのパネルの横に描画する追加説明要素の id。`aria-describedby` に追加される。
   * Managed の承認カードはそこで「ツール引数が取得できない」ことを伝えている。まさにその場合、
   * パネル自身の説明（ツール名のみ）だけではスクリーンリーダー利用者が中身を知らずに承認してしまう。
   * 参照先 id がぶら下がらない（存在しない要素を指さない）よう、その要素がマウントされている間だけ渡すこと。
   */
  extraDescriptionId?: string;
  planTodos?: readonly TodoItem[];
  planExecutionMode?: string;
  generateContent?: SessionContentGenerator;
}

// 【補足】権限リクエストのタイトル（例: "Bash: npm test"）を「ツール名」と「説明」に分割する。
// 先頭部分が識別子らしい形（英字始まり・41 文字以内の英数字/_.-）のときだけ分割し、それ以外はタイトル全体をツール名とする。
// 呼び出し元: 本ファイルの ToolApproval、workspace-agents/session-agent-live-runs.tsx。
export function parseTitle(title?: string): {
  toolName: string;
  description: string;
} {
  if (!title) return { toolName: '', description: '' };
  const colonIdx = title.indexOf(': ');
  if (colonIdx > 0) {
    const prefix = title.slice(0, colonIdx);
    // Only split CLI-style titles such as "Bash: npm test". Descriptive
    // permission titles may contain ordinary prose like "(format: auto)";
    // treating those colons as separators corrupts the header into name/desc.
    // 日本語
    // "Bash: npm test" のような CLI 形式のタイトルだけを分割する。説明的な権限タイトルには
    // "(format: auto)" のような普通の文章が含まれることがあり、そのコロンを区切りとして扱うと
    // ヘッダーが名前/説明に誤って分割されて崩れてしまう。
    if (!/^[A-Za-z][\w.-]{0,40}$/.test(prefix)) {
      return { toolName: title, description: '' };
    }
    return {
      toolName: prefix,
      description: title.slice(colonIdx + 2),
    };
  }
  return { toolName: title, description: '' };
}

// 【補足】リクエストの content ブロックのうちテキスト型だけを改行で連結して返す（diff ブロック等は除外）。
function extractContentText(request: PermissionRequest): string {
  const parts: string[] = [];
  for (const block of request.content) {
    if (block.type === 'text' && block.text) {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function isExecKind(request: PermissionRequest): boolean {
  // `toolKind` carries the ACP frame's kind (`execute` for shell tools);
  // `PermissionRequest.kind` is never assigned by any producer.
  // 日本語
  // `toolKind` には ACP フレームの kind（シェル系ツールなら `execute`）が入る。
  // `PermissionRequest.kind` はどの生成元からも設定されないので判定には使わない。
  // 【補足】シェル実行系かどうかで、コマンド表示・質問文・説明ボタンの有無が変わる。
  const toolKind = request.toolKind?.toLowerCase();
  const toolName = request.toolName?.toLowerCase();
  return (
    toolKind === 'bash' ||
    toolKind === 'exec' ||
    toolKind === 'execute' ||
    toolKind === 'shell' ||
    toolName === 'run_shell_command'
  );
}

// 【補足】ツール呼び出しの生の入力（rawInput）から実行コマンド文字列を取り出す。command → input の順に探す。
function getCommandFromRawInput(request: PermissionRequest): string | null {
  if (!request.rawInput) return null;
  const raw = request.rawInput;
  if (typeof raw.command === 'string') return raw.command;
  if (typeof raw.input === 'string') return raw.input;
  return null;
}

// 【補足】パネルに出す説明文を決める。優先順位: rawInput.description（モデルが書いた説明）
// → 空の MCP ツール用の説明（toolFormatting.ts の getEmptyMcpToolTitleDescription。空文字なら説明なし）→ タイトル。
function getDescriptionText(request: PermissionRequest): string | undefined {
  const description = request.rawInput?.description;
  if (typeof description === 'string' && description.trim()) {
    return description.trim();
  }
  const emptyMcpDescription = getEmptyMcpToolTitleDescription(
    request.toolName,
    request.title,
    request.rawInput,
  );
  if (emptyMcpDescription !== undefined) {
    return emptyMcpDescription || undefined;
  }
  return request.title;
}

// 【補足】初期選択（フォーカス）する「安全な既定」の選択肢の添字を返す。
// Enter を押しただけで恒久的な許可ルール（allow_always / reject_always）が記録されないようにするのが目的。
// - エージェント起動: 一度だけ許可 → 無ければ拒否 → 先頭。
// - それ以外: 先頭が「常に〜」なら一度だけの選択肢（無ければ 2 番目）、そうでなければ先頭。
function getSafeDefaultIndex(
  options: PermissionRequest['options'],
  isAgent = false,
): number {
  if (isAgent) {
    // Launching the agent is the model's proposed next action: default the
    // selection to the one-shot allow instead of the reject button, and never
    // to a permanent allow rule.
    // 日本語
    // エージェントの起動はモデルが提案した次のアクションなので、拒否ボタンではなく
    // 一度だけの許可を既定の選択にする。ただし恒久的な許可ルールには決してしない。
    const allowOnceIdx = options.findIndex((o) => o.kind === 'allow_once');
    if (allowOnceIdx >= 0) return allowOnceIdx;
    // No one-shot option: fall back to the reject (safe) rather than landing
    // on a permanent allow rule.
    // 日本語
    // 一度だけの選択肢が無い場合は、恒久的な許可ルールに着地するのではなく拒否（安全側）にフォールバックする。
    const rejectIdx = options.findIndex(
      (o) => o.kind === 'reject_once' || o.kind === 'reject_always',
    );
    return rejectIdx >= 0 ? rejectIdx : 0;
  }
  if (
    options.length > 1 &&
    (options[0].kind === 'allow_always' || options[0].kind === 'reject_always')
  ) {
    const saferIdx = options.findIndex(
      (o) => o.kind === 'allow_once' || o.kind === 'reject_once',
    );
    return saferIdx >= 0 ? saferIdx : 1;
  }
  return 0;
}

// 【補足】選択肢の表示順を決める順位（小さいほど先）。拒否 → 常に許可（ユーザー）→ 常に許可（プロジェクト）
// → 常に許可（サーバー/ツール/その他）→ 一度だけ許可 → その他。主ボタン（一度だけ許可）が末尾に来る並び。
// `PermissionRequest['options'][number]` は「options 配列の要素の型」を取り出すインデックスアクセス型。
function getOptionRank(option: PermissionRequest['options'][number]): number {
  if (option.kind === 'reject_once' || option.kind === 'reject_always') {
    return 0;
  }
  if (option.kind === 'allow_always' && option.id === 'proceed_always_user') {
    return 1;
  }
  if (
    option.kind === 'allow_always' &&
    option.id === 'proceed_always_project'
  ) {
    return 2;
  }
  if (
    option.kind === 'allow_always' &&
    (option.id === 'proceed_always_server' ||
      option.id === 'proceed_always_tool')
  ) {
    return 3;
  }
  if (option.kind === 'allow_always') return 3;
  if (option.kind === 'allow_once') return 4;
  return 5;
}

// 【補足】順位で安定ソートする（同順位なら元の並び順を保つため、元の添字を一緒に持ってから比較する）。
function orderPermissionOptions(
  options: PermissionRequest['options'],
): PermissionRequest['options'] {
  return options
    .map((option, index) => ({ option, index }))
    .sort((a, b) => {
      const rankDelta = getOptionRank(a.option) - getOptionRank(b.option);
      return rankDelta === 0 ? a.index - b.index : rankDelta;
    })
    .map(({ option }) => option);
}

// 【補足】選択肢に対応する i18n（翻訳）キーを返す。id で特別扱いするもの（フック承認・計画モード関連）を先に判定し、
// 残りは kind と id の組み合わせで決める。該当が無ければ undefined（サーバーから来たラベルをそのまま使う）。
function getOptionI18nKey(
  option: PermissionRequest['options'][number],
): string | undefined {
  if (option.id === 'hooks_approve') return 'hooksApproval.approve';
  if (option.id === 'hooks_reject') return 'hooksApproval.reject';
  if (option.id === 'proceed_once_and_switch_to_default') {
    return 'approval.option.allowOnceAndSwitchToDefault';
  }
  if (option.id === 'restore_previous') {
    return 'approval.option.restorePrevious';
  }
  if (option.kind === 'allow_once') return 'approval.option.allowOnce';
  if (option.kind === 'reject_once') return 'approval.option.rejectOnce';
  if (option.kind === 'allow_always') {
    if (option.id === 'proceed_always_project')
      return 'approval.option.allowAlwaysProject';
    if (option.id === 'proceed_always_user')
      return 'approval.option.allowAlwaysUser';
    if (option.id === 'proceed_always_server')
      return 'approval.option.allowAlwaysServer';
    if (option.id === 'proceed_always_tool')
      return 'approval.option.allowAlwaysTool';
    if (option.id === 'proceed_always') return 'approval.option.allowAllEdits';
  }
  return undefined;
}

// Production producers (toPermissionOptions) emit distinct ids, so this
// rarely fires; it guards the key={option.id} React duplicate-key warning
// if a producer ever repeats an id.
// 日本語
// 本番の生成元（toPermissionOptions）は重複しない id を出すので、これが効くことはまれ。
// 生成元が万一 id を重複させた場合に、key={option.id} による React の重複キー警告を防ぐ。
function deduplicateOptions(
  options: PermissionRequest['options'],
): PermissionRequest['options'] {
  const seen = new Set<string>();
  return options.filter((option) => {
    if (seen.has(option.id)) return false;
    seen.add(option.id);
    return true;
  });
}

// 【補足】表示用の選択肢リストを作る（並べ替え → id 重複除去）。
function prepareDisplayOptions(
  options: PermissionRequest['options'],
): PermissionRequest['options'] {
  return deduplicateOptions(orderPermissionOptions(options));
}

function isRejectOption(option: PermissionRequest['options'][number]): boolean {
  return option.kind === 'reject_once' || option.kind === 'reject_always';
}

// 【補足】承認パネル本体。処理の概要:
// 1. 選択肢を整形し、「直接並べるボタン（directOptions）」と「ドロップダウンにまとめる許可スコープ（menuOptions）」に分ける。
// 2. 安全な既定の選択肢を決め、パネルが最前面になったらそこへフォーカスする（入力中なら奪わない）。
// 3. キーボード（矢印/j/k/Home/End/数字/Escape）とクリックで選択・確定し、onConfirm で回答する。
// 4. コマンド・内容・差分・計画などリクエストの種類に応じた本文を、制御文字を無害化して表示する。
// 【補足】引数の `variant = 'inline'` のような分割代入の既定値は、props が undefined のときに使われる。
export function ToolApproval({
  request,
  onConfirm,
  variant = 'inline',
  disabled = false,
  showBrowserNotifications = false,
  keyboardActive = true,
  escapeDismisses = false,
  onDismiss,
  extraDescriptionId,
  planTodos = [],
  planExecutionMode,
  generateContent,
}: ToolApprovalProps) {
  const { t } = useI18n();
  const isAgent = isAgentTool(request.toolName);
  const isGoal = request.toolName === 'propose_goal';
  const isProjectHooks = request.toolName === 'project_hooks';
  const isExitPlanApproval = isExitPlanApprovalRequest(request);
  const hasPlanExecutionMode =
    isExitPlanApproval && planExecutionMode !== undefined;
  // 【補足】計画モード終了の承認で実行モードが分かっている場合は、選択肢を
  // 「前のモードに戻して実行（restore_previous）/ 許可（allow）/ 拒否」に絞る。
  // useMemo は依存配列の値が変わったときだけ再計算する（React のメモ化）。
  const displayOptions = useMemo(
    () =>
      prepareDisplayOptions(
        hasPlanExecutionMode
          ? request.options.filter(
              (option) =>
                option.id === 'restore_previous' ||
                option.id === 'allow' ||
                option.kind === 'reject_once' ||
                option.kind === 'reject_always',
            )
          : request.options,
      ),
    [request.options, hasPlanExecutionMode],
  );
  // 【補足】選択肢を「直接ボタン」と「許可スコープのドロップダウン」に分ける。
  // - primary: 主となる一度だけの許可（計画モード系の特殊な id 以外を優先）。
  // - 拒否が複数ある、許可/拒否以外の種類がある、許可が無い、許可が主ボタン 1 つだけ — のいずれかなら
  //   メニューを作らず全選択肢をボタンとして並べる。
  // - それ以外は「拒否ボタン群 + 主ボタン」を並べ、主ボタン横のドロップダウンに全許可スコープを入れる
  //   （「常に許可」系をワンクリックで押せないようにして誤操作を減らす意図【推測】）。
  const { directOptions, menuOptions, primaryOption } = useMemo(() => {
    const allowOptions = displayOptions.filter(
      (option) =>
        option.kind === 'allow_once' || option.kind === 'allow_always',
    );
    const rejectOptions = displayOptions.filter(isRejectOption);
    const oneShotOptions = allowOptions.filter(
      (option) => option.kind === 'allow_once',
    );
    const primary =
      oneShotOptions.find(
        (option) =>
          option.id !== 'restore_previous' &&
          option.id !== 'proceed_once_and_switch_to_default',
      ) ?? oneShotOptions[0];
    if (
      rejectOptions.length > 1 ||
      allowOptions.length + rejectOptions.length !== displayOptions.length ||
      allowOptions.length === 0 ||
      (allowOptions.length === 1 && primary)
    ) {
      return {
        directOptions: displayOptions,
        menuOptions: [],
        primaryOption: undefined,
      };
    }
    return {
      directOptions: primary ? [...rejectOptions, primary] : rejectOptions,
      menuOptions: primary
        ? [primary, ...allowOptions.filter((option) => option !== primary)]
        : allowOptions,
      primaryOption: primary,
    };
  }, [displayOptions]);
  const hasApprovalMenu = menuOptions.length > 0;
  const showsPlanWorkflow = planTodos.length > 0 && isExitPlanApproval;
  const safeDefaultIndex = useMemo(
    () => getSafeDefaultIndex(directOptions, isAgent),
    [directOptions, isAgent],
  );
  // Prefer the localized label. Known producers give every option a distinct
  // i18n key (plan mode's restore_previous has its own), so this normally
  // localizes everything. The key count is a last-resort guard: if a future
  // producer repeats a generic key, those options fall back to the server's
  // distinct labels instead of identical buttons. An empty server label still
  // degrades to the localized text, never a blank button without an accessible
  // name.
  // 日本語
  // 翻訳済みラベルを優先する。既知の生成元はすべての選択肢に別々の i18n キーを与える
  // （計画モードの restore_previous にも専用キーがある）ので、通常はすべて翻訳される。
  // キーの出現回数は最後の保険: 将来の生成元が汎用キーを重複させた場合、それらの選択肢は
  // 同じ文言のボタンが並ぶ代わりにサーバーが付けた個別のラベルにフォールバックする。
  // サーバーのラベルが空でも翻訳テキストに戻すので、アクセシブルな名前の無い空ボタンにはならない。
  const labelForOption = useMemo(() => {
    const keyCount = new Map<string, number>();
    for (const option of displayOptions) {
      const key = getOptionI18nKey(option);
      if (key) keyCount.set(key, (keyCount.get(key) ?? 0) + 1);
    }
    return (option: PermissionRequest['options'][number]) => {
      if (isGoal && keyCount.get(getOptionI18nKey(option) ?? '') === 1) {
        if (option.kind === 'allow_once') return t('approval.goal.confirm');
        if (option.kind === 'reject_once') return t('approval.goal.reject');
      }
      if (
        hasPlanExecutionMode &&
        (option.id === 'restore_previous' || option.id === 'allow')
      ) {
        return t('approval.option.executePlan', {
          mode: t(`mode.label.${planExecutionMode}`),
        });
      }
      if (showsPlanWorkflow || hasPlanExecutionMode) {
        // An exit_plan_mode approval emits two `allow_once` options, so this
        // cannot relabel by kind alone: `restore_previous` restores the
        // pre-plan approval mode (YOLO if the user entered plan from YOLO)
        // while the plain confirm keeps manual approval. Sharing one label
        // would hide that difference behind two identical buttons.
        // 日本語
        // exit_plan_mode の承認は `allow_once` の選択肢を 2 つ出すため、kind だけでラベルを付け替えられない:
        // `restore_previous` は計画モードに入る前の承認モード（YOLO から計画に入ったなら YOLO）に戻すが、
        // 通常の確認は手動承認のままにする。同じラベルにするとこの違いが同一の 2 ボタンの陰に隠れてしまう。
        if (
          option.kind === 'allow_once' &&
          option.id !== 'restore_previous' &&
          option.id !== 'proceed_once_and_switch_to_default'
        ) {
          return t('workflow.planReview.confirm');
        }
        if (option.kind === 'reject_once' || option.kind === 'reject_always') {
          return t('workflow.planReview.continuePlanning');
        }
      }
      const key = getOptionI18nKey(option);
      if (key && keyCount.get(key) === 1) return t(key);
      return option.label || (key ? t(key) : '');
    };
  }, [
    displayOptions,
    isGoal,
    showsPlanWorkflow,
    hasPlanExecutionMode,
    planExecutionMode,
    t,
  ]);
  // 【補足】selected は現在フォーカス/選択中の directOptions の添字。
  // submissionState は目標提案（propose_goal）の送信中/失敗表示のための状態で、どのリクエストに対する
  // ものかを requestId で保持する（別のリクエストに切り替わったら自動的に無関係になる）。
  const [selected, setSelected] = useState(safeDefaultIndex);
  const [submissionState, setSubmissionState] = useState<{
    requestId: string;
    status: 'pending' | 'failed';
  } | null>(null);
  const submitting =
    submissionState?.requestId === request.id &&
    submissionState.status === 'pending';
  const submissionFailed =
    submissionState?.requestId === request.id &&
    submissionState.status === 'failed';
  // 【補足】以下の *Ref は「最新値を描画をまたいで保持する箱」。コールバックや非同期処理の中から
  // 再描画を待たずに最新の request/selected 等を読むために使う（state と違い更新しても再描画されない）。
  // submittedRef は二重送信防止フラグ（1 リクエストにつき 1 回だけ onConfirm を呼ぶ）。
  // useId() は ARIA 属性用の一意な id を生成する。
  const requestRef = useRef(request);
  requestRef.current = request;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const submittedRef = useRef(false);
  const safeDefaultIndexRef = useRef(safeDefaultIndex);
  safeDefaultIndexRef.current = safeDefaultIndex;
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const headingId = useId();
  const questionId = useId();
  const descId = useId();
  const commandId = useId();
  const contentId = useId();

  // Reset only when a NEW request arrives. Reading the safe default through a
  // ref keeps this keyed strictly to request identity: if the same request's
  // options (and thus its safe default) change mid-flight, re-running the
  // effect would clear submittedRef and re-enable a second confirm for a
  // request the user already answered.
  // 日本語
  // 新しいリクエストが来たときだけリセットする。安全な既定値を ref 経由で読むことで、この effect を
  // 厳密にリクエストの同一性（id）だけに結び付けている: 同じリクエストの選択肢（ひいては安全な既定値）が
  // 途中で変わったときに effect が再実行されると、submittedRef がクリアされ、ユーザーが既に回答した
  // リクエストに対して 2 回目の確定ができてしまう。
  useEffect(() => {
    submittedRef.current = false;
    setSubmissionState(null);
    selectedRef.current = safeDefaultIndexRef.current;
    setSelected(safeDefaultIndexRef.current);
  }, [request.id]);

  // 【補足】ヘッダーに出すツール名と、本文に出す説明・内容を決める。目標提案・プロジェクトフック・
  // 計画レビューは専用の見出しを使い、それ以外は toolFormatting.ts の localizeToolDisplayName() で表示名にする。
  // showsContent: テキスト内容が入力そのもの（contentIsInput）か、タイトルと異なる場合だけ本文に表示する。
  const parsedTitle = parseTitle(request.title);
  const rawToolName =
    request.toolName || parsedTitle.toolName || request.kind || 'Tool';
  const toolName = isGoal
    ? t('approval.goal.title')
    : isProjectHooks
      ? t('hooksApproval.title')
      : showsPlanWorkflow
        ? t('workflow.planReview.title')
        : localizeToolDisplayName(rawToolName, t);
  const descriptionText =
    showsPlanWorkflow || isGoal ? undefined : getDescriptionText(request);
  const contentText = extractContentText(request);
  const goalObjective =
    typeof request.rawInput?.objective === 'string'
      ? request.rawInput.objective
      : '';
  const showsContent = Boolean(
    contentText && (request.contentIsInput || contentText !== request.title),
  );

  // 【補足】選択肢の確定処理。無効化中・送信済みなら何もしない。
  // onConfirm が Promise を返して reject された場合や同期例外の場合は onFailure で再送信可能に戻す。
  // `void submission.catch(...)` は Promise を待たずに失敗時だけ処理する書き方。
  const confirm = useCallback(
    (optionId: string) => {
      if (disabled || submittedRef.current) return;
      submittedRef.current = true;
      const requestId = requestRef.current.id;
      if (isGoal) {
        setSubmissionState({ requestId, status: 'pending' });
      }
      const onFailure = () => {
        // A late rejection must not re-arm a newer request's submission.
        // 日本語
        // 遅れて届いた失敗が、より新しいリクエストの送信状態を再度有効化してはならない。
        if (requestRef.current.id === requestId) {
          submittedRef.current = false;
          if (isGoal) {
            setSubmissionState({ requestId, status: 'failed' });
          }
        }
      };
      try {
        const submission = onConfirm(requestId, optionId);
        if (submission) void submission.catch(onFailure);
      } catch {
        onFailure();
      }
    },
    [onConfirm, disabled, isGoal],
  );

  const focusOption = useCallback((index: number) => {
    const target = optionRefs.current[index] ?? menuTriggerRef.current;
    if (!target) return;
    // A bare .focus() is a no-op when the option already has focus, so a new
    // request that lands on the same index wouldn't re-announce for screen
    // readers. Blur first to force a re-focus indication in that edge case.
    // 日本語
    // 既にフォーカスがある要素に対する単なる .focus() は何もしないので、新しいリクエストが同じ添字に
    // 着地した場合、スクリーンリーダーに再読み上げされない。その端のケースでは先に blur して再フォーカスを強制する。
    // 【補足】対象の選択肢ボタンが無い（すべてメニューに入っている）場合はドロップダウンのトリガーにフォーカスする。
    if (document.activeElement === target) target.blur();
    target.focus();
  }, []);

  // Pull focus to the safe-default option when this approval becomes the
  // topmost one — on appearance (false→true) or when a new request arrives
  // while already active. Initializing the prev flag to false makes the first
  // mount with keyboardActive=true count as a transition, so an approval that is
  // already topmost on mount still focuses its default.
  // 日本語
  // この承認パネルが最前面になったとき — 出現時（false→true）、またはアクティブなまま新しいリクエストが
  // 来たとき — 安全な既定の選択肢にフォーカスを引き寄せる。前回フラグの初期値を false にしているので、
  // keyboardActive=true での初回マウントも遷移とみなされ、マウント時点で既に最前面のパネルも既定にフォーカスする。
  const prevKeyboardActiveRef = useRef(false);
  const prevRequestIdRef = useRef(request.id);
  // Must be a layout effect, not a passive one: the commit that mounts this
  // overlay also hides the composer, and sibling layout effects can force a
  // synchronous style recalculation (by reading layout) before any passive
  // effect runs — Chromium drops focus from the just-hidden composer during
  // that recalculation, so a passive guard would read `body` and miss.
  // Layout effects run right after DOM mutation, before any recalculation,
  // while the hidden composer still holds focus.
  // 日本語
  // 通常の（passive な）effect ではなくレイアウト effect でなければならない: このオーバーレイをマウントする
  // コミットは同時に入力欄（composer）を隠し、兄弟コンポーネントのレイアウト effect がレイアウトを読むことで、
  // passive effect の実行前に同期的なスタイル再計算を強制しうる。Chromium はその再計算中に隠れたばかりの
  // 入力欄からフォーカスを外すため、passive effect でのチェックは `body` を読んでしまい判定を誤る。
  // レイアウト effect は DOM 変更の直後・再計算の前に走るので、その時点ではまだ隠れた入力欄がフォーカスを持っている。
  useLayoutEffect(() => {
    const wasActive = prevKeyboardActiveRef.current;
    const prevRequestId = prevRequestIdRef.current;
    prevKeyboardActiveRef.current = keyboardActive;
    prevRequestIdRef.current = request.id;
    if (!keyboardActive) return;
    const requestChanged = request.id !== prevRequestId;
    if (wasActive && !requestChanged) return;
    // The approval can appear while the user is mid-typing in the composer:
    // the same commit hides the composer and mounts this overlay. Grabbing
    // focus would redirect the in-progress keystrokes — Enter-to-send, Space,
    // digits — to the safe-default option and can confirm the request
    // unintentionally. Yield to the editable target; the dialog stays
    // reachable by Tab/click.
    // 日本語
    // 承認パネルはユーザーが入力欄でタイプしている最中に現れうる（同じコミットで入力欄が隠れ、このオーバーレイが
    // マウントされる）。ここでフォーカスを奪うと、入力途中のキー操作（Enter で送信、Space、数字）が安全な既定の
    // 選択肢へ向かい、意図せずリクエストを確定させかねない。編集可能な要素に譲る。ダイアログは Tab/クリックで到達できる。
    if (isEditableTarget(getShadowAwareActiveElement(panelRef.current))) {
      return;
    }
    // Fresh request → safe default; same request re-activated (e.g. a covering
    // panel closed) → restore the option the user had selected rather than
    // snapping focus back to the default and silently changing their choice.
    // 日本語
    // 新しいリクエスト → 安全な既定値。同じリクエストが再アクティブ化（例: 覆っていたパネルが閉じた）→
    // 既定値に戻してユーザーの選択を黙って変えるのではなく、ユーザーが選んでいた選択肢を復元する。
    focusOption(requestChanged ? safeDefaultIndex : selectedRef.current);
  }, [keyboardActive, request.id, focusOption, safeDefaultIndex]);

  const moveSelection = useCallback(
    (delta: number) => {
      const count = directOptions.length;
      if (count === 0) return;
      // Compute from the ref (kept in sync) so rapid key repeats advance
      // correctly even before React re-renders, and keep the state updater pure
      // (no focus() side effect inside it).
      // 日本語
      // （常に同期している）ref から計算するので、React の再描画前でもキーの連打で正しく進む。
      // また state の更新関数を純粋に保つ（中で focus() の副作用を起こさない）。
      // 【補足】`+ count` してから剰余を取ることで、負方向（-1）でも末尾に回り込む。
      const next = (selectedRef.current + delta + count) % count;
      selectedRef.current = next;
      setSelected(next);
      focusOption(next);
    },
    [directOptions.length, focusOption],
  );

  // Keyboard handling is scoped to the panel (onKeyDown), so it only fires while
  // focus is inside this approval — a keypress can never confirm a different
  // pane's request. Arrow/j/k move focus (roving tabindex); Enter/Space confirm
  // the focused option natively; digits confirm by position; Escape rejects.
  // 日本語
  // キーボード処理はパネル（onKeyDown）に限定されているので、フォーカスがこの承認パネル内にある間だけ動く —
  // キー入力が別のペインのリクエストを確定させることはない。矢印/j/k はフォーカスを移動（roving tabindex）、
  // Enter/Space はフォーカス中の選択肢をブラウザ標準動作で確定、数字は位置で確定、Escape は拒否する。
  // 【補足】先頭の 2 つの早期 return:
  // - 計画ビュー内の操作要素（data-plan-interactive。Escape 以外）やドロップダウン（data-approval-shortcuts-ignore）
  //   からのキーはショートカットとして扱わない。
  // - ブラウザ通知の設定ポップアップが開いている間は、数字や選択肢上の Enter/Space で誤って確定しないよう握りつぶす。
  const handleKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        e.defaultPrevented ||
        (e.target instanceof Element &&
          ((e.key !== 'Escape' &&
            e.target.closest('[data-plan-interactive]')) ||
            e.target.closest('[data-approval-shortcuts-ignore]')))
      ) {
        return;
      }
      if (
        e.currentTarget.querySelector('[data-web-shell-notification-open]') &&
        !isEditableTarget(e.target) &&
        ((e.key >= '1' && e.key <= '9') ||
          ((e.key === 'Enter' || e.key === ' ') &&
            e.target instanceof Element &&
            e.target.closest('[data-web-shell-permission-option]')))
      ) {
        e.preventDefault();
        return;
      }

      const count = directOptions.length;
      if (e.key === 'ArrowDown' || e.key === 'j') {
        e.preventDefault();
        moveSelection(1);
      } else if (e.key === 'ArrowUp' || e.key === 'k') {
        e.preventDefault();
        moveSelection(-1);
      } else if (e.key === 'Home') {
        e.preventDefault();
        selectedRef.current = 0;
        setSelected(0);
        focusOption(0);
      } else if (e.key === 'End') {
        if (count === 0) return;
        e.preventDefault();
        const last = count - 1;
        selectedRef.current = last;
        setSelected(last);
        focusOption(last);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (escapeDismisses) {
          onDismiss?.();
          return;
        }
        const reject = requestRef.current.options.find(isRejectOption);
        if (reject) confirm(reject.id);
      } else if (e.key >= '1' && e.key <= '9') {
        const idx = parseInt(e.key, 10) - 1;
        if (idx < count) {
          e.preventDefault();
          confirm(directOptions[idx].id);
        }
      }
    },
    [
      directOptions,
      moveSelection,
      confirm,
      focusOption,
      escapeDismisses,
      onDismiss,
    ],
  );

  // 【補足】編集系ツールの差分（diff ブロック）を統一差分形式に変換する。ホスト側が差分プレビューを
  // 自前で表示する設定（hostOwnsEditDiffPreview）なら何も出さない。
  const isExec = isExecKind(request);
  const { hostOwnsEditDiffPreview } = useWebShellCustomization();
  const diffs = useMemo(
    () =>
      hostOwnsEditDiffPreview
        ? []
        : request.content
            .filter((block) => block.type === 'diff')
            .map((block) => {
              const oldText = block.oldText ?? '';
              const newText = block.newText ?? '';
              // Approval cards render into an [role=alertdialog] and stay
              // synchronous — a giant edit here freezes the panel and makes
              // the deletion/addition rows unreadable at a glance. Gate on
              // the raw payload before running the LCS; the transcript
              // completed-edit view calls buildUnifiedDiff directly and
              // keeps its previous coarse rendering.
              // 日本語
              // 承認カードは [role=alertdialog] の中に同期的に描画される — 巨大な編集だとパネルが固まり、
              // 削除/追加の行が一目で読めなくなる。LCS（最長共通部分列による差分計算）を走らせる前に、
              // 生のデータ量で判定して打ち切る（10 万文字超または 1000 行超）。トランスクリプトの完了済み編集表示は
              // buildUnifiedDiff を直接呼び、従来の粗い描画のままにしている。
              const OMITTED =
                ' Diff omitted because it is too large to display safely.';
              const tooManyChars = oldText.length + newText.length > 100_000;
              const oldLines = oldText ? oldText.split('\n').length : 0;
              const newLines = newText ? newText.split('\n').length : 0;
              const tooManyLines = oldLines + newLines > 1_000;
              return {
                path: block.path,
                diff:
                  tooManyChars || tooManyLines
                    ? OMITTED
                    : buildUnifiedDiff(oldText, newText),
              };
            }),
    [request.content, hostOwnsEditDiffPreview],
  );
  const command = getCommandFromRawInput(request);
  // `rawInput.command` is model-supplied and reaches this block verbatim, so
  // neutralise the invisible controls `sanitizeControlChars` covers — C0/ANSI,
  // C1, and the bidi embedding/isolate controls — before an approver reads it.
  // That is the whole of its coverage: zero-width and line/paragraph separator
  // code points are not in its character class and still pass through here.
  // The raw `command` is kept for execution and for the explain button below.
  // 日本語
  // `rawInput.command` はモデルが与えたものでそのままここに届くので、承認者が読む前に
  // `sanitizeControlChars` が扱う不可視の制御文字 — C0/ANSI、C1、双方向テキスト（bidi）の埋め込み/分離制御 — を無害化する。
  // その範囲がすべてで、ゼロ幅文字や行/段落区切りのコードポイントは文字クラスに含まれないためここを素通りする。
  // 生の `command` は実行用と、下の説明ボタン用にそのまま保持する。
  // 【補足】bidi 制御文字を使うと、表示上のコマンドと実際に実行される文字列を食い違わせる攻撃（Trojan Source 型）が可能になる。
  const commandDisplay = sanitizeControlChars(command ?? '');
  // The description is model-supplied too (`rawInput.description`, or a title
  // built from the tool's own `getDescription()`), and renders one element
  // above the command block, in its tooltip and in the `aria-describedby`
  // target. Sanitise the text only: the element gate below must stay on the
  // raw value or the IDREF dangles.
  // 日本語
  // 説明文もモデル由来（`rawInput.description`、またはツール自身の `getDescription()` から作られたタイトル）で、
  // コマンドブロックの 1 つ上の要素、そのツールチップ、`aria-describedby` の参照先に描画される。
  // 無害化するのはテキストだけ: 下の要素の表示判定は生の値のままにしておかないと IDREF がぶら下がる。
  const descriptionDisplay = descriptionText
    ? sanitizeControlChars(descriptionText)
    : undefined;
  const showsCommandBlock =
    !isGoal && Boolean((isExec && command) || showsContent);
  // Exec warnings (e.g. command-substitution notices) arrive as real content
  // blocks, not the input fallback — render them next to the command instead
  // of letting the command block swallow them.
  // 日本語
  // 実行系の警告（例: コマンド置換の通知）は入力のフォールバックではなく実際の content ブロックとして届く —
  // コマンドブロックに飲み込ませず、コマンドの隣に表示する。
  const execWarningsText =
    isExec && command && showsContent && !request.contentIsInput
      ? contentText
      : null;
  // The warnings text interpolates the model's raw `directory` argument
  // (see `buildOutsideWorkspaceWarning`), so treat it like the command.
  // 日本語
  // 警告テキストにはモデルの生の `directory` 引数が埋め込まれる（`buildOutsideWorkspaceWarning` 参照）ので、コマンドと同様に扱う。
  const execWarningsDisplay = execWarningsText
    ? sanitizeControlChars(execWarningsText)
    : undefined;
  // The content text is model- or peer-supplied as well, and this block renders
  // it in the body, in the `title` tooltip and as the `aria-describedby`
  // target. Neutralise the text only: `showsContent` above stays on the raw
  // value so the IDREF is still gated by whether the element renders.
  // 日本語
  // 内容テキストもモデルまたは相手側（peer）から与えられたもので、本文・`title` ツールチップ・
  // `aria-describedby` の参照先に描画される。無害化するのはテキストだけ: 上の `showsContent` は生の値のままにし、
  // IDREF は要素が描画されるかどうかで引き続き判定される。
  const contentDisplay = sanitizeControlChars(contentText);
  // 【補足】パネル下部の質問文。リクエストの種類（目標/フック/計画/エージェント/実行/変更）で切り替える。
  const questionText = isGoal
    ? t('approval.goal.hint')
    : isProjectHooks
      ? t('hooksApproval.description')
      : showsPlanWorkflow
        ? t('workflow.planReview.question')
        : isAgent
          ? t('approval.launchAgentQuestion')
          : isExec
            ? t('approval.execQuestion', { tool: toolName })
            : t('approval.changeQuestion');

  const actionsDisabled = disabled || (isGoal && submitting);
  const approvalMenuLabel = t('approval.option.approvalScopes');
  // 【補足】選択肢ボタン 1 つを描画する。roving tabindex（選択中だけ tabIndex=0、他は -1）にして、
  // Tab ではグループに 1 回だけ入り、矢印キーでグループ内を移動する。ドロップダウンが無い場合は
  // radio/radiogroup のロールでスクリーンリーダーに選択状態を伝える。1〜9 番目には数字ショートカットを示す。
  function renderOption(
    option: PermissionRequest['options'][number],
    index: number,
  ) {
    const isSelected = index === selected;
    return (
      <button
        key={option.id}
        type="button"
        ref={(el) => {
          optionRefs.current[index] = el;
        }}
        className={`${styles.option} ${
          option.kind === 'allow_once'
            ? styles.optionPrimary
            : styles.optionSecondary
        }`}
        data-web-shell-permission-option
        disabled={actionsDisabled}
        data-option-id={option.id}
        tabIndex={isSelected ? 0 : -1}
        role={hasApprovalMenu ? undefined : 'radio'}
        aria-checked={hasApprovalMenu ? undefined : isSelected}
        aria-keyshortcuts={index < 9 ? String(index + 1) : undefined}
        onClick={() => confirm(option.id)}
        onFocus={() => {
          selectedRef.current = index;
          setSelected(index);
        }}
      >
        <span className={styles.label} data-web-shell-option-label>
          {labelForOption(option)}
        </span>
      </button>
    );
  }

  // 【補足】以下の JSX の構成: ヘッダー（ツール名・通知設定）→ 説明 → 本文（目標/コマンド+警告/内容）→
  // 差分 → 計画の実行ビュー → 質問文 → 目標の送信状態 → フッター（説明ボタン・選択肢・許可スコープメニュー）。
  return (
    <div
      ref={panelRef}
      className={[
        styles.approval,
        variant === 'floating' && styles.floating,
        variant === 'floating' && isExitPlanApproval && styles.floatingWorkflow,
        isGoal && styles.goalApproval,
      ]
        .filter(Boolean)
        .join(' ')}
      data-web-shell-permission-panel
      data-web-shell-goal-approval={isGoal || undefined}
      aria-busy={isGoal ? submitting : undefined}
      role="alertdialog"
      aria-labelledby={headingId}
      // Expose the question, the tool description, and the command/content to
      // assistive tech — SR users must hear WHAT will run (e.g. `rm -rf …`), not
      // just "Allow run_shell_command?", before confirming. Only reference ids
      // whose elements actually render, so there are no dangling ARIA IDREFs
      // (axe-core aria-valid-attr-value) when description/command are absent.
      // 日本語
      // 支援技術に質問・ツールの説明・コマンド/内容を公開する — スクリーンリーダー利用者は承認前に
      // 「run_shell_command を許可しますか?」だけでなく何が実行されるか（例: `rm -rf …`）を聞けなければならない。
      // 実際に描画される要素の id だけを参照し、説明やコマンドが無いときに ARIA の IDREF がぶら下がらない
      // （axe-core の aria-valid-attr-value 違反にならない）ようにする。
      aria-describedby={[
        questionId,
        descriptionText ? descId : null,
        extraDescriptionId ?? null,
        showsCommandBlock || isGoal ? commandId : null,
        execWarningsText ? contentId : null,
      ]
        .filter(Boolean)
        .join(' ')}
      onKeyDown={handleKeyDown}
    >
      <div className={styles.header}>
        <span className={styles.icon} aria-hidden="true">
          ?
        </span>
        <span className={styles.name} id={headingId}>
          {toolName}
        </span>
        {showBrowserNotifications && <BrowserNotificationControl />}
      </div>

      {descriptionText && (
        <div className={styles.desc} id={descId} title={descriptionDisplay}>
          {descriptionDisplay}
        </div>
      )}

      {isGoal ? (
        <GoalApprovalContent
          key={request.id}
          id={commandId}
          objective={goalObjective}
          content={contentText || (goalObjective ? '' : request.title || '')}
        />
      ) : isExec && command ? (
        <>
          <div className={styles.code}>
            <pre
              className={styles.codeBlock}
              id={commandId}
              title={commandDisplay}
            >
              {commandDisplay}
            </pre>
          </div>
          {execWarningsText && (
            <pre
              className={styles.content}
              id={contentId}
              title={execWarningsDisplay}
            >
              {execWarningsDisplay}
            </pre>
          )}
        </>
      ) : showsContent ? (
        <pre
          className={`${styles.content}${
            isExitPlanApproval ? ` ${styles.planContent}` : ''
          }`}
          id={commandId}
          title={contentDisplay}
        >
          {contentDisplay}
        </pre>
      ) : null}

      {diffs.length > 0 && (
        // `data-plan-interactive` is the existing Escape-exempt opt-out the
        // panel's handleKeyDown already recognises: it lets Arrow/j/k/Home/End
        // reach the focused diff row for native scroll instead of moving the
        // approval selection, while Escape still bubbles up and rejects.
        // 日本語
        // `data-plan-interactive` は、パネルの handleKeyDown が既に認識している「Escape 以外を対象外にする」
        // 既存の除外指定。これにより Arrow/j/k/Home/End が承認の選択を動かす代わりにフォーカス中の差分行に届いて
        // ネイティブにスクロールでき、Escape は引き続き上へ伝播して拒否になる。
        <div className={styles.content} data-plan-interactive>
          {diffs.map((block, index) => (
            <div key={index}>
              <div>{sanitizeControlChars(block.path ?? '')}</div>
              <DiffView
                diff={block.diff}
                fillScrollRegion={variant === 'floating'}
              />
            </div>
          ))}
        </div>
      )}

      {showsPlanWorkflow && (
        <div className={styles.workflow}>
          <PlanExecutionView todos={planTodos} tools={[]} tasks={[]} />
        </div>
      )}

      <div
        className={isGoal ? styles.goalHint : styles.question}
        id={questionId}
      >
        {questionText}
      </div>

      {isGoal && (
        <div className={styles.goalFeedback}>
          {submissionFailed ? (
            <span role="alert">{t('approval.goal.failed')}</span>
          ) : (
            <span role="status">
              {submitting ? t('approval.goal.pending') : ''}
            </span>
          )}
        </div>
      )}

      <div
        className={[
          styles.footer,
          isExec && command && generateContent && styles.footerWithExplanation,
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {isExec && command && generateContent && (
          <div className={styles.explainRow}>
            <ThinkingTranslateButton
              key={request.id}
              content={command}
              generateContent={generateContent}
              className={styles.explainButton}
              mode="explain-shell"
            />
          </div>
        )}

        <div
          className={styles.options}
          role={hasApprovalMenu ? 'group' : 'radiogroup'}
        >
          {directOptions.map((option, index) =>
            option === primaryOption ? null : renderOption(option, index),
          )}
          {hasApprovalMenu && (
            <div className={primaryOption ? styles.splitAction : undefined}>
              {primaryOption &&
                renderOption(primaryOption, directOptions.length - 1)}
              <DropdownMenu key={request.id} modal={false}>
                <DropdownMenuTrigger
                  ref={directOptions.length === 0 ? menuTriggerRef : undefined}
                  className={`${styles.option} ${styles.optionPrimary} ${styles.menuTrigger}`}
                  disabled={actionsDisabled}
                  aria-label={approvalMenuLabel}
                >
                  {!primaryOption && approvalMenuLabel}
                  <ChevronDown size={16} aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  side="top"
                  className={styles.approvalMenu}
                  data-approval-shortcuts-ignore
                >
                  {menuOptions.map((option) => (
                    <DropdownMenuItem
                      key={option.id}
                      data-web-shell-permission-option
                      data-option-id={option.id}
                      disabled={actionsDisabled}
                      onSelect={() => confirm(option.id)}
                    >
                      <span data-web-shell-option-label>
                        {labelForOption(option)}
                      </span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
