export type LogLevel = 'info' | 'warn' | 'error'

export interface LogFields {
  event: string
  [key: string]: unknown
}

export function writeLog(level: LogLevel, fields: LogFields): void {
  const line = JSON.stringify({
    level,
    time: new Date().toISOString(),
    ...fields,
  })

  if (level === 'error') {
    console.error(line)
  } else if (level === 'warn') {
    console.warn(line)
  } else {
    console.log(line)
  }
}

export function hashPrefix(value: string): string {
  return value.slice(0, 8)
}
