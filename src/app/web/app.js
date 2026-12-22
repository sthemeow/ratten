const $ = (id) => document.getElementById(id)
const theme = $('theme')
const setTheme = (value) => {
  theme.value = ['light', 'dark'].includes(value) ? value : 'system'
  document.documentElement.dataset.theme = theme.value
}
try {
  setTheme(localStorage.getItem('ratten.theme'))
} catch {
  setTheme('system')
}
theme.onchange = () => {
  setTheme(theme.value)
  try {
    localStorage.setItem('ratten.theme', theme.value)
  } catch {
    // The current page still works when storage is unavailable.
  }
}
const el = (tag, text) => {
  const node = document.createElement(tag)
  node.textContent = text
  return node
}
let pipeline,
  active,
  finished = false,
  pending,
  revision = 0,
  busy = false
const error = (e) => {
  $('error').hidden = !e
  $('error').textContent = e ? 'Request failed · ' + e.message : ''
}
async function api(op, data = {}) {
  const res = await fetch('/web/' + op, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Ratten': '1' },
    body: JSON.stringify(data),
  })
  if (res.status === 401) {
    $('workspace').hidden = true
    $('logout').hidden = true
    $('login').hidden = false
    throw Error('Sign in with Raft')
  }
  if (!res.ok) throw Error((await res.json()).error)
  return op === 'export' ? res.blob() : res.json()
}
async function act(fn) {
  if (busy) return
  busy = true
  revision++
  error()
  try {
    await fn()
  } catch (e) {
    if (!$('login').hidden && e.message === 'Sign in with Raft') error()
    else error(e)
  } finally {
    busy = false
  }
}
const button = (name, fn, primary = false) => {
  const b = el('button', name)
  b.type = 'button'
  if (primary) b.className = 'primary'
  b.onclick = () => act(fn)
  return b
}
const modelText = (p) =>
  p.models.map((m) => m.author.model + ' → ' + m.reviewers.map((r) => r.model).join(', ')).join(' · ')
const estimate = (p) =>
  p.mode === 'simulation'
    ? 'Simulation · No model calls'
    : 'Estimated $' + p.estimateUSD.toFixed(2) + ' · Up to ' + p.jobs + ' CLI calls'
function select(p) {
  const field = $('repo')
  const prior = field.value
  field.replaceChildren(...p.repos.map((name) => new Option(name, name)))
  if (p.repos.length > 1) {
    field.prepend(new Option('Choose a repository', ''))
    field.value = p.repos.includes(prior) ? prior : ''
  }
  pipeline = p
  pending = null
  $('task').hidden = false
  $('preview').hidden = true
  for (const child of $('pipelines').children)
    child.setAttribute('aria-pressed', child.dataset.id === p.pipeline)
}
async function history() {
  const rev = revision
  const { runs } = await api('history')
  if (rev !== revision) return
  $('runs').replaceChildren(
    ...runs.map((r) => {
      const b = button(r.title, () => show(r.run))
      b.append(
        el(
          'p',
          r.repo +
            ' · ' +
            r.pipeline +
            ' · ' +
            (r.done ? 'Finished' : 'In progress') +
            ' · ' +
            r.run.slice(0, 8),
        ),
      )
      b.setAttribute('aria-pressed', active === r.run)
      return b
    }),
  )
  if (!runs.length) $('runs').append(el('p', 'No tasks yet'))
}
const outcome = (s) =>
  ({
    ok: 'Passed',
    passed: 'Passed',
    error: 'Execution error',
    failed: 'Failed',
    skipped: 'Skipped',
    cancelled: 'Cancelled',
    unknown: 'Unknown',
    eligible: 'Eligible',
    working: 'In progress',
    manual_review: 'Manual review needed',
  })[s] ?? s
