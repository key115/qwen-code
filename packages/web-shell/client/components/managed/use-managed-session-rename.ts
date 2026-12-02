import { useEffect, useRef, useState } from 'react';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { managedRequestId } from './managed-session-storage';

// 【補足】このファイルの役割: マネージドセッションの表示名（タイトル）を変更する編集 UI 用の
// React フック useManagedSessionRename を提供する。編集欄の開閉・入力値・送信中/エラー状態を
// 管理し、provider.renameSession() を冪等キー付きで呼び出す。
// 主な呼び出し元: ManagedSessionsPage.tsx（セッション名の編集ダイアログ/インライン編集）。
// onRenamed は成功時に呼ばれ、呼び出し元が一覧上の表示名を更新する。

// 【補足】引数 sessionId / summary は現在選択中のセッション。open(session) で別のセッション
// （一覧の行など）を対象にすることもでき、その対象は target ref に保持される。
export function useManagedSessionRename(
  provider: ManagedAgentProvider,
  clientId: string,
  sessionId: string | undefined,
  summary: ManagedAgentSessionSummary | undefined,
  interactive: boolean,
  onRenamed: (sessionId: string, displayName: string) => void,
) {
  const [editor, setEditor] = useState<{
    value: string;
    busy: boolean;
    error?: string;
  }>();
  // 【補足】target: 編集対象のセッション。intent: 直近の送信内容と冪等キー。
  // 同じ表示名で再送信した場合は同じ idempotencyKey を再利用するため、前回の要求が実は
  // サーバーに届いていても二重適用にならない（表示名を変えたら新しいキーを発行する）。
  const target = useRef<ManagedAgentSessionSummary | undefined>(undefined);
  const intent = useRef<
    | {
        displayName: string;
        idempotencyKey: string;
        busy: boolean;
      }
    | undefined
  >(undefined);
  const lifetime = useRef<AbortController | undefined>(undefined);
  // 【補足】対象が選択中セッションなら最新の summary を、そうでなければ open 時の値を使う。
  const currentTarget =
    target.current?.sessionId === sessionId ? summary : target.current;
  const supportsRename = (session: ManagedAgentSessionSummary | undefined) =>
    Boolean(
      interactive &&
        provider.renameSession &&
        session?.capabilities.canRename === true,
    );

  // 【補足】プロバイダー・クライアント・セッションが変わったら編集状態を破棄し、
  // 実行中の送信を中断する（中断後に届いた応答は submit 内で無視される）。
  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    intent.current = undefined;
    target.current = undefined;
    setEditor(undefined);
    return () => abort.abort();
  }, [provider, clientId, sessionId]);

  return {
    supported: summary?.sessionId === sessionId && supportsRename(summary),
    editor: supportsRename(currentTarget) ? editor : undefined,
    open(session = summary) {
      if (supportsRename(session) && session && !intent.current?.busy) {
        if (target.current?.sessionId !== session.sessionId) {
          intent.current = undefined;
        }
        target.current = session;
        setEditor({ value: session.title, busy: false });
      }
    },
    close() {
      setEditor(undefined);
    },
    setValue(value: string) {
      setEditor((current) =>
        current && !current.busy ? { value, busy: false } : current,
      );
    },
    // 【補足】表示名を送信する。空白のみや 256 文字超、送信中、非対応の場合は何もしない。
    // 成功時は onRenamed を呼んで編集欄を閉じ、失敗時は入力値を保ったままエラーを表示する。
    async submit(displayName: string) {
      const abort = lifetime.current;
      if (
        !supportsRename(currentTarget) ||
        !currentTarget ||
        !provider.renameSession ||
        !abort ||
        abort.signal.aborted ||
        intent.current?.busy ||
        !displayName.trim() ||
        displayName.length > 256
      ) {
        return;
      }
      const attempt =
        intent.current?.displayName === displayName
          ? intent.current
          : {
              displayName,
              idempotencyKey: managedRequestId(),
              busy: false,
            };
      intent.current = attempt;
      attempt.busy = true;
      setEditor((current) =>
        current ? { value: displayName, busy: true } : undefined,
      );
      try {
        const result = await provider.renameSession(
          currentTarget.sessionId,
          displayName,
          {
            clientId,
            idempotencyKey: attempt.idempotencyKey,
            signal: abort.signal,
          },
        );
        if (abort.signal.aborted) return;
        onRenamed(currentTarget.sessionId, result.displayName);
        setEditor(undefined);
        intent.current = undefined;
      } catch (error) {
        if (abort.signal.aborted) return;
        setEditor((current) =>
          current
            ? {
                value: current.value,
                busy: false,
                error: error instanceof Error ? error.message : String(error),
              }
            : undefined,
        );
      } finally {
        attempt.busy = false;
      }
    },
  };
}
