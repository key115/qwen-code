/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useId, useState, type FormEvent } from 'react';
import { MoreHorizontalIcon, UsersIcon } from 'lucide-react';
import type { SessionSquadView } from '@qwen-code/sdk/daemon';

import { useI18n } from '../../i18n';
import { AuthorAvatar } from '../messages/AuthorAvatar';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardDescription, CardTitle } from '../ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '../ui/empty';
import type { WorkspaceAgentSummaryView } from './ThreadsPage';
import type { SquadInput } from './threads-api';
import styles from './ThreadsPage.module.css';

// 【補足】このファイルの役割: Agents ページの「小隊（Squads）」ビュー。小隊は 1 体のリーダーと
// 複数のメンバーエージェントからなる集団で、チャットで `@小隊名` と呼ぶとリーダーが起動し、
// リーダーが必要に応じてメンバーへ仕事を委任する。ここでは一覧表示・作成・編集・引退（retire）の UI を提供する。
// 主な呼び出し元: ./ThreadsPage.tsx（SquadsSection と SquadsEmpty を描画）。保存処理は親が
// ./threads-api.ts の createSquad / updateSquad / retireSquad を呼ぶ。

// 【補足】SquadsSection の props。onCreate/onUpdate は成功時に true を返す Promise で、
// true のときだけフォームを閉じる（失敗時は入力内容を残す）。
export interface SquadsSectionProps {
  squads: readonly SessionSquadView[];
  agents: readonly WorkspaceAgentSummaryView[];
  pending?: boolean;
  /** The New squad form is open (its button is in the page header). （新規小隊フォームが開いている。開くボタンはページヘッダーにある） */
  creating: boolean;
  onCreatingChange: (creating: boolean) => void;
  onCreate: (input: SquadInput) => Promise<boolean>;
  onUpdate: (squadId: string, input: SquadInput) => Promise<boolean>;
  onRetire: (squadId: string) => void;
  /** Puts `@name ` into the chat composer; absent hides the button. （チャット入力欄に `@name ` を入れる。未指定ならボタンを隠す） */
  onMention?: (name: string) => void;
  /**
   * A join or remote connect from a runtime dialog is in flight: mentioning
   * would leave the page, and drop its result.
   *
   * 日本語
   * ランタイムダイアログからの参加（join）またはリモート接続が進行中。メンションするとページを離れ、
   * その結果が失われてしまうため、メンションボタンを無効化する。
   */
  connecting?: boolean;
}

/** Agents that can lead or join: not retired (a paused one may still join). （リーダーやメンバーになれるエージェント: 引退していないもの。一時停止中でもメンバーにはなれる） */
// 【補足】リーダー候補はさらに SquadForm 内で enabled（有効）なものに絞られる。
function selectableAgents(
  agents: readonly WorkspaceAgentSummaryView[],
): ReadonlyArray<WorkspaceAgentSummaryView> {
  return agents.filter((agent) => !agent.retiredAt);
}

