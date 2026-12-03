/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { formatProgramStatus } from '../../ink/termio/programStatus.js';
import { encodeProgramStatusRecords } from '../utils/programStatus.js';
import { diffProgramStatusRecords } from './useProgramStatus.js';

// 【補足】このファイルの役割: useProgramStatus.ts の diffProgramStatusRecords() の単体テスト。
// useProgramStatus（AppContainer.tsx から呼ばれる）は、セッション状態を OSC 7501 という端末向けの
// 見えないエスケープシーケンスで書き出す。diffProgramStatusRecords(sent, wanted) は
// 「前回送ったもの（sent: レコード ID → シーケンスの Map）」と「今回送りたいもの（wanted）」を比べ、
// 変化した分だけの文字列を返しつつ sent を更新する。毎回の描画で同じ内容を端末に書き続けないための差分計算。

// 【補足】期待値として使う、各状態の完成したシーケンス文字列。
// idle/working はメインセッション、child は ID 'a-1' の子（サブエージェント）レコード。

const idle = formatProgramStatus({ state: 'idle' });
const working = formatProgramStatus({ state: 'working' });
const child = formatProgramStatus({ state: 'working', id: 'a-1', title: 'x' });

describe('diffProgramStatusRecords', () => {
  // 【補足】初回はすべて書き出し、同じ内容で 2 回目を呼ぶと空文字（何も書かない）になること。
  it('writes every record the first time and nothing when unchanged', () => {
    const sent = new Map<string, string>();
    const wanted = encodeProgramStatusRecords({ state: 'idle' }, []);
    expect(diffProgramStatusRecords(sent, wanted)).toBe(idle);
    expect(diffProgramStatusRecords(sent, wanted)).toBe('');
  });

  // 【補足】メインの状態だけが idle→working に変わった場合、子レコードは再送せずメイン分だけ返すこと。
  it('writes only the record that changed', () => {
    const sent = new Map<string, string>();
    diffProgramStatusRecords(
      sent,
      encodeProgramStatusRecords({ state: 'idle' }, [
        { id: 'a-1', state: 'working', title: 'x' },
      ]),
    );
    expect(
      diffProgramStatusRecords(
        sent,
        encodeProgramStatusRecords({ state: 'working' }, [
          { id: 'a-1', state: 'working', title: 'x' },
        ]),
      ),
    ).toBe(working);
  });

  // 【補足】前回あった子レコードが今回無くなったら、その ID の消去シーケンス（state=clear）を送り、
  // sent からも削除すること。消さないと端末側に終了済みサブエージェントの状態が残り続ける。
  // '\x1b]7501;...\x1b\\' は ESC ] 7501 ; ... ESC \（ST 終端）というエスケープシーケンス。
  it('clears a child record that disappeared', () => {
    const sent = new Map<string, string>();
    diffProgramStatusRecords(
      sent,
      encodeProgramStatusRecords({ state: 'working' }, [
        { id: 'a-1', state: 'working', title: 'x' },
      ]),
    );
    expect(sent.get('a-1')).toBe(child);
    expect(
      diffProgramStatusRecords(sent, encodeProgramStatusRecords({ state: 'working' }, [])),
    ).toBe('\x1b]7501;state=clear:id=a-1\x1b\\');
    expect(sent.has('a-1')).toBe(false);
  });
});
