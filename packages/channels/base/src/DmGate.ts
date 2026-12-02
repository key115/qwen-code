// 【補足】このファイルの役割: 個人チャット（DM、グループ以外）宛てのメッセージを、チャネル設定の
// DM ポリシーで通す/落とすかを判定するゲート。
// - ChannelBase のコンストラクタ（packages/channels/base/src/ChannelBase.ts）で
//   privatePolicy が 'disabled' なら 'disabled'、それ以外は 'open' として生成される。
// - グループ側は GroupGate、送信者ごとの許可（allowlist/pairing）は SenderGate が担当する。
//   DmGate は「DM を一律に受け付けるか」だけを見る最小のゲート。
// 【補足】`import type` は型情報だけを取り込む ESM 構文で、コンパイル後の JS には残らない。
import type { DmPolicy, Envelope } from './types.js';

// 【補足】判定結果。reason は拒否理由で、`?` は省略可能（undefined になり得る）プロパティを表す。
export interface DmCheckResult {
  allowed: boolean;
  reason?: 'disabled';
}

export class DmGate {
  private policy: DmPolicy;

  constructor(policy: DmPolicy = 'open') {
    this.policy = policy;
  }

  /**
   * DM check: policy gating for private/non-group messages.
   * Evaluation order:
   *   1. Group messages bypass this gate (handled by GroupGate)
   *   2. dmPolicy (disabled → drop)
   *
   * Symmetric with GroupGate — GroupGate owns group messages,
   * DmGate owns DM messages.
   *
   * 日本語
   * DM チェック: 個人チャット（グループ以外）のメッセージに対するポリシー判定。
   * 評価順:
   *   1. グループメッセージはこのゲートを素通りする（GroupGate が扱う）
   *   2. dmPolicy（disabled → 破棄）
   *
   * GroupGate と対称的な設計 — GroupGate がグループメッセージを、
   * DmGate が DM を受け持つ。
   * 【補足】ChannelBase の受信処理でグループ判定（groupGate.check）の後に呼ばれる。
   */
  check(envelope: Envelope): DmCheckResult {
    if (envelope.isGroup) {
      return { allowed: true };
    }

    if (this.policy === 'disabled') {
      return { allowed: false, reason: 'disabled' };
    }

    return { allowed: true };
  }
}
