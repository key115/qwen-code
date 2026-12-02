// 【補足】このファイルの役割: チャット入力欄（ChatEditor）からエージェント／小隊への @メンションを扱う
// カスタムフック useAgentChatEntry と、その補助の純粋関数群。主な責務は 2 つ:
// 1. @ ピッカー（WebShellAtProvider）への候補供給: ワークスペースのエージェント名簿と小隊を
//    ./threads-api.ts で取得し、短時間（ROSTER_TTL_MS）キャッシュして候補一覧に変換する。
// 2. 送信の振り分け: メッセージ中の @トークンが既知のエージェント／小隊を指していれば、通常の
//    メインモデルへの送信ではなく ./session-agents-api.ts の mention() でデーモンに投稿する。
//    指していなければ通常の onSubmit に流す。
// 主な呼び出し元: client/App.tsx（useAgentChatEntry と recordedAgentMentionTexts を使用）。
// メンション解析の規則は core 側の packages/core/src/agents/workspace-agents/mentions.ts と揃えている。
import { randomUUID } from '../../utils/random-uuid.js';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from 'react';
import type { ChatEditor } from '../ChatEditor';
import type { WebShellAtProvider } from '../../customization';
import type { useI18n } from '../../i18n';
import { createThreadsHttpApi } from './threads-api';
import { programLabel } from './agents-view-logic';
import {
  createSessionAgentsHttpApi,
  type SessionAgentsApi,
} from './session-agents-api';
import type { WorkspaceAgentSummaryView } from './ThreadsPage';
import {
  parseQwenAgentMessageMeta,
  QWEN_AGENT_MESSAGE_META_KEY,
  type DaemonTranscriptBlock,
  type SessionSquadView,
} from '@qwen-code/sdk/daemon';

// 【補足】ChatEditor コンポーネントの props から onSubmit の型だけを取り出した別名。
// 送信関数のシグネチャを ChatEditor と常に一致させるため、手書きせず型から導出している。
type Submit = ComponentProps<typeof ChatEditor>['onSubmit'];

/** The mention picker reuses one roster read for this long. （メンションピッカーは 1 回読んだ名簿をこの時間だけ再利用する） */
const ROSTER_TTL_MS = 5_000;

/**
 * The @tokens of a message, lowercased. Same rules as core's parseMentions: no
 * ASCII word character before `@`, so "请@迁移助手" counts and "a@b.dev" does
 * not; a token followed by `/` is a path, not a mention.
 *
 * 日本語
 * メッセージ中の @トークンを小文字化して返す。core の parseMentions と同じ規則: `@` の直前に
 * ASCII の単語文字が無いこと。そのため「请@迁移助手」はメンションになり、「a@b.dev」はならない。
 * 直後に `/` が続くトークンはパスであってメンションではない。
 *
 * 【補足】正規表現の要点: `(?<![A-Za-z0-9_.])` は否定後読み（直前がその文字でない）、
 * `\p{L}` / `\p{N}` は Unicode の文字・数字（`u` フラグが必要）で、中国語や日本語の名前も拾える。
 * 名前は最大 48 文字（先頭 1 文字 + 後続 0〜47 文字）。
 */
export function mentionTokens(text: string): string[] {
  const pattern = /(?<![A-Za-z0-9_.])@([\p{L}\p{N}][\p{L}\p{N}_-]{0,47})/gu;
  return [...text.matchAll(pattern)]
    .filter((match) => text[(match.index ?? 0) + match[0].length] !== '/')
    .map((match) => match[1].toLowerCase());
}

/**
 * The agents a message addresses, in mention order. A name may run into the
 * next word in scripts without spaces ("@迁移助手看一下"); the longest name the
 * token starts with wins. Same addressability predicate as the picker: an
 * agent the server would skip must not divert the message.
 *
 * 日本語
 * メッセージが宛てているエージェントを、メンション順に返す。空白を使わない文字体系では名前が
 * 次の語とつながることがある（「@迁移助手看一下」）ので、トークンの先頭に一致する最も長い名前を採用する。
 * 宛先にできるかの判定はピッカーと同じ: サーバーが無視するエージェントでメッセージの送り先を
 * 変えてはならない。
 *
 * 【補足】判定条件: 有効（enabled）・未引退・トークンが名前で始まる・名前の直後が英数字や `_-` でない・
 * 直後がラテン文字や数字でない。候補が複数なら名前の長い順にソートして先頭を採用し、重複は除く。
 */
