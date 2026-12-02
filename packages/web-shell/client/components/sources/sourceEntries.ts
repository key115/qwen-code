import type {
  DaemonSessionAttachmentReference,
  SessionSource,
} from '@qwen-code/sdk/daemon';
import type {
  WebShellSource,
  WebShellSourceReference,
} from '../../customization';
import type { ACPToolCall, Message } from '../../adapters/types';

// 【補足】このファイルの役割: セッションの情報源（SessionSource: エージェントが record_source ツールで
// 登録した URL・ワークスペース内ファイル・添付）と添付ファイル（attachment）を、UI 共通の
// WebShellSource 型（'source' | 'attachment' の判別共用体）に変換し、会話のどのターンで参照されたかを
// 対応付ける純粋関数群。
// 主な呼び出し元: components/WebShellTranscript.tsx（getSourceEntries）、components/MessageList.tsx
// （getSourcesByTurn）、sources/SourceList.tsx・panels/SourcesSection.tsx（sourceKey / sourceTitle / sourceLocation）。
// 【補足】判別共用体（discriminated union）: `entry.type === 'source'` と比較すると、TypeScript が
// その分岐内で entry を { type: 'source'; source: ... } 型に自動で絞り込む（Java の instanceof + キャストに相当）。

// 【補足】React の key 等に使う一意キー。情報源は ID、添付は `attachment:<ID>`。
export function sourceKey(entry: WebShellSource): string {
  return entry.type === 'source'
    ? entry.source.id
    : `attachment:${entry.attachment.attachmentId}`;
}

export function sourceTitle(entry: WebShellSource): string {
  return entry.type === 'source'
    ? entry.source.title
    : entry.attachment.attachmentId;
}

// 【補足】情報源の所在（URL・ワークスペース相対パス・添付 ID）。ツールチップやアイコン判定に使う。
export function sourceLocation(entry: WebShellSource): string {
  if (entry.type === 'attachment') return entry.attachment.attachmentId;
  const locator = entry.source.locator;
  return locator.type === 'url'
    ? locator.url
    : locator.type === 'workspace_file'
      ? locator.workspacePath
      : locator.attachmentId;
}

// 【補足】情報源一覧と添付一覧を 1 つのリストに統合する。情報源として既に登録済みの添付
// （locator.type === 'attachment'）は重複させず、残りの添付を末尾に追加する。
export function getSourceEntries(
  sources: readonly SessionSource[],
  attachments: readonly DaemonSessionAttachmentReference[],
): WebShellSource[] {
  const ids = new Set(
    sources.flatMap((source) =>
      source.locator.type === 'attachment' ? [source.locator.attachmentId] : [],
    ),
  );
  const entries: WebShellSource[] = sources.map((source) => ({
    type: 'source',
    source,
  }));
  for (const attachment of attachments) {
    if (ids.has(attachment.attachmentId)) continue;
    ids.add(attachment.attachmentId);
    entries.push({ type: 'attachment', attachment });
  }
  return entries;
}

// 【補足】ツール引数などの未検証の locator から、照合用の正規化キーを作る。
// - URL: http/https のみ許可し、URL オブジェクトで正規化した href を使う
// - workspace_file: 区切りを / に統一し、絶対パスやドライブレター付きは拒否。`.` を除去し `..` を解決する
//   （ルートより上へ出る `..` は拒否）。ワークスペース外を指すパスと照合しないための安全策
// どちらにも当てはまらなければ undefined。
function locatorKey(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return;
  const locator = value as Record<string, unknown>;
  if (locator['type'] === 'url' && typeof locator['url'] === 'string') {
    try {
      const url = new URL(locator['url']);
      if (url.protocol === 'https:' || url.protocol === 'http:')
        return `url:${url.href}`;
    } catch {
      /* Unresolved tool input cannot identify a registered source. （解釈できないツール入力では登録済みの情報源を特定できない） */
    }
  }
  if (
    locator['type'] === 'workspace_file' &&
    typeof locator['workspacePath'] === 'string'
  ) {
    const path = locator['workspacePath'].replaceAll('\\', '/');
    if (path.startsWith('/') || /^[a-z]:/i.test(path)) return;
    const parts: string[] = [];
    for (const part of path.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (!parts.length) return;
        parts.pop();
      } else parts.push(part);
    }
    if (parts.length) return `file:${parts.join('/')}`;
  }
  return;
}

