/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import type { DaemonChannelDelivery } from '@qwen-code/sdk/daemon';
import {
  useChannels,
  useWorkspaceActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '../ui/field';
import { Input } from '../ui/input';
import styles from './ScheduledTasksDialog.module.css';

// 【補足】このファイルの役割: スケジュールタスク（定期実行タスク）の結果を外部チャネル（Slack 風の
// チャットツールや汎用 Webhook など）へ配信する「配信先」入力欄のフォーム部品。
// ScheduledTasksDialog.tsx のタスク編集フォームから描画され、選んだ配信先を DaemonChannelDelivery
// （{ kind: 'channel', target: { channelName, type: 'user' | 'chat', id } }）として onChange で親へ返す。
// null は「配信しない（オフ）」を意味する。
// チャネル一覧と各チャネル種別の既定配信先（defaultDeliveryTarget）は useChannels() で、
// 過去に観測した連絡先（ユーザー/グループ）の候補は useWorkspaceActions().listChannelObservedContacts() で
// デーモンから取得する。sameDelivery() は ScheduledTasksDialog.tsx が「配信先が編集されたか」の判定に使う。

// 【補足】Target = 配信先（チャネル名・種別・ID）の型。`DaemonChannelDelivery['target']` は
// インデックスアクセス型でプロパティの型を取り出す。Suggestion は交差型（&）で、Target に表示用の
// label を加えたもの（Java でいうと Target を継承して label フィールドを足したクラスに近い）。
type Target = DaemonChannelDelivery['target'];
type Suggestion = Target & { label?: string };

// 【補足】2 つの配信設定が同じ配信先を指すか判定する。同一参照（両方 null を含む）か、両方非 null で
// チャネル名・種別・ID がすべて一致すれば true。オブジェクトの参照比較ではなく値比較が必要なため用意されている。
export function sameDelivery(
  left: DaemonChannelDelivery | null,
  right: DaemonChannelDelivery | null,
): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.target.channelName === right.target.channelName &&
      left.target.type === right.target.type &&
      left.target.id === right.target.id)
  );
}

