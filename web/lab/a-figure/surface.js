// Distances and dimensions are in model space. +Z faces the viewer.
const COUNT = 70000
const SIDES = 192
const STEP = 0.025 / 4
const BASE = -0.175
const ROWS = 169
const clamp = x => Math.max(0, Math.min(1, x))
function ramp(a, b, x) {
  const t = clamp((x - a) / (b - a))
  return t * t * (3 - 2 * t)
}
function union(a, b, r) {
  const h = Math.max(0, r - Math.abs(a - b))
  return Math.min(a, b) - h * h / (4 * r)
}
function ellipsoid(x, y, z, a, b, c) {
  x /= a
  y /= b
  z /= c
  const h = x*x + y*y + z*z
  return h < 1e-10 ? -Math.min(a, b, c)
    : (h - Math.sqrt(h)) / Math.sqrt(x*x/(a*a) + y*y/(b*b) + z*z/(c*c))
}
function capsule(x, y, z, dx, dy, dz, radius, taper = 0) {
  const t = clamp((x*dx + y*dy + z*dz) / (dx*dx + dy*dy + dz*dz))
  x -= dx*t
  y -= dy*t
  z -= dz*t
  return Math.sqrt(x*x + y*y + z*z) - radius - t*taper
}
function sdf(x, y, z) {
  x = Math.abs(x)
  let body = capsule(x, y - 0.16, (z + 0.035) * 0.91, 0, 0.35, -0.011, 0.121, 0.004)
  if (y < 0.48) {
    const torso = ellipsoid(x, y + 0.114, z, 0.575, 0.315, 0.267)
    const shoulder = capsule(x - 0.307, y - 0.009, (z + 0.021) * 0.98,
      0.165, -0.035, -0.009, 0.16, 0.026)
    const slope = ellipsoid(x, y - 0.011, z + 0.056, 0.45, 0.231, 0.223)
    body = union(body, union(union(torso, shoulder, 0.089), slope, 0.065), 0.19)
    if (z > -0.02) {
      // A shallow clavicle arch, two neck tendons and the hollow between them.
      const arch = 0.111 + 0.048 * ramp(0, 0.28, x) - 0.036 * ramp(0.29, 0.49, x)
      const v = (y - arch) / 0.021
      const u = (x - 0.023 - 0.31 * (y - 0.135)) / 0.019
      const front = ramp(-0.02, 0.094, z)
      body -= front * (0.018 * Math.exp(-v*v) * ramp(0.013, 0.09, x) * ramp(0.48, 0.32, x)
        + 0.008 * Math.exp(-u*u) * ramp(0.12, 0.2, y) * ramp(0.419, 0.304, y)
        - 0.011 * Math.exp(-760*x*x - 460*(y-0.156)*(y-0.156)))
    }
  }
  if (y < 0.24) return body

  const skull = ellipsoid(x, y - 0.62, z, 0.20, 0.26, 0.23)
  const jaw = ellipsoid(x, y - 0.506, z - 0.081, 0.152, 0.177, 0.163)
  let head = union(skull, jaw, 0.071)
  // Intersect soft planes with the oval. All creases have a rounded transition.
  head = -union(-head, -(x - 0.196 - 0.39 * (y - 0.543)), 0.036)
  if (z > -0.033) {
    const plane = z + 0.253 * x + 0.142 * (0.565 - y) - 0.236
    head = -union(-head, -plane, 0.023)
    const chin = (0.317 + 0.59 * x + 1.4 * x * x - y - 0.46 * Math.max(0, x-0.16)) * 0.71
    head = -union(-head, -chin, 0.021)
    const orbit = (y - 0.594 - 0.184*x) / 0.021
    head += (0.010 * Math.exp(-orbit*orbit) - 0.006 * Math.exp(-0.65*(orbit-1.45)*(orbit-1.45)))
      * ramp(0.06, 0.164, z) * ramp(0.007, 0.057, x) * ramp(0.181, 0.112, x)
  }
  return union(body, head, 0.039)
}

function randomSequence(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
}

let nx, ny, nz
function gradient(x, y, z) {
  const d = 0.00035
  nx = sdf(x+d, y, z) - sdf(x-d, y, z)
  ny = sdf(x, y+d, z) - sdf(x, y-d, z)
  nz = sdf(x, y, z+d) - sdf(x, y, z-d)
  const inv = 1 / Math.sqrt(nx*nx + ny*ny + nz*nz)
  nx *= inv
  ny *= inv
  nz *= inv
}
function occlusion(x, y, z) {
  let shadow = 0
  for (let h = 0.013; h < 0.13; h *= 2) {
    shadow += clamp(1 - sdf(x+nx*h, y+ny*h, z+nz*h)/h)
  }
  return Math.max(0.19, 1 - 0.32*shadow)
}
function put(array, i, x, y, z, seed) {
  gradient(x, y, z)
  array[i++] = x
  array[i++] = y
  array[i++] = z
  array[i++] = nx
  array[i++] = ny
  array[i++] = nz
  array[i++] = occlusion(x, y, z)
  array[i] = seed
}

