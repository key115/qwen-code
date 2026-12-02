/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Agents ページの「ランタイムを追加（Add runtime）」ダイアログと、その周辺の純粋関数。
// 他のマシン（コンピューター）をこのワークスペースの実行環境（ランタイム = Agent Host）として参加させる 3 つの方法を提供する:
//   1. command:  参加用トークン付きの 1 行コマンド（`qwen serve --join <link>`）を生成し、相手マシンで実行してもらう。
//   2. existing: 既に起動しているリモートデーモンのアドレスとトークンを入力し、こちらから接続させる（hosts/remote-connect）。
//   3. join:     逆にこのデーモン自身が別のコーディネーター（coordinator）へランタイムとして参加する（hosts/connect）。
// 参加完了の検知は専用通知ではなく、ロスターのポーリング（./agents-route.tsx の refresh）で runtimes が更新されることで行う。
// - 呼び出し元: ./ThreadsPage.tsx（<AddRuntimeDialog ... />）、./agents-route.tsx（connectExistingWith / joinCoordinatorWith）。
// - 参加リンクの書式は packages/cli/src/serve/agent-host-join.ts の parseJoinLink と揃えている。
// トークンはシークレットなので、コマンドラインでは環境変数で渡す・コピー用表示にエコーしない等の配慮がある。
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { CheckCircle2, CopyIcon, LoaderCircle } from 'lucide-react';
import { isDaemonUnavailableError } from '../../daemon/availability';
import { useI18n } from '../../i18n';
import { programLabel, runtimePrograms } from './agents-view-logic';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Input } from '../ui/input';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';

// 【補足】ダイアログが必要とするランタイム情報の最小形。kind: 'local'（このデーモン自身）/ 'external'（参加した他マシン）。
export interface RuntimeSummary {
  id: string;
  kind: 'local' | 'external';
  label: string;
  provider: string;
  /** Program ids the runtime reported it can run. （ランタイムが実行可能と報告したプログラム ID） */
  programs?: readonly string[];
  status: 'online' | 'offline';
  /** The workspace it serves, on its own machine. （そのマシン上で担当しているワークスペースのパス） */
  workspaceCwd?: string;
}

// 【補足】コーディネーターが発行する参加用（enrollment）トークン。expiresAt は有効期限（ミリ秒のエポック時刻）。
// replacementHostId は既存ランタイムの「置き換え」用に発行された場合の新ホスト ID。
export interface JoinToken {
  token: string;
  workspaceId: string;
  expiresAt: number;
  replacementHostId?: string;
}

// 【補足】「アドレスとトークンで既存ランタイムに接続」フォームの入力。remote* はリモートデーモン側、
// serverUrl はリモートが参加しに来るこちら（コーディネーター）のアドレス、allowHttp は平文 HTTP を許可するか。
export interface ConnectExistingInput {
  remoteUrl: string;
  remoteToken: string;
  remoteCwd: string;
  serverUrl: string;
  allowHttp: boolean;
}

/** `POST /hosts/connect`: this daemon joins another coordinator as a runtime. （このデーモンが別のコーディネーターにランタイムとして参加する） */
export interface JoinCoordinatorInput {
  serverUrl: string;
  workspaceId: string;
  enrollmentToken: string;
  allowHttp: boolean;
}

// 【補足】参加リンク中のワークスペース ID として許す文字（英数字・_・-、1〜256 文字）。
const JOIN_SEGMENT = /^[A-Za-z0-9_-]{1,256}$/;

/**
 * Reads the link a coordinator shows under Runtime › Add runtime,
 * `<coordinator URL>/join/<workspace id>`. Same rules as `parseJoinLink` in
 * `packages/cli/src/serve/agent-host-join.ts` (keep the two in step); returns
 * undefined instead of throwing so a form can validate as the user types.
 *
 * 日本語
 * コーディネーターが「Runtime › Add runtime」に表示するリンク `<コーディネーター URL>/join/<ワークスペース ID>` を読む。
 * 規則は `packages/cli/src/serve/agent-host-join.ts` の `parseJoinLink` と同じ（両者を揃えておくこと）。
 * 例外を投げずに undefined を返すので、ユーザーの入力中にフォームを検証できる。
 *
 * 【補足】http/https 以外、ユーザー名・パスワード・クエリ・フラグメント付き、`/join/` の後に余分なパスがある、
 * ID が不正、のいずれかなら undefined。例: "https://host:4170/base/join/ws1" → { serverUrl: "https://host:4170/base", workspaceId: "ws1" }。
 */
export function parseJoinLink(
  link: string,
): { serverUrl: string; workspaceId: string } | undefined {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    return undefined;
  }
  const marker = url.pathname.lastIndexOf('/join/');
  const [workspaceId, ...rest] =
    marker >= 0 ? url.pathname.slice(marker + '/join/'.length).split('/') : [];
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !workspaceId ||
    rest.some(Boolean) ||
    !JOIN_SEGMENT.test(workspaceId)
  ) {
    return undefined;
  }
  const base = url.pathname.slice(0, marker).replace(/\/+$/, '');
  return { serverUrl: `${url.origin}${base}`, workspaceId };
}

/**
 * The terminal equivalent of "Join a coordinator": `qwen agents join <link>`
 * asks the running local `qwen serve` to join with the same link (it calls
 * that daemon's `/hosts/connect`, exactly as this dialog does). The token
 * rides in the environment, never in argv.
 *
 * 日本語
 * 「コーディネーターに参加」のターミナル版: `qwen agents join <link>` は、ローカルで動作中の `qwen serve` に
 * 同じリンクで参加するよう依頼する（このダイアログと全く同じく、そのデーモンの `/hosts/connect` を呼ぶ）。
 * トークンは環境変数で渡し、コマンド引数（argv）には決して入れない。
 * 【補足】argv は `ps` などで他ユーザーから見える可能性があるため、シークレットは環境変数で渡す。
 * 値は shellQuote() でシングルクォートし、シェルの解釈（インジェクション）を防ぐ。
 */
export function joinCoordinatorCommand(
  link: string,
  token: string,
  allowHttp: boolean,
): string {
  return `QWEN_AGENT_HOST_ENROLLMENT_TOKEN=${shellQuote(token || '<token>')} qwen agents join ${shellQuote(link.trim())}${allowHttp ? ' --allow-http' : ''}`;
}

