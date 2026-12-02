// 【補足】このファイルの役割: メッセージの送信者（ユーザー ID）単位で「この人の発言をエージェントに
// 渡してよいか」を判定するゲート。ポリシーは 4 種類:
//   - disabled: 常に拒否 / open: 常に許可 / allowlist: 設定の allowedUsers に含まれる人だけ許可
//   - pairing: allowedUsers か、PairingStore で承認済みの人だけ許可。未承認ならペアリングコードを発行
// - ChannelBase のコンストラクタ（packages/channels/base/src/ChannelBase.ts）で DM 用の this.gate として
//   生成され、グループ用には senderGateFor() がグループ設定の senders から都度生成する（PairingStore 無し）。
// - 評価順は GroupGate → DmGate → SenderGate（ChannelBase の受信前チェック）。
import type { PrivatePolicy } from './types.js';
import type {
  CreatePairingRequestResult,
  PairingStore,
} from './PairingStore.js';

export interface SenderCheckResult {
  allowed: boolean;
  /** Set when the pairing policy denies the sender. （pairing ポリシーで送信者を拒否したときに設定される） */
  pairing?: CreatePairingRequestResult;
}

export class SenderGate {
  private policy: PrivatePolicy;
  private allowedUsers: Set<string>;
  private pairingStore: PairingStore | null;

  constructor(
    policy: PrivatePolicy,
    allowedUsers: string[] = [],
    pairingStore?: PairingStore,
  ) {
    this.policy = policy;
    this.allowedUsers = new Set(allowedUsers);
    this.pairingStore = pairingStore || null;
  }

  // 【補足】静的な許可リストを丸ごと差し替える。設定を実行時に取り直すアダプター
  // （例: packages/channels/aone/src/AoneAdapter.ts）から呼ばれる。Set を使うのは has() を O(1) にするため。
  replaceAllowedUsers(users: string[]): void {
    this.allowedUsers = new Set(users);
  }

  // 【補足】副作用なしの許可判定。check() と違い、pairing で未承認でもペアリングリクエストを作らない。
  // グループ履歴の記録（recordPendingGroupHistory）や能動送信先の確認など、返信を伴わない場面で使う。
  // `=== true` は pairingStore が null のとき `?.` が undefined を返すので、それを false 扱いにするため。
  isAllowed(senderId: string): boolean {
    switch (this.policy) {
      case 'disabled':
        return false;
      case 'open':
        return true;
      case 'allowlist':
        return this.allowedUsers.has(senderId);
      case 'pairing':
        return (
          this.allowedUsers.has(senderId) ||
          this.pairingStore?.isApproved(senderId) === true
        );
      default:
        throw new Error(`Unknown sender policy: ${this.policy}`);
    }
  }

  // 【補足】受信メッセージ処理用の許可判定。pairing ポリシーで未承認の場合は PairingStore に
  // リクエストを作成し、結果（コード、または拒否理由）を pairing に入れて返す。呼び出し側
  // （ChannelBase）はそれを使ってペアリングコードを送信者に返信する。
  // pairingStore が無い場合は `?? { rejected: 'cap_reached' }` で「発行できなかった」扱いにする。
  check(senderId: string, senderName?: string): SenderCheckResult {
    switch (this.policy) {
      case 'disabled':
        return { allowed: false };
      case 'open':
        return { allowed: true };
      case 'allowlist':
        return { allowed: this.allowedUsers.has(senderId) };
      case 'pairing': {
        // Check static allowlist first
        // まず静的な許可リスト（設定の allowedUsers）を確認する
        if (this.allowedUsers.has(senderId)) {
          return { allowed: true };
        }
        // Check dynamic approved list
        // 次に動的な承認済みリスト（PairingStore）を確認する
        if (this.pairingStore?.isApproved(senderId)) {
          return { allowed: true };
        }
        // Generate pairing code
        // ペアリングコードを生成する
        const result = this.pairingStore?.createRequest(
          senderId,
          senderName || senderId,
        );
        return {
          allowed: false,
          pairing: result ?? { rejected: 'cap_reached' },
        };
      }
      default:
        throw new Error(`Unknown sender policy: ${this.policy}`);
    }
  }
}
