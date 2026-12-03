// eslint-disable-next-line @typescript-eslint/no-unused-vars
import React from 'react';
import { useState } from 'react';

// 【補足】このファイルの役割: インサイト（利用状況レポート）画面で共通に使う小さな部品をまとめたもの。
// - MarkdownText: LLM が生成した文章中の **太字** だけを <strong> に変換して表示する。
// - CopyButton: 文字列をクリップボードにコピーするボタン（Qualitative.tsx の提案プロンプト等で使用）。
// 先頭の `import React` は、旧来の JSX 変換で React が必要だった名残で、未使用警告を eslint-disable で抑えている。

// Simple Markdown Parser Component
// 簡易 Markdown パーサーのコンポーネント
// 【補足】本格的な Markdown ではなく、`**text**` の太字だけを扱う。キャプチャ付き正規表現で split すると、
// 区切り（太字部分）も配列に残るので、それを <strong> に置き換える。
// 例: 'a **b** c' → ['a ', '**b**', ' c'] → 'a ', <strong>b</strong>, ' c'
export function MarkdownText({ children }: { children: string }) {
  if (!children || typeof children !== 'string') return children;

  // Split by bold markers (**text**)
  // 太字の記号（**text**）で分割する
  const parts = children.split(/(\*\*.*?\*\*)/g);

  return (
    <>
      {parts.map((part, i) => {
        if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
          return <strong key={i}>{part.slice(2, -2)}</strong>;
        }
        return part;
      })}
    </>
  );
}

export function CopyButton({
  text,
  label = 'Copy',
}: {
  text: string;
  label?: string;
}) {
  // 【補足】コピー成功後 2 秒間だけ「Copied!」表示にする。navigator.clipboard は安全なコンテキスト
  // （https や file:// 等）でのみ使え、Promise を返す非同期 API。
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  return (
    <button className="copy-btn" onClick={handleCopy}>
      {copied ? 'Copied!' : label}
    </button>
  );
}
