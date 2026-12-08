import type { MarkdownIt, StateBlock } from 'markdown-it'

const OPEN_RE = /^:::answer-box(?:\s+(code|checklist|radio|table)\b(.*))?$/
const CHECK_ITEM_RE = /^\[\s?\]\s*(\S.*)$/
const ROWS_RE = /^rows\s*=\s*(\d+)$/i
const DEFAULT_TABLE_ROWS = 3
const MAX_TABLE_ROWS = 50
const CLOSE_RE = /^:::\s*$/
const OPEN_OFF_RE = /^:::answer-box-off\s*$/
const RE_MD_EXT = /\.md$/i

/**
 * Register the exercise answer-box block rule on a markdown-it instance.
 *
 * Transforms `:::answer-box` / `:::answer-box code` / `:::answer-box checklist`
 * / `:::answer-box table H1 | H2` fenced blocks into `<AnswerBox>`,
 * `<AnswerCheckbox>`, `<AnswerRadio>` and `<AnswerTable>` Vue components,
 * and auto-appends `<ExercisePdfButton>`
 * at the end of pages containing answer boxes.
 *
 * Usage in VitePress config:
 *   markdown: { config(md) { md.use(exerciseMarkdownPlugin) } }
 */
export function exerciseMarkdownPlugin(md: MarkdownIt): void {
  md.block.ruler.before(
    'fence',
    'answer_box',
    (state, startLine, endLine, silent) =>
      answerBoxRule(state, startLine, endLine, silent),
    { alt: ['paragraph', 'reference', 'blockquote', 'list'] },
  )

  md.block.ruler.before(
    'fence',
    'answer_box_off',
    (state, startLine, endLine, silent) =>
      answerBoxOffRule(state, startLine, endLine, silent),
    { alt: ['paragraph', 'reference', 'blockquote', 'list'] },
  )

  md.renderer.rules.answer_box = (tokens, idx) => tokens[idx].content
  md.renderer.rules.answer_box_off = () => ''

  // Auto-append ExercisePdfButton when answer boxes exist
  md.core.ruler.push('exercise_pdf_button', (state) => {
    let answerCount = 0
    for (const t of state.tokens) {
      if (t.type === 'answer_box')
        answerCount++
    }
    if (answerCount === 0)
      return

    // Extract page title from first h1
    let title = 'Exercise'
    for (const t of state.tokens) {
      if (t.type === 'heading_open' && t.tag === 'h1') {
        const idx = state.tokens.indexOf(t)
        const inline = state.tokens[idx + 1]
        if (inline?.type === 'inline') {
          title = inline.content
        }
        break
      }
    }

    // Derive exercise ID from page env (filename) or title
    const exerciseId = deriveExerciseId(state.env, title)

    const close = new state.Token('html_block', '', 0)
    close.content = `<ExercisePdfButton exercise-id="${escapeAttr(exerciseId)}" title="${escapeAttr(title)}" :answer-count="${answerCount}" />\n`
    close.block = true
    state.tokens.push(close)
  })
}

/* ── answer-box block rule ───────────────────────────────────────────── */

// Box counter per render: markdown-it gives each render its own env object,
// so re-rendering the same file (dev server) restarts at q1.
const boxCounters = new WeakMap<object, number>()

function answerBoxRule(
  state: StateBlock,
  startLine: number,
  endLine: number,
  silent: boolean,
): boolean {
  const startPos = state.bMarks[startLine] + state.tShift[startLine]
  const startMax = state.eMarks[startLine]
  const lineText = state.src.slice(startPos, startMax)

  const match = OPEN_RE.exec(lineText.trim())
  if (!match)
    return false
  if (silent)
    return true

  // Find closing :::
  let nextLine = startLine + 1
  let found = false
  const body: string[] = []
  while (nextLine < endLine) {
    const pos = state.bMarks[nextLine] + state.tShift[nextLine]
    const max = state.eMarks[nextLine]
    const line = state.src.slice(pos, max)
    if (CLOSE_RE.test(line)) {
      found = true
      break
    }
    body.push(line.trim())
    nextLine++
  }
  if (!found)
    return false

  const type = match[1]
  const headers = type === 'table'
    ? (match[2] ?? '').split('|').map(h => h.trim()).filter(Boolean)
    : []
  if (type === 'table' && headers.length === 0)
    return false

  const boxNumber = (boxCounters.get(state.env) ?? 0) + 1
  boxCounters.set(state.env, boxNumber)

  const boxId = `${deriveExerciseId(state.env, '')}-q${boxNumber}`
  const legacyId = `${deriveLegacyExerciseId(state.env)}-q${boxNumber}`

  const token = state.push('answer_box', '', 0)
  token.content = renderComponent(type, boxId, legacyId, body, headers)
  token.map = [startLine, nextLine + 1]
  token.block = true

  state.line = nextLine + 1
  return true
}

