// 【補足】このファイルの役割: Managed（サーバー管理型エージェント）画面の小さな状態ユーティリティ集。
// - managedRequestId: 冪等キー（idempotencyKey）やリクエスト ID 用の一意な ID を生成
//   （use-managed-chat-controller.ts、use-managed-approval-change.ts など多数から呼ばれる）
// - getManagedClientId: ブラウザごとに安定したクライアント ID を localStorage に保持
//   （ManagedSessionsPage.tsx、ManagedMcpManagerPage.tsx などから呼ばれる）
// - managedSelectionFromUrl / managedSelectionFromRoute / hasManagedLocalTarget / saveManagedSelection:
//   URL クエリ（`managed=1`, `managedSession=...`）で Managed 画面とローカル（デーモン）画面の
//   どちらを表示するかを決める・保存する（App.tsx、WorkspaceSessionProvider.tsx から呼ばれる）
import { randomUUID } from '../../utils/random-uuid.js';
export function managedRequestId(): string {
  return `managed_${randomUUID()}`;
}

// 【補足】localStorage が使えない環境向けのメモリ内フォールバック（ページを開いている間だけ有効）。
const clientIds = new Map<string, string>();

// 【補足】baseUrl（接続先サーバー）ごとにクライアント ID を 1 つ割り当てて返す。
// 手順: 1) 末尾スラッシュを除いた baseUrl からキーを作る 2) localStorage → メモリの順で既存 ID を探す
// 3) 無ければ新規生成 4) メモリと localStorage の両方に保存する。
// サーバー側でリクエストの発行元ブラウザを関連付ける（correlation）ために使われる。
// 【補足】`a || b` は a が falsy（null や空文字）なら b を使う。`??` と違い空文字も置き換える点に注意。
export function getManagedClientId(baseUrl: string): string {
  const key = `qwen-managed-client:${baseUrl.replace(/\/+$/, '')}`;
  let clientId = clientIds.get(key);
  try {
    clientId = localStorage.getItem(key) || clientId;
  } catch {
    // Storage can be disabled by the embedding host.
    // 埋め込み先のホストによってストレージが無効化されている場合がある（例外は握りつぶす）。
  }
  if (!clientId) clientId = managedRequestId();
  clientIds.set(key, clientId);
  try {
    localStorage.setItem(key, clientId);
  } catch {
    // Keep the correlation stable for this page lifetime.
    // 保存できなくても、少なくともこのページが開いている間は同じ ID で関連付けを維持する。
  }
  return clientId;
}

// 【補足】現在の URL のクエリパラメーターから Managed 画面の表示可否と対象セッション ID を読む。
// `managed=1` なら常に表示、`managed` パラメーターが無ければ defaultOpen に従う。
// `typeof window === 'undefined'` は SSR やテストなどブラウザ以外の環境での安全策。
export function managedSelectionFromUrl(defaultOpen = false): {
  open: boolean;
  sessionId?: string;
} {
  if (typeof window === 'undefined') return { open: false };
  const params = new URLSearchParams(window.location.search);
  return {
    open:
      params.get('managed') === '1' || (defaultOpen && !params.has('managed')),
    sessionId: params.get('managedSession') || undefined,
  };
}

