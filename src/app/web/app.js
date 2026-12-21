const $ = (id) => document.getElementById(id)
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
  $('error').textContent = e ? '请求未完成 · ' + e.message : ''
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
    throw Error('请登录 Raft')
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
    if (!$('login').hidden && e.message === '请登录 Raft') error()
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
    ? '模拟执行 · 不调用模型'
    : '预计 $' + p.estimateUSD.toFixed(2) + ' · 最多 ' + p.jobs + ' 个 CLI 回合'
function select(p) {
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
      b.append(el('p', r.pipeline + ' · ' + (r.done ? '已结束' : '处理中') + ' · ' + r.run.slice(0, 8)))
      b.setAttribute('aria-pressed', active === r.run)
      return b
    }),
  )
  if (!runs.length) $('runs').append(el('p', '暂无任务'))
}
const outcome = (s) =>
  ({
    ok: '通过',
    failed: '未通过',
    skipped: '跳过',
    cancelled: '取消',
    unknown: '未知',
    eligible: '可选',
    working: '进行中',
    manual_review: '需要人工检查',
  })[s] ?? s
function compare(box, run, detail) {
  const { changes, test, reviews, candidate } = detail
  box.append(
    el(
      'p',
      '测试 · ' +
        test.suite +
        ' · ' +
        outcome(test.status) +
        (test.status === 'ok' ? '' : ' (' + test.reason + ')'),
    ),
  )
  if (changes) {
    const view = el('details', '')
    view.open = changes.text.length < 4000
    view.append(
      el('summary', '代码改动 · ' + changes.files.length + ' 个文件'),
      el('p', changes.files.join(' · ')),
    )
    const content = el('pre', changes.text)
    content.tabIndex = 0
    content.className = 'diff'
    view.append(content)
    if (changes.pages > 1) {
      let page = 0
      const more = button('继续查看', async () => {
        const next = await api('inspect', { run, candidate, page: page + 1 })
        if (next.changes?.digest !== changes.digest) throw Error('MISMATCH')
        content.append(document.createTextNode(next.changes.text))
        page++
        more.hidden = page + 1 >= changes.pages
      })
      view.append(more)
    }
    box.append(view)
  } else box.append(el('p', '没有可验证的改动'))
  for (const [i, review] of reviews.entries()) {
    box.append(
      el(
        'h4',
        '审核 ' +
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
        el('b', f.severity + ' · ' + f.path + ' · 第 ' + f.line + ' 行'),
        el('p', f.reason),
        el('p', '复现方法 · ' + f.reproduce),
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
    el('small', r.pipeline + ' / ' + r.status),
    el('h2', r.position ? '队列第 ' + r.position + ' 位' : r.outcome ? '执行报告' : '任务进行中'),
    el('p', run),
  )
  if (!r.outcome)
    root.append(
      button('取消任务', async () => {
        await api('cancel', { run })
        await show(run)
      }),
    )
  const cards = el('div', '')
  if (r.candidates.length > 1 && r.outcome) cards.className = 'comparison'
  root.append(cards)
  for (const c of r.candidates) {
    const n = c.candidate,
      box = el('article', '')
    box.append(
      el('h3', '候选 ' + n + ' · ' + outcome(c.status) + (r.selected === n ? ' · 已选定' : '')),
      el(
        'p',
        '测试通过 ' +
          c.tests +
          ' 项 · 审核通过 ' +
          c.reviews +
          ' 项 · 问题 ' +
          c.issues +
          ' 个' +
          (c.reason === 'ok' ? '' : ' · ' + c.reason),
      ),
    )
    if (details[n - 1]) compare(box, run, details[n - 1])
    if (c.status === 'eligible' && r.outcome === 'complete' && details[n - 1]?.changes) {
      if (!r.selected)
        box.append(
          button(
            '选定候选 ' + n,
            async () => {
              if (confirm('取消可继续比较，确认后无法更换。选定候选 ' + n + '？')) {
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
            '导出补丁',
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
  logs.append(el('summary', '执行记录与模型用量'), el('pre', r.text))
  root.append(logs)
  await history()
}
$('task').onsubmit = (e) => {
  e.preventDefault()
  const task = Object.fromEntries(new FormData(e.target))
  task.acceptance = task.acceptance
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
  act(async () => {
    const p = await api('preview', { pipeline: pipeline.pipeline, task })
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
          p.name,
          modelText(p),
          estimate(p),
          p.selection === 'auto' ? '自动选定' : '人工选定',
          'Base  ' + p.base,
          'Plan  ' + p.plan_sha256,
        ].join('\n'),
      ),
      el('p', '预览有效期至 ' + new Date(p.expires).toLocaleTimeString()),
      button(
        '确认运行',
        async () => {
          if (pending !== p) return
          const r = await api('run', { preview: p.preview, expected: p.plan_sha256 })
          await show(r.run)
        },
        true,
      ),
      button('返回编辑', () => select(pipeline)),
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
  $('mode').textContent = pipelines[0].mode === 'simulation' ? '离线模拟' : 'CLI 执行'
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