function renderComponent(type: string | undefined, boxId: string, legacyId: string, body: string[], headers: string[]): string {
  let idAttrs = `id="${escapeAttr(boxId)}"`
  if (legacyId !== boxId)
    idAttrs += ` legacy-id="${escapeAttr(legacyId)}"`
  if (type === 'checklist') {
    const items = body.map(l => CHECK_ITEM_RE.exec(l)?.[1].trim()).filter((i): i is string => !!i)
    return `<AnswerCheckbox ${idAttrs} :items="${escapeAttr(JSON.stringify(items))}" />\n`
  }
  if (type === 'radio') {
    const items = body.map(l => CHECK_ITEM_RE.exec(l)?.[1].trim()).filter((i): i is string => !!i)
    return `<AnswerRadio ${idAttrs} :items="${escapeAttr(JSON.stringify(items))}" />\n`
  }
  if (type === 'table') {
    let rows = DEFAULT_TABLE_ROWS
    const firstColumn: string[] = []
    for (const l of body) {
      const m = ROWS_RE.exec(l)
      if (m) {
        rows = Math.min(Math.max(Number(m[1]), 1), MAX_TABLE_ROWS)
        continue
      }
      if (l.trim())
        firstColumn.push(l.trim())
    }
    rows = Math.max(rows, firstColumn.length)
    return `<AnswerTable ${idAttrs} :headers="${escapeAttr(JSON.stringify(headers))}" :rows="${rows}" :first-column="${escapeAttr(JSON.stringify(firstColumn))}" />\n`
  }
  return `<AnswerBox ${idAttrs}${type === 'code' ? ' default-mode="code"' : ''} />\n`
}

/* ── answer-box-off block rule (correction-only, stripped) ───────────── */

function answerBoxOffRule(
  state: StateBlock,
  startLine: number,
  endLine: number,
  silent: boolean,
): boolean {
  const startPos = state.bMarks[startLine] + state.tShift[startLine]
  const startMax = state.eMarks[startLine]
  const lineText = state.src.slice(startPos, startMax)

  if (!OPEN_OFF_RE.test(lineText))
    return false
  if (silent)
    return true

  // Find closing :::
  let nextLine = startLine + 1
  let found = false
  while (nextLine < endLine) {
    const pos = state.bMarks[nextLine] + state.tShift[nextLine]
    const max = state.eMarks[nextLine]
    const line = state.src.slice(pos, max)
    if (CLOSE_RE.test(line)) {
      found = true
      break
    }
    nextLine++
  }
  if (!found)
    return false

  const token = state.push('answer_box_off', '', 0)
  token.map = [startLine, nextLine + 1]
  token.block = true

  state.line = nextLine + 1
  return true
}

/* ── helpers ─────────────────────────────────────────────────────────── */

function pagePath(env: Record<string, unknown> | undefined): string {
  return ((env?.relativePath as string) ?? (env?.path as string) ?? '').replace(RE_MD_EXT, '')
}

/**
 * Exercise id from the VitePress page path, folders joined with `--`:
 * "exercices/122-2-Commandes.md" → "exercices--122-2-Commandes".
 * The full path keeps same-named pages in different folders apart.
 */
function deriveExerciseId(env: Record<string, unknown> | undefined, title: string): string {
  const path = pagePath(env).split('/').filter(Boolean).join('--')
  if (path)
    return path
  // Fallback: slugify title
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'exercise'
}

/** Pre-1.0.12 exercise id (file name only), used to migrate saved answers. */
function deriveLegacyExerciseId(env: Record<string, unknown> | undefined): string {
  return pagePath(env).split('/').pop() || deriveExerciseId(env, '')
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
