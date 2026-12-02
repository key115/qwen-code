import type { CSSProperties } from 'react';

// 【補足】このファイルの役割: プロンプト記号「›」風の山括弧（chevron）を描く小さな SVG アイコン。
// サイズを em 単位で指定しているので、周囲の文字サイズに合わせて拡縮する。色は currentColor（文字色）に従う。
// 【推測】基準コミット時点では packages/ 配下に import 箇所が見当たらず、現在は未使用と思われる。

interface PromptChevronProps {
  className?: string;
  style?: CSSProperties;
}

export function PromptChevron({ className, style }: PromptChevronProps) {
  return (
    <svg
      className={className}
      style={style}
      width="0.6em"
      height="0.85em"
      viewBox="0 0 10 14"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M1.5 1.5 L8 7 L1.5 12.5"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
