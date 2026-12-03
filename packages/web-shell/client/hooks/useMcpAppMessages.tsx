// 【補足】このファイルの役割: MCP App（MCP サーバーが提供する埋め込み UI）が
// 「このテキストをチャットに送信したい」と要求したとき（MCP Apps の ui/message 相当）、
// ユーザーに確認ダイアログを出し、承認されたらセッションにプロンプトとして送信するフック。
// 要求ごとに状態遷移（phase）を管理し、結果を MCP App 側へ Promise で返す。
// - 呼び出し元: client/App.tsx（useMcpAppMessages）
// - 要求の型・定数: client/mcpAppHostContext.ts（McpAppMessages.requestMessage）
// - 受理/拒否の判定: client/utils/promptAdmission
// 組み込みの Generated UI App が送るパラメーターメッセージだけは確認を省略して直接送信する。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import {
  GENERATED_UI_CONTEXT_TAG_KIND,
  generatedUiContextTagId,
  MCP_APP_MESSAGE_ERROR_META,
  MCP_APP_MESSAGE_REVIEW_META,
  type McpAppMessageRequest,
  type McpAppMessages,
} from '../mcpAppHostContext';
import type { DaemonSessionOwnerSnapshot } from '../daemon/session/types';
import {
  isMcpAppPromptAdmissionRejected,
  PromptDispatchCancelledError,
} from '../utils/promptAdmission';
import { getTranslator, useI18n } from '../i18n';
import { Button } from '../components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog';

export interface McpAppPromptSubmission {
  /** Shows the message as a labelled reference in the transcript. （メッセージをトランスクリプト上でラベル付きの参照として表示する） */
  inputAnnotations?: DaemonInputAnnotation[];
  signal: AbortSignal;
  isCurrent(): boolean;
  onDispatched(): void;
  onAdmitted(admission: { promptId: string }): void;
}

interface MessageHost {
  enabled: boolean;
  sessionId?: string;
  clientId?: string;
  captureOwner(): DaemonSessionOwnerSnapshot;
  submit(text: string, options: McpAppPromptSubmission): Promise<unknown>;
  /** The host's translator; the hook runs outside its I18nProvider. （ホストの翻訳関数。このフックは I18nProvider の外で動くため渡してもらう） */
  translate?: ReturnType<typeof getTranslator>;
}

// 【補足】要求の状態遷移:
// reviewing（確認ダイアログ表示中）→ preparing（送信準備中）→ dispatched（daemon へ送信済み）
// → accepted（受理された）。途中で cancelled（取消）/expired（90 秒でタイムアウト）/
// failed（失敗）に分岐する。unknown は送信後に応答を待てなくなり、受理されたか不明な状態。
type Phase =
  | 'reviewing'
  | 'preparing'
  | 'dispatched'
  | 'accepted'
  | 'cancelled'
  | 'expired'
  | 'failed'
  | 'unknown';

interface Review extends McpAppMessageRequest {
  sessionId: string;
  clientId: string;
  phase: Phase;
  /**
   * Built-in Generated UI parameter messages are sent by the card's own
   * explicit action, carry only captured values and show in the transcript
   * as a labelled reference, so they skip the review dialog.
   *
   * 日本語
   * 組み込みの Generated UI のパラメーターメッセージは、カード自身の明示的な操作で送られ、
   * 取り込んだ値だけを含み、トランスクリプトにはラベル付き参照として表示されるので、
   * 確認ダイアログを省略する。
   */
  direct?: { inputAnnotations: DaemonInputAnnotation[] };
  promptId?: string;
  error?: string;
}

// 【補足】進行中の要求の内部表現。finish（状態確定）・settle（MCP App への Promise 解決）・
// startTimeout（90 秒タイマー開始）・cleanup（タイマー/リスナー解除）を持つ。
interface Pending extends Review {
  controller: AbortController;
  owner: DaemonSessionOwnerSnapshot;
  finish(phase: Phase, error?: string): void;
  settle(): void;
  startTimeout(): void;
  cleanup(): void;
}

// 【補足】まだ結果が確定していない状態（確認中・準備中・送信済み）なら true。
function isPending(phase: Phase): boolean {
  return ['reviewing', 'preparing', 'dispatched'].includes(phase);
}