// 【補足】既存ランタイムを置き換える（replace）場合に、新しく現れた置き換え先ランタイムを探す。
// 置き換え前のランタイム（supersededHostId）がまだ一覧にあれば未完了なので undefined。
// replacementHostId が分かっていればその ID、分からなければ「待機開始時に知らなかった」オンラインの外部ランタイムを返す。
export function findReplacementRuntime(
  runtimes: readonly RuntimeSummary[],
  knownIds: ReadonlySet<string>,
  supersededHostId: string,
  replacementHostId?: string,
): RuntimeSummary | undefined {
  if (runtimes.some((runtime) => runtime.id === supersededHostId)) {
    return undefined;
  }
  return runtimes.find(
    (runtime) =>
      runtime.kind === 'external' &&
      runtime.status === 'online' &&
      (replacementHostId
        ? runtime.id === replacementHostId
        : !knownIds.has(runtime.id)),
  );
}

/**
 * A wait for a computer to show up. `known`: runtimes online when it
 * started; one that is online now and was not is new. Online, not present:
 * a machine that joined before reuses its saved identity and comes back
 * under the same id. It waits for the computer the join command on screen
 * is for, for the remote the address-and-token form connected (`remote`),
 * or for both, when a join command is created before that remote shows up.
 * A remote connect drops the join command (see `submitExisting`), so one
 * still on screen was created after it.
 *
 * 日本語
 * コンピューターが現れるのを待つ状態。`known`: 待機開始時にオンラインだったランタイム。今オンラインで
 * 当時そうでなかったものが「新規」。「存在しなかった」ではなく「オンラインでなかった」で判定する理由:
 * 以前に参加したことのあるマシンは保存済みの ID を再利用し、同じ ID で戻ってくるため。
 * 待つ対象は、画面上の参加コマンドが対象とするコンピューター、アドレスとトークンのフォームで接続した
 * リモート（`remote`）、または（そのリモートが現れる前に参加コマンドが作られた場合は）その両方。
 * リモート接続は参加コマンドを破棄する（`submitExisting` 参照）ので、画面上に残っている参加コマンドは
 * その接続より後に作られたものである。
 * 【補足】at は待機開始時刻（経過秒数の表示用）。
 */
interface RuntimeWatch {
  at: number;
  known: ReadonlySet<string>;
  /**
   * `workspaceCwd`: the workspace the remote answered from, which tells it
   * apart from other computers that show up; without it (an older daemon),
   * the first new runtime is taken for it. `mayBeOnline`: a computer online
   * when it connected already served that workspace, so the remote may be
   * that one, back under its saved id, and never show up as new.
   *
   * 日本語
   * `workspaceCwd`: リモートが応答したワークスペース。これにより、現れた他のコンピューターと区別できる。
   * これが無い場合（古いデーモン）は、最初に現れた新規ランタイムをそれとみなす。`mayBeOnline`: 接続時点で
   * 既にそのワークスペースを担当するコンピューターがオンラインだった場合、リモートはそれ（保存済み ID で
   * 戻ってきたもの）かもしれず、新規として現れないことがある。
   * 【補足】`mayBeOnline?: true` はリテラル型 true のみ許すオプショナルプロパティ（false は使わず省略で表す）。
   */
  remote?: { workspaceCwd?: string; mayBeOnline?: true };
}

/** Whether `watch` waits for a remote it can tell apart, still to show up. （`watch` が、区別可能でまだ現れていないリモートを待っているか） */
function awaitsRemote(watch: RuntimeWatch | undefined): boolean {
  return watch?.remote?.workspaceCwd !== undefined && !watch.remote.mayBeOnline;
}

/** Whether `runtime`, new during `watch`, is the remote it waits for. （`watch` 中に新規に現れた `runtime` が、待っているリモートか） */
function isWatchedRemote(
  watch: RuntimeWatch,
  runtime: RuntimeSummary,
): boolean {
  return (
    watch.remote !== undefined &&
    (watch.remote.workspaceCwd === undefined ||
      runtime.workspaceCwd === watch.remote.workspaceCwd)
  );
}

// 【補足】オンラインのランタイム ID の集合（RuntimeWatch.known の作成に使う）。
function onlineIds(runtimes: readonly RuntimeSummary[]): Set<string> {
  return new Set(
    runtimes
      .filter((runtime) => runtime.status === 'online')
      .map((runtime) => runtime.id),
  );
}

// 【補足】ループバック（自マシン内通信）とみなすホスト名。平文 HTTP を許可してよいかの判定に使う。
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * What the Host answers for a join whose token the coordinator refused
 * (invalid, expired, spent by another join, or turned down): sent again as
 * it is, it would be refused again.
 *
 * 日本語
 * コーディネーターがトークンを拒否した参加（無効、期限切れ、他の参加で使用済み、または却下）に対して
 * Host が返すエラーメッセージ。同じトークンのまま再送しても再び拒否される。
 * 【補足】サーバー側のエラーメッセージ文字列と完全一致で判定しているため、サーバー側の文言変更に注意。
 */
const REFUSED_JOIN_TOKEN_ERRORS: ReadonlySet<string> = new Set([
  'Invalid or expired Agent Host enrollment token.',
  'Agent Host enrollment refused.',
]);

// 【補足】トークン拒否エラーなら true（その場合はトークン入力欄をクリアする。submitJoin 参照）。
function isRefusedJoinToken(error: unknown): boolean {
  return error instanceof Error && REFUSED_JOIN_TOKEN_ERRORS.has(error.message);
}

/**
 * Whether this computer's daemon refuses a coordinator address unless HTTP
 * is allowed, as its `hosts/connect` route checks it: plain HTTP off
 * loopback, where any 127.x address counts as loopback.
 *
 * 日本語
 * このコンピューターのデーモンが、HTTP を許可しない限りそのコーディネーターアドレスを拒否するか
 * （`hosts/connect` ルートと同じ判定）: ループバック以外への平文 HTTP。127.x のアドレスはすべてループバック扱い。
 */
function refusesPlainHttp(serverUrl: string): boolean {
  const { protocol, hostname } = new URL(serverUrl);
  return (
    protocol === 'http:' &&
    !LOOPBACK.has(hostname) &&
    !/^127(\.\d{1,3}){3}$/.test(hostname)
  );
}

// 【補足】POSIX シェル用のシングルクォート。値中の ' は '"'"' （クォートを閉じ、" で ' を囲み、再び開く）に置換する。
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

// 【補足】コーディネーターのアドレスを検証して URL オブジェクトにする。http/https 以外や認証情報・クエリ・
// フラグメント付きは例外。new URL() 自体も不正な文字列なら例外を投げる。
function coordinatorUrl(address: string): URL {
  const url = new URL(address);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Invalid coordinator address.');
  }
  return url;
}

