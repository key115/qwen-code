// 【補足】このファイルの役割: 画面上の複数コンポーネントが「現在時刻（経過時間表示用）」を
// 1 本の共有 setInterval（1 秒間隔）で受け取るためのフック。コンポーネントごとにタイマーを作らずに済む。
// 主な呼び出し元: client/components/messages/ToolGroup.tsx、client/components/MessageList.tsx、
// client/components/ChatContextHeader.tsx、client/components/panels/EnvironmentPanel.tsx など。
import { useEffect, useState } from 'react';

// 【補足】モジュールスコープの共有状態（Java の static フィールドに相当）。
// subscribers: 毎秒呼び出すコールバックの集合 / interval: 共有タイマー（購読者 0 なら null） / currentNow: 最後に読んだ時刻。

const subscribers = new Set<() => void>();
let interval: ReturnType<typeof setInterval> | null = null;
let currentNow = Date.now();

function tick() {
  currentNow = Date.now();
  for (const subscriber of subscribers) subscriber();
}

// 【補足】購読者を登録し、最初の購読者が来たときだけタイマーを開始する。
// 戻り値の関数（購読解除）で最後の購読者が抜けたらタイマーを止める（参照カウント方式）。
function subscribe(subscriber: () => void) {
  subscribers.add(subscriber);
  if (!interval) interval = setInterval(tick, 1000);
  return () => {
    subscribers.delete(subscriber);
    if (subscribers.size === 0 && interval) {
      clearInterval(interval);
      interval = null;
    }
  };
}

// 【補足】enabled が true の間だけ共有タイマーを購読し、毎秒更新される現在時刻（ミリ秒）を返す。
// false のときは購読せず、最後に取得した時刻のまま（再描画も起きない）。
// useEffect が返す関数はクリーンアップ（enabled の変化やアンマウント時に呼ばれる）で、ここでは購読解除になる。
// 有効化した直後に setNow(Date.now()) するのは、次の tick まで古い時刻が表示されるのを避けるため。
export function useSharedNow(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    return subscribe(() => setNow(currentNow));
  }, [enabled]);

  return now;
}