export function resolveMentionedAgents(
  tokens: readonly string[],
  agents: readonly WorkspaceAgentSummaryView[],
): WorkspaceAgentSummaryView[] {
  const resolved: WorkspaceAgentSummaryView[] = [];
  for (const token of tokens) {
    const agent = agents
      .filter((candidate) => {
        const lowerName = candidate.name.toLowerCase();
        const rest = token.slice(lowerName.length);
        return (
          candidate.enabled &&
          !candidate.retiredAt &&
          token.startsWith(lowerName) &&
          !/^[a-z0-9_-]/.test(rest) &&
          // Core's `agentForToken` refuses a longer Latin word too: "@maría"
          // is not "mar", "@alice２" is not "alice". A Han or kana
          // continuation is still its own word, so it keeps resolving.
          // core の `agentForToken` も、より長いラテン文字の語は拒否する: 「@maría」は「mar」ではなく、
          // 「@alice２」は「alice」ではない。漢字や仮名が続く場合はそれ自体が別の語なので、解決は続く。
          !/^[\p{Script=Latin}\p{Nd}]/u.test(rest)
        );
      })
      .sort((a, b) => b.name.length - a.name.length)[0];
    if (agent && !resolved.includes(agent)) resolved.push(agent);
  }
  return resolved;
}

/** A 32px "people" mask: squads get an icon in the picker, agents none. （32px の「人々」マスク画像。ピッカーで小隊にはアイコンを付け、エージェントには付けない） */
// 【補足】data URI に埋め込んだ PNG。iconMode: 'mask' で使われ、形だけを切り抜いてテーマ色で塗る。
export const SQUAD_PICKER_ICON =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAVklEQVR42u2TMQ4AIAgD+f+ncXXRgKFWTC/pai8CZkKIJvgi1PKdRKlgRgDyU20ETkb1lwD0WqIPU88VdoaCOlsPhlo+S5QJOijU8rAEXeDGrggh3mEAQPbbJbEAqj0AAAAASUVORK5CYII=';

/** Squads that can take a mention: not retired, leader able to run. （メンションを受けられる小隊: 未引退で、リーダーが実行可能なもの） */
function engageableSquads(
  squads: readonly SessionSquadView[],
): SessionSquadView[] {
  return squads.filter((squad) => !squad.retiredAt && !squad.leaderIssue);
}

/**
 * The squads a message addresses, by the same token rules as
 * {@link resolveMentionedAgents}. A token that names an agent exactly is the
 * agent's, as on the daemon.
 *
 * 日本語
 * メッセージが宛てている小隊を、{@link resolveMentionedAgents} と同じトークン規則で返す。
 * エージェント名と完全一致するトークンは、デーモンと同様にエージェント側のものとする。
 * 【注意: 実装との差異】この関数本体ではエージェント名との完全一致を除外していない。
 * 除外はデーモン側で行われる（クライアント側ではエージェントと小隊の両方に解決されうる）【推測】。
 */
export function resolveMentionedSquads(
  tokens: readonly string[],
  squads: readonly SessionSquadView[],
): SessionSquadView[] {
  const resolved: SessionSquadView[] = [];
  for (const token of tokens) {
    const squad = engageableSquads(squads)
      .filter((candidate) => {
        const lowerName = candidate.name.toLowerCase();
        const rest = token.slice(lowerName.length);
        return (
          token.startsWith(lowerName) &&
          !/^[a-z0-9_-]/.test(rest) &&
          !/^[\p{Script=Latin}\p{Nd}]/u.test(rest)
        );
      })
      .sort((a, b) => b.name.length - a.name.length)[0];
    if (squad && !resolved.includes(squad)) resolved.push(squad);
  }
  return resolved;
}

/** The chat session an @-mention goes to, and the workspace it lives in. （@メンションの送り先チャットセッションと、その所属ワークスペース） */
export interface AgentMentionSession {
  sessionId: string;
  /** Unset: the hook's own `cwd`. （未設定ならフック自身の `cwd`） */
  workspaceCwd?: string;
  /**
   * Releases a detached session client. The daemon closes an idle session
   * when its last client detaches, so this must run only after the mention
   * posts — the hook calls it in its finally.
   *
   * 日本語
   * 切り離されたセッションクライアントを解放する。デーモンは最後のクライアントが離れると
   * アイドルなセッションを閉じるので、これはメンションの投稿後にのみ実行しなければならない
   * （フックは finally で呼ぶ）。
   */
  release?: () => void;
}