// 【補足】相手マシンで実行してもらう参加コマンドを生成する。qwen がインストール済みの場合用と、
// npx で最新版を直接実行する場合用の 2 種類。insecure は平文 HTTP 許可フラグを付けたかどうか（UI でヒント表示に使う）。
export function joinCommands(address: string, join: JoinToken) {
  const url = coordinatorUrl(address);
  const base = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  const link = `${base}/join/${encodeURIComponent(join.workspaceId)}`;
  // A host refuses plain HTTP off loopback unless told the network is trusted.
  // ホストは、ネットワークが信頼できると指示されない限り、ループバック以外への平文 HTTP を拒否する。
  const insecure = url.protocol === 'http:' && !LOOPBACK.has(url.hostname);
  const enrollment = `QWEN_AGENT_HOST_ENROLLMENT_TOKEN=${shellQuote(join.token)}`;
  const args = `serve --no-web --port 0 --join ${shellQuote(link)}${insecure ? ' --agent-host-allow-http' : ''}`;
  return {
    qwen: `${enrollment} qwen ${args}`,
    npx: `${enrollment} npx -y @qwen-code/qwen-code@latest ${args}`,
    insecure,
  };
}

// 【補足】コマンド 1 行とコピーボタンを表示する小さなコンポーネント。クリップボード書き込み失敗は警告ログのみ。
function CommandLine({ text }: { text: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2 rounded-md border border-border bg-muted/40 py-1.5 pr-1.5 pl-3">
      <code className="min-w-0 flex-1 truncate font-mono text-xs">{text}</code>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          void writeClipboardText(text).then(
            () => setCopied(true),
            (error: unknown) => warnClipboardWriteFailure(error),
          );
        }}
      >
        <CopyIcon aria-hidden="true" />
        {copied ? t('collab.runtime.copied') : t('collab.runtime.copy')}
      </Button>
    </div>
  );
}

/**
 * A join that went through, as the dialog sees it: whether the computer that
 * joined saved the connection. A `saveError` means it will not reconnect
 * after a restart or a workspace reload. The notice advises a rerun only on
 * `recorded: true`: the credential then records this join's token, so the
 * same join again goes on. Absent means unknown (an older daemon), and
 * `recorded: false` means the rerun can be refused; neither earns the
 * advice. `workspaceCwd`, from a remote connect: the workspace the remote
 * answered from, which its runtime reports too. `false` is a connect that
 * failed and was already reported elsewhere; a failed join throws instead.
 *
 * 日本語
 * ダイアログから見た「成功した参加」の結果: 参加したコンピューターが接続設定を保存できたかどうか。
 * `saveError` があると、再起動やワークスペースの再読み込み後に再接続しない。通知が「再実行」を勧めるのは
 * `recorded: true` のときだけ: その場合、資格情報（credential）がこの参加のトークンを記録しているので、
 * 同じ参加をもう一度行っても通る。フィールドが無い場合は不明（古いデーモン）、`recorded: false` は
 * 再実行が拒否され得ることを意味し、どちらにも再実行の助言は出さない。`workspaceCwd` はリモート接続の場合の
 * リモートが応答したワークスペースで、そのランタイムも同じ値を報告する。`false` は失敗し、既に別の場所で
 * 報告済みの接続を表す。失敗した参加（join）は代わりに例外を投げる。
 * 【補足】`false | {...}` というユニオン型。呼び出し側は `if (outcome)` で成功時のオブジェクトに絞り込める。
 */
export type RuntimeJoinOutcome =
  | false
  | { saveError?: string; workspaceCwd?: string; recorded?: boolean };

/**
 * Reads a `hosts/connect` answer, which `hosts/remote-connect` passes on. An
 * older daemon sends no `saved` field; it always claimed the save. Nor
 * `recorded`; absent means unknown, not recorded, and the notice then drops
 * the remedy: a released daemon aborts the live connection on a token-bearing
 * rerun and refuses the spent token.
 *
 * 日本語
 * `hosts/connect` の応答（`hosts/remote-connect` もそれをそのまま返す）を読む。古いデーモンは `saved`
 * フィールドを送らず、常に保存できたと主張していた。`recorded` も送らない。フィールドが無ければ
 * 「記録されていない」ではなく「不明」であり、その場合通知は対処法を出さない: リリース済みのデーモンは、
 * トークン付きの再実行で現在の接続を中断し、使用済みトークンを拒否するため。
 * 【補足】saved === false のときだけ { saveError, recorded? } を返し、それ以外（保存成功・不明）は空オブジェクト。
 * saveError が文字列でなければ '' にする（undefined ではないので「保存失敗」としては扱われる）。
 */
export function joinOutcome(answer: unknown): {
  saveError?: string;
  recorded?: boolean;
} {
  if (
    typeof answer !== 'object' ||
    answer === null ||
    (answer as { saved?: unknown }).saved !== false
  ) {
    return {};
  }
  const detail = (answer as { saveError?: unknown }).saveError;
  const recorded = (answer as { recorded?: unknown }).recorded;
  return {
    saveError: typeof detail === 'string' ? detail : '',
    ...(typeof recorded === 'boolean' ? { recorded } : {}),
  };
}

/**
 * The dialog's "I have its address and token" callback over `run`, which
 * reports a failure itself and resolves false for it.
 *
 * 日本語
 * ダイアログの「アドレスとトークンがある」コールバックを `run` の上に組み立てる。`run` は失敗を自分で報告し、
 * その場合 false で解決する。
 * 【補足】`run` には ./agents-route.tsx の mutate()（エラー表示と再取得を行う）が渡される。
 * onBusy は接続中フラグ（agents-route.tsx の setConnecting）。関数を返す関数（高階関数）になっている。
 */
export function connectExistingWith(
  run: (action: () => Promise<unknown>) => Promise<boolean>,
  connect: (input: ConnectExistingInput) => Promise<unknown>,
  onBusy?: (busy: boolean) => void,
): (input: ConnectExistingInput) => Promise<RuntimeJoinOutcome> {
  return async (input) => {
    let answer: unknown;
    // Like a join, see `joinCoordinatorWith`: its result, and the remote's
    // notice, would be lost with the dialog.
    // 参加（join）と同様（`joinCoordinatorWith` 参照）: ダイアログが閉じる（アンマウントされる）と、
    // その結果とリモートの通知が失われてしまうため、実行中であることを通知する。
    onBusy?.(true);
    try {
      const ok = await run(async () => {
        answer = await connect(input);
        return answer;
      });
      const workspaceCwd = (
        answer as { workspaceCwd?: unknown } | null | undefined
      )?.workspaceCwd;
      return (
        ok && {
          ...joinOutcome(answer),
          ...(typeof workspaceCwd === 'string' ? { workspaceCwd } : {}),
        }
      );
    } finally {
      onBusy?.(false);
    }
  };
}

