import type { SVGProps } from 'react';

// 【補足】このファイルの役割: 心電図（パルス）風の線を描くモニターアイコン。
// 主な呼び出し元: components/DesktopRelayControl.tsx、components/preview/WebPreviewPanel.tsx、
// live/LiveVoiceButton.tsx。
// SVGProps<SVGSVGElement> を受け取り `{...props}` で <svg> に展開するため、
// 呼び出し側から className やサイズ、aria 属性を上書きできる（スプレッドは既定値より後なので優先される）。

export function MonitorIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      focusable="false"
      aria-hidden="true"
      {...props}
    >
      <path
        d="M4 12h3l2-5 4 10 2-5h5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