// 【補足】小隊の作成・編集フォーム。squad が渡されれば編集（初期値を埋める）、無ければ新規作成。
// name・leaderAgentId・members は制御コンポーネント（React 状態で値を管理）、description と
// instructions は非制御（defaultValue）で、送信時に FormData から読み出す。
function SquadForm({
  squad,
  agents,
  pending,
  onSubmit,
  onCancel,
}: {
  squad?: SessionSquadView;
  agents: readonly WorkspaceAgentSummaryView[];
  pending?: boolean;
  onSubmit: (input: SquadInput) => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const candidates = selectableAgents(agents);
  const idPrefix = useId();
  // Controlled, for the live "Called as @name" hint under it.
  // 下の「チャットでは @name で呼び出す」ヒントを入力に合わせて更新するため、制御コンポーネントにする。
  const [name, setName] = useState(squad?.name ?? '');
  // A leader that can no longer lead must be replaced before saving.
  // もうリーダーを務められないリーダー（leaderIssue あり）は、保存前に差し替えが必要（初期値を空にする）。
  const [leaderAgentId, setLeaderAgentId] = useState(
    squad && !squad.leaderIssue ? squad.leaderAgentId : '',
  );
  // agentId -> role, for the checked members.
  // チェックされたメンバーの agentId → 役割（role）の Map。
  // 【補足】useState に関数を渡すと初回描画時だけ評価される（遅延初期化）。毎描画で Map を作らずに済む。
  const [members, setMembers] = useState<Map<string, string>>(
    () =>
      new Map(
        (squad?.members ?? []).map((member) => [
          member.agentId,
          member.role ?? '',
        ]),
      ),
  );
  // The leader leads; it is not also one of its members.
  // リーダーは率いる側であり、同時にメンバーにはならない。
  const memberCandidates = candidates.filter(
    (agent) => agent.id !== leaderAgentId,
  );
  // 【補足】送信処理: ブラウザ既定のフォーム送信（ページ遷移）を preventDefault で止め、
  // 空文字のテキスト項目は null（＝消去）に変換して SquadInput を組み立て、onSubmit に渡す。
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const text = (field: string): string | null => {
      const value = String(data.get(field) ?? '').trim();
      return value === '' ? null : value;
    };
    void onSubmit({
      name: name.trim(),
      description: text('description'),
      instructions: text('instructions'),
      leaderAgentId,
      // A squad saved before leaders were kept out of the member list may
      // still name its leader there.
      // リーダーをメンバー一覧から除外する仕組みが入る前に保存された小隊は、まだそこにリーダーを含んでいることがある。
      members: [...members]
        .filter(([agentId]) => agentId !== leaderAgentId)
        .map(([agentId, role]) => ({
          agentId,
          ...(role.trim() ? { role: role.trim() } : {}),
        })),
    });
  };
  const hintId = `${idPrefix}-name-hint`;
  const calledAs = name.trim();
  // Who before how: name, leader, members, then the leader's instructions
  // and the description.
  // 「誰が」を「どうやって」より先に: 名前、リーダー、メンバー、次にリーダーへの指示、最後に説明の順に並べる。
  return (
    <form
      className={styles.agentConfig}
      onSubmit={submit}
      data-testid="squad-form"
    >
      <div className={styles.configLabel}>
        <label htmlFor={`${idPrefix}-name`}>{t('collab.squad.name')}</label>
        <input
          id={`${idPrefix}-name`}
          className={styles.field}
          name="name"
          required
          maxLength={48}
          aria-describedby={hintId}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <span id={hintId} className={styles.fieldHint}>
          {calledAs
            ? t('collab.squad.calledAs', { name: calledAs })
            : t('collab.squad.nameHint')}
        </span>
      </div>
      <label className={styles.configLabel}>
        {t('collab.squad.leader')}
        <select
          className={styles.field}
          required
          value={leaderAgentId}
          onChange={(event) => {
            const next = event.target.value;
            setLeaderAgentId(next);
            if (members.has(next)) {
              const rest = new Map(members);
              rest.delete(next);
              setMembers(rest);
            }
          }}
        >
          <option value="" disabled>
            {t('collab.squad.leaderPick')}
          </option>
          {candidates
            .filter((agent) => agent.enabled)
            .map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.name}
              </option>
            ))}
        </select>
      </label>
      <fieldset className={styles.squadMemberPicker}>
        <legend className={styles.squadMemberLegend}>
          {t('collab.squad.members')}
        </legend>
        {memberCandidates.map((agent) => {
          const checked = members.has(agent.id);
          // Checkbox, avatar, name, and a role field once checked; the row
          // keeps its height either way, so checking one moves nothing.
          // チェックボックス、アバター、名前、チェック後は役割入力欄。行の高さはどちらでも変わらないので、
          // チェックしても他の要素が動かない。
          return (
            <div key={agent.id} className={styles.squadMemberRow}>
              <input
                id={`${idPrefix}-member-${agent.id}`}
                type="checkbox"
                checked={checked}
                onChange={(event) => {
                  const next = new Map(members);
                  if (event.target.checked) next.set(agent.id, '');
                  else next.delete(agent.id);
                  setMembers(next);
                }}
              />
              <AuthorAvatar name={agent.name} color={agent.color} />
              <label
                htmlFor={`${idPrefix}-member-${agent.id}`}
                className={styles.squadMemberName}
              >
                {agent.name}
              </label>
              {checked ? (
                <input
                  className={styles.field}
                  aria-label={`${agent.name} ${t('collab.squad.role')}`}
                  placeholder={t('collab.squad.role')}
                  maxLength={200}
                  value={members.get(agent.id) ?? ''}
                  onChange={(event) => {
                    const next = new Map(members);
                    next.set(agent.id, event.target.value);
                    setMembers(next);
                  }}
                />
              ) : null}
            </div>
          );
        })}
      </fieldset>
      <label className={styles.configLabel}>
        {t('collab.squad.instructions')}
        <textarea
          className={styles.field}
          name="instructions"
          rows={3}
          defaultValue={squad?.instructions ?? ''}
        />
      </label>
      <label className={styles.configLabel}>
        {t('collab.squad.description')}
        <input
          className={styles.field}
          name="description"
          defaultValue={squad?.description ?? ''}
        />
      </label>
      <div className={styles.formActions}>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {t('collab.form.cancel')}
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={pending || leaderAgentId === ''}
        >
          {t('collab.squad.save')}
        </Button>
      </div>
    </form>
  );
}

/** No squads (or a daemon without squad routes). （小隊が無い、または小隊ルートを持たないデーモンのときの空表示） */
export function SquadsEmpty() {
  const { t } = useI18n();
  return (
    <Empty className="border">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <UsersIcon />
        </EmptyMedia>
        <EmptyTitle>{t('collab.squad.empty')}</EmptyTitle>
      </EmptyHeader>
    </Empty>
  );
}

/**
 * One row of a squad's roster: avatar, name and, in a second column every row
 * shares, its role ("leads" for the leader). Members hang off the leader on a
 * rail drawn in CSS.
 *
 * 日本語
 * 小隊の名簿の 1 行: アバター、名前、そして全行で共通の 2 列目に役割（リーダーなら「率いる」）。
 * メンバーは CSS で描いたレール（縦線）でリーダーにぶら下がる形で表示される。
 */
