/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 別の Qwen Code セッション（ピア peer）から届いたメッセージが、
// 受信ゲート（inbound gate）で「保留（held）」された場合に、ユーザーへ配送してよいかを尋ねるダイアログ。
// - 呼び出し元: components/DialogManager.tsx が描画し、状態は hooks/usePeerInboundApproval.ts が管理する。
// - 承認（APPROVE）するとメッセージ全体がこのセッションに届き、拒否（DENY）すると破棄され送信者へ通知される。
// - 送信者名・アドレスは送信側の自己申告なので、「検証されていない」ことを画面上で明示するのが設計の要点。
// - Ink は React でターミナル UI を描く仕組み。<Box> は div 相当、<Text> は文字列表示に当たる。
import { Box, Text } from 'ink';
import type React from 'react';
import { useCallback } from 'react';
import {
  formatPeerAttribution,
  joinPeerAttribution,
  type HeldMessageSummary,
  type HoldCause,
} from '@qwen-code/core';
import { theme } from '../semantic-colors.js';
import { BRAND_CLI_NAME } from '@qwen-code/core';
import {
  RadioButtonSelect,
  type RadioSelectItem,
} from './shared/RadioButtonSelect.js';
import { BaseTabDialog } from './shared/BaseTabDialog.js';

// 【補足】ユーザーの選択肢。TypeScript の文字列 enum は Java の enum に近いが、実体は 'approve' などの文字列値。
export enum PeerInboundApprovalChoice {
  APPROVE = 'approve',
  DENY = 'deny',
}

export interface PeerInboundApprovalResult {
  choice: PeerInboundApprovalChoice;
}

// 【補足】ダイアログに渡す「1 件分の承認リクエスト」の状態。usePeerInboundApproval.ts が組み立てる。
export interface PeerInboundApprovalRequestState {
  /** Held-message id, used to resolve the message when the user answers. */
  // 保留中のメッセージの ID。
  // ユーザーが回答したとき、処理対象を特定するために使う。
  id: string;
  cause: HoldCause;
  summary: HeldMessageSummary;
  /** Messages held behind this one, which are reviewable only via `/peers`. */
  // 現在の項目の後ろに保留されていて、/peers からだけ確認できるメッセージ。
  otherHeldCount: number;
  /** True when the claimed address matches a session in the local registry. */
  // 申告されたアドレスがローカルレジストリのセッションに一致した場合は真。
  knownPeer: boolean;
}

interface PeerInboundApprovalDialogProps {
  request: PeerInboundApprovalRequestState;
  onComplete: (result: PeerInboundApprovalResult) => void;
}

// 【補足】保留理由（HoldCause）ごとの説明文。Record<string, string> は Java の Map<String, String> 相当の
// オブジェクト型。各理由の意味:
//   1. no-mode-asserted   … 本セッションが権限チェックを省略するモードで、送信側が自分のモードを申告していない
//   2. mode-mismatch      … 送信側と本セッションで権限モード（permission posture）が異なる
//   3. unregistered-sender… 送信元アドレスがローカルのセッション登録簿（registry）にない
//   4. repo-setting       … リポジトリの設定ファイルが「受信メッセージを保留せよ」と指定している
// 未知の理由ではキーが見つからず undefined になり、説明文は表示されない（下の explanation ? ... : null）。
const CAUSE_EXPLANATIONS: Record<string, string> = {
  'no-mode-asserted':
    'This session bypasses permission checks, and the sender did not declare its own. Anything it asks for would run without a further prompt.',
  'mode-mismatch':
    'The sending session runs with a different permission posture than this one, so it may be asking this session to do something it could not do itself.',
  // Read on access so the explanation names the installed product.
  // 実際にインストールされている製品名を説明に入れるため、参照時に読み取る。
  // 【補足】`get 'key'()` はゲッター（getter）。プロパティを読むたびに関数が実行される。
  get 'unregistered-sender'() {
    return `The sender's address does not match any registered session on this machine, so it may not be a ${BRAND_CLI_NAME} session at all.`;
  },
  'repo-setting':
    'A settings file in this repository asks for inbound peer messages to be held. That is a decision the repository made, not one you made, so it is put to you rather than applied silently.',
};

/**
 * Approval prompt for a peer message the inbound gate parked.
 *
 * Everything shown here is peer-authored and was sanitized and truncated on the
 * way in. The dialog states both facts rather than presenting the text as
 * trustworthy or complete: identity is a claim, and approving delivers the whole
 * message, not just the excerpt on screen.
 */