export function useMcpAppMessages(host: MessageHost) {
  const hostRef = useRef(host);
  hostRef.current = host;
  const pendingRef = useRef<Pending | undefined>(undefined);
  const mountedRef = useRef(true);
  const [review, setReview] = useState<Review>();
  const sendRef = useRef<() => void>(() => undefined);

  // 【補足】要求を受けた時点のセッション/クライアント/所有者が今も有効かを確認する。
  // セッション切替などで無効になった要求は送信してはならない（別セッションへの誤送信防止）。
  const isOwnerCurrent = useCallback((request: Pending) => {
    const current = hostRef.current;
    return (
      mountedRef.current &&
      current.enabled &&
      current.sessionId === request.sessionId &&
      current.clientId === request.clientId &&
      request.owner.isCurrent()
    );
  }, []);

  // 【補足】MCP App から呼ばれる入口。手順:
  // 1) 無効・中断済み・前の要求が未完了なら即座にエラー結果を返す（同時に 1 件のみ）
  // 2) Pending を作り、90 秒タイムアウトと呼び出し元の中断シグナルを監視する
  //    （AbortSignal.any で呼び出し元とこちらの AbortController を合成）
  // 3) Generated UI のパラメーターメッセージなら参照注釈を付けて確認なしで送信
  // 4) それ以外は確認ダイアログを表示（review 状態を設定）し、ユーザーの操作を待つ
  const requestMessage = useCallback(
    (
      input: McpAppMessageRequest,
    ): ReturnType<McpAppMessages['requestMessage']> => {
      const current = hostRef.current;
      const previous = pendingRef.current;
      if (
        !mountedRef.current ||
        !current.enabled ||
        !current.sessionId ||
        !current.clientId ||
        input.signal.aborted ||
        (previous &&
          (isPending(previous.phase) || previous.phase === 'unknown'))
      ) {
        // Refused before review: nothing was sent.
        // 確認前に拒否した: 何も送信していない。
        return Promise.resolve({
          isError: true,
          _meta: {
            [MCP_APP_MESSAGE_REVIEW_META]: input.signal.aborted
              ? 'cancelled'
              : 'failed',
          },
        });
      }
      return new Promise((resolve) => {
        const controller = new AbortController();
        const signal = AbortSignal.any([input.signal, controller.signal]);
        const abort = () => {
          request.finish(
            request.phase === 'dispatched' || request.phase === 'unknown'
              ? 'unknown'
              : 'cancelled',
          );
          request.settle();
          // A direct send has no dialog to dismiss: once the App stops
          // waiting, its own warning asks the user to check the session.
          // 直接送信には閉じるべきダイアログが無い: App が待つのをやめた後は、
          // App 自身の警告がユーザーにセッションの確認を促す。
          if (request.direct && pendingRef.current === request) {
            pendingRef.current = undefined;
            if (mountedRef.current) setReview(undefined);
          }
        };
        let timeout: ReturnType<typeof setTimeout>;
        const request: Pending = {
          ...input,
          signal,
          controller,
          sessionId: current.sessionId!,
          clientId: current.clientId!,
          owner: current.captureOwner(),
          phase: 'reviewing',
          startTimeout: () => {
            clearTimeout(timeout);
            timeout = setTimeout(() => {
              request.finish(
                request.phase === 'dispatched' ? 'unknown' : 'expired',
              );
              controller.abort();
            }, 90_000);
          },
          cleanup: () => {
            clearTimeout(timeout);
            input.signal.removeEventListener('abort', abort);
          },
          settle: () => {
            request.cleanup();
            resolve(
              request.phase === 'accepted'
                ? {}
                : request.phase === 'cancelled' ||
                    request.phase === 'expired' ||
                    request.phase === 'failed'
                  ? // None of these was accepted, so the App can say nothing
                    // was sent; a failure also carries its reason.
                    // いずれも受理されていないので、App は「何も送信されなかった」と表示できる。
                    // 失敗の場合は理由も添える。
                    {
                      isError: true,
                      _meta: {
                        [MCP_APP_MESSAGE_REVIEW_META]: request.phase,
                        ...(request.phase === 'failed' && request.error
                          ? { [MCP_APP_MESSAGE_ERROR_META]: request.error }
                          : {}),
                      },
                    }
                  : { isError: true },
            );
          },
          finish: (phase, error) => {
            if (!isPending(request.phase) && request.phase !== 'unknown')
              return;
            clearTimeout(timeout);
            request.phase = phase;
            request.error = error;
            if (mountedRef.current && pendingRef.current === request) {
              setReview({ ...request });
            }
            if (phase !== 'unknown') request.settle();
            if (request.direct && phase !== 'unknown') {
              // No dialog to close: free the slot for the next request.
              // 閉じるダイアログが無いので、次の要求のために枠を空ける。
              if (pendingRef.current === request)
                pendingRef.current = undefined;
              if (mountedRef.current) setReview(undefined);
            }
          },
        };
        pendingRef.current = request;
        request.startTimeout();
        input.signal.addEventListener('abort', abort, { once: true });
        if (!isOwnerCurrent(request)) {
          request.finish('cancelled');
          controller.abort();
          return;
        }
        const parameters = readGeneratedUiParameters(input);
        if (parameters) {
          const reference = {
            id: generatedUiContextTagId(parameters.documentId),
            kind: GENERATED_UI_CONTEXT_TAG_KIND,
            // References with a kind display their value.
            // kind を持つ参照は value を表示する。
            value: (hostRef.current.translate ?? getTranslator('en'))(
              'mcpApp.generatedUi.contextTag',
              { title: parameters.title },
            ),
            serialized: input.text,
          };
          request.direct = {
            inputAnnotations: [
              {
                type: 'reference',
                start: 0,
                end: input.text.length,
                text: input.text,
                reference,
              },
            ],
          };
          setReview({ ...request });
          sendRef.current();
          return;
        }
        setReview({ ...request });
      });
    },
    [isOwnerCurrent],
  );

  // 【補足】依存配列なしの effect なので毎回の描画後に実行される。
  // セッション切替などで所有者が変わったら、進行中の要求を取り消す。
  useEffect(() => {
    const request = pendingRef.current;
    if (request && isPending(request.phase) && !isOwnerCurrent(request)) {
      request.finish(request.phase === 'dispatched' ? 'unknown' : 'cancelled');
      request.controller.abort();
    }
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const request = pendingRef.current;
      if (request) {
        request.finish(
          request.phase === 'dispatched' || request.phase === 'unknown'
            ? 'unknown'
            : 'cancelled',
        );
        request.settle();
        request.controller.abort();
      }
    };
  }, []);

  // 【補足】確認ダイアログの「送信」ボタン（または直接送信）で呼ばれる。
  // preparing → host.submit() → onDispatched で dispatched → onAdmitted で accepted。
  // 例外の種類と現在の phase から cancelled / unknown / failed を決める:
  // 送信後（dispatched）の失敗は、daemon 側で実行された可能性があるため unknown とする。
  // Promise.resolve().then() で開始を次のマイクロタスクに遅らせている。
  const send = useCallback(() => {
    const request = pendingRef.current;
    if (!request || request.phase !== 'reviewing') return;
    const isCurrent = () =>
      pendingRef.current === request &&
      !request.signal.aborted &&
      isOwnerCurrent(request);
    if (!isCurrent()) {
      request.finish('cancelled');
      request.controller.abort();
      return;
    }
    request.phase = 'preparing';
    request.startTimeout();
    setReview({ ...request });
    void Promise.resolve()
      .then(() => {
        if (!isCurrent()) throw new DOMException('Cancelled', 'AbortError');
        return hostRef.current.submit(request.text, {
          ...(request.direct
            ? { inputAnnotations: request.direct.inputAnnotations }
            : {}),
          signal: request.signal,
          isCurrent,
          onDispatched: () => {
            if (!isCurrent()) throw new DOMException('Cancelled', 'AbortError');
            request.phase = 'dispatched';
            if (mountedRef.current) setReview({ ...request });
          },
          onAdmitted: ({ promptId }) => {
            if (!promptId) return;
            request.promptId = promptId;
            request.finish('accepted');
          },
        });
      })
      .then(() => {
        if (isPending(request.phase)) {
          request.finish(
            request.phase === 'dispatched' ? 'unknown' : 'cancelled',
          );
        }
        request.settle();
      })
      .catch((error: unknown) => {
        request.finish(
          error instanceof PromptDispatchCancelledError ||
            (request.phase === 'preparing' &&
              error instanceof Error &&
              error.name === 'AbortError')
            ? 'cancelled'
            : (request.phase === 'dispatched' || request.phase === 'unknown') &&
                !isMcpAppPromptAdmissionRejected(error)
              ? 'unknown'
              : 'failed',
          error instanceof Error ? error.message : undefined,
        );
        request.settle();
      });
  }, [isOwnerCurrent]);
  sendRef.current = send;
  // 【補足】requestMessage は send より前に定義されているので、ref 経由で send を呼ぶ。

  // 【補足】ダイアログを閉じる。送信済み（dispatched）なら「待つのをやめる」だけで結果は unknown。
  const close = useCallback(() => {
    const request = pendingRef.current;
    if (request?.phase === 'dispatched') {
      request.finish('unknown');
      request.controller.abort();
      return;
    }
    if (request && isPending(request.phase)) {
      request.finish('cancelled');
      request.controller.abort();
    }
    pendingRef.current = undefined;
    setReview(undefined);
  }, []);

  const context = useMemo<McpAppMessages | undefined>(
    () =>
      host.sessionId && host.clientId
        ? { sessionId: host.sessionId, requestMessage }
        : undefined,
    [host.sessionId, host.clientId, requestMessage],
  );

  return {
    context,
    review:
      review && !review.direct ? (
        <McpAppMessageReview review={review} onSend={send} onClose={close} />
      ) : null,
  };
}

