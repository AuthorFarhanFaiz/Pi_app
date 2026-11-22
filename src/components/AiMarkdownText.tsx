import type { ReactNode } from 'react';

/**
 * Renders lightweight markdown-style replies (headings, bullet lists, numbered steps,
 * inline **bold**, and `code`) into pure React JSX without any innerHTML injection.
 */
function renderInlineSegments(text: string, keyPrefix: string): ReactNode[] {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={key} className="font-semibold text-[#F1F3F7]">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code
          key={key}
          className="rounded border border-white/10 bg-[#0B0D12] px-1.5 py-0.5 font-mono text-[12px] text-[#D4AF37]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return <span key={key}>{part}</span>;
  });
}

export function AiMarkdownText({ content }: { content: string }) {
  const lines = content.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let listItems: Array<{ ordered: boolean; text: string }> = [];

  const flushList = (keyBase: string) => {
    if (listItems.length === 0) return;
    const isOrdered = listItems[0].ordered;
    if (isOrdered) {
      blocks.push(
        <ol key={`${keyBase}-ol`} className="list-decimal pl-5 space-y-1.5 text-sm text-[#D1D7E3]">
          {listItems.map((item, idx) => (
            <li key={`${keyBase}-li-${idx}`} className="leading-relaxed">
              {renderInlineSegments(item.text, `${keyBase}-oli-${idx}`)}
            </li>
          ))}
        </ol>
      );
    } else {
      blocks.push(
        <ul key={`${keyBase}-ul`} className="list-disc pl-5 space-y-1.5 text-sm text-[#D1D7E3]">
          {listItems.map((item, idx) => (
            <li key={`${keyBase}-li-${idx}`} className="leading-relaxed">
              {renderInlineSegments(item.text, `${keyBase}-uli-${idx}`)}
            </li>
          ))}
        </ul>
      );
    }
    listItems = [];
  };

  lines.forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (!line) {
      flushList(`blk-${index}`);
      return;
    }

    const bulletMatch = line.match(/^[-*•]\s+(.+)$/);
    const orderedMatch = line.match(/^\d+[.)]\s+(.+)$/);
    const headingMatch = line.match(/^#{1,3}\s+(.+)$/);

    if (headingMatch) {
      flushList(`blk-${index}`);
      blocks.push(
        <div key={`h-${index}`} className="font-display text-sm font-semibold text-[#F1F3F7] pt-1">
          {renderInlineSegments(headingMatch[1], `hd-${index}`)}
        </div>
      );
      return;
    }

    if (bulletMatch) {
      if (listItems.length > 0 && listItems[0].ordered) flushList(`blk-${index}`);
      listItems.push({ ordered: false, text: bulletMatch[1] });
      return;
    }

    if (orderedMatch) {
      if (listItems.length > 0 && !listItems[0].ordered) flushList(`blk-${index}`);
      listItems.push({ ordered: true, text: orderedMatch[1] });
      return;
    }

    flushList(`blk-${index}`);
    blocks.push(
      <p key={`p-${index}`} className="text-sm leading-relaxed text-[#D1D7E3]">
        {renderInlineSegments(line, `pseg-${index}`)}
      </p>
    );
  });

  flushList('end');

  return <div className="space-y-2.5">{blocks}</div>;
}
