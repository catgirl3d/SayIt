import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

interface ListItem {
  source: string
  marker: string
  text: string
  indent: number
}

/** `spaced`: a blank line separates the block from the one above. */
type AnswerBlock = { spaced: boolean } & (
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; items: ListItem[] }
)

// At most two digits: "2026. " opens a sentence, not a list item.
const LIST_ITEM = /^(\s*)(\d{1,2}[.)]|[-*•])\s+(\S.*)$/

/**
 * Splits an answer into paragraphs and lists. The prompt asks the model for plain text with
 * "1. 2. 3." lists (see askPrompt.ts), so this is not a Markdown parser: whatever it does not
 * recognize stays on screen as it came.
 */
function parseAnswer(answer: string): AnswerBlock[] {
  const blocks: AnswerBlock[] = []
  let afterBlankLine = false

  for (const line of answer.split(/\r?\n/)) {
    if (line.trim() === '') {
      afterBlankLine = true
      continue
    }
    const last = blocks[blocks.length - 1]
    const match = LIST_ITEM.exec(line)
    if (match) {
      const [, indent, marker, text] = match
      const item = { source: line, marker: /\d/.test(marker) ? marker : '•', text, indent: indent.length }
      // Models often put a blank line between items; it does not end the list.
      if (last?.kind === 'list') last.items.push(item)
      else blocks.push({ kind: 'list', items: [item], spaced: afterBlankLine })
    } else if (last?.kind === 'list' && /^\s/.test(line)) {
      const item = last.items[last.items.length - 1]
      item.text += `\n${line.trim()}`
      item.source += `\n${line}`
    } else if (last?.kind === 'paragraph' && !afterBlankLine) {
      last.text += `\n${line}`
    } else {
      blocks.push({ kind: 'paragraph', text: line, spaced: afterBlankLine })
    }
    afterBlankLine = false
  }

  // A single "item" is more likely a date ("31. Dezember") or a line of dialogue than a list, so it
  // goes back to plain text and rejoins the lines it stood with.
  const result: AnswerBlock[] = []
  for (const block of blocks) {
    if (block.kind === 'list' && block.items.length > 1) {
      result.push(block)
      continue
    }
    const text = block.kind === 'list' ? block.items[0].source : block.text
    const previous = result[result.length - 1]
    if (previous?.kind === 'paragraph' && !block.spaced) previous.text += `\n${text}`
    else result.push({ kind: 'paragraph', text, spaced: block.spaced })
  }
  return result
}

/** The text of an Ask AI answer. Size, line height and colour come from the parent. */
export function AnswerText({
  text,
  renderText = (part) => part,
}: {
  text: string
  /** Wraps the plain text, for example to highlight a search match. */
  renderText?: (part: string) => ReactNode
}) {
  return (
    <div className="space-y-2 [overflow-wrap:anywhere]">
      {parseAnswer(text).map((block, index) => (
        block.kind === 'paragraph' ? (
          <p key={index} className="whitespace-pre-wrap">{renderText(block.text)}</p>
        ) : (
          <ul key={index} className="space-y-1">
            {block.items.map((item, itemIndex) => (
              // The marker is text, not a CSS list marker, so a selected answer is copied with its numbers.
              <li
                key={itemIndex}
                className={cn('whitespace-pre-wrap pl-6 -indent-6', item.indent >= block.items[0].indent + 2 && 'ml-6')}
              >
                <span className="inline-block w-6 indent-0 opacity-60">{`${item.marker} `}</span>
                {renderText(item.text)}
              </li>
            ))}
          </ul>
        )
      ))}
    </div>
  )
}
