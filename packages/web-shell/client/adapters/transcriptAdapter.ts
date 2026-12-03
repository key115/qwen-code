import type { DaemonTranscriptBlock } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  ContentBlock,
  PermissionRequest,
  PermissionOptionKind,
} from './types.js';
import { isAskUserPermission } from '../utils/askUserPermission.js';

// 【補足】このファイルの役割: daemon のトランスクリプトブロックから「未解決の権限確認要求」を取り出し、
// UI の確認ダイアログ用の PermissionRequest へ変換する。
// 主な呼び出し元: App.tsx / components/ChatPane.tsx / daemon/useDaemonChatController.ts /
// daemon/session/turn-notification-context.ts の extractPendingPermission()。
// ツールの入力はモデル（＝信頼できない外部）が作ったものなので、プレビュー表示前に制御文字等をエスケープする。

// 【補足】Extract<Union, 条件> はユニオン型から条件に合う型だけを取り出すユーティリティ型。
// ここでは kind が 'permission' のブロック型だけを得ている。
type PermissionTranscriptBlock = Extract<
  DaemonTranscriptBlock,
  { kind: 'permission' }
>;

/**
 * 【補足】ブロック列を先頭から見て、最初に見つかった「未解決（resolved でない）」権限ブロックを
 * PermissionRequest に変換して返す。無ければ null。
 * - toolCallId は toolCall.toolCallId → toolCall.id の順に探す
 * - toolName は toolCall._meta.toolName、TODO 計画の承認なら _meta.qwenTodoApproval から planId 等を取る
 * - 本文（content）は getPermissionContent()、選択肢は options から作る
 */
export function extractPendingPermission(
  blocks: readonly DaemonTranscriptBlock[],
): PermissionRequest | null {
  for (const block of blocks) {
    if (!isPermissionBlock(block)) continue;
    const perm = block;
    if (perm.resolved) continue;
    const toolCallRecord = getRecord(perm.toolCall);
    const toolCallId =
      typeof toolCallRecord?.['toolCallId'] === 'string'
        ? toolCallRecord['toolCallId']
        : typeof toolCallRecord?.['id'] === 'string'
          ? toolCallRecord['id']
          : undefined;
    const toolKind =
      typeof toolCallRecord?.['kind'] === 'string'
        ? toolCallRecord['kind']
        : undefined;
    const metaRecord = getRecord(toolCallRecord?.['_meta']);
    const toolName =
      typeof metaRecord?.['toolName'] === 'string'
        ? metaRecord['toolName']
        : undefined;
    const todoApproval = getRecord(metaRecord?.['qwenTodoApproval']);
    const planId = getString(todoApproval, 'planId');
    const sourceCallId = getString(todoApproval, 'sourceCallId');
    return {
      id: perm.requestId,
      sessionId: perm.sessionId,
      toolCallId,
      title: perm.title,
      toolKind,
      toolName,
      hasDiffPreview: hasPermissionDiffPreview(toolCallRecord),
      ...(planId && sourceCallId ? { todoPlan: { planId, sourceCallId } } : {}),
      ...getPermissionContent(toolCallRecord, perm.title),
      options: perm.options.map((opt) => ({
        id: opt.optionId,
        label: opt.label,
        kind: getPermissionOptionKind(opt.raw),
      })),
      rawInput: getPermissionRawInput(perm.toolCall),
    };
  }
  return null;
}

/**
 * Cheap block-level form of `isAskUserPermission(extractPendingPermission(...))`:
 * it reads only the tool name and raw input the classification needs, without
 * building the preview content (`escapePreviewText` of the serialized input).
 * Callers that classify a pending set on every render use this so a streaming
 * delta does not re-serialize each outstanding approval's payload.
 *
 * 日本語
 * `isAskUserPermission(extractPendingPermission(...))` の軽量なブロック単位版。分類に必要なツール名と
 * 生の入力だけを読み、プレビュー本文（シリアライズした入力の `escapePreviewText`）は組み立てない。
 * 毎レンダーで保留中の要求を分類する呼び出し側はこちらを使う。そうすればストリーミングの差分が届くたびに、
 * 未処理の承認すべての中身を再シリアライズせずに済む。
 * 【補足】「ユーザーへの質問（ask user）」ツールの権限要求は通常の承認ダイアログではなく質問 UI で扱うため区別する【推測】。
 */
export function isAskUserPermissionBlock(
  block: DaemonTranscriptBlock,
): boolean {
  if (!isPermissionBlock(block) || block.resolved) return false;
  const toolCallRecord = getRecord(block.toolCall);
  const metaRecord = getRecord(toolCallRecord?.['_meta']);
  const toolName =
    typeof metaRecord?.['toolName'] === 'string'
      ? metaRecord['toolName']
      : undefined;
  return isAskUserPermission({
    toolName,
    rawInput: getPermissionRawInput(block.toolCall),
  });
}

/**
 * Cheap content revision for a pending permission block, used to key the
 * binding's split cache. A re-emitted `permission.request` under the same
 * request id can change the title/options while id and classification stay
 * put, so id+classification alone would serve a stale render-ready request.
 * Reads only scalar/option-id fields (no payload serialization) so a streaming
 * delta does not re-serialize the payload; `updatedAt` additionally catches
 * raw-input-only updates that bump the block's revision.
 *
 * 日本語
 * 保留中の権限ブロックの軽量な「内容リビジョン」文字列。バインディング側の分割キャッシュのキーに使う。
 * 同じ request id のまま `permission.request` が再送されると、id と分類は変わらずにタイトルや選択肢だけが
 * 変わることがあるので、id + 分類だけをキーにすると古い表示用の要求を返してしまう。
 * スカラー値と選択肢 ID だけを読み（中身のシリアライズはしない）、ストリーミング差分ごとの再シリアライズを避ける。
 * さらに `updatedAt` を含めることで、生の入力だけが更新されてブロックのリビジョンが上がった場合も検知できる。
 */
