import React from 'react';

interface AiMarkdownTextProps {
  text: string;
}

function renderInlineFormatting(line: string, keyPrefix: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const tokenRegex = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      parts.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(
        <strong key={`${keyPrefix}-b-${idx}`} className="font-semibold text-ink">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <code
          key={`${keyPrefix}-c-${idx}`}
          className="rounded border border-subtle bg-surface-alt px-1.5 py-0.5 font-mono text-[11px] text-accent"
        >
          {token.slice(1, -1)}
        </code>
      );
    }
    idx += 1;
    lastIndex = match.index + token.length;
  }

  if (lastIndex < line.length) {
    parts.push(line.slice(lastIndex));
  }

  return parts;
}

export function AiMarkdownText({ text }: AiMarkdownTextProps) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  let listItems: string[] = [];

  const flushList = (keyBase: string) => {
    if (listItems.length === 0) return;
    blocks.push(
      <ul key={`ul-${keyBase}`} className="list-disc pl-5 space-y-1 text-ink-2">
        {listItems.map((item, idx) => (
          <li key={`li-${keyBase}-${idx}`} className="leading-relaxed">
            {renderInlineFormatting(item, `${keyBase}-${idx}`)}
          </li>
        ))}
      </ul>
    );
    listItems = [];
  };

  lines.forEach((rawLine, lineIdx) => {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();

    if (/^[-*•]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) {
      const cleaned = trimmed.replace(/^([-*•]|\d+\.)\s+/, '');
      listItems.push(cleaned);
      return;
    }

    flushList(String(lineIdx));

    if (!trimmed) {
      blocks.push(<div key={`sp-${lineIdx}`} className="h-1.5" />);
      return;
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const headingText = headingMatch[2];
      blocks.push(
        <div key={`h-${lineIdx}`} className="font-display text-sm font-semibold text-accent pt-1">
          {renderInlineFormatting(headingText, `h-${lineIdx}`)}
        </div>
      );
      return;
    }

    blocks.push(
      <p key={`p-${lineIdx}`} className="leading-relaxed text-ink">
        {renderInlineFormatting(trimmed, `p-${lineIdx}`)}
      </p>
    );
  });

  flushList('end');

  return <div className="space-y-1.5 text-sm break-words">{blocks}</div>;
}
