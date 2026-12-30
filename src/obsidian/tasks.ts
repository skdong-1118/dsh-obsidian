export interface TaskUpdateSpec {
  line: number
  toggle?: boolean
  done?: boolean
  todo?: boolean
  status?: string
  expectedText?: string
}

export interface TaskUpdateResult {
  content: string
  previousStatus: string
  nextStatus: string
  text: string
}

const TASK_LINE_RE = /^([ \t]*(?:[-*+]|\d+[.)])[ \t]+\[)([^\r\n\]])(\][ \t]+)(.*)$/

export function updateTaskInContent(content: string, spec: TaskUpdateSpec): TaskUpdateResult {
  if (!Number.isSafeInteger(spec.line) || spec.line < 1) {
    throw new Error('line must be a positive integer')
  }
  const modes = [spec.toggle, spec.done, spec.todo, spec.status !== undefined].filter(Boolean)
  if (modes.length !== 1) {
    throw new Error('Specify exactly one of toggle, done, todo, or status')
  }
  if (spec.status !== undefined && ([...spec.status].length !== 1 || /[\r\n\]]/.test(spec.status))) {
    throw new Error('status must be a single character')
  }

  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const lines = content.split(/\r?\n/)
  if (spec.line > lines.length) {
    throw new Error(`Line ${spec.line} is out of range (file has ${lines.length} lines)`)
  }

  const rawLine = lines[spec.line - 1]
  const match = TASK_LINE_RE.exec(rawLine)
  if (!match) {
    throw new Error(`Line ${spec.line} is not a Markdown task`)
  }

  const [, prefix, previousStatus, mid, taskText] = match
  if (spec.expectedText !== undefined && !taskText.includes(spec.expectedText)) {
    throw new Error(`Task text mismatch at line ${spec.line}: expected to contain ${JSON.stringify(spec.expectedText)}, found ${JSON.stringify(taskText)}`)
  }

  let nextStatus: string
  if (spec.status !== undefined) nextStatus = spec.status
  else if (spec.done) nextStatus = 'x'
  else if (spec.todo) nextStatus = ' '
  else nextStatus = previousStatus === ' ' ? 'x' : ' '

  lines[spec.line - 1] = `${prefix}${nextStatus}${mid}${taskText}`
  return {
    content: lines.join(eol),
    previousStatus,
    nextStatus,
    text: taskText,
  }
}