export function pendingPermissionRevision(
  block: DaemonTranscriptBlock,
): string {
  if (!isPermissionBlock(block)) return '';
  const optionIds = block.options.map((option) => option.optionId).join(',');
  return `${block.updatedAt}:${block.title}:${optionIds}`;
}

// 【補足】toolCall.content に「path と oldText/newText を持つ diff」があれば true（差分プレビュー表示可能）。
function hasPermissionDiffPreview(
  toolCall: Record<string, unknown> | undefined,
): boolean {
  const content = toolCall?.['content'];
  if (!Array.isArray(content)) return false;
  return content.some((value) => {
    const block = getRecord(value);
    return (
      block?.['type'] === 'diff' &&
      typeof block['path'] === 'string' &&
      (typeof block['oldText'] === 'string' ||
        typeof block['newText'] === 'string')
    );
  });
}

// 【補足】プレビュー用に、見えない/紛らわしい文字を `\uXXXX` 形式に置き換える。
// 対象: DEL・C1 制御文字（U+007F〜U+009F）、行区切り U+2028/U+2029、書式文字 \p{Cf}
// （ゼロ幅文字や双方向テキスト制御文字など）。これらは悪意ある入力で「表示上は無害に見えるが実際は違う
// コマンド」を作るのに使われうる（Trojan Source 系の攻撃）ので、承認前にユーザーへ可視化する。
// 正規表現の u フラグは Unicode モード（\p{...} を使うのに必要）、g は全件置換。
export function escapePreviewText(text: string): string {
  return text.replace(/[\u007f-\u009f\u2028\u2029\p{Cf}]/gu, (character) =>
    character
      .split('')
      .map(
        (codeUnit) =>
          `\\u${codeUnit.charCodeAt(0).toString(16).padStart(4, '0')}`,
      )
      .join(''),
  );
}

// 【補足】確認ダイアログの本文を決める。優先順位:
//   1. toolCall.content に diff/テキストがあればそれ（diff はエスケープして表示）
//   2. 明示的な入力（rawInput/input/args）が空でなく、差分プレビューも無ければ、入力の JSON を表示
//      （contentIsInput: true で「入力そのもの」であることを UI に伝える）
//   3. どちらも無ければタイトル（無ければ 'Tool permission'）
function getPermissionContent(
  toolCall: Record<string, unknown> | undefined,
  fallback?: string,
): Pick<PermissionRequest, 'content' | 'contentIsInput'> {
  const rawContent = toolCall?.['content'];
  if (Array.isArray(rawContent)) {
    const content = rawContent.flatMap((value): ContentBlock[] => {
      const block = getRecord(value);
      if (
        block?.['type'] === 'diff' &&
        typeof block['path'] === 'string' &&
        typeof block['newText'] === 'string'
      ) {
        return [
          {
            type: 'diff',
            path: escapePreviewText(block['path']),
            oldText:
              typeof block['oldText'] === 'string'
                ? escapePreviewText(block['oldText'])
                : '',
            newText: escapePreviewText(block['newText']),
          },
        ];
      }
      const nested = getRecord(block?.['content']);
      const text =
        block?.['type'] === 'text' && typeof block['text'] === 'string'
          ? block['text']
          : nested?.['type'] === 'text' && typeof nested['text'] === 'string'
            ? nested['text']
            : undefined;
      return text ? [{ type: 'text', text }] : [];
    });
    if (content.length > 0) return { content };
  }
  const input = getExplicitPermissionInput(toolCall);
  // An empty input object carries no information; rendering its serialization
  // would show a bare `{}` as the approval body.
  // 空の入力オブジェクトは何の情報も持たない。シリアライズして表示すると、承認ダイアログの本文が
  // 素の `{}` だけになってしまう。
  if (
    input &&
    Object.keys(input).length > 0 &&
    !hasPermissionDiffPreview(toolCall)
  ) {
    return {
      content: [
        {
          type: 'text',
          text: escapePreviewText(JSON.stringify(input, null, 2)),
        },
      ],
      contentIsInput: true,
    };
  }
  return { content: [{ type: 'text', text: fallback || 'Tool permission' }] };
}

// 【補足】型ガード（type guard）: true を返したとき、TS は block を PermissionTranscriptBlock 型として扱う。
function isPermissionBlock(
  block: DaemonTranscriptBlock,
): block is PermissionTranscriptBlock {
  return block.kind === 'permission';
}

// 【補足】明示的な入力が無ければ toolCall オブジェクト全体を入力として扱う（古い形式への互換）。
function getPermissionRawInput(
  toolCall: unknown,
): Record<string, unknown> | undefined {
  const record = getRecord(toolCall);
  if (!record) {
    return undefined;
  }

  return getExplicitPermissionInput(record) ?? record;
}

function getExplicitPermissionInput(
  record: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  return (
    getRecord(record?.['rawInput']) ??
    getRecord(record?.['input']) ??
    getRecord(record?.['args'])
  );
}

function getRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function getString(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

// 【補足】選択肢の生データから kind を取り出し、既知の 4 種類のどれかのときだけ返す。
function getPermissionOptionKind(
  raw: unknown,
): PermissionOptionKind | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const kind = (raw as Record<string, unknown>).kind;
  return kind === 'allow_once' ||
    kind === 'allow_always' ||
    kind === 'reject_once' ||
    kind === 'reject_always'
    ? kind
    : undefined;
}
