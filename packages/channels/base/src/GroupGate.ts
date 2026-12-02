// 【補足】このファイルの役割: グループチャット宛てのメッセージを通すかどうかを判定するゲート。
// グループポリシー（disabled / open / allowlist / pairing）、グループ許可リスト、グループ単位の
// ペアリング承認、メンション必須（requireMention）の順に評価する。
// - ChannelBase のコンストラクタ（packages/channels/base/src/ChannelBase.ts）で this.groupGate として生成され、
//   受信前チェックで check() が呼ばれる。グループ内の「誰が」話せるかは SenderGate、
//   DM の可否は DmGate が担当する。
// - lowercaseGroupAllowedUsers() は GitLab のようにユーザー ID が大文字小文字を区別しない
//   プラットフォームのアダプター（packages/channels/gitlab/src/GitlabAdapter.ts）が使う。
import type { GroupPolicy, GroupConfig, Envelope } from './types.js';
import type {
  CreatePairingRequestResult,
  PairingStore,
} from './PairingStore.js';

// 【補足】判定結果。reason は拒否理由で、呼び出し側はこれを見てログ・返信の有無を変える:
//   - disabled: グループ機能が無効 / not_allowlisted: 許可リストに無いグループ
//   - mention_required: bot へのメンションも返信もない（通常のグループ会話。黙って捨てる）
//   - pairing_trigger_required: 未承認グループで、メンション/返信が無い（またはリクエスト作成を抑止）
//   - pairing_required: 未承認グループでメンション/返信があり、ペアリングリクエストを作成/再利用した
export interface GroupCheckResult {
  allowed: boolean;
  reason?:
    | 'disabled'
    | 'not_allowlisted'
    | 'mention_required'
    | 'pairing_trigger_required'
    | 'pairing_required';
  /** Set when the check denies with `pairing_required` (a pairing request was created or reused). （`pairing_required` で拒否したときに設定される。ペアリングリクエストを作成または再利用した結果） */
  pairing?: CreatePairingRequestResult;
}

export class GroupGate {
  private policy: GroupPolicy;
  private groups: Record<string, GroupConfig>;
  private pairingStore: PairingStore | null;
  // 【補足】グループ ID の正規化関数（関数型のフィールド）。既定は恒等関数で、大文字小文字を区別しない
  // プラットフォームではチャネル側の normalizeGroupId()（例: 小文字化）が渡される。
  private normalizeGroupId: (groupId: string) => string;

  constructor(
    policy: GroupPolicy = 'disabled',
    groups: Record<string, GroupConfig> = {},
    pairingStore?: PairingStore,
    normalizeGroupId: (groupId: string) => string = (groupId) => groupId,
  ) {
    this.policy = policy;
    this.groups = groups;
    this.pairingStore = pairingStore ?? null;
    this.normalizeGroupId = normalizeGroupId;
  }

  /**
   * Configured groups are matched verbatim first. Platforms whose group IDs
   * are case-insensitive (GitHub repository full names) also match a
   * normalized key, so the operator's spelling admits the canonical ID the
   * platform reports.
   *
   * 日本語
   * 設定済みグループはまず文字列そのままで照合する。グループ ID が大文字小文字を区別しない
   * プラットフォーム（GitHub のリポジトリのフルネームなど）では正規化したキーでも照合するので、
   * 運用者がどんな表記で書いても、プラットフォームが報告する正規の ID に一致する。
   * 【補足】Object.hasOwn を使うのは、`toString` のようなプロトタイプ由来のキーを誤って
   * 設定済みとみなさないため。
   */
  private groupConfigFor(groupId: string): GroupConfig | undefined {
    if (Object.hasOwn(this.groups, groupId)) return this.groups[groupId];
    const normalized = this.normalizeGroupId(groupId);
    for (const [key, group] of Object.entries(this.groups)) {
      if (this.normalizeGroupId(key) === normalized) return group;
    }
    return undefined;
  }