interface GeneratedUiParameters {
  title: string;
  documentId: string;
}

/**
 * Recognizes the parameter message the built-in Generated UI App sends for
 * its explicit continue action. Any other message keeps the review dialog.
 *
 * 日本語
 * 組み込みの Generated UI App が明示的な「続行」操作で送るパラメーターメッセージを認識する。
 * それ以外のメッセージは確認ダイアログを経由する。
 * 【補足】テキスト中の最初の "\n{" 以降を JSON として解析し、
 * kind が 'qwen.generated-ui.parameters' で title と snapshot.documentId を持つ場合だけ一致とする。
 */
export function readGeneratedUiParameters(
  review: Pick<McpAppMessageRequest, 'requiredFeature' | 'text'>,
): GeneratedUiParameters | undefined {
  if (review.requiredFeature !== 'generated-ui') return undefined;
  const start = review.text.indexOf('\n{');
  if (start < 0) return undefined;
  let message: unknown;
  try {
    message = JSON.parse(review.text.slice(start + 1));
  } catch {
    return undefined;
  }
  if (!message || typeof message !== 'object') return undefined;
  const { kind, title, snapshot } = message as Record<string, unknown>;
  const documentId =
    snapshot && typeof snapshot === 'object'
      ? (snapshot as Record<string, unknown>)['documentId']
      : undefined;
  if (
    kind !== 'qwen.generated-ui.parameters' ||
    typeof title !== 'string' ||
    typeof documentId !== 'string' ||
    !documentId
  ) {
    return undefined;
  }
  return { title, documentId };
}

