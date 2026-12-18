import { gsap } from 'gsap'

function element(tag, className, text) {
  const item = document.createElement(tag)
  item.className = className
  if (text) item.textContent = text
  return item
}

function stateName(host, state, text) {
  const glyph = element('i', 'glyph glyph-' + state)
  glyph.setAttribute('aria-hidden', 'true')
  host.append(glyph, document.createTextNode(text))
  return host
}

export function createUI(fleet, projects, handlers, reduced) {
  const summary = document.querySelector('#summary')
  const legend = document.querySelector('#legend')
  const labels = document.querySelector('#labels')
  const tabs = document.querySelector('#projects')
  const details = document.querySelector('#details')
  const close = document.querySelector('#close')
  const status = document.querySelector('#status')
  const related = document.querySelector('#related')
  const counts = fleet.summary
  summary.append(
    element('span', 'needs', counts.needs + (counts.needs === 1 ? ' needs you' : ' need you')),
    element('span', 'sep', '·'),
    element('span', 'working', counts.working + ' working'),
    element('span', 'sep', '·'),
    element('span', 'review', counts.review + ' to review')
  )
  for (const state of ['working', 'needs', 'review', 'idle']) {
    legend.append(stateName(element('span', state), state, fleet.legend[state]))
  }

  for (const project of projects.values()) {
    const { data } = project
    const tab = stateName(element('button', 'project'), data.state, data.name)
    tab.setAttribute('aria-label', data.name + ', ' + fleet.legend[data.state])
    tab.addEventListener('click', () => handlers.switchTo(data.id))
    tabs.append(tab)
    const cast = element('div', 'cast')
    cast.hidden = true
    labels.append(cast)
    project.cast = cast
    project.tab = tab
    for (const actor of project.actors) {
      const label = element('div', 'anchor')
      const button = element('button', 'name ' + actor.state)
      button.append(stateName(element('span', 'heading'), actor.state, actor.title))
      const ask = actor.state === 'needs' && actor.entry.ask?.text
      if (ask) button.append(element('span', 'ask', ask))
      button.setAttribute('aria-label', [actor.title, fleet.legend[actor.state], ask || ''].join(' '))
      button.addEventListener('pointerenter', () => handlers.hover(actor))
      button.addEventListener('pointerleave', () => handlers.hover(null))
      button.addEventListener('focus', () => handlers.hover(actor))
      button.addEventListener('blur', () => handlers.hover(null))
      button.addEventListener('click', () => handlers.inspect(actor))
      label.append(button)
      cast.append(label)
      actor.label = label
      actor.button = button
    }
  }

  function select(project) {
    for (const entry of projects.values()) {
      entry.tab.setAttribute('aria-pressed', String(entry === project))
    }
    if (tabs.scrollWidth > tabs.clientWidth) {
      project.tab.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'instant' })
    }
  }

  function fadeLabels(hide) {
    labels.classList.toggle('inactive', hide)
    labels.inert = hide
    gsap.to(labels, { opacity: hide ? 0 : 1, delay: hide ? 0 : .32,
      duration: reduced.matches ? .1 : .28, ease: 'power2.out', overwrite: true })
  }

  function openDetails(project, actor) {
    document.querySelector('#project-name').textContent = project.data.name
    document.querySelector('#session-title').textContent = actor.title
    status.replaceChildren()
    status.className = actor.state
    stateName(status, actor.state, fleet.legend[actor.state])
    const entry = actor.entry
    document.querySelector('#activity').textContent = entry.ask?.text || entry.doing || ''
    related.replaceChildren()
    if (actor.sub) {
      related.append(stateName(element('span', ''), actor.session.state, actor.session.title))
    }
    entry.agents?.forEach(agent => {
      related.append(stateName(element('span', ''), agent.state, agent.name))
    })
    const kind = entry.ask?.kind
    document.querySelector('#action').textContent =
      kind === 'reply' ? 'Reply' : kind === 'approve' ? 'Approve' : 'Open'
    details.hidden = false
    gsap.fromTo(details, { x: reduced.matches ? 6 : 40, yPercent: -50, opacity: 0 },
      { x: 0, opacity: 1, duration: reduced.matches ? .14 : .45, ease: 'power3.out', overwrite: true })
    close.focus({ preventScroll: true })
    fadeLabels(true)
  }

  function hideDetails() {
    gsap.to(details, { opacity: 0, x: reduced.matches ? 6 : 40,
      duration: reduced.matches ? .1 : .29, ease: 'power2.in', overwrite: true,
      onComplete() { details.hidden = true } })
    fadeLabels(false)
  }

  close.addEventListener('click', handlers.close)
  return { select, openDetails, hideDetails }
}
