import { getLocale, t } from '@/i18n'

/** The heading of a day in a record list: today and yesterday by name, other days by date. */
export function dayLabel(ts: number): string {
  const now = new Date()
  const date = new Date(ts)
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const yesterday = new Date(today)
  yesterday.setDate(yesterday.getDate() - 1)
  const recordDay = new Date(date.getFullYear(), date.getMonth(), date.getDate())

  // The date follows the interface language, so the English UI says "August 4" and other languages
  // use their own order and month names.
  const dateStr = date.toLocaleDateString(getLocale(), { month: 'long', day: 'numeric' })
  if (recordDay.getTime() === today.getTime()) return t('record.dayPrefix', { day: t('record.today'), date: dateStr })
  if (recordDay.getTime() === yesterday.getTime()) return t('record.dayPrefix', { day: t('record.yesterday'), date: dateStr })
  return date.toLocaleDateString(getLocale(), { year: 'numeric', month: 'long', day: 'numeric' })
}

export function timeLabel(ts: number): string {
  return new Date(ts).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' })
}