// 【補足】確認ダイアログ本体。送信元サーバー・リソース URI・セッション、送信予定のテキスト、
// 現在の状態を表示する。ボタン文言は phase に応じて「待つのをやめる/キャンセル/閉じる」に変わる。
function McpAppMessageReview({
  review,
  onSend,
  onClose,
}: {
  review: Review;
  onSend(): void;
  onClose(): void;
}) {
  const { t } = useI18n();
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-xl" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{t('mcpApp.message.title')}</DialogTitle>
          <DialogDescription>
            {t('mcpApp.message.description')}
          </DialogDescription>
        </DialogHeader>
        <dl className="grid gap-1 break-all text-xs text-muted-foreground">
          <div>
            {t('mcpApp.message.server')}: {review.serverName}
          </div>
          <div>
            {t('mcpApp.message.resource')}: {review.resourceUri}
          </div>
          <div>
            {t('mcpApp.message.session')}: {review.sessionId}
          </div>
        </dl>
        <pre
          className="max-h-[40vh] overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted p-3 text-sm"
          tabIndex={0}
        >
          {review.text}
        </pre>
        <p role="status">{t(`mcpApp.message.${review.phase}`)}</p>
        {review.promptId && (
          <p className="break-all text-xs text-muted-foreground">
            {t('mcpApp.message.receipt')}: {review.promptId}
          </p>
        )}
        {review.error && review.phase === 'failed' && (
          <p className="break-words text-sm">{review.error}</p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t(
              review.phase === 'dispatched'
                ? 'mcpApp.message.stopWaiting'
                : isPending(review.phase)
                  ? 'common.cancel'
                  : 'common.close',
            )}
          </Button>
          {review.phase === 'reviewing' && (
            <Button onClick={onSend}>{t('mcpApp.message.send')}</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