/**
 * The managed view is selected by the URL contract App applies at mount:
 * `managed=1` always, or no `managed` param on a page that defaults to the
 * managed home (anything but a chat page with an explicit session target).
 * `managed=0` and every explicit local session target keep the daemon view.
 *
 * Keep this rule in one place: `WorkspaceSessionProvider` sits above `App` and
 * wraps both branches, so it must classify the view like App does. The two
 * call sites deliberately pass different local-target operands: the provider
 * passes the props-derived `hasManagedLocalTarget`, while App passes its
 * `StandaloneContext` flag (the standalone embedding gates App in only for
 * local targets, and the managed-only shell defaults to the managed home).
 * Every in-tree entry point supplies `urlNavigation`, so the route arm wins
 * and the operands agree; a route-less host that mounts App directly with a
 * session id but no standalone context can still split the classification,
 * which is a known limitation of that embedding shape, not a parity claim.
 *
 * 日本語
 * Managed ビューを表示するかどうかは、App がマウント時に適用する URL の取り決めで決まる:
 * `managed=1` なら常に表示、または `managed` パラメーターが無く、かつ既定で Managed ホームを
 * 表示するページ（明示的なセッション指定付きのチャットページ以外すべて）であれば表示する。
 * `managed=0` や、ローカルセッションを明示的に指定している場合はデーモン（ローカル）ビューのままにする。
 *
 * このルールは 1 か所にまとめておくこと: `WorkspaceSessionProvider` は `App` より上位にあり
 * 両方の分岐を包んでいるため、App と同じ判定でビューを分類しなければならない。2 つの呼び出し箇所は
 * 意図的に異なる「ローカル対象」オペランドを渡している: Provider は props から導出した
 * `hasManagedLocalTarget` を、App は `StandaloneContext` のフラグを渡す（スタンドアロン埋め込みは
 * ローカル対象の場合にのみ App を通し、Managed 専用シェルは既定で Managed ホームになるため）。
 * ツリー内のすべてのエントリーポイントは `urlNavigation` を渡すので、ルート側の分岐が優先され
 * オペランドの違いは問題にならない。ただし、ルートを持たないホストがスタンドアロンコンテキスト無しで
 * セッション ID 付きの App を直接マウントすると判定が食い違い得る。これはその埋め込み形態の
 * 既知の制約であり、両者が一致すると主張しているわけではない。
 */
export function managedSelectionFromRoute(
  route: { page: string; sessionId?: string } | undefined,
  hasLocalTarget = false,
): { open: boolean; sessionId?: string } {
  // A host that drives the view only through props (`urlNavigation` omitted)
  // has no route. Fall back to its own target: an explicit local target keeps
  // the daemon view, and only a targetless host defaults to the managed home.
  //
  // 日本語
  // props だけでビューを制御するホスト（`urlNavigation` 省略）にはルートが無い。その場合は
  // ホスト自身の対象にフォールバックする: ローカル対象が明示されていればデーモンビューのまま、
  // 対象を持たないホストだけが既定で Managed ホームを表示する。
  // 【補足】ルートがある場合は「チャット以外のページ、またはセッション未指定のチャット」なら既定で Managed。
  return managedSelectionFromUrl(
    route === undefined
      ? !hasLocalTarget
      : route.page !== 'chat' || !route.sessionId,
  );
}

/**
 * An explicit local session target — a session id, a workspace reference, or a
 * session context — keeps the daemon view even when no route exists to say so
 * (a host that omits `urlNavigation`).
 *
 * 日本語
 * ローカルセッションの明示的な指定（セッション ID、ワークスペース参照、セッションコンテキストの
 * いずれか）があれば、それを示すルートが存在しなくても（`urlNavigation` を省略したホスト）
 * デーモンビューを維持する。
 * 【補足】Boolean(...) は値を真偽値に変換する（いずれかが truthy なら true）。
 */
export function hasManagedLocalTarget(props: {
  sessionId?: string;
  workspaceId?: string;
  workspaceCwd?: string;
  sessionContext?: unknown;
}): boolean {
  return Boolean(
    props.sessionId ||
      props.workspaceId ||
      props.workspaceCwd ||
      props.sessionContext,
  );
}

// 【補足】Managed 画面の表示状態と選択中セッションを URL に書き戻す。
// history.replaceState を使うため、ブラウザ履歴にエントリーを積まずにアドレスバーだけ更新される
// （リロードしても同じ画面が復元できる）。
export function saveManagedSelection(open: boolean, sessionId?: string): void {
  const url = new URL(window.location.href);
  url.searchParams.set('managed', open ? '1' : '0');
  if (sessionId) url.searchParams.set('managedSession', sessionId);
  else url.searchParams.delete('managedSession');
  window.history.replaceState(window.history.state, '', url);
}
