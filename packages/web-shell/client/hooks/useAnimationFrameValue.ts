// 【補足】このファイルの役割: 値の反映を次のアニメーションフレームまで遅らせる汎用フック。
// value が変わると requestAnimationFrame で 1 フレーム後に state を更新し、その間に再度変われば
// 前の予約をキャンセルする（同一フレーム内の連続変更は最後の値だけが反映される）。
// 【補足】現時点で本番コードからの呼び出しは見当たらず、App.test.tsx でモックされているのみ。
// `<T>` はジェネリクスで、任意の型の値をそのまま扱える。
import { useEffect, useState } from 'react';

export function useAnimationFrameValue<T>(value: T): T {
  const [framedValue, setFramedValue] = useState(value);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      setFramedValue(value);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [value]);

  return framedValue;
}
