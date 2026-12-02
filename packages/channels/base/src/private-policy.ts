// 【補足】このファイルの役割: チャネル設定から「プライベート（1 対 1 / DM）メッセージの受け付けポリシー」を
// 決定する。新しい設定キー privatePolicy を優先し、無ければ旧来のキー（dmPolicy / senderPolicy）から
// 互換的に導出する。
// 主な呼び出し元: packages/channels/email/src/config.ts、packages/channels/{dingtalk,wecom,email}/src/managed-*-adapter.ts。
// ポリシーの意味（types.ts の PrivatePolicy 参照）:
//   disabled = プライベートメッセージを受け付けない / allowlist = 許可リストの送信者のみ /
//   pairing = ペアリングコードで承認した送信者のみ / open = 誰でも可
import type { PrivatePolicy } from './types.js';

export function resolvePrivatePolicy(config: {
  privatePolicy?: unknown;
  senderPolicy?: unknown;
  dmPolicy?: unknown;
}): PrivatePolicy {
  // 【補足】優先順位: privatePolicy > (dmPolicy === 'disabled' なら 'disabled') > senderPolicy > 既定 'allowlist'。
  // `??` は左辺が null/undefined のときだけ右辺を使う演算子（Java の Objects.requireNonNullElse に近い）。
  const policy =
    config.privatePolicy !== undefined
      ? config.privatePolicy
      : config.dmPolicy === 'disabled'
        ? 'disabled'
        : (config.senderPolicy ?? 'allowlist');
  // 【補足】unknown 型の値を既知の文字列だけに絞り込んで返す。それ以外は設定ミスとしてエラーにする。
  switch (policy) {
    case 'disabled':
      return 'disabled';
    case 'allowlist':
      return 'allowlist';
    case 'pairing':
      return 'pairing';
    case 'open':
      return 'open';
    default:
      throw new Error(
        'Channel privatePolicy must be one of: disabled, allowlist, pairing, open.',
      );
  }
}
