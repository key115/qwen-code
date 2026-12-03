/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DEFAULT_MEMORY_CONFIG } from './config.js';
import { DialogueRecorder } from './recorder.js';

// 【補足】このファイルの役割: DialogueRecorder（memory/recorder.ts）のテスト。
// DialogueRecorder は発話を「ターン」（ユーザー発話 1 つ + アシスタント応答 1 つ）に組み立て、
// 一定の条件（ターン数・文字数・沈黙の間隔）で複数ターンを「セグメント」に区切る状態機械。
// セグメントは後で過去会話検索（全文検索・ベクトル検索）の単位として DB に保存される。
// MemorySession（memory/session.ts）が recordUser/recordAssistant から呼び出す。

// 【補足】2026-09-05 12:00:<seconds> の時刻を作るヘルパー（月は 0 始まりなので 8 = 9 月）。
// 発話時刻を明示して、沈黙間隔による区切りなどを決定的にテストする。
const at = (seconds: number) => new Date(2026, 8, 5, 12, 0, seconds);

describe('DialogueRecorder', () => {
  // 【補足】ターンの応答として記録されるのは「正式な回答」だけであることを確認する。
  // - filler（「調べます」等のつなぎ発話）は最初の 1 件だけ暫定的に入るが、ターンは確定しない（戻り値 {}）
  // - 'background' や 'realtime' のような想定外の source は無視する
  // - 2 件目の filler は最初の filler を上書きしない
  // - source 省略（= 本回答 normal）が届くと filler を置き換えてターンを確定し、provisionalAnswer は false
  it('records only an authoritative answer and lets it replace a filler', () => {
    const recorder = new DialogueRecorder();
    recorder.onUserText('以前种辣椒的间距是多少？', at(0));
    expect(
      recorder.onAssistantText('我查一下', { source: 'filler', moment: at(1) }),
    ).toEqual({});
    recorder.onAssistantText('烤箱响了', {
      source: 'background',
      moment: at(2),
    });
    recorder.onAssistantText('别的后台回答', {
      source: 'realtime',
      moment: at(3),
    });
    recorder.onAssistantText('第二段回执', { source: 'filler', moment: at(4) });
    expect(recorder.pendingTurn?.asstText).toBe('我查一下');
    const result = recorder.onAssistantText('留三十厘米。', { moment: at(5) });
    expect(result.turn).toMatchObject({
      turnIdx: 0,
      userText: '以前种辣椒的间距是多少？',
      asstText: '留三十厘米。',
      provisionalAnswer: false,
    });
    expect(recorder.pendingTurn).toBeUndefined();
  });

  // 【補足】応答が無いまま次のユーザー発話が来たら、前のターンは応答空（''）で確定する（発話を失わない）。
  // セッション終了時の flush() では、filler しか無い最後のターンも filler を応答として確定させる。
  // cutTail() は残りのターンを 'session_end' 理由のセグメントとして切り出し、2 回目は何も返さない。
  it('keeps unanswered user speech and a provisional last answer on close', () => {
    const recorder = new DialogueRecorder();
    recorder.onUserText('还记得我的名字吗', at(0));
    expect(recorder.onUserText('我叫小王', at(1)).turn).toMatchObject({
      asstText: '',
      userText: '还记得我的名字吗',
    });
    recorder.onAssistantText('我记一下', { source: 'filler', moment: at(2) });
    expect(recorder.flush().turn?.asstText).toBe('我记一下');
    expect(recorder.cutTail()).toMatchObject({
      cutReason: 'session_end',
      turns: [{ userText: '还记得我的名字吗' }, { userText: '我叫小王' }],
    });
    expect(recorder.cutTail()).toBeUndefined();
  });

  // 【補足】maxTurns=2 のとき、3 ターン目が確定する時点で「既存の 2 ターン（0, 1）」をセグメントとして区切り、
  // 3 ターン目（2）は新しい tail（未区切りのターン列）の先頭に入る。新ターンが両方に重複しないことを確認する。
  it('cuts before the incoming turn without including it twice', () => {
    const recorder = new DialogueRecorder({
      ...DEFAULT_MEMORY_CONFIG.segment,
      maxTurns: 2,
    });
    for (let i = 0; i < 2; i++) {
      recorder.onUserText(`问题${i}`, at(i * 2));
      recorder.onAssistantText(`回答${i}`, { moment: at(i * 2 + 1) });
    }
    recorder.onUserText('问题2', at(6));
    const result = recorder.onAssistantText('回答2', { moment: at(7) });
    expect(result.segment?.turns.map((turn) => turn.turnIdx)).toEqual([0, 1]);
    expect(result.turn?.turnIdx).toBe(2);
    expect(recorder.tailTurns.map((turn) => turn.turnIdx)).toEqual([2]);
  });

  // 【補足】沈黙（silence_gap）による区切りは、tail に最低ターン数（既定 minTurnsBeforeGapCut = 2）
  // 溜まっていないと発生しない。1 ターンしか無い状態で 99 秒空いても区切らず、
  // 2 ターン溜まった後に 99 秒（既定の 60 秒以上）空くと 'silence_gap' で区切る。
  // 細切れのセグメントばかりになると検索の文脈が失われるため。
  it('requires enough prior turns before a silence gap can cut', () => {
    const recorder = new DialogueRecorder();
    recorder.onUserText('first', at(0));
    recorder.onAssistantText('answer', { moment: at(1) });
    recorder.onUserText('second', at(100));
    expect(
      recorder.onAssistantText('answer', { moment: at(101) }).segment,
    ).toBeUndefined();
    recorder.onUserText('third', at(200));
    expect(
      recorder.onAssistantText('answer', { moment: at(201) }).segment
        ?.cutReason,
    ).toBe('silence_gap');
  });

  // 【補足】3 つのことを確認する:
  // 1. コンストラクタ第 2 引数 7 は開始ターン番号（前回セッションの続きから番号を振る場合）→ 最初のターンは 7
  // 2. interrupted（ユーザーが割り込んで応答が途中で止まった）フラグがターンに残る
  // 3. 文字数上限（maxChars: 5）を超えると flush 時に 'max_chars' で区切る
  // 最後に、tailTurns ゲッターはコピーを返すので、戻り値を書き換えても内部状態は変わらないことを確かめる。
  it('honors character cuts, resumed indices and interruption markers', () => {
    const recorder = new DialogueRecorder(
      { ...DEFAULT_MEMORY_CONFIG.segment, maxChars: 5 },
      7,
    );
    recorder.onUserText('long question', at(0));
    expect(
      recorder.onAssistantText('partial', { interrupted: true, moment: at(1) })
        .turn,
    ).toMatchObject({ turnIdx: 7, interrupted: true });
    recorder.onUserText('next', at(2));
    expect(recorder.flush().segment?.cutReason).toBe('max_chars');
    const tail = recorder.tailTurns;
    tail[0]!.userText = 'mutation';
    expect(recorder.tailTurns[0]?.userText).toBe('next');
  });
});
