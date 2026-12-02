// 【補足】このファイルの役割: チャネルワーカー（子プロセス）が qwen serve デーモンへ送るプロンプトが
// 「本当にデーモン自身が起動したワーカーから来たものか」を判定するための、プロセス内レジストリ。
// - 登録/取り消し: channel-worker-supervisor.ts がワーカー起動時に
//   registerChannelWorkerPromptAuthorization()、終了時に revokeChannelWorkerPromptAuthorization() を呼ぶ。
//   トークンは CHANNEL_DAEMON_WORKER_SENTINEL 環境変数で子へ渡す randomUUID()（channel-worker-env.ts）。
// - 判定: routes/session-prompt-admission.ts がプロンプトの `_meta` に載ったトークンを
//   isChannelWorkerPromptAuthorized() / isChannelWorkerPromptToken() で照合し、
//   「チャネル経由のプロンプト」として特別扱い（表示テキスト投影やループ検出除外など）してよいか決める。
// - ワーカー側: commands/channel/daemon-worker.ts が `_meta` にトークンと CHANNEL_BOUND_RELAY_META_KEY を付ける。
//
// 【補足】workspacesByToken: トークン → そのワーカーが起動されたワークスペースのパス、の対応表。
// モジュールスコープの Map なので、デーモンプロセス内で 1 つだけ存在する（Java の static フィールド相当）。
// 永続化はしないため、デーモンが再起動すれば全トークンが無効になる。
const workspacesByToken = new Map<string, string>();

// 【補足】ワーカーがプロンプト要求の `_meta` に認可トークンを載せる際のキー名。
// 受け側（session-prompt-admission.ts）はトークンを取り出した後、エージェントへ転送する `_meta` から
// このキーを削除する（判定は取り出した値で行う）。
export const CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY =
  'qwen.daemon.channelPromptAuthorization';

/**
 * Explicit bound-relay intent marker. Cross-workspace channel classification
 * requires it IN ADDITION to a registered worker token and a trusted target:
 * the process-level credential exists for `createBoundSessionsAccessor`
 * relays, not for any prompt a worker happens to address at another
 * workspace. A plain (non-relay) prompt carrying a foreign worker token is
 * classified as an ordinary interactive prompt. The marker is intent, not
 * authentication — a token holder can set it; the security boundary remains
 * token possession plus the target's trust (documented in the design's
 * Constraints and risks).
 *
 * 日本語
 * 「バインド済みリレー（bound relay）」であることを明示する意図マーカー。ワークスペースをまたぐ
 * チャネル分類には、登録済みワーカートークンと信頼済みの宛先に「加えて」このマーカーが必要。
 * プロセス単位の認証情報は `createBoundSessionsAccessor` によるリレーのために存在するのであって、
 * ワーカーがたまたま別ワークスペース宛てに送ったプロンプトのためではない。他ワークスペースの
 * ワーカートークンを持つだけの通常（非リレー）プロンプトは、普通の対話プロンプトとして分類される。
 * このマーカーは「意図」であって「認証」ではない — トークン保持者なら誰でも設定できる。
 * セキュリティ境界はあくまで「トークンを保持していること」と「宛先の信頼状態」である
 * （設計ドキュメントの「Constraints and risks」に記載）。
 */
export const CHANNEL_BOUND_RELAY_META_KEY = 'qwen.daemon.channelBoundRelay';

// 【補足】ワーカー起動時に supervisor から呼ばれ、トークンと起動元ワークスペースを紐づけて登録する。
export function registerChannelWorkerPromptAuthorization(
  token: string,
  workspaceCwd: string,
): void {
  workspacesByToken.set(token, workspaceCwd);
}

// 【補足】ワーカー終了・再起動時に supervisor から呼ばれ、古いトークンを無効化する。
// これを怠ると、終了したワーカーのトークンが使い回せてしまう。
export function revokeChannelWorkerPromptAuthorization(token: string): void {
  workspacesByToken.delete(token);
}

// 【補足】ワークスペース単位の厳密な判定。トークンが登録済みで、かつ登録時のワークスペースが
// プロンプトの宛先ワークスペース（workspaceCwd）と完全一致する場合のみ true。
// token が `unknown` 型なのは、HTTP リクエストの `_meta` から取り出した未検証の値を受けるため
// （typeof で文字列であることを確認してから Map を引く）。
export function isChannelWorkerPromptAuthorized(
  token: unknown,
  workspaceCwd: string,
): boolean {
  return (
    typeof token === 'string' && workspacesByToken.get(token) === workspaceCwd
  );
}

/**
 * Process-level relay check: the token belongs to a registered channel
 * worker, regardless of which workspace it was launched for. Bound delivery
 * is cross-workspace by design (the bindings route is process-global and
 * lists every served workspace). The prompt route uses this ONLY together
 * with the explicit CHANNEL_BOUND_RELAY_META_KEY marker and the target
 * runtime's trust (primary or trusted); a plain prompt carrying a foreign
 * worker token gets no channel classification. The per-workspace check
 * above stays the narrow observable for the supervisor's home-workspace
 * registration and for same-workspace channel turns.
 *
 * 日本語
 * プロセス単位のリレー判定: トークンが、どのワークスペース向けに起動されたかに関係なく、
 * 登録済みのチャネルワーカーのものであるかを確認する。バインド配信（bound delivery）は
 * 設計上ワークスペースをまたぐ（bindings ルートはプロセス全体で 1 つで、配信中の全ワークスペースを列挙する）。
 * プロンプトルートはこれを、明示的な CHANNEL_BOUND_RELAY_META_KEY マーカーおよび宛先ランタイムの
 * 信頼状態（primary または trusted）と「組み合わせた場合にのみ」使う。他ワークスペースのワーカートークンを
 * 持つだけの通常プロンプトはチャネル分類されない。上のワークスペース単位の判定は、supervisor の
 * ホームワークスペース登録や同一ワークスペース内のチャネルターンに対する、狭い観測点として残している。
 */
export function isChannelWorkerPromptToken(token: unknown): boolean {
  return typeof token === 'string' && workspacesByToken.has(token);
}
