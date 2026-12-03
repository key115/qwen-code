// 【補足】このファイルの役割: 会話トランスクリプトからメッセージを選択削除する
// 「削除モード」の状態と操作（開始・選択切替・確定・キャンセル）を提供するフック。
// 削除対象には 2 種類ある:
//   - 永続化済みグループ: daemon の getMessageGroups()/deleteMessageGroups() で履歴ファイルから削除
//   - ローカルグループ: クライアント内だけのローカルコマンド出力（localCommandId を持つメッセージ）
// - 呼び出し元: client/components/DaemonTranscriptViewport.tsx
// - グループ化・ブロック除去の実処理: client/utils/message-deletion.ts
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import {
  useActions,
  useConnection,
  useTranscriptStore,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { Message } from '../adapters/types';
import { useInteractionBlocker } from '../interactionBlockContext';
import { useI18n } from '../i18n';
import { McpAppGeneratedUiOwnerContext } from '../mcpAppHostContext';
import {
  localMessageDeletionGroups,
  hasPendingLocalCommands,
  restoreLocalDeletionBlocks,
  removeDeletedMessageBlocks,
  messageDeletionGroups,
  type MessageDeletionGroup,
} from '../utils/message-deletion';

// 【補足】UI に渡す操作一式。active=削除モード中、busy=通信中、selected=選択中のグループ ID、
// allowed=選択可能なグループ ID、groupByMessage=メッセージ ID→グループ ID の対応表。
export interface MessageDeletionControls {
  active: boolean;
  busy: boolean;
  disabled: boolean;
  selected: ReadonlySet<string>;
  allowed: ReadonlySet<string>;
  groupByMessage: ReadonlyMap<string, string>;
  error?: string;
  confirming: boolean;
  canDelete(message: Message): boolean;
  start(message: Message): void;
  toggle(groupId: string): void;
  cancel(): void;
  setConfirming(value: boolean): void;
  submit(): void;
}

export function useMessageDeletion(
  messages: Message[],
  sessionBlocked: boolean,
  historical = false,
) {
  const generatedUiOwner = useContext(McpAppGeneratedUiOwnerContext);
  const connection = useConnection();
  const actions = useActions();
  const store = useTranscriptStore();
  const blocked =
    historical || sessionBlocked || hasPendingLocalCommands(store);
  const { client } = useWorkspace();
  const { t } = useI18n();
  const registerBlocker = useInteractionBlocker();
  // 【補足】key はワークスペース+セッションの識別子。currentKey と operation（操作の世代番号）を
  // 非同期処理の後で比較し、途中でセッション切替や別操作があれば結果を捨てる。
  const key = `${connection.workspaceCwd}:${connection.sessionId}`;
  const currentKey = useRef(key);
  currentKey.current = key;
  const [selection, setSelection] = useState<{
    key: string;
    snapshot: string;
    groups: MessageDeletionGroup[];
    allowed: Set<string>;
    selected: Set<string>;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const operation = useRef(0);
  const active = selection?.key === key;
  const supported =
    connection.capabilities?.features.includes('session_message_deletion') ===
      true && connection.status === 'connected';
  const localGroups = useMemo(
    () => localMessageDeletionGroups(messages),
    [messages],
  );
  const groupByMessage = useMemo(
    () =>
      messageDeletionGroups(
        messages,
        active ? [...selection.groups, ...localGroups] : localGroups,
      ),
    [messages, active, selection, localGroups],
  );

  // 【補足】セッション切替や履歴表示モードの変化で削除モードを完全にリセットする。
  useEffect(() => {
    operation.current += 1;
    setSelection(undefined);
    setBusy(false);
    setError(undefined);
    setConfirming(false);
  }, [key, historical]);
  // 【補足】削除モード中/通信中は他の操作をブロックする。registerBlocker() は解除関数を返し、
  // それが effect のクリーンアップとして呼ばれる。
  useEffect(
    () => (active || busy ? registerBlocker() : undefined),
    [active, busy, registerBlocker],
  );
  // 【補足】選択中にトランスクリプトの再読み込みが始まったら、選択内容が古くなるので
  // 削除モードを抜けて「競合」エラーを表示する。
  useEffect(() => {
    if (!active || busy || !connection.loadingTranscript) return;
    operation.current += 1;
    setSelection(undefined);
    setConfirming(false);
    setError(t('messageDelete.conflict'));
  }, [active, busy, connection.loadingTranscript, t]);

  // 【補足】daemon が削除機能に非対応で、ローカルグループも無いなら機能自体を提供しない。
  // （フックの呼び出しはすべてこの早期 return より前にあるので、React のフック規則は守られている）
  if (!supported && localGroups.length === 0) return undefined;
  // 【補足】DaemonHttpError のレスポンス本文の code を i18n メッセージキーに変換する。
  const failureMessage = (cause: unknown) => {
    const code =
      cause instanceof DaemonHttpError
        ? (cause.body as { code?: string } | undefined)?.code
        : undefined;
    return t(
      code === 'unsupported_operation' ||
        code === 'session_message_deletion_unsupported'
        ? 'messageDelete.unsupported'
        : code === 'session_busy'
          ? 'messageDelete.busy'
          : code === 'message_history_invalid'
            ? 'messageDelete.invalidHistory'
            : 'messageDelete.failed',
    );
  };
  const cancel = () => {
    if (busy) return;
    operation.current += 1;
    setSelection(undefined);
    setError(undefined);
    setConfirming(false);
  };
  // 【補足】削除モード開始: daemon から削除可能グループの一覧（とスナップショット ID）を取得し、
  // 押されたメッセージが属するグループを初期選択にする。ローカルコマンドのメッセージなら
  // 取得失敗を無視してローカルグループだけで続行する。
  const start = async (message: Message) => {
    if (blocked || hasPendingLocalCommands(store) || busy || active) return;
    const token = ++operation.current;
    setBusy(true);
    setError(undefined);
    try {
      const catalog =
        supported && connection.sessionId
          ? await client
              .getMessageGroups(connection.sessionId)
              .catch((cause: unknown) => {
                if (message.localCommandId) return { snapshot: '', groups: [] };
                throw cause;
              })
          : { snapshot: '', groups: [] };
      if (currentKey.current !== key || token !== operation.current) return;
      const mapping = messageDeletionGroups(messages, [
        ...catalog.groups,
        ...localGroups,
      ]);
      const groupId = mapping.get(message.id);
      if (!groupId) {
        setError(t('messageDelete.unavailable'));
        return;
      }
      const allowed = new Set(
        [...catalog.groups, ...localGroups].map((group) => group.id),
      );
      setSelection({ key, ...catalog, selected: new Set([groupId]), allowed });
    } catch (cause) {
      if (currentKey.current === key && token === operation.current)
        setError(failureMessage(cause));
    } finally {
      if (currentKey.current === key && token === operation.current)
        setBusy(false);
    }
  };
  // 【補足】削除の確定手順:
  // 1) 選択を永続化グループ（persisted）とローカルのみのブロック ID（localIds）に分ける
  // 2) 永続化グループを daemon で削除（snapshot で一覧取得時からの変更を検出）。
  //    「永続化は済んだがコンテキスト再構築不可」のエラーは reopenRequired として続行
  // 3) MCP App が生成した UI の所有者に削除を通知して無効化
  // 4) ローカルブロックをストアから除去し、削除モードを終了
  // 5) 永続化グループのブロックを除去後、セッションを再読み込みし、
  //    ローカルブロック（リロードで消える）を復元する
  // message_groups_conflict は他で履歴が変わった場合で、選択を破棄して競合を表示する。
  const submit = async () => {
    if (
      !active ||
      blocked ||
      hasPendingLocalCommands(store) ||
      busy ||
      selection.selected.size === 0
    )
      return;
    const token = ++operation.current;
    setBusy(true);
    setError(undefined);
    let reopenRequired = false;
    let deleted = false;
    try {
      const persisted = selection.groups.filter((group) =>
        selection.selected.has(group.id),
      );
      const before = store.getSnapshot();
      const localIds = new Set(
        messages
          .filter(
            (message) =>
              selection.selected.has(groupByMessage.get(message.id) ?? '') &&
              !persisted.some(
                (group) => group.id === groupByMessage.get(message.id),
              ),
          )
          .flatMap((message) => [
            message.id,
            ...(message.sourceBlockIds ?? []),
          ]),
      );
      if (persisted.length > 0 && connection.sessionId) {
        try {
          await client.deleteMessageGroups(
            connection.sessionId,
            selection.snapshot,
            persisted.map((group) => group.id),
            connection.clientId,
          );
        } catch (cause) {
          const body =
            cause instanceof DaemonHttpError
              ? (cause.body as
                  | { code?: string; persisted?: boolean }
                  | undefined)
              : undefined;
          if (
            body?.code !== 'message_deletion_context_unavailable' ||
            body.persisted !== true
          )
            throw cause;
          reopenRequired = true;
        }
      }
      deleted = true;
      if (generatedUiOwner && connection.sessionId && persisted.length > 0) {
        generatedUiOwner.invalidate({
          scopeId: generatedUiOwner.scopeId,
          sessionId: connection.sessionId,
          reason: 'deleted',
        });
      }
      if (currentKey.current !== key || token !== operation.current) return;
      if (localIds.size > 0) {
        const snapshot = store.getSnapshot();
        store.reset({
          ...snapshot,
          blocks: snapshot.blocks.filter((block) => !localIds.has(block.id)),
          retainedBytes: undefined,
          activeUserBlockId: undefined,
        });
      }
      setConfirming(false);
      setSelection(undefined);
      if (persisted.length > 0) {
        const retained = before.blocks.filter(
          (block) => !localIds.has(block.id),
        );
        removeDeletedMessageBlocks(
          store,
          persisted.map((group) => group.id),
          persisted.flatMap((group) => [
            ...(group.promptIds ?? []),
            ...(group.promptId ? [group.promptId] : []),
          ]),
        );
        try {
          await actions.reloadSession(new AbortController().signal);
        } finally {
          if (currentKey.current === key && token === operation.current)
            restoreLocalDeletionBlocks(store, retained);
        }
      }
      if (reopenRequired) setError(t('messageDelete.reopenRequired'));
    } catch (cause) {
      if (currentKey.current === key && token === operation.current) {
        setConfirming(false);
        const body =
          cause instanceof DaemonHttpError
            ? (cause.body as { code?: string } | undefined)
            : undefined;
        if (body?.code === 'message_groups_conflict') {
          setSelection(undefined);
          setError(t('messageDelete.conflict'));
        } else
          setError(
            reopenRequired
              ? t('messageDelete.reopenRequired')
              : deleted
                ? t('messageDelete.reloadFailed')
                : failureMessage(cause),
          );
      }
    } finally {
      if (currentKey.current === key && token === operation.current)
        setBusy(false);
    }
  };
  return {
    active,
    busy,
    disabled: busy || blocked,
    groupByMessage,
    error,
    confirming,
    selected: active ? selection.selected : new Set<string>(),
    allowed: active ? selection.allowed : new Set<string>(),
    canDelete: (message) => supported || !!message.localCommandId,
    start: (message) => {
      void start(message);
    },
    toggle: (id) => {
      if (blocked || busy) return;
      setSelection((current) => {
        if (!current?.allowed.has(id)) return current;
        const selected = new Set(current.selected);
        if (selected.has(id)) selected.delete(id);
        else selected.add(id);
        return { ...current, selected };
      });
    },
    cancel,
    setConfirming,
    submit: () => {
      void submit();
    },
  } satisfies MessageDeletionControls;
  // 【補足】`satisfies` は「型に適合するか検査するが、推論された型はそのまま保つ」TypeScript の構文。
  // Java の明示的な型宣言と違い、戻り値の型を MessageDeletionControls に広げない。
}