export function ScheduledTaskDeliveryFields({
  delivery,
  onChange,
  available,
  observedContactsAvailable,
  workspaceId,
  workspaceCwd,
  workspaceMissing,
  perRun,
  disabled,
}: {
  // 【補足】props: delivery = 現在の配信設定（null = オフ）、available = デーモンが配信機能を提供しているか、
  // observedContactsAvailable = 観測済み連絡先の取得 API が使えるか、workspaceMissing = 対象ワークスペースが
  // 見つからないか、perRun = タスクが実行ごとに新しいセッションで動くか（注意文の表示に使う）、
  // disabled = 送信中などで入力を無効化するか。
  delivery: DaemonChannelDelivery | null;
  onChange: (delivery: DaemonChannelDelivery | null) => void;
  available: boolean;
  observedContactsAvailable: boolean;
  workspaceId?: string;
  workspaceCwd?: string;
  workspaceMissing: boolean;
  perRun: boolean;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const actions = useWorkspaceActions();
  // 【補足】チャネルや連絡先を問い合わせられる条件: 配信機能があり、ワークスペースが存在し、cwd が分かること。
  const canDiscover = available && !workspaceMissing && !!workspaceCwd;
  const channels = useChannels({
    workspaceCwd,
    enabled: canDiscover,
    autoLoad: true,
  });
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [contactsLoading, setContactsLoading] = useState(false);
  const [contactsError, setContactsError] = useState(false);
  // 【補足】editingTarget: ユーザーが種別/ID を手で編集中か。既定配信先を使っている場合でも、手で編集を
  // 始めたら種別/ID 入力欄を表示し続けるために使う。
  const [editingTarget, setEditingTarget] = useState(false);
  const target = delivery?.target;
  const hasTarget = delivery !== null;
  // 【補足】チャネル名から、そのチャネル種別（config.type）がカタログで持つ既定配信先を引く。
  // Object.hasOwn でプロトタイプ由来のキー（"toString" など）を誤って拾わないようにしている。
  // 既定配信先を持つ種別（例: 配信先が設定で固定されるもの）では ID を手入力する必要がない。
  const getConfiguredTarget = (channelName: string) => {
    if (!Object.hasOwn(channels.channels, channelName)) return undefined;
    const type = channels.channels[channelName]?.config.type;
    return channels.catalog.find((entry) => entry.type === type)
      ?.defaultDeliveryTarget;
  };
  const configuredTarget =
    canDiscover && target ? getConfiguredTarget(target.channelName) : undefined;
  // 【補足】汎用 Webhook チャネルでは 'chat' 種別を「エンドポイント」と表示し分けるための判定。
  const isGenericWebhook =
    canDiscover &&
    !!target &&
    Object.hasOwn(channels.channels, target.channelName) &&
    channels.channels[target.channelName]?.config.type === 'generic-webhook';
  // 【補足】現在の配信先が既定配信先と完全一致しているか。一致していれば種別/ID 欄を隠し、ヒントだけ出す。
  const usesConfiguredTarget =
    !!configuredTarget &&
    !!target &&
    target.type === configuredTarget.type &&
    target.id === configuredTarget.id;
  // 【補足】連絡先候補を出せる条件: 配信先が選ばれていて、既定配信先が無く（ID の手入力が必要）、
  // チャネル情報の取得が終わっている（成功またはエラー）こと。
  const canSuggestContacts =
    hasTarget &&
    !configuredTarget &&
    (channels.data !== undefined || !!channels.error);
  // 【補足】観測済み連絡先（過去にチャネルでやり取りしたユーザー/グループ）を取得して候補にする。
  // 条件が変わるたびにいったん候補をクリアし、条件を満たすときだけ取得する。users は type: 'user'、
  // groups は type: 'chat' に変換する（`as const` でリテラル型 'user'/'chat' として扱わせ、Target の
  // ユニオン型に適合させる）。cancelled フラグで、古いリクエストの結果が後から state を上書きするのを防ぐ。
  // `void` は Promise の戻り値を意図的に無視することを示す（未処理 Promise の lint 警告対策）。
  useEffect(() => {
    let cancelled = false;
    setSuggestions([]);
    setContactsError(false);
    setContactsLoading(false);
    if (!canDiscover || !observedContactsAvailable || !canSuggestContacts)
      return;
    setContactsLoading(true);
    void actions.listChannelObservedContacts(workspaceId).then(
      (contacts) => {
        if (cancelled) return;
        setSuggestions([
          ...contacts.users.map((contact) => ({
            ...contact,
            type: 'user' as const,
          })),
          ...contacts.groups.map((contact) => ({
            ...contact,
            type: 'chat' as const,
          })),
        ]);
        setContactsLoading(false);
      },
      () => {
        if (cancelled) return;
        setContactsError(true);
        setContactsLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [
    actions,
    canDiscover,
    observedContactsAvailable,
    workspaceId,
    canSuggestContacts,
  ]);

  // 【補足】設定済みチャネル名の一覧と、チャネル情報が使える状態か（取得済み・読み込み中でない・エラーなし）。
  // unavailableTarget = 選択中の配信先チャネルが一覧に存在しない（削除された等）状態。
  // hasSurroundingWhitespace = ID の前後に空白がある（貼り付けミス等）ので警告とトリムボタンを出す。
  const names = canDiscover ? Object.keys(channels.channels) : [];
  const channelsReady =
    canDiscover &&
    channels.data !== undefined &&
    !channels.loading &&
    !channels.error;
  const unavailableTarget =
    !!target && channelsReady && !names.includes(target.channelName);
  const hasSurroundingWhitespace = !!target && target.id !== target.id.trim();
  const matchingSuggestions = suggestions.filter(
    (suggestion) => suggestion.channelName === target?.channelName,
  );
  // 【補足】配信先の表示文字列 "チャネル名 · 種別 · ID" を作る（種別は i18n で翻訳。汎用 Webhook の chat は
  // 「エンドポイント」）。suggestionKey は候補 <option> の value/key に使う一意文字列（JSON 化）。
  // selectedSuggestion は現在の配信先に一致する候補のキー（無ければ '' = 手動入力）。
  const identity = (value: Target) =>
    `${value.channelName} · ${t(`scheduledTasks.delivery.${isGenericWebhook && value.type === 'chat' ? 'endpoint' : value.type}`)} · ${value.id}`;
  const suggestionKey = (value: Target) =>
    JSON.stringify({
      channelName: value.channelName,
      type: value.type,
      id: value.id,
    });
  const selectedSuggestion =
    target &&
    matchingSuggestions.some(
      (suggestion) =>
        suggestion.type === target.type && suggestion.id === target.id,
    )
      ? suggestionKey(target)
      : '';
  // 【補足】配信先の一部だけを書き換えて親へ通知する。Partial<Target> は全プロパティを省略可能にした型で、
  // スプレッド構文 `{ ...target, ...patch }` で既存値に上書きマージする（イミュータブルな更新）。
  const updateTarget = (patch: Partial<Target>) => {
    if (target) onChange({ kind: 'channel', target: { ...target, ...patch } });
  };

  // 【補足】描画内容（上から順に）:
  // 1. チャネル選択（「オフ」+ 設定済みチャネル。一覧に無い現在値も選択肢として残す）と状態ヒント群。
  //    チャネルを選ぶと、既定配信先があればそれを、無ければ type='chat', id='' を初期値にする
  // 2. 配信先が選ばれていれば、その識別表示と「チャネルが利用不可」の警告
  // 3. 既定配信先があるチャネル: 一致していればヒント、異なれば「既定の配信先を使う」ボタン
  // 4. 既定配信先が無いチャネル: 観測済み連絡先から選ぶ候補セレクト（「手動」も選べる）とヒント
  // 5. 既定配信先と一致しない（または手で編集中）なら、種別（user/chat）と ID の手入力欄。
  //    種別を変えると ID は空にリセットする。ID の前後空白は警告し、トリムボタンを出す
  return (
    <FieldGroup>
      <Field>
        <FieldLabel
          className={styles.fieldLabel}
          htmlFor="scheduled-task-delivery-channel"
        >
          {t('scheduledTasks.delivery.channel')}
        </FieldLabel>
        <select
          id="scheduled-task-delivery-channel"
          className={styles.select}
          value={target?.channelName ?? ''}
          disabled={disabled || !available}
          onChange={(event) => {
            setEditingTarget(false);
            const channelName = event.target.value;
            const destination = getConfiguredTarget(channelName);
            onChange(
              channelName
                ? {
                    kind: 'channel',
                    target: {
                      channelName,
                      type: destination?.type ?? 'chat',
                      id: destination?.id ?? '',
                    },
                  }
                : null,
            );
          }}
        >
          <option value="">{t('scheduledTasks.delivery.off')}</option>
          {target && !names.includes(target.channelName) && (
            <option value={target.channelName}>{target.channelName}</option>
          )}
          {names.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        <FieldDescription className={styles.fieldHint}>
          {t('scheduledTasks.delivery.hint')}
        </FieldDescription>
        {!available && (
          <FieldDescription className={styles.fieldHint}>
            {t('scheduledTasks.delivery.unavailable')}
          </FieldDescription>
        )}
        {available && perRun && hasTarget && (
          <FieldDescription className={styles.fieldHint}>
            {t('scheduledTasks.delivery.perRun')}
          </FieldDescription>
        )}
        {available && !canDiscover && (
          <FieldDescription className={styles.fieldHint}>
            {t('scheduledTasks.error.workspaceUnavailable')}
          </FieldDescription>
        )}
        {canDiscover && channels.loading && (
          <FieldDescription className={styles.fieldHint}>
            {t('scheduledTasks.delivery.loading')}
          </FieldDescription>
        )}
        {canDiscover && channels.error && (
          <FieldDescription className={styles.fieldHint}>
            {t('scheduledTasks.delivery.channelsFailed')}
          </FieldDescription>
        )}
        {channelsReady && names.length === 0 && (
          <FieldDescription className={styles.fieldHint}>
            {t('scheduledTasks.delivery.noChannels')}
          </FieldDescription>
        )}
      </Field>
      {target && (
        <>
          {!usesConfiguredTarget && (
            <FieldDescription
              className={`${styles.fieldHint} min-w-0 break-all`}
            >
              {identity(target)}
            </FieldDescription>
          )}
          {unavailableTarget && (
            <FieldDescription className={styles.fieldHint}>
              {t('scheduledTasks.delivery.targetUnavailable')}
            </FieldDescription>
          )}
          {configuredTarget && (
            <Field>
              {usesConfiguredTarget && (
                <FieldDescription className={styles.fieldHint}>
                  {t(
                    isGenericWebhook
                      ? 'scheduledTasks.delivery.configuredEndpointHint'
                      : configuredTarget.type === 'chat'
                        ? 'scheduledTasks.delivery.configuredGroupHint'
                        : 'scheduledTasks.delivery.configuredHint',
                  )}
                </FieldDescription>
              )}
              {!usesConfiguredTarget && (
                <>
                  <FieldDescription className={styles.fieldHint}>
                    {t(
                      'scheduledTasks.delivery.differentConfiguredDestination',
                    )}
                  </FieldDescription>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={disabled || !available || unavailableTarget}
                    onClick={() => {
                      setEditingTarget(false);
                      updateTarget({
                        type: configuredTarget.type,
                        id: configuredTarget.id,
                      });
                    }}
                  >
                    {t('scheduledTasks.delivery.useConfiguredDestination')}
                  </Button>
                </>
              )}
            </Field>
          )}
          {!configuredTarget && (
            <Field>
              <FieldLabel
                className={styles.fieldLabel}
                htmlFor="scheduled-task-delivery-suggestion"
              >
                {t('scheduledTasks.delivery.suggestion')}
              </FieldLabel>
              <select
                id="scheduled-task-delivery-suggestion"
                className={styles.select}
                value={selectedSuggestion}
                disabled={
                  disabled || !available || unavailableTarget || contactsLoading
                }
                onChange={(event) => {
                  const selected = matchingSuggestions.find(
                    (suggestion) =>
                      suggestionKey(suggestion) === event.target.value,
                  );
                  if (selected)
                    updateTarget({ type: selected.type, id: selected.id });
                }}
              >
                <option value="">{t('scheduledTasks.delivery.manual')}</option>
                {matchingSuggestions.map((suggestion) => (
                  <option
                    key={suggestionKey(suggestion)}
                    value={suggestionKey(suggestion)}
                  >
                    {suggestion.label ? `${suggestion.label} · ` : ''}
                    {identity(suggestion)}
                  </option>
                ))}
              </select>
              {canDiscover &&
                observedContactsAvailable &&
                canSuggestContacts &&
                !contactsLoading &&
                !contactsError &&
                target.id &&
                !selectedSuggestion && (
                  <FieldDescription className={styles.fieldHint}>
                    {t('scheduledTasks.delivery.notObserved')}
                  </FieldDescription>
                )}
              {contactsLoading && (
                <FieldDescription className={styles.fieldHint}>
                  {t('scheduledTasks.delivery.loadingContacts')}
                </FieldDescription>
              )}
              <FieldDescription className={styles.fieldHint}>
                {t(
                  contactsError
                    ? 'scheduledTasks.delivery.contactsFailed'
                    : 'scheduledTasks.delivery.suggestionsHint',
                )}
              </FieldDescription>
            </Field>
          )}
          {(!usesConfiguredTarget || editingTarget) && (
            <>
              <Field>
                <FieldLabel
                  className={styles.fieldLabel}
                  htmlFor="scheduled-task-delivery-type"
                >
                  {t('scheduledTasks.delivery.type')}
                </FieldLabel>
                <select
                  id="scheduled-task-delivery-type"
                  className={styles.select}
                  value={target.type}
                  disabled={disabled || !available || unavailableTarget}
                  onChange={(event) => {
                    setEditingTarget(true);
                    updateTarget({
                      type: event.target.value === 'user' ? 'user' : 'chat',
                      id: '',
                    });
                  }}
                >
                  <option value="user">
                    {t('scheduledTasks.delivery.user')}
                  </option>
                  <option value="chat">
                    {t(
                      isGenericWebhook
                        ? 'scheduledTasks.delivery.endpoint'
                        : 'scheduledTasks.delivery.chat',
                    )}
                  </option>
                </select>
              </Field>
              <Field>
                <FieldLabel
                  className={styles.fieldLabel}
                  htmlFor="scheduled-task-delivery-id"
                >
                  {t('scheduledTasks.delivery.id')}
                </FieldLabel>
                <Input
                  id="scheduled-task-delivery-id"
                  value={target.id}
                  disabled={disabled || !available || unavailableTarget}
                  aria-describedby={
                    hasSurroundingWhitespace
                      ? 'scheduled-task-delivery-id-whitespace'
                      : undefined
                  }
                  onChange={(event) => {
                    setEditingTarget(true);
                    updateTarget({ id: event.target.value });
                  }}
                />
                {hasSurroundingWhitespace && (
                  <>
                    <FieldDescription
                      className={styles.fieldHint}
                      id="scheduled-task-delivery-id-whitespace"
                    >
                      {t('scheduledTasks.delivery.whitespace')}
                    </FieldDescription>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={disabled || !available || unavailableTarget}
                      onClick={() => updateTarget({ id: target.id.trim() })}
                    >
                      {t('scheduledTasks.delivery.trimWhitespace')}
                    </Button>
                  </>
                )}
              </Field>
            </>
          )}
        </>
      )}
    </FieldGroup>
  );
}
