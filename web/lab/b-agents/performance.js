// Measure work separately from display refresh. At 120 Hz the display period
// itself is 8.33 ms, even when composing a frame takes only 3 ms.
export function createMeter(renderer, resize) {
  const readout = document.querySelector('.lab-fps')
  const gl = renderer.getContext()
  const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2')
  const queries = timer ? Array.from({ length: 6 }, () => gl.createQuery()) : []
  let next = 0, pending = 0, measuring = false
  let cpuStart = 0, ms = 0, fps = 0, cost = 0, frames = 0, sampleStart = 0
  let windowStart = 0, work = 0, samples = 0, headroom = 0
  let maxRatio = Math.min(2, window.devicePixelRatio)
  let pixelRatio = maxRatio

  function reset() {
    windowStart = sampleStart = frames = cost = work = samples = headroom = 0
  }

  function fit() {
    const cap = Math.min(2, window.devicePixelRatio)
    if (maxRatio !== cap) pixelRatio = maxRatio = cap
    resize(window.innerWidth, window.innerHeight, pixelRatio)
    reset()
  }

  function start() {
    cpuStart = performance.now()
    measuring = timer && pending < queries.length
    if (measuring) gl.beginQuery(timer.TIME_ELAPSED_EXT, queries[next])
  }

  function finish(now) {
    let elapsed = performance.now() - cpuStart
    if (measuring) {
      gl.endQuery(timer.TIME_ELAPSED_EXT)
      pending++
      next = (next + 1) % queries.length
    }
    if (pending) {
      const query = queries[(next + queries.length - pending) % queries.length]
      if (gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) {
        if (!gl.getParameter(timer.GPU_DISJOINT_EXT)) {
          elapsed = Math.max(elapsed, gl.getQueryParameter(query, gl.QUERY_RESULT) * 1e-6)
        }
        pending--
      }
    }
    if (!sampleStart) {
      sampleStart = windowStart = now
      return
    }
    frames++
    cost += elapsed
    work += elapsed
    samples++
    if (now - sampleStart >= 500) {
      fps = Math.round(frames * 1000 / (now - sampleStart))
      ms = cost / frames
      readout.textContent = fps + ' fps · ' + ms.toFixed(1) + ' ms'
      cost = frames = 0
      sampleStart = now
    }
    if (now - windowStart >= 1000) {
      const mean = work / samples
      const cadence = (now - windowStart) / samples
      const old = pixelRatio
      // If GPU timing is unavailable, catch sustained missed vsyncs as well.
      if (mean > 7.5 || cadence > 18.5 || (cadence > 9.6 && cadence < 15.8)) {
        pixelRatio = Math.max(Math.min(maxRatio, 1.25), Math.ceil(pixelRatio * 4 - 1) / 4)
        headroom = 0
      } else if (mean < 5.4) {
        headroom += now - windowStart
        if (headroom >= 3000) {
          pixelRatio = Math.min(maxRatio, Math.floor(pixelRatio * 4 + 1) / 4)
          headroom = 0
        }
      } else headroom = 0
      work = samples = 0
      windowStart = now
      if (old !== pixelRatio) resize(window.innerWidth, window.innerHeight, pixelRatio)
    }
  }

  function stats() {
    const { calls, triangles } = renderer.info.render
    return { fps, ms, drawCalls: calls, triangles, pixelRatio }
  }

  window.addEventListener('resize', fit)
  fit()
  return { start, finish, stats, reset }
}
