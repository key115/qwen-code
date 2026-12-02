import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonWorkspaceHooksStatus } from '@qwen-code/sdk/daemon';
import {
  useOptionalWorkspace,
  useWorkspaceEventSignals,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useDaemonAvailability } from '../daemon/availability-context.js';
import type { PermissionRequest } from '../adapters/types';
import { useI18n } from '../i18n';
import { ToolApproval } from './messages/ToolApproval';

// 【補足】このファイルの役割: ワークスペースの `.qwen/settings.json` に未承認のプロジェクトフック
// （hooks: ツール実行前後などに任意コマンドを走らせる設定）がある場合に、承認/拒否を求めるカード。
// デーモンの workspaceHooks() で状態を取得し、approveWorkspaceHooks() で決定を送る。
// 主な呼び出し元: client/App.tsx（チャット画面の承認オーバーレイ枠。ツール承認待ちが無いときだけ表示）。
// 表示 UI は components/messages/ToolApproval.tsx を流用する。
// セキュリティ上の要点: 信頼してよいか（任意コマンド実行を許すか）の判断なので、
// 自動応答されうるセッションの権限プロンプトではなく、ユーザーの明示操作でのみ承認される。

// 【補足】承認待ちの間だけ 30 秒ごとに状態を再取得するポーリング間隔（`30_000` の `_` は桁区切り）。
const POLL_INTERVAL_MS = 30_000;

/**
 * The Web Shell counterpart of the TUI project-hooks approval dialog: when
 * the workspace's `.qwen/settings.json` declares hooks that have not been
 * approved, they stay withheld and the shared ToolApproval card asks for an
 * explicit decision, in the same slot and style as tool approvals.
 * Deliberately not a session permission prompt — automation clients
 * auto-answer those; a trust decision must be a user act.
 *
 * 日本語
 * TUI のプロジェクトフック承認ダイアログに相当する Web Shell 版。ワークスペースの
 * `.qwen/settings.json` が未承認のフックを宣言している場合、それらは保留（実行されない）のままとなり、
 * 共通の ToolApproval カードが、ツール承認と同じ枠・同じ見た目で明示的な決定を求める。
 * あえてセッションの権限プロンプトにはしていない。自動化クライアントはそれらに自動応答するが、
 * 信頼の判断はユーザー自身の行為でなければならないため。
 */
