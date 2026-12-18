// Time work separately from vsync. On a 120 Hz display even an empty frame
// takes 8.33 ms between callbacks. GPU queries are optional in WebKit.
export function meter(renderer, still, resize) {
  const gl = renderer.getContext()
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2')
  const queries = ext ? Array.from({length:8}, () => gl.createQuery()) : null
  const display = document.querySelector('.lab-fps')
  let head = 0, queued = 0, measuring = false
  let start = 0, gpu = 0, cpu = 0, count = 0, samples = 0
  let elapsed = 0, work = 0, intervals = 0, headroom = 0
  let ms = 0, fps = 0

  function begin() {
    start = performance.now()
    if (!queries) return
    if (queued && gl.getQueryParameter(queries[head],gl.QUERY_RESULT_AVAILABLE)) {
      if (!gl.getParameter(ext.GPU_DISJOINT_EXT)) {
        gpu += gl.getQueryParameter(queries[head],gl.QUERY_RESULT)/1e6
        samples++
      }
      head = (head+1)%queries.length
      queued--
    }
    measuring = queued < queries.length
    if (measuring) gl.beginQuery(ext.TIME_ELAPSED_EXT,queries[(head+queued)%queries.length])
  }

  function end(delta) {
    if (measuring) {
      gl.endQuery(ext.TIME_ELAPSED_EXT)
      queued++
    }
    if (!delta) return
    cpu += performance.now()-start
    elapsed += delta
    count++
    if (elapsed < 500) return
    fps = Math.round(count*1000/elapsed)
    ms = Math.max(cpu/count, samples ? gpu/samples : 0)
    // With no GPU clock, missed refreshes are also evidence of GPU pressure.
    if (!samples && fps < 110) ms = Math.max(ms,elapsed/count)
    display.textContent = fps + ' fps · ' + ms.toFixed(1) + ' ms'
    work += ms*count
    intervals += count
    gpu = cpu = samples = count = 0
    const windowMs = elapsed
    elapsed = 0
    adjust(windowMs)
  }

  let span = 0
  function adjust(windowMs) {
    span += windowMs
    if (span < 1000) return
    const average = work/intervals
    const ratio = renderer.getPixelRatio()
    const cap = Math.min(2,devicePixelRatio)
    headroom = average < 6.25 ? headroom + span : 0
    span = work = intervals = 0
    if (still) return
    if (average > 7.5 && ratio > 1.25) resize(Math.max(1.25,ratio-.25))
    else if (headroom >= 3000 && ratio < cap) {
      resize(Math.min(cap,ratio+.25))
      headroom = 0
    }
  }

  function stats() {
    const info = renderer.info.render
    return { fps, ms, drawCalls: info.calls, triangles: info.triangles, pixelRatio: renderer.getPixelRatio() }
  }
  function reset() {
    elapsed = work = intervals = span = headroom = gpu = cpu = samples = count = 0
  }
  return { begin, end, stats, reset }
}