  /**
   * Full group check: policy + allowlist + pairing + mention gating.
   * Evaluation order:
   *   1. groupPolicy (disabled → drop)
   *   2. group allowlist (allowlist mode, no match → drop)
   *   3. group pairing (pairing mode, group not approved → drop; an explicit
   *      mention or reply creates or returns a pending pairing request unless
   *      `options.createPairingRequest` is false)
   *   4. mention gating (requireMention + not mentioned → drop silently)
   *
   * Under the pairing policy the pairing step itself drops ambient
   * (unmentioned, non-reply) messages before any request is created. Mention
   * gating then runs before the sender gate so unmentioned messages in
   * approved groups don't trigger sender pairing flows.
   *
   * 日本語
   * グループの完全チェック: ポリシー + 許可リスト + ペアリング + メンション判定。
   * 評価順:
   *   1. groupPolicy（disabled → 破棄）
   *   2. グループ許可リスト（allowlist モードで一致なし → 破棄）
   *   3. グループペアリング（pairing モードでグループ未承認 → 破棄。明示的なメンションまたは返信が
   *      あれば、`options.createPairingRequest` が false でない限り、保留中のペアリングリクエストを
   *      作成するか既存のものを返す）
   *   4. メンション判定（requireMention かつメンションなし → 黙って破棄）
   *
   * pairing ポリシーでは、ペアリングの段階そのものが、リクエスト作成前に周辺の
   * （メンションも返信もない）メッセージを落とす。その後メンション判定を送信者ゲートより前に行うので、
   * 承認済みグループ内のメンションなしメッセージが送信者のペアリングフローを起動することはない。
   * 【補足】options.createPairingRequest=false は ChannelBase がペアリング要求の作成を後回しにしたい
   * 場合（deferPairingRequests）や副作用なしで判定したい場合に使う。
   */
  check(
    envelope: Envelope,
    options: { createPairingRequest?: boolean } = {},
  ): GroupCheckResult {
    if (!envelope.isGroup) {
      return { allowed: true };
    }

    if (this.policy === 'disabled') {
      return { allowed: false, reason: 'disabled' };
    }

    if (this.policy === 'allowlist') {
      // In allowlist mode, "*" is only a default config — not a wildcard allow.
      // The group must be explicitly listed by ID.
      // allowlist モードでは "*" は既定設定にすぎず、ワイルドカード許可ではない。
      // グループは ID で明示的に列挙されていなければならない。
      if (!this.groupConfigFor(envelope.chatId)) {
        return { allowed: false, reason: 'not_allowlisted' };
      }
    }

    if (
      this.policy === 'pairing' &&
      !this.pairingStore?.isGroupApproved(envelope.chatId)
    ) {
      if (
        options.createPairingRequest === false ||
        (!envelope.isMentioned && !envelope.isReplyToBot)
      ) {
        return { allowed: false, reason: 'pairing_trigger_required' };
      }
      const result = this.pairingStore?.createGroupRequest(
        envelope.chatId,
        envelope.chatName || envelope.chatId,
        envelope.senderId,
        envelope.senderName,
      );
      return {
        allowed: false,
        reason: 'pairing_required',
        pairing: result ?? { rejected: 'cap_reached' },
      };
    }

    // 【補足】requireMention の決定順: グループ個別設定 → "*"（既定設定）→ true。
    // `??` は左辺が null/undefined のときだけ右辺を使う演算子（false は採用される点が || と異なる）。
    const requireMention =
      this.groupConfigFor(envelope.chatId)?.requireMention ??
      this.groups['*']?.requireMention ??
      true;

    if (requireMention && !envelope.isMentioned && !envelope.isReplyToBot) {
      return { allowed: false, reason: 'mention_required' };
    }

    return { allowed: true };
  }

  isGroupApproved(groupId: string): boolean {
    return this.pairingStore?.isGroupApproved(groupId) ?? false;
  }

  /**
   * Whether the group passes the policy, allowlist and pairing steps of
   * `check`, mention gating aside. Has no side effects: it never creates a
   * pairing request.
   *
   * 日本語
   * メンション判定を除き、グループが `check` のポリシー・許可リスト・ペアリングの各段階を通るか。
   * 副作用はなく、ペアリングリクエストを作成することはない。
   * 【補足】packages/channels/github/src/GithubAdapter.ts の waivesBoundMention() が、
   * セッションに紐づいた PR でメンション無しのコメントを受け付けてよいかを判断する際に使う。
   */
  admits(groupId: string): boolean {
    if (this.policy === 'disabled') return false;
    if (this.policy === 'allowlist' && !this.groupConfigFor(groupId)) {
      return false;
    }
    if (this.policy === 'pairing' && !this.isGroupApproved(groupId)) {
      return false;
    }
    return true;
  }
}

/**
 * Lowercase every per-group `allowedUsers` list in place, for platforms whose
 * user IDs are case-insensitive logins.
 *
 * 日本語
 * ユーザー ID が大文字小文字を区別しないログイン名であるプラットフォーム向けに、
 * グループごとの `allowedUsers` リストをその場で（in place）すべて小文字化する。
 * 【補足】引数のオブジェクト自体を書き換える（戻り値なし）。
 */
export function lowercaseGroupAllowedUsers(
  groups: Record<string, GroupConfig>,
): void {
  for (const group of Object.values(groups)) {
    if (group.allowedUsers) {
      group.allowedUsers = group.allowedUsers.map((u) => u.toLowerCase());
    }
  }
}