function SquadRosterRow({
  name,
  color,
  role,
  leader,
}: {
  name: string;
  color?: string;
  role?: string;
  leader?: boolean;
}) {
  const { t } = useI18n();
  const shownRole = leader ? t('collab.squad.leads') : role;
  return (
    <li
      className={styles.squadRosterRow}
      data-squad-role={leader ? 'leader' : 'member'}
    >
      <span className={styles.squadRosterWho}>
        <AuthorAvatar name={name} color={color} />
        <span className={styles.squadRosterName}>{name}</span>
      </span>
      {shownRole ? (
        <span className={styles.squadRosterRole}>{shownRole}</span>
      ) : null}
    </li>
  );
}

/**
 * The Agents page's Squads view: list, create, edit, retire. A squad is
 * addressed by `@name` in a chat, which wakes its leader (session-multi-agent design §11.5).
 *
 * 日本語
 * Agents ページの小隊ビュー: 一覧・作成・編集・引退。小隊はチャットで `@name` と呼ばれ、
 * それによりリーダーが起動する（session-multi-agent 設計書 §11.5）。
 * 【補足】引退済み（retiredAt あり）の小隊は表示しない。leaderIssue がある小隊は無効化表示になり、
 * メンションボタンも押せない。引退は window.confirm で確認してから onRetire を呼ぶ。
 */
export function SquadsSection({
  squads,
  agents,
  pending,
  creating,
  onCreatingChange,
  onCreate,
  onUpdate,
  onRetire,
  onMention,
  connecting = false,
}: SquadsSectionProps) {
  const { t } = useI18n();
  // The squad being edited, if any.
  // 編集中の小隊の ID（あれば）。
  const [editing, setEditing] = useState<string>();
  const visible = squads.filter((squad) => !squad.retiredAt);
  const colorOf = (agentId: string) =>
    agents.find((agent) => agent.id === agentId)?.color;
  return (
    <section className={styles.roster} data-testid="squads-section">
      {creating ? (
        <Card size="sm" className={styles.agentCard}>
          <SquadForm
            agents={agents}
            pending={pending}
            onCancel={() => onCreatingChange(false)}
            onSubmit={async (input) => {
              if (await onCreate(input)) onCreatingChange(false);
            }}
          />
        </Card>
      ) : null}
      {visible.length === 0 && !creating ? <SquadsEmpty /> : null}
      {visible.map((squad) => (
        <Card
          key={squad.id}
          size="sm"
          className={
            squad.leaderIssue
              ? `${styles.agentCard} ${styles.agentRowDisabled}`
              : styles.agentCard
          }
          data-testid="squad-card"
        >
          <div className={styles.agentRow}>
            <span className={styles.squadTile} aria-hidden="true">
              <UsersIcon />
            </span>
            <div className={styles.agentMain}>
              <div className={styles.agentTitleLine}>
                <CardTitle className="min-w-0 truncate">{squad.name}</CardTitle>
                {squad.leaderIssue ? (
                  <Badge
                    variant="secondary"
                    className={styles.statusBadge}
                    data-status="error"
                  >
                    {squad.leaderIssue === 'disabled'
                      ? t('collab.squad.leaderPaused')
                      : t('collab.squad.needsLeader')}
                  </Badge>
                ) : null}
              </div>
              {squad.description ? (
                <CardDescription className="truncate text-xs">
                  {squad.description}
                </CardDescription>
              ) : null}
              <ul className={styles.squadRoster}>
                {squad.leaderName ? (
                  <SquadRosterRow
                    name={squad.leaderName}
                    color={colorOf(squad.leaderAgentId)}
                    leader
                  />
                ) : null}
                {squad.members.map((member) => (
                  <SquadRosterRow
                    key={member.agentId}
                    name={member.name}
                    color={colorOf(member.agentId)}
                    role={member.role}
                  />
                ))}
              </ul>
            </div>
            <div className={styles.agentActions}>
              {onMention ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!!squad.leaderIssue || pending || connecting}
                  onClick={() => onMention(squad.name)}
                >
                  {t('collab.agent.mentionIt')}
                </Button>
              ) : null}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t('collab.agent.more', { name: squad.name })}
                  >
                    <MoreHorizontalIcon aria-hidden="true" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-40">
                  <DropdownMenuItem
                    disabled={pending}
                    onSelect={() => setEditing(squad.id)}
                  >
                    {t('collab.squad.edit')}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    disabled={pending}
                    onSelect={() => {
                      if (
                        window.confirm(
                          t('collab.squad.retireConfirm', {
                            name: squad.name,
                          }),
                        )
                      ) {
                        onRetire(squad.id);
                      }
                    }}
                  >
                    {t('collab.squad.retire')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
          {editing === squad.id ? (
            <SquadForm
              squad={squad}
              agents={agents}
              pending={pending}
              onCancel={() => setEditing(undefined)}
              onSubmit={async (input) => {
                if (await onUpdate(squad.id, input)) setEditing(undefined);
              }}
            />
          ) : null}
        </Card>
      ))}
    </section>
  );
}
