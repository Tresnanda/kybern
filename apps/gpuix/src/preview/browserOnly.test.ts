import { expect, test } from 'bun:test'
import { browserAddress } from './address.ts'
import type { Entry } from './store.ts'

const server: Entry = { address: 'http://localhost:5173/', url: '/preview-proxy/T', frameUrl: 'http://127.0.0.1:4455/', title: 'localhost', kind: 'server', proxy: true }
test('the browser opens the server itself, or the local relay when the server is on another machine', () => {
  expect(browserAddress(server, undefined, true, false)).toBe('http://localhost:5173/')
  expect(browserAddress(server, undefined, false, false)).toBe('http://127.0.0.1:4455/')
  // macOS keeps its address whatever the environment.
  expect(browserAddress(server, undefined, false, true)).toBe('http://localhost:5173/')
  expect(browserAddress({ ...server, frameUrl: undefined }, undefined, false, false)).toBe('http://localhost:5173/')
})