// 受信時の判定で保留されたピアのメッセージについて承認を求める画面。
// 表示する内容は送信側が記述し、受信時に無害化と切り詰めが施されている。
// 本人情報は自己申告であり、承認すると表示中の抜粋だけでなくメッセージ全体が届くことを明示する。
export const PeerInboundApprovalDialog: React.FC<
  PeerInboundApprovalDialogProps
> = ({ request, onComplete }) => {
  // 【補足】useCallback は関数を再レンダリングのたびに作り直さないためのフック（React hook）。
  // Esc などでダイアログを閉じた場合（onClose）も「拒否」扱いにする。安全側に倒す設計。
  const handleDeny = useCallback(() => {
    onComplete({ choice: PeerInboundApprovalChoice.DENY });
  }, [onComplete]);

  const handleSelect = useCallback(
    (choice: PeerInboundApprovalChoice) => {
      onComplete({ choice });
    },
    [onComplete],
  );

  const options: Array<RadioSelectItem<PeerInboundApprovalChoice>> = [
    {
      label: 'Deliver it to this session',
      value: PeerInboundApprovalChoice.APPROVE,
      key: 'approve',
    },
    {
      label: 'Decline — drop it and tell the sender',
      value: PeerInboundApprovalChoice.DENY,
      key: 'deny',
    },
  ];

  const { summary } = request;
  // One formatter for every surface that names a sender, so the dialog, the
  // hold notice and the feed row cannot describe the same message three ways.
  // The handle inside it is derived from the address rather than read from the
  // message, which is what lines it up with `/peers` — but it is not evidence
  // of who sent this: the address is a claim too.
  // 送信者を示すすべての画面で書式を共通にし、同じメッセージの確認画面、保留通知、フィード行で表示が食い違うのを防ぐ。
  // ハンドルは本文から取らずアドレスから導くので /peers と照合できるが、アドレス自体も自己申告であり、送信者を認証する根拠にはならない。
  const attribution = formatPeerAttribution({
    from: summary.claimedAddress,
    ...(summary.claimedName !== undefined && {
      claimedName: summary.claimedName,
    }),
  });
  // 【補足】`...(cond && {...})` は条件付きスプレッド。claimedName があるときだけプロパティを足す書き方。
  const sender = joinPeerAttribution(attribution);
  const explanation = CAUSE_EXPLANATIONS[request.cause];

  // 【補足】表示内容: 送信者（未検証である旨）→ 保留理由の説明 → 本文（行ごと）→
  // 切り詰め・添付ファイル・他の保留件数の注意書き → 承認/拒否の選択肢。
  // 添付ファイルは保留時点で既にセッションへコピー済みで、拒否すると削除される点を警告している。
  return (
    <BaseTabDialog
      title="Another session sent this one a message"
      onClose={handleDeny}
      borderColor={theme.status.warning}
    >
      <Box marginBottom={1} flexDirection="column">
        <Text color={theme.text.primary}>
          From <Text bold>{sender}</Text>{' '}
          <Text color={theme.text.secondary} dimColor>
            (name and address are supplied by the sender and are not verified
            {request.knownPeer
              ? "; a session at that address is in this machine's registry"
              : ''}
            )
          </Text>
        </Text>
        {explanation ? (
          <Text color={theme.text.secondary}>{explanation}</Text>
        ) : null}
      </Box>

      <Box marginLeft={2} marginBottom={1} flexDirection="column">
        {summary.body.split('\n').map((line, index) => (
          <Text key={index} color={theme.text.primary}>
            {line}
          </Text>
        ))}
      </Box>

      <Box marginBottom={1} flexDirection="column">
        {summary.truncated ? (
          <Text color={theme.text.secondary} dimColor>
            Excerpt only — the full message is delivered if you approve.
          </Text>
        ) : null}
        {summary.attachmentCount > 0 ? (
          <Text color={theme.status.warning}>
            {summary.attachmentCount} file
            {summary.attachmentCount === 1 ? '' : 's'} arrived with this message
            and {summary.attachmentCount === 1 ? 'has' : 'have'} already been
            copied into this session. Declining removes{' '}
            {summary.attachmentCount === 1 ? 'it' : 'them'}.
          </Text>
        ) : null}
        {request.otherHeldCount > 0 ? (
          <Text color={theme.text.secondary} dimColor>
            {request.otherHeldCount} other held message
            {request.otherHeldCount === 1 ? '' : 's'} — review with /peers.
          </Text>
        ) : null}
      </Box>

      <RadioButtonSelect
        items={options}
        onSelect={handleSelect}
        isFocused={true}
      />
    </BaseTabDialog>
  );
};