// Find the outside of each horizontal section by marching from the exterior.
// A shifted pole keeps the underside of the jaw connected to the neck.
function section(y, sin, cos) {
  const center = -0.035 + 0.077 * ramp(0.22, 0.36, y) - 0.042 * ramp(0.38, 0.54, y)
  let r = y > 0.32 ? 0.31 : 0.73
  for (let i = 0; i < 42; ++i) {
    const d = sdf(r*sin, y, center + r*cos)
    if (Math.abs(d) < 0.000014) break
    r = Math.max(0, r - d * 0.91)
  }
  return [r*sin, y, center + r*cos]
}

function makeSections() {
  const skin = new Float32Array((ROWS+1)*SIDES*8)
  const faces = new Uint16Array(ROWS*SIDES*6)
  const lines = []
  let f = 0
  for (let row = 0; row <= ROWS; ++row) {
    const y = BASE + STEP*row
    for (let j = 0; j < SIDES; ++j) {
      const angle = Math.PI*2*j/SIDES
      const i = row*SIDES + j
      const next = row*SIDES + (j+1)%SIDES
      const p = row === ROWS ? [0, 0.88, 0] : section(y, Math.sin(angle), Math.cos(angle))
      put(skin, i*8, ...p, 0)
      if (row === ROWS) continue
      if (row % 4 === 0) lines.push(i, next)
      faces[f++] = i
      faces[f++] = next
      faces[f++] = i + SIDES
      faces[f++] = next
      faces[f++] = next + SIDES
      faces[f++] = i + SIDES
    }
  }
  return { skin, faces, lines: new Uint16Array(lines) }
}

function sample({ skin, faces }, rand) {
  // Draw random starting triangles proportional to area, concentrating the
  // budget on the visible side. Project off the tessellation onto the SDF.
  const cdf = new Float64Array(faces.length / 3)
  let total = 0
  for (let i = 0; i < cdf.length; ++i) {
    const a = 8*faces[3*i], b = 8*faces[3*i+1], c = 8*faces[3*i+2]
    const u = skin[b]-skin[a], v = skin[b+1]-skin[a+1], w = skin[b+2]-skin[a+2]
    const x = skin[c]-skin[a], y = skin[c+1]-skin[a+1], z = skin[c+2]-skin[a+2]
    const visible = 0.095 + 0.905*ramp(-0.42, 0.03, skin[a+5])
    const detail = 0.79 + 0.58*ramp(0.08, 0.42, skin[a+1])
    total += Math.hypot(v*z-w*y, w*x-u*z, u*y-v*x)*visible*detail
    cdf[i] = total
  }
  const points = new Float32Array(COUNT*8)
  for (let i = 0; i < points.length;) {
    const r = rand()*total
    let l = 0, h = cdf.length-1
    while (l < h) {
      const m = (l+h) >>> 1
      if (cdf[m] < r) l = m+1
      else h = m
    }
    const a = 8*faces[3*l], b = 8*faces[3*l+1], c = 8*faces[3*l+2]
    const u = Math.sqrt(rand()), v = u*rand()
    let x = skin[a]*(1-u) + skin[b]*(u-v) + skin[c]*v
    let y = skin[a+1]*(1-u) + skin[b+1]*(u-v) + skin[c+1]*v
    let z = skin[a+2]*(1-u) + skin[b+2]*(u-v) + skin[c+2]*v
    const d = sdf(x, y, z)
    gradient(x, y, z)
    x -= d*nx
    y -= d*ny
    z -= d*nz
    if (Math.abs(sdf(x, y, z)) >= 0.0015) continue
    put(points, i, x, y, z, rand())
    i += 8
  }
  return points
}

function front(x, y) {
  let z = 0.27
  for (let i = 0; i < 18; i++) z -= sdf(x, y, z)
  return z
}

function makeDetails() {
  const eyes = [], crest = []
  for (let j = 0; j <= 96; ++j) {
    const u = j / 96
    const x = 0.039 + 0.102*u
    const y = 0.596 + 0.021*u + 0.00185*Math.sin(2*Math.PI*u)
    eyes.push(x, y, front(x,y) + 0.002)
    const angle = -0.14 + u*2.05
    let r = 0.26
    for (let k = 0; k < 12; ++k) r -= sdf(0, 0.62+r*Math.sin(angle), r*Math.cos(angle))
    crest.push(0, 0.62+r*Math.sin(angle), r*Math.cos(angle))
  }
  return {eyes: new Float32Array(eyes), crest: new Float32Array(crest)}
}

export function sculpt(seed) {
  const geometry = makeSections()
  return { ...geometry, points: sample(geometry, randomSequence(seed)), ...makeDetails() }
}