function repositoryResult(box, label, result) {
  if (!result) return
  const detail = result.reason ?? 'exit ' + result.exitCode
  box.append(
    el('h4', label + ' · ' + result.phase + ' · ' + outcome(result.status) + ' (' + detail + ')'),
  )
  if (result.tail) {
    const log = el('details', '')
    log.open = result.status !== 'passed'
    log.append(
      el('summary', result.truncated ? 'Last 2 KiB of output' : 'Command output'),
      el('pre', result.tail),
    )
    box.append(log)
  }
}
function compare(box, run, detail) {
  const { changes, test, reviews, candidate } = detail
  box.append(
    el(
      'p',
      'Tests · ' +
        test.suite +
        ' · ' +
        (test.suitePassed === undefined
          ? outcome(test.status) + (test.status === 'ok' ? '' : ' (' + test.reason + ')')
          : outcome(test.suitePassed ? 'passed' : 'failed')),
    ),
  )
  if (changes) {
    const view = el('details', '')
    view.open = changes.text.length < 4000
    view.append(
      el('summary', 'Changed files · ' + changes.files.length),
      el('p', changes.files.join(' · ')),
    )
    const content = el('pre', changes.text)
    content.tabIndex = 0
    content.className = 'diff'
    view.append(content)
    if (changes.pages > 1) {
      let page = 0
      const more = button('Show more', async () => {
        const next = await api('inspect', { run, candidate, page: page + 1 })
        if (next.changes?.digest !== changes.digest) throw Error('MISMATCH')
        content.append(document.createTextNode(next.changes.text))
        page++
        more.hidden = page + 1 >= changes.pages
      })
      view.append(more)
    }
    box.append(view)
  } else box.append(el('p', 'No verifiable changes'))
  for (const [i, review] of reviews.entries()) {
    box.append(
      el(
        'h4',
        'Review ' +
          (i + 1) +
          ' · ' +
          outcome(review.status) +
          (review.status === 'ok' ? '' : ' (' + review.reason + ')'),
      ),
    )
    for (const f of review.findings) {
      const note = el('div', '')
      note.className = 'finding ' + f.severity
      note.append(
        el('b', f.severity + ' · ' + f.path + ' · line ' + f.line),
        el('p', f.reason),
        el('p', 'Steps to reproduce · ' + f.reproduce),
      )
      box.append(note)
    }
  }
}
async function show(run) {
  const rev = revision
  const r = await api('report', { run })
  if (rev !== revision) return
  const details = r.outcome
    ? await Promise.all(r.candidates.map((c) => api('inspect', { run, candidate: c.candidate })))
    : []
  if (rev !== revision) return
  active = run
  finished = !!r.outcome
  pending = null
  $('new').hidden = true
  const root = $('result')
  root.hidden = false
  root.replaceChildren(
    el('small', r.repo + ' / ' + r.pipeline + ' / ' + r.status),
    el('h2', r.position ? 'Queue position ' + r.position : r.outcome ? 'Run report' : 'Run in progress'),
    el('p', run),
  )
  if (!r.outcome)
    root.append(
      button('Cancel task', async () => {
        await api('cancel', { run })
        await show(run)
      }),
    )
  repositoryResult(root, 'Baseline', r.baseline)
  if (r.baseline?.status === 'failed' && r.baseline.phase === 'test')
    root.append(
      el(
        'p',
        'The repository test already failed on the base commit. Compare failures before attributing them to a candidate.',
      ),
    )
  const cards = el('div', '')
  if (r.candidates.length > 1 && r.outcome) cards.className = 'comparison'
  root.append(cards)
  for (const c of r.candidates) {
    const n = c.candidate,
      box = el('article', '')
    box.append(
      el('h3', 'Candidate ' + n + ' · ' + outcome(c.status) + (r.selected === n ? ' · Selected' : '')),
      el(
        'p',
        'Tests passed · ' +
          c.tests +
          ' / Reviews passed · ' +
          c.reviews +
          ' / Issues · ' +
          c.issues +
          (c.reason === 'ok' ? '' : ' · ' + c.reason),
      ),
    )
    repositoryResult(box, 'Repository', c.repositoryTest)
    if (details[n - 1]) compare(box, run, details[n - 1])
    if (c.status === 'eligible' && r.outcome === 'complete' && details[n - 1]?.changes) {
      if (!r.selected)
        box.append(
          button(
            'Choose candidate ' + n,
            async () => {
              if (
                confirm('Choose candidate ' + n + '? This choice is final. Cancel to keep comparing.')
              ) {
                await api('pick', { run, candidate: n })
                await show(run)
              }
            },
            true,
          ),
        )
      if (r.selected === n)
        box.append(
          button(
            'Download patch',
            async () => {
              const blob = await api('export', { run })
              const a = document.createElement('a')
              a.href = URL.createObjectURL(blob)
              a.download = run + '.patch'
              a.click()
              setTimeout(() => URL.revokeObjectURL(a.href), 30000)
            },
            true,
          ),
        )
    }
    cards.append(box)
  }
  const logs = el('details', '')
  logs.append(el('summary', 'Run log and model usage'), el('pre', r.text))
  root.append(logs)
  await history()
}
$('task').onsubmit = (e) => {
  e.preventDefault()
  const { repo, ...task } = Object.fromEntries(new FormData(e.target))
  task.acceptance = task.acceptance
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
  act(async () => {
    const p = await api('preview', { pipeline: pipeline.pipeline, repo, task })
    pending = p
    $('task').hidden = true
    const box = $('preview')
    box.hidden = false
    box.replaceChildren(
      el('small', '03 / CONFIRM'),
      el('h2', task.title),
      el('p', task.objective),
      ...task.acceptance.map((x) => el('p', '✓ ' + x)),
      el(
        'pre',
        [
          'Repository  ' + p.repo,
          p.name,
          modelText(p),
          estimate(p),
          p.selection === 'auto' ? 'Automatic selection' : 'Manual selection',
          'Base  ' + p.base,
          ...Object.entries(p.checks ?? {}).map(
            ([phase, check]) =>
              phase + '  ' + JSON.stringify(check.command) + ' · ' + check.timeoutMs + ' ms',
          ),
          'Plan  ' + p.plan_sha256,
        ].join('\n'),
      ),
      el('p', 'Preview expires at ' + new Date(p.expires).toLocaleTimeString()),
      button(
        'Start run',
        async () => {
          if (pending !== p) return
          const r = await api('run', { preview: p.preview, expected: p.plan_sha256 })
          await show(r.run)
        },
        true,
      ),
      button('Back to edit', () => select(pipeline)),
    )
  })
}
$('create').onclick = () =>
  act(async () => {
    active = null
    $('new').hidden = false
    $('result').hidden = true
    $('task').reset()
    select(pipeline)
    await history()
  })
$('logout').onclick = () =>
  act(async () => {
    await api('logout')
    location.reload()
  })
act(async () => {
  const { pipelines } = await api('list_pipelines')
  $('mode').textContent = pipelines[0].mode === 'simulation' ? 'Simulation' : 'Local CLI'
  for (const p of pipelines) {
    const b = button(p.name, () => select(p))
    b.dataset.id = p.pipeline
    b.append(el('p', p.purpose), el('p', modelText(p)), el('p', estimate(p)))
    $('pipelines').append(b)
  }
  select(pipelines[0])
  $('workspace').hidden = false
  $('logout').hidden = false
  await history()
})
setInterval(() => {
  if (!busy && !$('workspace').hidden) (active && !finished ? show(active) : history()).catch(error)
}, 6000)