export function ProjectHooksApprovalCard({
  onActiveChange,
}: {
  /** Reports whether the card owns the approval slot, so the host treats
   * the composer as dormant exactly like a tool approval overlay.
   * （カードが承認枠を占有しているかを報告する。これによりホストは、ツール承認オーバーレイと
   * 全く同様に入力欄（composer）を休止状態として扱う） */
  onActiveChange?: (active: boolean) => void;
} = {}) {
  const workspace = useOptionalWorkspace();
  const available = useDaemonAvailability() === 'available';
  const signals = useWorkspaceEventSignals();
  const { t } = useI18n();
  // 【補足】状態: status=デーモンから取得したフック承認状態、busy=決定送信中、
  // dismissedHash=Escape で先送りしたブロックのハッシュ（どのワークスペース/設定版で先送りしたかも保持）、
  // decisionError=決定の送信失敗。requestIdRef は古いリクエストの応答で最新状態を上書きしないための連番。
  const [status, setStatus] = useState<DaemonWorkspaceHooksStatus>();
  const [busy, setBusy] = useState(false);
  const [dismissedHash, setDismissedHash] = useState<{
    identity: string;
    hash: string;
  }>();
  const [decisionError, setDecisionError] = useState(false);
  const requestIdRef = useRef(0);
  const client = workspace?.client;
  const workspaceCwd = workspace?.workspaceCwd;
  const settingsVersion = signals?.settingsVersion;
  // Defer is keyed by workspace identity at read time, so no reset effect
  // can race the dismiss and resurrect the card.
  // 先送り（defer）は読み取り時点のワークスペース識別子をキーにしているので、
  // リセット用の effect が先送り操作と競合してカードを復活させることはない。
  // 【補足】identity（cwd と設定バージョン）が変われば dismissedHash は自動的に無効扱いになる。
  const identity = `${workspaceCwd ?? ''}|${settingsVersion ?? 0}`;
  const deferred =
    dismissedHash !== undefined && dismissedHash.identity === identity
      ? dismissedHash.hash
      : undefined;

  // 【補足】デーモンからフック承認状態を取得する。cwd 指定があればそのワークスペース用ハンドルを使う。
  // 発行時の requestId が最新のときだけ結果を反映する（遅れて返った古い応答を捨てる）。
  const refresh = useCallback(async () => {
    if (!client || !available) return;
    const requestId = ++requestIdRef.current;
    try {
      const handle = workspaceCwd
        ? client.workspaceByCwd(workspaceCwd)
        : client;
      const next = await handle.workspaceHooks();
      if (requestId === requestIdRef.current) setStatus(next);
    } catch {
      // Older daemons lack the route; the card stays hidden.
      // 古いデーモンにはこのルートが無いため、カードは非表示のままにする。
      if (requestId === requestIdRef.current) setStatus(undefined);
    }
  }, [client, workspaceCwd, available]);

  // 【補足】最新の refresh を ref に入れておき、effect の依存配列に refresh 自体を入れずに
  // 常に最新版を呼べるようにする（「最新コールバックを ref で保持する」React の定番パターン）。
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  // One read per mount / workspace / settings change. Keyed on identity,
  // not the refresh callback, so a decision-driven re-render never refetches.
  // マウント時・ワークスペース変更時・設定変更時に 1 回だけ読み込む。refresh コールバックではなく
  // 識別情報をキーにしているので、決定に伴う再描画で再取得が走ることはない。
  useEffect(() => {
    setStatus(undefined);
    void refreshRef.current();
  }, [client, workspaceCwd, available, settingsVersion]);

  // Poll only while a decision is pending. Once resolved (or on daemons
  // without hooks), no background reads: workspace metadata stays quiet
  // until a settings event or remount changes the answer.
  // 決定待ちの間だけポーリングする。決定済みになった後（またはフック非対応のデーモンでは）、
  // バックグラウンドでの読み込みは行わない。設定イベントか再マウントで答えが変わるまで
  // ワークスペースのメタデータへの問い合わせは発生しない。
  useEffect(() => {
    if (!client || !available || !status?.pendingApproval) return;
    const timer = setInterval(
      () => void refreshRef.current(),
      POLL_INTERVAL_MS,
    );
    return () => clearInterval(timer);
  }, [client, available, status?.pendingApproval]);

  // 【補足】承認/拒否をデーモンへ送信する。引数の型 'approve' | 'reject' は文字列リテラルのユニオン型
  // （Java の enum に近いが、実体はただの文字列）。送信後は成否に関わらず refresh() で最新状態を取り直す。
  const decide = useCallback(
    async (decision: 'approve' | 'reject') => {
      if (!client || busy) return;
      setBusy(true);
      setDecisionError(false);
      try {
        const handle = workspaceCwd
          ? client.workspaceByCwd(workspaceCwd)
          : client;
        // Echo the hash of the block this card rendered: the decision binds
        // to that exact block, and a workspace file that changed since the
        // render stays pending instead of being approved unseen.
        // このカードが描画したブロックのハッシュを送り返す。決定はその特定のブロックに紐づくので、
        // 描画後にワークスペースのファイルが変わっていた場合は、ユーザーが見ていない内容が
        // 承認されることなく保留のまま残る。
        await handle.approveWorkspaceHooks(
          decision,
          status?.pendingApprovalHash,
        );
      } catch {
        // A failed POST must not look like a recorded decision.
        // POST が失敗したのに決定が記録されたように見えてはならない。
        setDecisionError(true);
      } finally {
        await refresh();
        setBusy(false);
      }
    },
    [client, workspaceCwd, busy, refresh, status?.pendingApprovalHash],
  );

  // 【補足】ToolApproval に渡す疑似的な権限リクエストを組み立てる。承認待ちでない、または
  // Escape で先送り済みなら undefined（＝カード非表示）。本文にはフック定義の行、スコープの注記、
  // 送信失敗時のエラー文を改行で連結して入れる。
  const request = useMemo<PermissionRequest | undefined>(() => {
    if (!status?.pendingApproval) return undefined;
    // Escape defers the decision (TUI semantics): hide until the block
    // changes, never record a rejection for a habitual keypress. Daemons
    // that predate the hash field defer until remount.
    // Escape は決定を先送りする（TUI と同じ意味論）。ブロックが変わるまで非表示にし、
    // 習慣的なキー押下で拒否を記録することはない。ハッシュフィールド導入前のデーモンでは、
    // 再マウントまで先送りとなる。
    if ((status.pendingApprovalHash ?? '') === deferred) {
      return undefined;
    }
    const lines = status.pendingApprovalHooks ?? [];
    return {
      id: 'project-hooks-approval',
      toolName: 'project_hooks',
      contentIsInput: true,
      content: [
        {
          type: 'text',
          text: [
            ...lines,
            ...(lines.length > 0 ? [''] : []),
            t('hooksApproval.scopeNote'),
            ...(decisionError ? ['', t('hooksApproval.failed')] : []),
          ].join('\n'),
        },
      ],
      // Distinct ids without the generic i18n-keyed option ids so the shared
      // card keeps these decision-specific labels. Both are *_once kinds so
      // the shared safe-default logic pre-selects the reject side: a stray
      // Enter on this security gate must never grant hook execution. The
      // decision itself is still persistent and hash-bound.
      // 汎用の i18n キー付きオプション ID とは別の ID を使い、共通カードがこの決定専用のラベルを
      // そのまま表示するようにする。どちらも *_once 種別にしているので、共通の安全側デフォルト処理が
      // 拒否側を事前選択する。このセキュリティ上の関門では、うっかり Enter を押しても
      // フック実行が許可されてはならないため。なお決定自体は（*_once という名前に反して）永続的で、
      // ハッシュに紐づく。
      options: [
        {
          id: 'hooks_approve',
          label: t('hooksApproval.approve'),
          kind: 'allow_once',
        },
        {
          id: 'hooks_reject',
          label: t('hooksApproval.reject'),
          kind: 'reject_once',
        },
      ],
    };
  }, [status, t, deferred, decisionError]);

  // 【補足】カード表示中かどうかを親（App.tsx）へ通知し、入力欄を隠させる。
  // アンマウント時は false を通知して入力欄を復帰させる。
  const active = request !== undefined;
  useEffect(() => {
    onActiveChange?.(active);
    return () => onActiveChange?.(false);
  }, [active, onActiveChange]);

  // 【補足】onDismiss（Escape）では拒否を送らず、現在のハッシュを先送り済みとして記録するだけ。
  // onConfirm では選択されたオプション ID から approve / reject を決めて送信する。
  if (!request) return null;
  return (
    <div data-testid="project-hooks-approval-card">
      <ToolApproval
        request={request}
        variant="floating"
        disabled={busy}
        escapeDismisses
        onDismiss={() =>
          setDismissedHash({
            identity,
            hash: status?.pendingApprovalHash ?? '',
          })
        }
        onConfirm={(_id, selectedOption) =>
          decide(selectedOption === 'hooks_approve' ? 'approve' : 'reject')
        }
      />
    </div>
  );
}
