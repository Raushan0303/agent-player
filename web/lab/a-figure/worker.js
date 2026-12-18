import { sculpt } from './surface.js'

self.onmessage = ({ data }) => {
  const model = sculpt(data)
  self.postMessage(model, Object.values(model).map(value => value.buffer))
}
