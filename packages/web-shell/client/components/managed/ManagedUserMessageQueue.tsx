import { useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import type { ManagedInputBlock } from './managed-agent-provider';
import type {
  ManagedUserMessageCommand,
  ManagedUserMessageSnapshot,
} from './use-managed-user-messages';

// 【補足】このファイルの役割: Managed Session に「待ち行列（キュー）」として溜まっているユーザーメッセージ
// （エージェントのターン実行中に送信され、まだ処理されていないもの）を一覧表示し、編集・取り下げ・
// 一時停止からの再開を行う UI。
// - 呼び出し元: ManagedSessionsPage.tsx（use-managed-user-messages.ts の useManagedUserMessages が返す
//   snapshot と command を渡す）。
// - snapshot / command の型は OpenAPI から自動生成された generated/managed-agent-api.ts のスキーマ
//   （UserMessageSnapshot / UserMessageCommand）に由来する。
// - 編集・取り下げは expectedRevision を送る楽観的排他制御（optimistic concurrency）で、
//   サーバー側でメッセージが変わっていれば失敗し、エラーとして表示される。

// 【補足】メッセージの state:
// - queued: 待機中（編集・取り下げ可能）
// - claimed: エージェントが取り出し済み（操作不可）
// - recovery_blocked: 配信結果が不明で回復待ち（取り下げ／破棄のみ可能、これがあると再開ボタンは無効）
export function ManagedUserMessageQueue({
  snapshot,
  command,
}: {
  snapshot: ManagedUserMessageSnapshot;
  command: (command: ManagedUserMessageCommand) => Promise<void>;
}) {
  const { t } = useI18n();
  // 【補足】editing は編集中のメッセージ（ID・編集開始時の revision・編集中テキスト）。undefined なら非編集。
  const [editing, setEditing] = useState<{
    id: string;
    revision: number;
    text: string;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // 【補足】コマンド（resume / withdraw / edit）を実行する共通ラッパー。実行中は busy で全ボタンを無効化し、
  // 成功したら編集状態を解除、失敗したらメッセージを表示する。
  const run = async (operation: ManagedUserMessageCommand) => {
    setBusy(true);
    setError(undefined);
    try {
      await command(operation);
      setEditing(undefined);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  // 【補足】キューが空で一時停止もしていなければ何も描画しない。
  // 表示用テキストは input ブロックを連結して作る: テキストブロックは text、添付ファイルブロックは
  // resource.uri（`managed-input:///<URL エンコードされたファイル名>`）からファイル名を復元して表示する。
  // 編集保存時はテキストを 1 つの input_text にまとめ、元の添付ファイルは input_file として作り直して末尾に付ける。
  if (!snapshot.messages.length && !snapshot.paused) return null;
  return (
    <section
      aria-label={t('managed.queue.title')}
      className="flex flex-col gap-2 p-2 text-sm"
    >
      <div>
        {t('managed.queue.title')}
        {snapshot.paused && ` · ${t('managed.queue.paused')}`}
      </div>
      {snapshot.paused && (
        <Button
          disabled={
            busy ||
            snapshot.messages.some(
              (message) => message.state === 'recovery_blocked',
            )
          }
          onClick={() => void run({ action: 'resume' })}
        >
          {t('managed.queue.resume')}
        </Button>
      )}
      {snapshot.messages.map((message) => (
        <div
          key={message.id}
          className="flex flex-col gap-1 rounded border p-2"
        >
          {editing?.id === message.id ? (
            <textarea
              aria-label={t('managed.queue.edit')}
              value={editing.text}
              onChange={(event) =>
                setEditing({ ...editing, text: event.target.value })
              }
            />
          ) : (
            <div className="whitespace-pre-wrap">
              {message.input
                .map(
                  (block) =>
                    block.text ??
                    (block.resource
                      ? decodeURIComponent(
                          block.resource.uri.slice('managed-input:///'.length),
                        )
                      : ''),
                )
                .join('\n')}
            </div>
          )}
          {message.state === 'recovery_blocked' && message.turnId && (
            <p className="text-xs text-muted-foreground">
              {t('managed.queue.unknownDelivery')}
            </p>
          )}
          <div className="flex gap-2 text-xs text-muted-foreground">
            <span>
              {t(
                message.state === 'queued'
                  ? 'managed.queue.waiting'
                  : message.state === 'claimed'
                    ? 'managed.queue.claimed'
                    : 'managed.queue.blocked',
              )}
            </span>
            {(message.state === 'queued' ||
              message.state === 'recovery_blocked') && (
              <>
                {message.state === 'queued' && (
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      setEditing({
                        id: message.id,
                        revision: message.revision,
                        text: message.input
                          .filter((block) => block.type === 'text')
                          .map((block) => block.text)
                          .join('\n'),
                      })
                    }
                  >
                    {t('managed.queue.edit')}
                  </Button>
                )}
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void run({
                      action: 'withdraw',
                      messageId: message.id,
                      expectedRevision: message.revision,
                    })
                  }
                >
                  {t(
                    message.state === 'recovery_blocked' && message.turnId
                      ? 'managed.queue.discard'
                      : 'managed.queue.withdraw',
                  )}
                </Button>
              </>
            )}
            {editing?.id === message.id && (
              <>
                <Button
                  size="sm"
                  disabled={busy || !editing.text.trim()}
                  onClick={() => {
                    // 【補足】flatMap で添付ファイルのブロックだけを input_file に変換する（該当しなければ []）。
                    // `as const` は 'input_file' を string ではなくリテラル型として扱わせ、ユニオン型に適合させるため。
                    const files: ManagedInputBlock[] = message.input.flatMap(
                      (block) =>
                        block.resource
                          ? [
                              {
                                type: 'input_file' as const,
                                name: decodeURIComponent(
                                  block.resource.uri.slice(
                                    'managed-input:///'.length,
                                  ),
                                ),
                                mime_type: block.resource.mimeType,
                                text: block.resource.text,
                              },
                            ]
                          : [],
                    );
                    void run({
                      action: 'edit',
                      messageId: message.id,
                      expectedRevision: editing.revision,
                      input: [
                        { type: 'input_text', text: editing.text },
                        ...files,
                      ],
                    });
                  }}
                >
                  {t('managed.queue.save')}
                </Button>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => setEditing(undefined)}
                >
                  {t('managed.queue.cancelEdit')}
                </Button>
              </>
            )}
          </div>
        </div>
      ))}
      {error && <div role="alert">{error}</div>}
    </section>
  );
}