/**
 * An @-mention the daemon accepted but deferred behind a running main-model
 * turn (`deferred: true`): its record, and so the user's message, only lands
 * once that turn settles. Shown as the user's message until then.
 *
 * 日本語
 * デーモンが受け付けたが、実行中のメインモデルのターンの後ろに保留した（`deferred: true`）@メンション。
 * その記録、つまりユーザーのメッセージは、そのターンが落ち着いてから初めて書き込まれる。
 * それまではユーザーのメッセージとして仮表示する（session-agent-live-runs.tsx の PendingAgentMentions）。
 */
export interface PendingAgentMention {
  /** The post's `clientMessageId`. （投稿時の `clientMessageId`） */
  id: string;
  sessionId: string;
  text: string;
  /**
   * Recorded mentions with this text the session already had, plus earlier
   * pending ones, when it was posted: the record that settles this one is
   * the next.
   *
   * 日本語
   * 投稿時点で、セッションにすでにあった同じテキストの記録済みメンション数と、それ以前の保留中メンション数の合計。
   * このメンションを確定させる記録はその次に現れるもの。
   * 【補足】記録には clientMessageId が付かないためテキストで照合するしかなく、同じ文面を複数回送った場合に
   * 区別するための「何件目か」のカウンター。例: 既に「@a hi」が 2 件記録済みなら recordedBefore=2 で、
   * 3 件目が現れたら確定する（isPendingMentionRecorded）。
   */
  recordedBefore: number;
}

/**
 * The text of each recorded @-mention (`agent_mention` user message) in the
 * transcript, in order. Compare with {@link isPendingMentionRecorded}.
 *
 * 日本語
 * トランスクリプト中の記録済み @メンション（`agent_mention` 種別のユーザーメッセージ）のテキストを順に返す。
 * {@link isPendingMentionRecorded} で比較に使う。
 */
export function recordedAgentMentionTexts(
  blocks: readonly DaemonTranscriptBlock[],
): string[] {
  const texts: string[] = [];
  for (const block of blocks) {
    if (block.kind !== 'user') continue;
    const meta = (block as { meta?: Record<string, unknown> }).meta;
    const value = meta?.[QWEN_AGENT_MESSAGE_META_KEY];
    if (value === undefined) continue;
    if (parseQwenAgentMessageMeta(value)?.kind === 'agent_mention') {
      texts.push((block as { text: string }).text);
    }
  }
  return texts;
}

// 【補足】前後の空白を無視して同一テキストの件数を数える。Number(true) は 1、Number(false) は 0。
function countMentionText(texts: readonly string[], text: string): number {
  const wanted = text.trim();
  return texts.reduce(
    (count, entry) => count + Number(entry.trim() === wanted),
    0,
  );
}

/** True once the record of `mention` is among the recorded mention texts. （`mention` の記録が記録済みメンションテキストに現れたら true） */
export function isPendingMentionRecorded(
  mention: PendingAgentMention,
  recordedTexts: readonly string[],
): boolean {
  return countMentionText(recordedTexts, mention.text) > mention.recordedBefore;
}

// 【補足】既定値用の空配列をモジュールレベルで 1 つだけ作る。引数既定値に `[]` と書くと描画ごとに
// 新しい配列になり、依存配列に入れた useEffect/useMemo が毎回再実行されてしまうため。
const NO_MENTION_TEXTS: readonly string[] = [];

/** Idempotency key for one @-mention post (`[A-Za-z0-9_.:-]{1,128}`). （@メンション投稿 1 件分の冪等性キー（idempotency key）） */
// 【補足】同じキーで再投稿すると、デーモンは記録を二重に作らず既存の結果を返す（下の unsettledMention 参照）。
function newClientMessageId(): string {
  return `mention:${randomUUID()}`;
}

