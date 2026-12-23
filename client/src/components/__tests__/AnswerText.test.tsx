// @vitest-environment jsdom
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { AnswerText } from '../AnswerText'

/** One entry per block: a paragraph as a string, a list as an array of its items. */
function blocks(text: string) {
  const { container } = render(<AnswerText text={text} />)
  return Array.from(container.firstElementChild!.children).map((block) => (
    block.tagName === 'P' ? block.textContent : Array.from(block.children).map((item) => item.textContent)
  ))
}

describe('AnswerText', () => {
  it('joins numbered items separated by blank lines into one list between the paragraphs', () => {
    expect(blocks('It depends:\n\n1. First.\n\n2. Second.\n\nAsk me more.')).toEqual([
      'It depends:',
      ['1. First.', '2. Second.'],
      'Ask me more.',
    ])
  })

  it('starts and ends a list without blank lines around it', () => {
    expect(blocks('Steps:\n1) Open it.\n2) Close it.\nDone.')).toEqual([
      'Steps:',
      ['1) Open it.', '2) Close it.'],
      'Done.',
    ])
  })

  it('shows dash, star and bullet items as bullets', () => {
    expect(blocks('- One\n* Two\n• Three')).toEqual([['• One', '• Two', '• Three']])
  })

  it('keeps an indented line with its item and shifts an indented item', () => {
    const text = '1. Tea\n   Any kind.\n   - green\n   - black\n2. Coffee'
    expect(blocks(text)).toEqual([['1. Tea\nAny kind.', '• green', '• black', '2. Coffee']])

    const { container } = render(<AnswerText text={text} />)
    const shifted = Array.from(container.querySelectorAll('li')).map((item) => item.classList.contains('ml-6'))
    expect(shifted).toEqual([false, true, true, false])
  })

  it('does not shift a list whose items are all indented alike', () => {
    const { container } = render(<AnswerText text={'Steps:\n  1. One\n  2. Two'} />)

    expect(container.querySelectorAll('li')).toHaveLength(2)
    expect(container.querySelector('.ml-6')).toBeNull()
  })

  it('keeps lines together that had no blank line between them', () => {
    expect(blocks('1. Tea\nAny kind.\n\n2. Coffee\nWithout sugar.')).toEqual([
      '1. Tea\nAny kind.',
      '2. Coffee\nWithout sugar.',
    ])
    expect(blocks('He said:\n- Hello.\nAnd left.')).toEqual(['He said:\n- Hello.\nAnd left.'])
  })

  it.each([
    ['a year', '2026. It was a good year.\n2027. It will be better.', ['2026. It was a good year.\n2027. It will be better.']],
    ['a lone number', '31. Dezember ist Silvester.', ['31. Dezember ist Silvester.']],
    ['a lone dash', '- Hello.\n\nThat was a quote.', ['- Hello.', 'That was a quote.']],
    ['a decimal', '1.5 litres\n2.5 litres', ['1.5 litres\n2.5 litres']],
  ])('leaves %s as plain text', (_name, text, expected) => {
    expect(blocks(text)).toEqual(expected)
  })

  it('keeps text it does not recognize, Markdown marks included', () => {
    expect(blocks('## Title\n**Bold** and `code`\r\n\r\n| a | b |')).toEqual([
      '## Title\n**Bold** and `code`',
      '| a | b |',
    ])
  })

  it('passes every piece of text through renderText', () => {
    const { container } = render(
      <AnswerText text={'Intro\n\n1. One\n2. Two'} renderText={(part) => <mark>{part}</mark>} />,
    )

    expect(Array.from(container.querySelectorAll('mark')).map((mark) => mark.textContent)).toEqual(['Intro', 'One', 'Two'])
  })
})
