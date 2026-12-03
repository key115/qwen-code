/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `TopicState` is the choke point every naming path shares — `/rename`, the
 * `SetTopic` tool, hook-supplied titles, `--name` and session resume — so the
 * announcement it makes is what keeps a peer's address book current. See
 * docs/designs/2026-08-10-cross-session-peer-identity.md §6.2.
 *
 * 日本語
 * `TopicState` は、セッションに名前（タイトル）を付けるあらゆる経路 — `/rename` コマンド、
 * `SetTopic` ツール、フックが与えるタイトル、`--name` オプション、セッション再開 — が必ず通る
 * 集約点（choke point）である。そのため、ここで発行する通知こそが、他セッション（peer）が持つ
 * アドレス帳（セッション名の一覧）を最新に保つ役割を果たす。
 * docs/designs/2026-08-10-cross-session-peer-identity.md §6.2 を参照。
 *
 * 【補足】このファイルの役割: config/topicState.ts の TopicState が、タイトル変更時にだけ
 * coreEvents（Node.js の EventEmitter ベースのイベントバス）へ SessionTitleChanged を発行することを検証する。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoreEvent, coreEvents } from '../utils/events.js';
import { TopicState } from './topicState.js';

describe('TopicState', () => {
  // 【補足】coreEvents はプロセス全体で共有されるシングルトンなので、テストごとにリスナーを外して
  // 別テストへの影響（リスナーの残留）を防ぐ。
  afterEach(() => {
    coreEvents.removeAllListeners(CoreEvent.SessionTitleChanged);
  });

  it('announces a new title', () => {
    const listener = vi.fn();
    coreEvents.on(CoreEvent.SessionTitleChanged, listener);

    new TopicState(() => 'test-session').setTopic('fix login', undefined);

    expect(listener).toHaveBeenCalledWith({
      sessionId: 'test-session',
      title: 'fix login',
    });
  });

  // 【補足】前後空白や改行を整形（sanitize）した後のタイトルが通知されることを確認する。
  it('announces the sanitized title, not the raw one', () => {
    const listener = vi.fn();
    coreEvents.on(CoreEvent.SessionTitleChanged, listener);

    new TopicState(() => 'test-session').setTopic('  fix\nlogin  ', undefined);

    expect(listener).toHaveBeenCalledWith({
      sessionId: 'test-session',
      title: 'fix login',
    });
  });

  // 【補足】同じタイトルの再設定では通知しない（無駄な通知で peer 側を更新させない）。
  it('stays quiet when the title is unchanged', () => {
    const state = new TopicState(() => 'test-session');
    state.setTopic('same', undefined);

    const listener = vi.fn();
    coreEvents.on(CoreEvent.SessionTitleChanged, listener);
    state.setTopic('same', undefined);

    expect(listener).not.toHaveBeenCalled();
  });

  // 【補足】setTopic(topic, intent) の第 2 引数 intent（作業意図）だけを変えた場合は、
  // タイトル変更ではないので通知しないが、intent 自体は更新されていることを確認する。
  it('stays quiet when only the intent changes', () => {
    const state = new TopicState(() => 'test-session');
    state.setTopic('title', 'first intent');

    const listener = vi.fn();
    coreEvents.on(CoreEvent.SessionTitleChanged, listener);
    state.setTopic(undefined, 'second intent');

    expect(listener).not.toHaveBeenCalled();
    expect(state.getIntent()).toBe('second intent');
  });

  // 【補足】空白だけのタイトルは無効として false を返し、通知もしない。
  it('stays quiet when nothing valid was supplied', () => {
    const listener = vi.fn();
    coreEvents.on(CoreEvent.SessionTitleChanged, listener);

    expect(new TopicState(() => 'test-session').setTopic('   ', undefined)).toBe(false);
    expect(listener).not.toHaveBeenCalled();
  });

  it('announces every subsequent rename', () => {
    const state = new TopicState(() => 'test-session');
    const listener = vi.fn();
    coreEvents.on(CoreEvent.SessionTitleChanged, listener);

    state.setTopic('first', undefined);
    state.setTopic('second', undefined);
    state.setTopic('third', undefined);

    expect(listener).toHaveBeenCalledTimes(3);
    expect(state.getTopic()).toBe('third');
  });
});