/** The dialog's "Join a coordinator" callback; a failed join throws. （ダイアログの「コーディネーターに参加」コールバック。参加に失敗すると例外を投げる） */
// 【補足】こちらは mutate() を通さないため、エラーはダイアログ内（submitJoin の catch）で表示される。
export function joinCoordinatorWith(
  join: (input: JoinCoordinatorInput) => Promise<unknown>,
  onBusy?: (busy: boolean) => void,
): (input: JoinCoordinatorInput) => Promise<RuntimeJoinOutcome> {
  return async (input) => {
    // The page waits while it runs: leaving it (New agent, Role templates,
    // Mention in chat, creating an agent on a runtime) would unmount the
    // dialog and drop the result. Leaving the Agents page altogether still
    // does, and so does leaving it after a result that landed while the
    // dialog was closed; the daemon logs a join that went through.
    // 実行中はページが待機する: ページを離れる（新規エージェント、ロールテンプレート、チャットでメンション、
    // ランタイム上でエージェント作成）とダイアログがアンマウントされ、結果が失われるため。
    // Agents ページ自体を離れた場合や、ダイアログを閉じている間に届いた結果の後で離れた場合は、
    // やはり失われる。成功した参加はデーモンがログに残す。
    onBusy?.(true);
    try {
      return joinOutcome(await join(input));
    } finally {
      onBusy?.(false);
    }
  };
}

/**
 * "Add runtime": hand another machine a one-line command, then wait for it to
 * show up. The dialog notices the new runtime through the same roster poll
 * that updates the Runtime tab, so it flips from waiting to connected by
 * itself (the Tailscale/Vercel "add device" pattern).
 *
 * 日本語
 * 「ランタイムを追加」: 別のマシンに 1 行のコマンドを渡し、それが現れるのを待つ。ダイアログは Runtime タブを
 * 更新するのと同じロスターのポーリングで新しいランタイムに気付くので、自動的に「待機中」から「接続済み」へ
 * 切り替わる（Tailscale や Vercel の「デバイス追加」パターン）。
 *
 * 【補足】replacementTarget を渡すと「既存ランタイムの置き換え」モードになり、方法タブは出さずコマンド方式のみとなる。
 * 主な状態:
 *   - method: 表示中の方法タブ（command / existing / join）
 *   - join / watch: 発行した参加トークンと、新ランタイム出現の待機状態
 *   - joined: このデーモンが参加したコーディネーター（join 方式の成功結果）
 *   - errors / notSaved: フォームごとのエラーと、接続設定を保存できなかった旨の通知
 *   - inFlight / busy: 送信中フラグ（ref は同期的な二重送信防止、state は描画用）
 */
