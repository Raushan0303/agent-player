import { gsap } from 'gsap'

const get = selector => document.querySelector(selector)

function element(tag, text, className) {
  const el = document.createElement(tag)
  if (text) el.textContent = text
  if (className) el.className = className
  return el
}
function glyph(state) {
  return element('i', '', 'glyph glyph-' + state)
}

function anchor(selector) {
  const el = get(selector)
  let x = -Infinity, y = -Infinity
  function move(nextX, nextY) {
    if ((nextX-x)**2 + (nextY-y)**2 <= .0625) return
    x = nextX
    y = nextY
    el.style.transform = 'translate3d(' + x.toFixed(2) + 'px,' + y.toFixed(2) + 'px,0)'
  }
  return { el, move }
}

export function makeUI(data, nodes, actions, reduced) {
  const { needs, working, review } = data.summary
  const summary = get('#summary')
  summary.append(element('span', needs + (needs === 1 ? ' needs you' : ' need you')),
    element('b','·'), element('span', working + ' working'),
    element('b','·'), element('span', review + ' to review'))
  for (const [state, title] of Object.entries(data.legend)) {
    const item = element('span', title)
    item.prepend(glyph(state))
    get('#legend').append(item)
  }

  const panel = get('#detail')
  const hint = anchor('#label')
  const prompt = anchor('#attention')
  const ask = get('#ask')
  const labelName = get('.name span')
  const labelGlyph = get('.name i')
  const chrome = document.querySelectorAll('.chrome')
  let named = null, asking = null

  for (const n of nodes) {
    const key = element('button', n.project.name + ', ' + n.session.title + ', ' + data.legend[n.session.state])
    key.addEventListener('focus', () => actions.hover(n))
    key.addEventListener('blur', () => actions.hover(null))
    key.addEventListener('click', () => actions.open(n))
    get('#session-keys').append(key)
  }
  get('#close').addEventListener('click', () => actions.close())
  ask.addEventListener('click', () => { if (asking) actions.open(asking) })
  function hoverStyle(button, values, resting = { filter: 'brightness(1)' }) {
    button.addEventListener('pointerenter', () => {
      gsap.to(button, { ...values, duration: .25, ease: 'power2.out', overwrite: true })
    })
    button.addEventListener('pointerleave', () => {
      gsap.to(button, { ...resting, duration: .25, ease: 'power2.out', overwrite: true })
    })
  }
  hoverStyle(get('#close'), { backgroundColor: 'rgba(244,241,234,.09)', color: '#f4f1ea' },
    { backgroundColor: 'rgba(244,241,234,0)', color: '#94a3b8' })
  hoverStyle(get('#action'), { filter: 'brightness(1.12)' })
  hoverStyle(ask, { filter: 'brightness(1.16)' })

  function name(node, instant = false) {
    if (node === named) return
    named = node
    if (node) {
      labelName.textContent = node.project.name
      labelGlyph.className = 'glyph glyph-' + node.session.state
    }
    gsap.to(hint.el, { autoAlpha: node ? 1 : 0, duration: instant ? 0 : .2, ease: 'power2.out', overwrite: true })
  }

  function attention(node) {
    asking = node
    if (node) {
      prompt.el.classList.toggle('left',node.x < 0)
      get('#ask strong').textContent = node.project.name
      get('#ask span').textContent = node.session.ask.text
    }
    gsap.to(prompt.el, { autoAlpha: node ? 1 : 0, duration: node ? .43 : .23,
      ease: 'power2.out', overwrite: true })
  }

  function update(width,height) {
    if (named) hint.move(named.sx,named.sy)
    if (!asking) return
    if (width <= 640 || width/height <= .8) {
      prompt.move(0,Math.min(height-152, height*.5+width*.37))
    } else prompt.move(asking.sx,asking.sy)
  }

  function show(node, instant) {
    const { session, project } = node
    const state = session.state
    const wasClosed = panel.inert
    panel.inert = false
    panel.setAttribute('aria-hidden','false')
    panel.dataset.state = state
    get('#project').textContent = project.name
    get('#title').textContent = session.title
    get('.status i').className = 'glyph glyph-' + state
    get('.status span').textContent = data.legend[state]
    get('#description').textContent = session.ask?.text || session.doing || ''
    const agents = get('#agents')
    agents.replaceChildren()
    for (const agent of session.agents || []) {
      const row = element('div', agent.name, 'agent')
      row.prepend(glyph(agent.state))
      row.append(element('div', agent.doing))
      agents.append(row)
    }
    get('#action').textContent = session.ask?.kind === 'reply' ? 'Reply' :
      session.ask?.kind === 'review' ? 'Approve' : 'Open'
    if (wasClosed) gsap.set(panel, { x: reduced.matches ? 5 : 40, autoAlpha: 0 })
    gsap.to(panel, { x: 0, autoAlpha: 1, duration: instant ? 0 : reduced.matches ? .16 : .45,
      ease: 'power3.out', overwrite: true })
  }

  function hide(instant) {
    panel.inert = true
    panel.setAttribute('aria-hidden','true')
    gsap.to(panel, { x: reduced.matches ? 5 : 40, autoAlpha: 0, duration: instant ? 0 : reduced.matches ? .12 : .3,
      ease: 'power2.in', overwrite: true })
  }

  return { name, attention, update, show, hide, chrome }
}