// 【補足】戻り値:
// - providers: ChatEditor の @ ピッカーに渡す候補プロバイダー（エージェント・小隊・「新規エージェント」）
// - submit: ChatEditor の onSubmit に渡す送信関数（メンションなら mention 投稿、そうでなければ onSubmit へ委譲）
// - pending: メンション投稿の処理中フラグ
// - pendingMentions: 現在のセッションで保留中（未記録）のメンション
// 多くのコールバックを useRef 経由で読んでいるのは、親が毎描画で新しい関数を渡しても
// providers / submit の参照を安定させ、メモ化された ChatEditor の再描画を避けるため。
export function useAgentChatEntry({
  enabled,
  cwd,
  baseUrl,
  token,
  client,
  sessionApi,
  sessionApiFor,
  ensureSession,
  onSubmit,
  onError,
  onCreateAgent,
  sessionId,
  recordedMentionTexts = NO_MENTION_TEXTS,
  t,
}: {
  enabled: boolean;
  cwd?: string;
  baseUrl: string;
  token?: string;
  client?: DaemonClient;
  /** The session routes of the same workspace (`cwd`). （同じワークスペース（`cwd`）のセッションルート） */
  sessionApi?: SessionAgentsApi;
  /**
   * The session routes of another workspace, for a session that lives
   * elsewhere. Defaults to the HTTP routes of that workspace.
   *
   * 日本語
   * 別のワークスペースにあるセッション用の、そのワークスペースのセッションルート。
   * 省略時はそのワークスペースの HTTP ルートを使う。
   */
  sessionApiFor?: (workspaceCwd: string) => SessionAgentsApi;
  /**
   * The current chat session, creating it first when this is a new chat (the
   * same lazy creation an ordinary first prompt goes through), with the
   * workspace it was created in.
   *
   * 日本語
   * 現在のチャットセッション。新しいチャットなら先に作成する（通常の最初のプロンプトと同じ遅延作成）。
   * 作成先のワークスペースも返す。
   * 【補足】戻り値は 4 通りのユニオン: AgentMentionSession（詳細付き）、string（セッション ID のみ）、
   * `{ paused: true }`（過負荷で一時停止中）、undefined（作成失敗）。下の submit 内で分岐する。
   */
  ensureSession: () => Promise<
    AgentMentionSession | string | { paused: true } | undefined
  >;
  onSubmit: Submit;
  onError: (message: string) => void;
  /** Offered as the picker's last item: open the New agent page. （ピッカーの最後の項目として提示: 新規エージェントページを開く） */
  onCreateAgent?: () => void;
  /** The session the chat shows; only its pending @-mentions are returned. （チャットが表示しているセッション。そのセッションの保留中 @メンションだけを返す） */
  sessionId?: string;
  /**
   * {@link recordedAgentMentionTexts} of that session's transcript, memoized:
   * a pending @-mention is dropped once its record shows up here.
   *
   * 日本語
   * そのセッションのトランスクリプトに対する {@link recordedAgentMentionTexts} の結果（メモ化済み）。
   * 保留中の @メンションは、その記録がここに現れた時点で取り除かれる。
   */
  recordedMentionTexts?: readonly string[];
  /**
   * The caller's translator. App calls this hook above its I18nProvider, where
   * useI18n() would hand back the default that echoes keys.
   *
   * 日本語
   * 呼び出し側の翻訳関数。App はこのフックを I18nProvider より上（外側）で呼ぶため、そこで useI18n() を
   * 使うとキーをそのまま返す既定の翻訳関数が返ってしまう。
   */
  t: ReturnType<typeof useI18n>['t'];
}) {
  // Read through a ref so a new handler each render keeps `providers` stable.
  // ref 経由で読むことで、描画ごとに新しいハンドラーが来ても `providers` の参照を安定させる。
  const createAgentRef = useRef(onCreateAgent);
  createAgentRef.current = onCreateAgent;
  const canCreateAgent = onCreateAgent !== undefined;
  // 【補足】名簿キャッシュ。api（どのクライアントで取ったか）・at（取得時刻）・Promise 本体を持つ。
  // Promise ごとキャッシュするので、同時に複数回呼ばれても HTTP リクエストは 1 回にまとまる。
  const roster = useRef<
    | { api: unknown; at: number; agents: Promise<WorkspaceAgentSummaryView[]> }
    | undefined
  >(undefined);
  const squadRoster = useRef<
    | { api: unknown; at: number; squads: Promise<SessionSquadView[]> }
    | undefined
  >(undefined);
  const api = useMemo(
    () =>
      enabled && cwd
        ? createThreadsHttpApi(baseUrl, token, cwd, client)
        : undefined,
    [enabled, cwd, baseUrl, token, client],
  );
  const activeApi = useRef(api);
  activeApi.current = api;
  // Names known so far, so a typed @query can be claimed without waiting.
  // これまでに分かっている名前。入力中の @クエリを待たずに自プロバイダーの担当と主張できるようにする。
  const agentNames = useRef<string[]>([]);
  const squadNames = useRef<string[]>([]);
  // 【補足】busy は同期的な二重送信防止（ref なので即時反映）、pending は UI 表示用の状態。
  // submission は送信の世代番号で、api 切替や再送で古い非同期処理の結果を無視するために使う。
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const submission = useRef(0);
  const [pendingMentions, setPendingMentions] = useState<PendingAgentMention[]>(
    [],
  );
  const pendingMentionsRef = useRef(pendingMentions);
  pendingMentionsRef.current = pendingMentions;
  const recordedMentions = useRef({ sessionId, texts: recordedMentionTexts });
  recordedMentions.current = { sessionId, texts: recordedMentionTexts };
  // A record landed: its echo goes, so the message is never shown twice.
  // 記録が届いたら仮表示を消す。これでメッセージが二重に表示されることはない。
  useEffect(() => {
    setPendingMentions((current) => {
      const next = current.filter(
        (mention) =>
          mention.sessionId !== sessionId ||
          !isPendingMentionRecorded(mention, recordedMentionTexts),
      );
      return next.length === current.length ? current : next;
    });
  }, [sessionId, recordedMentionTexts]);
  const visiblePendingMentions = useMemo(
    () =>
      pendingMentions.filter(
        (mention) =>
          mention.sessionId === sessionId &&
          !isPendingMentionRecorded(mention, recordedMentionTexts),
      ),
    [pendingMentions, sessionId, recordedMentionTexts],
  );
  // The composer receives these straight as props, so both identities have to
  // survive re-renders: `atProviders` feeds a memoized ChatEditor comparison
  // and `submit` a memoized onSubmit prop.
  //
  // 日本語
  // 入力欄（composer）はこれらを props として直接受け取るので、どちらも再描画をまたいで同一参照で
  // なければならない。`atProviders` はメモ化された ChatEditor の比較に、`submit` はメモ化された
  // onSubmit prop に使われる。
  // 【補足】listAgents の流れ: TTL 内で同じ api ならキャッシュ済み Promise を返す → そうでなければ取得し、
  // 成功時に agentNames を更新（その間に新しい取得が始まっていれば無視）、失敗時はキャッシュを消して次回再取得。
  const listAgents = useCallback(() => {
    if (!api) return Promise.resolve([]);
    const cached = roster.current;
    if (cached?.api === api && Date.now() - cached.at < ROSTER_TTL_MS)
      return cached.agents;
    const agents = api.listAgents().then((result) => result.agents);
    roster.current = { api, at: Date.now(), agents };
    void agents.then(
      (list) => {
        if (roster.current?.agents !== agents) return;
        agentNames.current = list
          .filter((agent) => agent.enabled && !agent.retiredAt)
          .map((agent) => agent.name.toLowerCase());
      },
      () => {},
    );
    agents.catch(() => {
      if (roster.current?.agents === agents) roster.current = undefined;
    });
    return agents;
  }, [api]);
  // Squads, cached like the roster. A daemon without squad routes has none.
  // 小隊も名簿と同様にキャッシュする。小隊ルートの無いデーモンでは空。
  // 【補足】こちらは失敗時も空配列に解決する（reject しない）ので、送信処理は小隊なしとして続行できる。
  const listSquads = useCallback((): Promise<SessionSquadView[]> => {
    if (!api?.listSquads) return Promise.resolve([]);
    const cached = squadRoster.current;
    if (cached?.api === api && Date.now() - cached.at < ROSTER_TTL_MS)
      return cached.squads;
    const squads = api.listSquads().then(
      (result) => result.squads,
      (): SessionSquadView[] => [],
    );
    squadRoster.current = { api, at: Date.now(), squads };
    void squads.then((list) => {
      if (squadRoster.current?.squads !== squads) return;
      squadNames.current = engageableSquads(list).map((squad) =>
        squad.name.toLowerCase(),
      );
    });
    return squads;
  }, [api]);
  // Load the roster up front so the first typed @name already resolves.
  // 最初に入力した @name がすでに解決できるよう、名簿を先に読み込んでおく。
  // 【補足】api が変わる（ワークスペース切替など）と listAgents/listSquads も変わりこのエフェクトが再実行され、
  // 世代番号を進めて進行中の送信を無効化し、状態をリセットする。
  useEffect(() => {
    submission.current += 1;
    busy.current = false;
    setPending(false);
    agentNames.current = [];
    squadNames.current = [];
    listAgents().catch(() => {});
    void listSquads();
  }, [listAgents, listSquads]);
  // 【補足】@ ピッカーへの候補プロバイダー。claimsTypedQuery は入力中のクエリが既知の名前の接頭辞なら
  // このプロバイダーが担当すると主張する（同期判定のため ref の名前リストを使う）。search は
  // エージェント → 小隊 → 「新規エージェント」の順に候補を返す。`as const` は 'mask' を string ではなく
  // リテラル型として扱わせ、型の期待（'mask' | ...）に合わせるため。
  const providers = useMemo<WebShellAtProvider[]>(
    () =>
      api
        ? [
            {
              id: 'workspace-collaborators',
              label: t('collab.mention.provider'),
              claimsTypedQuery: (query) => {
                const lower = query.toLowerCase();
                return [...agentNames.current, ...squadNames.current].some(
                  (name) => name.startsWith(lower),
                );
              },
              search: async ({ query }) => [
                ...(await listAgents())
                  .filter(
                    (agent) =>
                      agent.enabled &&
                      !agent.retiredAt &&
                      agent.name.toLowerCase().includes(query.toLowerCase()),
                  )
                  .map((agent) => ({
                    id: agent.id,
                    label: agent.name,
                    // "Program · Runtime", as on the Agents page.
                    // A local agent can run Claude Code or Codex too.
                    // 「プログラム · ランタイム」の形式（Agents ページと同じ）。
                    // ローカルのエージェントも Claude Code や Codex を実行できる。
                    subtitle: `${programLabel(agent.execution?.provider)} · ${
                      // An older daemon sends no runtime: it runs here.
                      // 古いデーモンは runtime を送らない: その場合はこのマシンで動く。
                      !agent.runtime || agent.runtime.kind === 'local'
                        ? t('collab.agent.thisComputer')
                        : agent.runtime.label
                    }`,
                    description: t(`collab.agentStatus.${agent.status}`),
                    ...(agent.color ? { iconColor: agent.color } : {}),
                    insertText: `@${agent.name} `,
                  })),
                ...engageableSquads(await listSquads())
                  .filter((squad) =>
                    squad.name.toLowerCase().includes(query.toLowerCase()),
                  )
                  .map((squad) => ({
                    id: `squad:${squad.id}`,
                    label: squad.name,
                    // "Leader alice · 2 member(s)".
                    // 「リーダー alice · メンバー 2 名」のような表示。
                    subtitle: t('collab.squad.summary', {
                      leader: squad.leaderName ?? '—',
                      count: squad.members.length,
                    }),
                    description: t('collab.mention.squad'),
                    icon: SQUAD_PICKER_ICON,
                    iconMode: 'mask' as const,
                    insertText: `@${squad.name} `,
                  })),
                ...(canCreateAgent
                  ? [
                      {
                        id: 'collab:new-agent',
                        label: t('collab.mention.newAgent'),
                        onSelect: () => createAgentRef.current?.(),
                      },
                    ]
                  : []),
              ],
            },
          ]
        : [],
    [api, listAgents, listSquads, canCreateAgent, t],
  );
  // Read through refs so a new callback each render keeps `submit` stable.
  // ref 経由で読むことで、描画ごとに新しいコールバックが来ても `submit` の参照を安定させる。
  const ensureSessionRef = useRef(ensureSession);
  ensureSessionRef.current = ensureSession;
  const sessionApiForRef = useRef(sessionApiFor);
  sessionApiForRef.current = sessionApiFor;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  // The last post whose outcome is unknown (it threw). A retry of the same
  // text in the same session reuses its clientMessageId, so the daemon
  // replays the record instead of writing and running it twice.
  //
  // 日本語
  // 結果が不明な（例外が投げられた）最後の投稿。同じセッションで同じテキストを再送するときは
  // その clientMessageId を再利用するので、デーモンは記録を二重に書いて二重実行する代わりに既存の記録を再生する。
  // 【補足】ネットワーク切断などで「サーバーには届いたが応答を受け取れなかった」場合の二重実行を防ぐ冪等性の仕組み。
  const unsettledMention = useRef<
    { sessionId: string; text: string; clientMessageId: string } | undefined
  >(undefined);
  // 【補足】送信処理の全体の流れ:
  // 1. @トークンが無い、または API が使えない → 通常の onSubmit に委譲。
  // 2. 処理中なら false を返して送信を拒否（入力欄の下書きは残る）。
  // 3. 非同期で名簿・小隊を取得し、どれにも解決しなければ通常送信に回す（commit で下書きを確定）。
  // 4. 添付ファイルがあればエラー（メンションはテキストのみ対応）。
  // 5. ensureSession でセッションを確保し（新規チャットなら作成）、別ワークスペースなら別ルートを使う。
  // 6. clientMessageId を決めて mention() を投稿。成功したら commit で入力欄を確定・クリア。
  // 7. deferred なら保留中メンションに追加、squadError があればエラー表示。
  // 8. finally でセッション解放と busy/pending の解除。
  // 同期的な戻り値は常に false（入力欄は自分ではクリアせず、成功時に commit で確定させる）。
  const submit = useCallback<Submit>(
    (text, images, files, commit, metadata) => {
      const tokens = mentionTokens(text);
      if (!api || !sessionApi || !cwd || tokens.length === 0)
        return onSubmit(text, images, files, commit, metadata);
      if (busy.current) return false;
      busy.current = true;
      setPending(true);
      const submissionId = ++submission.current;
      void (async () => {
        let releaseDetachedSession: (() => void) | undefined;
        try {
          // No roster (collaboration off here, or the daemon unreachable)
          // means no agent can be addressed: send it as an ordinary message.
          // 名簿が無い（ここでは協調機能が無効、またはデーモンに届かない）ならどのエージェントも宛先にできない:
          // 通常のメッセージとして送る。
          const [agents, squads] = await Promise.all([
            listAgents().catch((): WorkspaceAgentSummaryView[] => []),
            listSquads(),
          ]);
          if (activeApi.current !== api || submission.current !== submissionId)
            return;
          if (
            resolveMentionedAgents(tokens, agents).length === 0 &&
            resolveMentionedSquads(tokens, squads).length === 0
          ) {
            let committed = false;
            const accepted = onSubmit(
              text,
              images,
              files,
              () => {
                committed = true;
                commit?.();
              },
              metadata,
            );
            if (accepted !== false && !committed) commit?.();
            return;
          }
          // TODO(multi-agent): the mention route carries text only (plan
          // §8-6); attachments on an @-mention are refused until it does.
          // TODO(multi-agent): メンションのルートはテキストしか運ばない（計画書 §8-6）。対応するまでは
          // @メンションへの添付を拒否する。
          if (images?.length || files?.length)
            throw new Error(t('collab.mention.noAttachments'));
          // The agents answer inside this chat session, so a new chat gets
          // its session first, exactly as its first prompt would.
          // Creating the session can re-key this hook (the composer's
          // workspace settles on the new session's), so no staleness check
          // from here on: the message belongs to the session just created.
          //
          // 日本語
          // エージェントはこのチャットセッション内で応答するので、新しいチャットは最初のプロンプトと全く同じように
          // まずセッションを得る。セッションを作るとこのフックのキーが変わりうる（入力欄のワークスペースが新しい
          // セッションのものに確定する）ため、ここから先は古さ（staleness）のチェックをしない:
          // メッセージは今作ったセッションに属する。
          const ensured = await ensureSessionRef.current();
          if (
            ensured &&
            typeof ensured === 'object' &&
            'paused' in ensured &&
            ensured.paused
          ) {
            // Overload pause was already surfaced by ensureSession; keep the
            // draft without throwing a contradictory collab.mention.noSession.
            // 過負荷による一時停止はすでに ensureSession が表示している。矛盾する collab.mention.noSession
            // を投げずに下書きを残す。
            return;
          }
          const target: AgentMentionSession | undefined =
            typeof ensured === 'string'
              ? { sessionId: ensured }
              : ensured && 'paused' in ensured
                ? undefined
                : ensured;
          releaseDetachedSession = target?.release;
          if (!target?.sessionId)
            throw new Error(t('collab.mention.noSession'));
          // A new chat whose workspace picker pointed elsewhere created its
          // session in that workspace: its routes are the ones that know it.
          // The server re-resolves the names against that workspace's roster
          // and refuses a message that names none of its agents.
          //
          // 日本語
          // ワークスペース選択が別の場所を指していた新しいチャットは、そのワークスペースにセッションを作った:
          // そのセッションを知っているのはそちらのルート。サーバーはそのワークスペースの名簿で名前を解決し直し、
          // どのエージェントも指していないメッセージは拒否する。
          const otherWorkspace =
            target.workspaceCwd && target.workspaceCwd !== cwd
              ? target.workspaceCwd
              : undefined;
          const routes = otherWorkspace
            ? (sessionApiForRef.current?.(otherWorkspace) ??
              createSessionAgentsHttpApi(
                baseUrl,
                token,
                otherWorkspace,
                client,
              ))
            : sessionApi;
          const targetSessionId = target.sessionId;
          // Counted before posting, so a record that lands quickly is still
          // the one that settles this message.
          // 投稿前に数えておく。そうすれば素早く届いた記録も、このメッセージを確定させる記録として扱える。
          const shown = recordedMentions.current;
          const recordedBefore =
            (shown.sessionId === targetSessionId
              ? countMentionText(shown.texts, text)
              : 0) +
            pendingMentionsRef.current.filter(
              (mention) =>
                mention.sessionId === targetSessionId &&
                mention.text.trim() === text.trim(),
            ).length;
          const retry = unsettledMention.current;
          const clientMessageId =
            retry?.sessionId === targetSessionId && retry.text === text
              ? retry.clientMessageId
              : newClientMessageId();
          unsettledMention.current = {
            sessionId: targetSessionId,
            text,
            clientMessageId,
          };
          // The daemon records the @-mention and streams it back as a user
          // message, live and on replay alike, so there is no local echo...
          // デーモンは @メンションを記録し、ライブでも再生（replay）でもユーザーメッセージとしてストリームで
          // 返してくるので、ローカルでの仮表示（echo）はしない…
          const result = await routes.mention(targetSessionId, {
            text,
            clientMessageId,
          });
          unsettledMention.current = undefined;
          commit?.();
          // ...unless a main-model turn is running: the record waits for it
          // to settle, and the message is shown as pending until it lands.
          // TODO(multi-agent): matched by text; the live record does not
          // carry the post's clientMessageId to match on.
          //
          // 日本語
          // …ただしメインモデルのターンが実行中の場合は別: 記録はそのターンが落ち着くのを待つので、
          // 記録が届くまでメッセージを保留中として表示する。
          // TODO(multi-agent): テキストで照合している。ライブの記録には照合に使える投稿時の
          // clientMessageId が含まれていないため。
          if (result?.deferred) {
            setPendingMentions((current) => [
              ...current,
              {
                id: clientMessageId,
                sessionId: targetSessionId,
                text,
                recordedBefore,
              },
            ]);
          }
          // Posted, but a squad in it could not start (its leader cannot run).
          // 投稿はできたが、含まれる小隊が開始できなかった（リーダーが実行できない）。
          if (result?.squadError) onErrorRef.current(result.squadError);
        } catch (error) {
          onErrorRef.current(
            error instanceof Error ? error.message : String(error),
          );
        } finally {
          // After the mention settles (or fails): releasing earlier would
          // let the daemon close the idle session before the post lands.
          // メンションが確定（または失敗）した後に解放する。早く解放すると、投稿が届く前にデーモンが
          // アイドルなセッションを閉じてしまう。
          releaseDetachedSession?.();
          if (submission.current === submissionId) {
            busy.current = false;
            setPending(false);
          }
        }
      })();
      return false;
    },
    [
      api,
      sessionApi,
      cwd,
      baseUrl,
      token,
      client,
      onSubmit,
      listAgents,
      listSquads,
      t,
    ],
  );
  return {
    providers,
    submit,
    pending,
    pendingMentions: visiblePendingMentions,
  };
}