export function AddRuntimeDialog({
  open,
  onOpenChange,
  serverUrl,
  runtimes,
  onCreateJoinToken,
  onConnectExisting,
  onJoinCoordinator,
  onCreateAgentOn,
  replacementTarget,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The coordinator address this page talks to; the link's default. （このページが通信しているコーディネーターのアドレス。リンクの既定値） */
  serverUrl: string;
  runtimes: readonly RuntimeSummary[];
  onCreateJoinToken: (supersedesHostId?: string) => Promise<JoinToken>;
  onConnectExisting?: (
    input: ConnectExistingInput,
  ) => Promise<RuntimeJoinOutcome>;
  /** Joins THIS daemon to another coordinator; absent hides that entry. （このデーモン自身を別のコーディネーターに参加させる。未指定ならその項目を隠す） */
  onJoinCoordinator?: (
    input: JoinCoordinatorInput,
  ) => Promise<RuntimeJoinOutcome>;
  onCreateAgentOn?: (runtimeId: string) => void;
  replacementTarget?: RuntimeSummary;
}) {
  const { t } = useI18n();
  const [method, setMethod] = useState<'command' | 'existing' | 'join'>(
    'command',
  );
  const [joinLink, setJoinLink] = useState('');
  const [joinToken, setJoinToken] = useState('');
  // The link a kept token was sent with: it is kept for that link's retry
  // only, never carried to another coordinator.
  // 保持しているトークンを送ったときのリンク: トークンはそのリンクへの再試行のためだけに保持し、
  // 別のコーディネーターへ持ち越すことは決してない。
  const [keptTokenLink, setKeptTokenLink] = useState<string>();
  const [joinAllowHttp, setJoinAllowHttp] = useState(false);
  // The coordinator this daemon joined, once it accepted.
  // このデーモンが参加したコーディネーター（受理された後に設定される）。
  const [joined, setJoined] = useState<string>();
  const joinTarget = useMemo(() => parseJoinLink(joinLink), [joinLink]);
  // 【補足】join 方式はコールバックが渡されたときだけタブに出す。
  const methods: ReadonlyArray<'command' | 'existing' | 'join'> =
    onJoinCoordinator
      ? ['command', 'existing', 'join']
      : ['command', 'existing'];
  const [address, setAddress] = useState(serverUrl);
  const [join, setJoin] = useState<JoinToken>();
  const [watch, setWatch] = useState<RuntimeWatch>();
  // What went wrong, kept with the form whose attempt it was (a join command
  // or a join), and shown only while that form is on screen. `joinSent`: the
  // join's came back from a join that was sent, not from checking the form.
  // 何が失敗したかを、その試行を行ったフォーム（参加コマンド または 参加）ごとに保持し、そのフォームが
  // 画面にある間だけ表示する。`joinSent`: join のエラーが、フォームの検証ではなく実際に送信した参加から返ったものか。
  // 【補足】setError は指定したフォームのエラーだけを更新するヘルパー（message 省略でクリア）。
  const [errors, setErrors] = useState<{
    command?: string;
    join?: string;
    joinSent?: boolean;
  }>({});
  const setError = (
    where: 'command' | 'join',
    message?: string,
    sent = false,
  ) =>
    setErrors((current) => ({
      ...current,
      [where]: message,
      ...(where === 'join' ? { joinSent: sent } : {}),
    }));
  // Why a computer that joined could not save the connection, one per
  // machine: this one (`here`, from the join form, shown on its joined
  // result, with `hereRecorded` saying whether a rerun of that join goes on)
  // and the remote (`there`, from the address-and-token form, shown under
  // that form, and on the remote's connected result). An attempt replaces
  // only its own, and a close drops only what was on screen.
  // 参加したコンピューターが接続設定を保存できなかった理由。マシンごとに 1 つ: このマシン（`here`。参加フォーム由来で、
  // 参加済みの結果に表示され、`hereRecorded` はその参加の再実行が通るかを示す）とリモート（`there`。アドレスと
  // トークンのフォーム由来で、そのフォームの下とリモートの接続済み結果に表示される）。試行は自分の分だけを置き換え、
  // ダイアログを閉じると画面に表示されていた分だけを破棄する。
  const [notSaved, setNotSaved] = useState<{
    here?: string;
    there?: string;
    hereRecorded?: boolean;
  }>({});
  // A join or connect in flight, read synchronously: a second submit in the
  // same tick (a double Enter) sees it before `busy` re-renders. Closing
  // does not cancel the request, so it stays in flight, the dialog stays busy
  // if it is reopened, and its result shows when it settles.
  // 参加または接続のリクエストが進行中であることを同期的に読むためのもの: 同じティック内の 2 回目の送信
  // （Enter の二度押し）でも、`busy` の再描画を待たずにこれを見られる。閉じてもリクエストはキャンセルされないので、
  // 進行中のままで、再度開いてもダイアログは busy のままになり、完了時に結果が表示される。
  // 【補足】useState の更新は次の描画まで反映されないため、即時判定には useRef を使うのが定石。
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  // 【補足】残り時間・経過秒数の表示用の現在時刻。待機中だけ 1 秒ごとに更新する（下の useEffect）。
  const [now, setNow] = useState(() => Date.now());
  const replacementHostId = replacementTarget?.id;

  // New runtimes, in roster order: a computer that enrolls is listed last.
  // 新規ランタイム（ロスターの順序）: 参加したコンピューターは末尾に並ぶ。
  const fresh = useMemo(
    () =>
      watch
        ? runtimes.filter(
            (runtime) =>
              runtime.kind === 'external' &&
              runtime.status === 'online' &&
              !watch.known.has(runtime.id),
          )
        : [],
    [runtimes, watch],
  );
  // 【補足】「接続済み」と表示するランタイム。置き換えモードでは findReplacementRuntime() で判定する。
  const connected = useMemo(() => {
    if (!watch) return undefined;
    if (replacementHostId) {
      return findReplacementRuntime(
        runtimes,
        watch.known,
        replacementHostId,
        join?.replacementHostId,
      );
    }
    // Waiting for that remote alone, no other computer is the one waited
    // for. Otherwise the first listed, as before: a computer that enrolls
    // is listed last, so a result on screen stays when another one enrolls
    // meanwhile.
    // そのリモートだけを待っている場合、他のコンピューターは待っている対象ではない。それ以外は従来どおり
    // 最初に並んでいるもの: 参加したコンピューターは末尾に並ぶので、その間に別のものが参加しても
    // 画面上の結果は変わらない。
    return awaitsRemote(watch) && !join
      ? fresh.find((runtime) => isWatchedRemote(watch, runtime))
      : fresh[0];
  }, [replacementHostId, runtimes, watch, join, fresh]);
  // Whose the connected result is: the remote's carries its notice.
  // 接続済みの結果が誰のものか: リモートのものなら、その通知（notSaved.there）を伴う。
  const connectedRemote =
    watch !== undefined &&
    connected !== undefined &&
    isWatchedRemote(watch, connected);
  // A connected result waits while a request is in flight: it would replace
  // the form that sent it, and its Create-agent button leave the page.
  // リクエスト進行中は接続済みの結果を表示しない: 表示するとそれを送ったフォームを置き換えてしまい、
  // その「エージェント作成」ボタンでページを離れてしまうため。
  const showsConnected = connected !== undefined && !busy;
  const waiting = open && watch !== undefined && !showsConnected;
  // 【補足】待機中だけ 1 秒間隔のタイマーを動かし、クリーンアップ関数で停止する（useEffect の戻り値）。
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [waiting]);

  // 【補足】参加トークンとアドレスから表示用コマンドを生成。アドレスが不正なら undefined（表示しない）。
  const commands = useMemo(() => {
    if (!join) return undefined;
    try {
      return joinCommands(address, join);
    } catch {
      return undefined;
    }
  }, [address, join]);

  // 【補足】「コマンドを生成」ボタンの処理: アドレス検証 → 参加トークン発行 → 待機開始。
  // known は、置き換えモードでは（オフライン含む）全ランタイム、通常はオンラインのランタイム。
  const generate = async () => {
    setBusy(true);
    setError('command');
    try {
      if (!safeHost(address)) throw new Error(t('collab.runtime.badAddress'));
      setJoin(await onCreateJoinToken(replacementHostId));
      setWatch((previous) => ({
        at: Date.now(),
        known: replacementHostId
          ? new Set(runtimes.map((runtime) => runtime.id))
          : onlineIds(runtimes),
        // A remote connected from the other form that has not shown up yet.
        // もう一方のフォームから接続したリモートで、まだ現れていないもの（待機対象として引き継ぐ）。
        // 【補足】`previous!` の `!` は非 null アサーション（awaitsRemote が true なら previous は存在する）。
        ...(awaitsRemote(previous) ? { remote: previous!.remote } : {}),
      }));
    } catch (cause) {
      setError(
        'command',
        cause instanceof Error ? cause.message : String(cause),
      );
    } finally {
      setBusy(false);
    }
  };

  // 【補足】「アドレスとトークン」フォームの送信処理:
  //   1. 二重送信を inFlight で防ぎ、ブラウザ標準のフォーム送信（ページ遷移）を preventDefault で止める。
  //   2. FormData で非制御（uncontrolled）入力欄の値を読み取り、onConnectExisting を呼ぶ。
  //   3. 成功したら、そのリモートの出現を待つ watch を設定する（同じワークスペースのランタイムが既にオンラインなら mayBeOnline）。
  //   4. 保存失敗（saveError）があれば notSaved.there に記録する。
  const submitExisting = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!onConnectExisting || inFlight.current) return;
    const data = new FormData(event.currentTarget);
    inFlight.current = true;
    setBusy(true);
    setNotSaved((current) => ({ ...current, there: undefined }));
    // The coordinator keeps one enrollment token, and a remote connect
    // issues its own: a join command created before may no longer work.
    // コーディネーターは参加用トークンを 1 つしか保持せず、リモート接続は独自のトークンを発行する:
    // そのため、以前に作った参加コマンドはもう使えないかもしれない（だから破棄する）。
    setJoin(undefined);
    const known = onlineIds(runtimes);
    try {
      const outcome = await onConnectExisting({
        remoteUrl: String(data.get('remoteUrl')),
        remoteToken: String(data.get('remoteToken')),
        remoteCwd: String(data.get('remoteCwd')),
        serverUrl: address,
        allowHttp: data.get('allowHttp') === 'on',
      });
      if (outcome) {
        const { saveError, workspaceCwd } = outcome;
        const mayBeOnline =
          workspaceCwd !== undefined &&
          runtimes.some(
            (runtime) =>
              runtime.kind === 'external' &&
              known.has(runtime.id) &&
              runtime.workspaceCwd === workspaceCwd,
          );
        setWatch({
          at: Date.now(),
          known,
          remote: {
            ...(workspaceCwd !== undefined ? { workspaceCwd } : {}),
            ...(mayBeOnline ? { mayBeOnline: true as const } : {}),
          },
        });
        if (saveError !== undefined) {
          setNotSaved((current) => ({ ...current, there: saveError }));
        }
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  // 【補足】「コーディネーターに参加」フォームの送信処理:
  //   1. 前回の通知をクリアし、リンクと HTTP 許可をクライアント側で事前検証する。
  //   2. onJoinCoordinator を呼び、成功したら joined を設定してトークン入力欄を空にする。
  //   3. 失敗時は、トークン拒否ならトークンを破棄、デーモンに届いた失敗ならそのリンク用にトークンを保持する。
  const submitJoin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!onJoinCoordinator || inFlight.current) return;
    // A new join replaces the previous one's notice, even one stopped by
    // validation.
    // 新しい参加は、前回の参加の通知を置き換える（検証で止まった場合でも）。
    setNotSaved((current) => ({
      ...current,
      here: undefined,
      hereRecorded: undefined,
    }));
    if (!joinTarget) {
      setError('join', t('collab.runtime.joinBadLink'));
      return;
    }
    // The daemon would refuse it before using the token: say so here, where
    // the token can stay.
    // デーモンはトークンを使う前にこれを拒否するはず: トークンを入力欄に残したまま、ここで伝える。
    if (!joinAllowHttp && refusesPlainHttp(joinTarget.serverUrl)) {
      setError('join', t('collab.runtime.joinNeedsHttp'));
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setError('join');
    try {
      const outcome = await onJoinCoordinator({
        serverUrl: joinTarget.serverUrl,
        workspaceId: joinTarget.workspaceId,
        enrollmentToken: joinToken.trim(),
        allowHttp: joinAllowHttp,
      });
      if (outcome) {
        setJoined(joinTarget.serverUrl);
        setJoinToken('');
        setKeptTokenLink(undefined);
        if (outcome.saveError !== undefined) {
          const here = outcome.saveError;
          const hereRecorded = outcome.recorded === true;
          setNotSaved((current) => ({ ...current, here, hereRecorded }));
        }
      }
    } catch (cause) {
      // The same token sent again picks up what a failed join did (its
      // answer lost, or its first heartbeat failed), so it is kept for the
      // link it was sent with; only one the coordinator refused is dropped.
      // A failure that never reached the daemon sent nothing: the token is
      // the user's own, unbound, and survives any link edit.
      // 同じトークンを再送すると、失敗した参加の続き（応答が失われた、または最初のハートビートが失敗した）を
      // 引き継げるので、送信先のリンク用にトークンを保持する。コーディネーターが拒否したものだけを破棄する。
      // デーモンに届かなかった失敗は何も送っていない: そのトークンはユーザー自身のもので、どのリンクにも
      // 紐づいておらず、リンクを編集しても残る。
      // 【補足】TimeoutError / TypeError（fetch のネットワークエラー）はタイムアウト用の文言で表示する。
      if (isRefusedJoinToken(cause)) {
        setJoinToken('');
        setKeptTokenLink(undefined);
      } else if (!isDaemonUnavailableError(cause)) {
        setKeptTokenLink(joinLink);
      }
      const name = (cause as Error | undefined)?.name;
      setError(
        'join',
        name === 'TimeoutError' || name === 'TypeError'
          ? // With what the browser said, in case it was something else. （別の原因だった場合に備え、ブラウザが返したメッセージも添える）
            t('collab.runtime.joinTimedOut', {
              error: (cause as Error).message,
            })
          : cause instanceof Error
            ? cause.message
            : String(cause),
        true,
      );
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  // 【補足】参加トークンの残り有効時間（分、切り上げ）。
  const minutesLeft = join
    ? Math.max(0, Math.ceil((join.expiresAt - now) / 60_000))
    : 0;
  // An expired link is no use to copy; offer a new one instead.
  // 期限切れのリンクはコピーしても無意味なので、代わりに新しいものを発行できるようにする。
  const live = join && minutesLeft > 0 ? join : undefined;
  // `here` belongs to the joined result, `there` to its form and to the
  // remote's connected result: the joined result takes the dialog over
  // first.
  // `here` は参加済みの結果に、`there` はそのフォームとリモートの接続済み結果に属する:
  // 参加済みの結果が最優先でダイアログを占有する。
  const shownHere = joined !== undefined ? notSaved.here : undefined;
  const shownThere =
    !joined && (showsConnected ? connectedRemote : method === 'existing')
      ? notSaved.there
      : undefined;
  // Whose error is on screen: not over the joined result, nor under another
  // form (a join that failed after a tab switch keeps it for when its form
  // is back). Over a connected result, the join's, said to be the join's:
  // hidden there, it would go with the page once Create agent on… is used.
  // どのエラーを画面に出すか: 参加済みの結果の上には出さず、別のフォームの下にも出さない（タブ切替後に失敗した
  // 参加のエラーは、そのフォームに戻ったときのために保持する）。接続済みの結果の上では、参加のエラーを
  // 「参加のエラー」と明示して出す: そこで隠すと「…でエージェント作成」を使った時点でページごと失われるため。
  const shownErrorOf: 'command' | 'join' | undefined = joined
    ? undefined
    : showsConnected
      ? // Not one from checking the form: what it points at is not there. （フォーム検証由来のエラーは除く: 指し示すフォームが画面に無いため）
        errors.join !== undefined && errors.joinSent
        ? 'join'
        : undefined
      : method !== 'existing' && errors[method] !== undefined
        ? method
        : undefined;
  const shownError =
    shownErrorOf === undefined
      ? undefined
      : showsConnected
        ? t('collab.runtime.joinFailed', { error: errors.join ?? '' })
        : errors[shownErrorOf];
  // Once a machine has joined, the next opening starts over, so a second
  // one can be added.
  // 一度マシンが参加したら、次に開いたときは最初からやり直す。これで 2 台目を追加できる。
  // 【補足】close はダイアログの開閉ハンドラー（next=false で閉じる）。閉じるときに、まだ待つべきもの
  // （リモート / 参加コマンドのコンピューター）があれば watch を残し、表示済みのエラーと通知だけを破棄する。
  const close = (next: boolean) => {
    // A joined result is shown over a connected one, which then stays for
    // the next opening.
    // 参加済みの結果は接続済みの結果より優先して表示され、その場合接続済みの結果は次に開くときまで残る。
    if (!next && showsConnected && !joined) {
      // What the wait still waits for: the remote, when this is another
      // computer, and a join command's computer, when this is the remote
      // and the command still works or another computer came meanwhile.
      // 待機がまだ待っているもの: これが別のコンピューターならリモート、これがリモートで、かつ
      // コマンドがまだ有効か、その間に別のコンピューターが来ていれば、参加コマンドのコンピューター。
      const remoteLeft = awaitsRemote(watch) && !connectedRemote;
      const commandLeft =
        connectedRemote &&
        join !== undefined &&
        (join.expiresAt > Date.now() ||
          fresh.some((runtime) => runtime.id !== connected?.id));
      if (watch && connected && (remoteLeft || commandLeft)) {
        setWatch({
          at: watch.at,
          known: new Set([...watch.known, connected.id]),
          ...(remoteLeft ? { remote: watch.remote } : {}),
        });
        if (!commandLeft) setJoin(undefined);
      } else {
        setJoin(undefined);
        setWatch(undefined);
      }
    }
    if (!next && joined) {
      setJoined(undefined);
      setJoinLink('');
    }
    if (!next && shownErrorOf !== undefined) setError(shownErrorOf);
    if (!next) {
      setNotSaved((current) => ({
        ...(shownHere === undefined
          ? { here: current.here, hereRecorded: current.hereRecorded }
          : {}),
        ...(shownThere === undefined ? { there: current.there } : {}),
      }));
    }
    onOpenChange(next);
  };

  // 【補足】描画: ヘッダー → 置き換え時の注意 → 結果表示（参加済み / 接続済み）または方法タブとフォーム →
  // 保存失敗の通知 → エラー → フッターのボタン。
  // 以下は JSX 内の既存コメントの訳:
  // - 「One track as wide as the dialog…」: ダイアログと同じ幅のトラック 1 本にする。長いコマンドやトークンは
  //   ダイアログを画面外まで広げるのではなく、その中で切り詰めなければならない。
  // - 「The typed token is not echoed…」: 入力されたトークンは、コピー可能な行にエコーしない。
  return (
    <Dialog open={open} onOpenChange={close}>
      {/* One track as wide as the dialog: long commands and tokens must
          truncate inside it instead of widening the dialog past the screen. */}
      <DialogContent className="grid-cols-[minmax(0,1fr)] sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {replacementTarget
              ? t('collab.runtime.replaceTitle', {
                  name: replacementTarget.label,
                })
              : t('collab.runtime.addTitle')}
          </DialogTitle>
          <DialogDescription>
            {replacementTarget
              ? t('collab.runtime.replaceDescription', {
                  name: replacementTarget.label,
                })
              : t('collab.runtime.addDescription')}
          </DialogDescription>
        </DialogHeader>

        {replacementTarget ? (
          <p className="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-muted-foreground">
            {t('collab.runtime.replaceEffects')}
          </p>
        ) : null}

        {!connected && replacementTarget && join?.replacementHostId ? (
          <p role="status" className="text-sm text-muted-foreground">
            {t('collab.runtime.replaceRecovery', {
              name: replacementTarget.label,
              id: replacementTarget.id,
            })}
          </p>
        ) : null}

        {joined ? (
          <div
            role="status"
            className="flex items-center gap-3 rounded-md border border-[var(--status-done-fg)]/30 bg-[var(--status-done-bg)] p-3"
          >
            <CheckCircle2
              aria-hidden="true"
              className="size-5 shrink-0 text-[var(--status-done-fg)]"
            />
            <p className="min-w-0 font-medium break-all">
              {t('collab.runtime.joinConnected', { server: joined })}
            </p>
          </div>
        ) : showsConnected && connected ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-3 rounded-md border border-[var(--status-done-fg)]/30 bg-[var(--status-done-bg)] p-3">
              <CheckCircle2
                aria-hidden="true"
                className="size-5 shrink-0 text-[var(--status-done-fg)]"
              />
              <div className="min-w-0">
                <p className="font-medium">
                  {replacementTarget
                    ? t('collab.runtime.replaced', {
                        oldName: replacementTarget.label,
                        name: connected.label,
                      })
                    : t('collab.runtime.connected', {
                        name: connected.label,
                      })}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t('collab.runtime.offers', {
                    programs: runtimePrograms(connected)
                      .map(programLabel)
                      .join(', '),
                  })}
                </p>
                {replacementTarget ? (
                  <p className="text-xs text-muted-foreground">
                    {t('collab.runtime.replaceCompleted')}
                  </p>
                ) : null}
              </div>
            </div>
          </div>
        ) : (
          <>
            {replacementTarget ? null : (
              <div
                role="tablist"
                className="flex gap-4 border-b border-border text-sm"
              >
                {methods.map((value) => (
                  <button
                    key={value}
                    type="button"
                    role="tab"
                    aria-selected={method === value}
                    onClick={() => setMethod(value)}
                    className={`-mb-px border-b-2 pb-2 ${
                      method === value
                        ? 'border-foreground font-medium'
                        : 'border-transparent text-muted-foreground'
                    }`}
                  >
                    {value === 'command'
                      ? t('collab.runtime.methodCommand')
                      : value === 'existing'
                        ? t('collab.runtime.methodExisting')
                        : t('collab.runtime.methodJoin')}
                  </button>
                ))}
              </div>
            )}

            {method === 'join' && !replacementTarget ? null : (
              <label className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium">
                  {t('collab.runtime.address')}
                </span>
                <Input
                  value={address}
                  onChange={(event) => setAddress(event.target.value)}
                  disabled={join !== undefined}
                />
                <span className="text-xs text-muted-foreground">
                  {LOOPBACK.has(safeHost(address))
                    ? t('collab.runtime.loopbackHint')
                    : t('collab.runtime.addressHint')}
                </span>
              </label>
            )}

            {replacementTarget || method === 'command' ? (
              live && commands ? (
                <div className="flex flex-col gap-3 text-sm">
                  <p className="font-medium">{t('collab.runtime.runThis')}</p>
                  <CommandLine text={commands.qwen} />
                  <p className="text-xs text-muted-foreground">
                    {t('collab.runtime.noQwen')}
                  </p>
                  <CommandLine text={commands.npx} />
                  <p className="text-xs text-muted-foreground">
                    {t('collab.runtime.expires', { minutes: minutesLeft })}
                    {commands.insecure && ` ${t('collab.runtime.httpHint')}`}
                  </p>
                  <div className="flex items-center gap-3 rounded-md border border-dashed border-border p-3">
                    <LoaderCircle
                      aria-hidden="true"
                      className="size-4 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
                    />
                    <div>
                      <p className="font-medium">
                        {t('collab.runtime.waiting')}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {t('collab.runtime.waitingFor', {
                          seconds: Math.max(
                            0,
                            Math.floor((now - (watch?.at ?? now)) / 1_000),
                          ),
                        })}
                      </p>
                    </div>
                  </div>
                </div>
              ) : null
            ) : method === 'join' ? (
              // Its own key, like the form below: both sit in the same
              // place, and React would otherwise reuse one's inputs for the
              // other, carrying a typed token into a visible field. Both are
              // read-only while a request is in flight, so what it answers is
              // about the fields on screen.
              // join フォームにも下のフォームと同様に専用の key を付ける: 両者は同じ位置にあるので、
              // そうしないと React が片方の入力欄をもう一方に再利用し、入力したトークンが見える欄に
              // 持ち越されてしまう。リクエスト進行中はどちらも読み取り専用なので、応答は画面上の欄の内容に対応する。
              <form
                key="join-coordinator"
                id="join-coordinator"
                className="flex flex-col gap-3 text-sm"
                onSubmit={(event) => void submitJoin(event)}
              >
                <p className="text-xs text-muted-foreground">
                  {t('collab.runtime.joinDescription')}
                </p>
                <label className="flex flex-col gap-1.5">
                  {t('collab.runtime.joinLink')}
                  <Input
                    name="joinLink"
                    required
                    readOnly={busy}
                    value={joinLink}
                    onChange={(event) => {
                      const link = event.target.value;
                      setJoinLink(link);
                      // A token kept from a failed join belongs to the link
                      // it was sent with; another coordinator must not
                      // receive it.
                      // 失敗した参加から保持しているトークンは、送信時のリンクに属する。
                      // 別のコーディネーターに渡ってはならない（リンクが変わったらトークンを消す）。
                      if (
                        keptTokenLink !== undefined &&
                        link !== keptTokenLink
                      ) {
                        setKeptTokenLink(undefined);
                        setJoinToken('');
                      }
                    }}
                    placeholder="https://coordinator:4170/join/<workspace>"
                    aria-invalid={
                      joinLink.trim() !== '' && !joinTarget ? true : undefined
                    }
                  />
                </label>
                <label className="flex flex-col gap-1.5">
                  {t('collab.runtime.joinToken')}
                  <Input
                    name="enrollmentToken"
                    type="password"
                    autoComplete="off"
                    required
                    readOnly={busy}
                    value={joinToken}
                    onChange={(event) => {
                      // A typed token is the user's own, not one kept from
                      // a failed join.
                      // 入力されたトークンはユーザー自身のもので、失敗した参加から保持したものではない。
                      setKeptTokenLink(undefined);
                      setJoinToken(event.target.value);
                    }}
                  />
                </label>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    name="allowHttp"
                    disabled={busy}
                    checked={joinAllowHttp}
                    onChange={(event) => setJoinAllowHttp(event.target.checked)}
                  />
                  {t('collab.runtime.allowHttp')}
                </label>
                {joinTarget ? (
                  <div className="flex flex-col gap-1.5">
                    <p className="text-xs text-muted-foreground">
                      {t('collab.runtime.joinCli')}
                    </p>
                    {/* The typed token is not echoed into a copyable line. */}
                    <CommandLine
                      text={joinCoordinatorCommand(joinLink, '', joinAllowHttp)}
                    />
                  </div>
                ) : null}
              </form>
            ) : (
              <form
                key="connect-existing-runtime"
                id="connect-existing-runtime"
                className="flex flex-col gap-3 text-sm"
                onSubmit={(event) => void submitExisting(event)}
              >
                <label className="flex flex-col gap-1.5">
                  {t('collab.runtime.remoteUrl')}
                  <Input
                    name="remoteUrl"
                    type="url"
                    required
                    readOnly={busy}
                    placeholder="http://192.168.1.20:4170"
                  />
                </label>
                <label className="flex flex-col gap-1.5">
                  {t('collab.runtime.remoteToken')}
                  <Input
                    name="remoteToken"
                    type="password"
                    autoComplete="off"
                    required
                    readOnly={busy}
                  />
                </label>
                <label className="flex flex-col gap-1.5">
                  {t('collab.runtime.remoteCwd')}
                  <Input
                    name="remoteCwd"
                    required
                    readOnly={busy}
                    placeholder="/home/me/project"
                  />
                </label>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input type="checkbox" name="allowHttp" disabled={busy} />
                  {t('collab.runtime.allowHttp')}
                </label>
              </form>
            )}
          </>
        )}

        {(
          [
            ['collab.runtime.notSavedHere', shownHere, notSaved.hereRecorded],
            ['collab.runtime.notSavedThere', shownThere, undefined],
          ] as const
        ).map(([key, saveError, recorded]) =>
          saveError === undefined ? null : (
            <p
              key={key}
              role="status"
              className="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-muted-foreground break-words"
            >
              {t(key, {
                error: saveError,
                recorded: recorded === false ? 'false' : 'true',
              })}
            </p>
          ),
        )}

        {shownError && (
          <p role="alert" className="text-sm text-destructive">
            {shownError}
          </p>
        )}

        <DialogFooter>
          {joined ? (
            <Button variant="outline" onClick={() => close(false)}>
              {t('collab.runtime.done')}
            </Button>
          ) : showsConnected && connected ? (
            <>
              <Button variant="outline" onClick={() => close(false)}>
                {t('collab.runtime.done')}
              </Button>
              {onCreateAgentOn && (
                <Button
                  onClick={() => {
                    close(false);
                    onCreateAgentOn(connected.id);
                  }}
                >
                  {t('collab.runtime.createAgentOn', { name: connected.label })}
                </Button>
              )}
            </>
          ) : replacementTarget || method === 'command' ? (
            live ? (
              <Button variant="outline" onClick={() => close(false)}>
                {t('collab.runtime.closeKeepLink')}
              </Button>
            ) : (
              <Button disabled={busy} onClick={() => void generate()}>
                {t(
                  replacementTarget && join
                    ? 'collab.runtime.refreshReplacement'
                    : 'collab.runtime.generate',
                )}
              </Button>
            )
          ) : method === 'join' ? (
            <Button
              type="submit"
              form="join-coordinator"
              disabled={busy || !joinTarget || !joinToken.trim()}
            >
              {t('collab.runtime.connect')}
            </Button>
          ) : (
            <Button
              type="submit"
              form="connect-existing-runtime"
              disabled={busy || !onConnectExisting}
            >
              {t('collab.runtime.connect')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// 【補足】アドレスからホスト名を取り出す。不正なアドレスなら ''（例外を投げない版の coordinatorUrl）。
function safeHost(address: string): string {
  try {
    return coordinatorUrl(address).hostname;
  } catch {
    return '';
  }
}