// 【補足】record_source ツールの出力テキストから `Reference added: <64 桁の16進 ID>` を探し、
// 登録された情報源 ID を取り出す。【推測】ID は SHA-256 ハッシュ（64 桁 hex）。
function returnedSourceId(tool: ACPToolCall): string | undefined {
  const text = [
    typeof tool.rawOutput === 'string' ? tool.rawOutput : '',
    ...(tool.content ?? []).map((part) => part.content?.text ?? ''),
  ].join('\n');
  return /(?:^|\n)Reference added: ([a-f0-9]{64})(?:\s|$)/.exec(text)?.[1];
}

// 【補足】会話メッセージを走査し、ターン ID（そのターンを開始したユーザーメッセージの ID）→
// そのターンで参照された情報源リスト、の Map を作る。手順:
// 1. 情報源を ID・locator キー・添付 ID の 3 種類の索引に登録（他ワークスペースのファイルは除外）
// 2. user / user_shell メッセージで新しいターンを開始。ユーザーが添付した画像・ファイルを対応付ける
// 3. tool_group 内の完了済み record_source 呼び出し（キャンセル済み・サブエージェント内は除外）を、
//    返された ID → 引数の locator の順で照合して対応付ける
// 4. references（ホストが与える明示的な対応付け）のうち、同じセッションのものを追加
// 戻り値の各リストは entries の元の順序を保つ。ReadonlyMap は読み取り専用ビューの型。
export function getSourcesByTurn(
  messages: readonly Message[],
  entries: readonly WebShellSource[],
  workspaceCwd: string | undefined,
  sessionId: string | undefined,
  references: readonly WebShellSourceReference[] = [],
): ReadonlyMap<string, readonly WebShellSource[]> {
  if (!entries.length) return new Map();
  const byId = new Map(
    entries
      .filter((entry) => entry.type === 'source')
      .map((entry) => [sourceKey(entry), entry]),
  );
  const byLocator = new Map<string, WebShellSource>();
  const byAttachment = new Map<string, WebShellSource>();
  for (const entry of entries) {
    if (entry.type === 'attachment')
      byAttachment.set(entry.attachment.attachmentId, entry);
    else {
      if (entry.source.locator.type === 'attachment')
        byAttachment.set(entry.source.locator.attachmentId, entry);
      if (
        entry.source.locator.type === 'workspace_file' &&
        (!workspaceCwd || entry.source.workspaceCwd !== workspaceCwd)
      )
        continue;
      const key = locatorKey(entry.source.locator);
      if (key) byLocator.set(key, entry);
    }
  }
  const turns = new Map<string, Set<string>>();
  let turnId: string | undefined;
  const add = (id: string, source: WebShellSource | undefined) => {
    if (source) turns.get(id)?.add(sourceKey(source));
  };
  for (const message of messages) {
    if (message.role === 'user' || message.role === 'user_shell') {
      turnId = message.id;
      turns.set(turnId, new Set());
      if (message.role === 'user') {
        for (const attachment of [
          ...(message.images ?? []),
          ...(message.files ?? []),
        ]) {
          if (attachment.attachmentId)
            add(turnId, byAttachment.get(attachment.attachmentId));
        }
      }
      continue;
    }
    if (!turnId || message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      if (
        tool.toolName !== 'record_source' ||
        tool.status !== 'completed' ||
        tool.wasCancelled ||
        tool.parentToolCallId
      )
        continue;
      const id = returnedSourceId(tool);
      const key = locatorKey(tool.args?.['locator']);
      add(
        turnId,
        (id ? byId.get(id) : undefined) ??
          (key ? byLocator.get(key) : undefined),
      );
    }
  }
  for (const reference of references) {
    if (sessionId && reference.sessionId === sessionId)
      add(reference.turnId, byId.get(reference.sourceId));
  }
  return new Map(
    [...turns].map(([id, keys]) => [
      id,
      entries.filter((entry) => keys.has(sourceKey(entry))),
    ]),
  );
}
