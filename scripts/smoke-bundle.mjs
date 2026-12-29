// Smoke-test packaged dist/plugin/main.mjs with Antumi's real lifecycle:
// spawn a fresh process per call with ONLY PATH in env -> handshake -> one operation -> close stdin -> clean exit 0.
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { readFile } from 'node:fs/promises'

const root = fileURLToPath(new URL('../', import.meta.url))
const entry = path.join(root, 'dist/plugin/main.mjs')
const manifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'))

const SECRET = 'smoke-bundle-super-secret-token'
const nowIso = new Date().toISOString()
const seenRequests = []

const server = createServer((req, res) => {
  seenRequests.push({ method: req.method, url: req.url, hasBearer: req.headers.authorization === `Bearer ${SECRET}` })
  const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  if (req.url === '/api/usage/token') {
    return send(200, { code: true, data: { name: 'bundle-key', total_granted: 50_000_000, total_used: 10_000_000, total_available: 40_000_000 } })
  }
  if (req.url === '/api/usage/provider-limits') {
    return send(200, { caches: { c1: { fetchedAt: nowIso, plan: 'pro', quotas: { weekly: { used: 25, total: 100, remainingPercentage: 75 } } } } })
  }
  if (req.url === '/api/providers') {
    return send(200, { connections: [{ id: 'c1', provider: 'codex', name: 'leak-check@example.com' }] })
  }
  send(404, {})
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const endpoint = `http://127.0.0.1:${server.address().port}`

async function runOneOperation(id, method, params) {
  const child = spawn(process.execPath, [entry], {
    cwd: path.dirname(entry),
    env: { PATH: process.env.PATH ?? '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdoutBuf = ''
  let stderrBuf = ''
  let resultMsg = null
  let handshakeOk = false
  let errorMsg = null
  let badLines = 0

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk
    for (;;) {
      const nl = stdoutBuf.indexOf('\n')
      if (nl < 0) break
      const line = stdoutBuf.slice(0, nl)
      stdoutBuf = stdoutBuf.slice(nl + 1)
      if (!line.trim()) continue
      try {
        const msg = JSON.parse(line)
        if (msg.type === 'result' && msg.id === 'hs') handshakeOk = true
        else if (msg.type === 'result' && msg.id === id) resultMsg = msg.result
        else if (msg.type === 'error') errorMsg = msg.error
        else badLines++
      } catch {
        badLines++
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (c) => { stderrBuf += c })

  const timer = setTimeout(() => child.kill('SIGKILL'), 12_000)
  try {
    child.stdin.write(JSON.stringify({ type: 'call', id: 'hs', method: 'handshake', params: { protocolVersion: 1, features: [] } }) + '\n')
    const hsDeadline = Date.now() + 5_000
    while (Date.now() < hsDeadline && !handshakeOk && !errorMsg) {
      await new Promise((r) => setTimeout(r, 10))
    }
    if (!handshakeOk || errorMsg) throw new Error(`handshake failed in ${id}: ${JSON.stringify(errorMsg)}`)

    child.stdin.write(JSON.stringify({ type: 'call', id, method, params }) + '\n')
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && (!resultMsg && !errorMsg)) {
      await new Promise((r) => setTimeout(r, 20))
    }
    if (!resultMsg && !errorMsg) throw new Error(`timeout in ${id}; stderr=${stderrBuf.slice(-300)}`)
    if (errorMsg) throw new Error(`plugin RPC error in ${id}: ${JSON.stringify(errorMsg)}`)
    if (badLines !== 0) throw new Error(`unexpected non-protocol lines on stdout in ${id}: ${badLines}`)
    if (stderrBuf.includes(SECRET)) throw new Error(`secret leaked on stderr in ${id}`)

    // Close stdin like Antumi does after one operation and verify the child exits on its own with code 0.
    child.stdin.end()
    const exitResult = await Promise.race([
      once(child, 'exit').then(([code, signal]) => ({ code, signal, selfExited: true })),
      new Promise((r) => setTimeout(() => r({ code: null, signal: null, selfExited: false }), 3000)),
    ])
    if (!exitResult.selfExited || exitResult.code !== 0) {
      throw new Error(`child did not exit cleanly on its own after stdin close: ${JSON.stringify(exitResult)}`)
    }
    // Re-check after exit so any trailing garbage on stdout before exit is caught too.
    if (stdoutBuf.trim().length > 0) badLines++
    if (badLines !== 0) throw new Error(`trailing non-protocol output on stdout in ${id}`)
    if (stderrBuf.includes(SECRET)) throw new Error(`secret leaked on stderr before exit in ${id}`)
    return resultMsg
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
}

try {
  const baseContext = { locale: 'en', dataDir: '/nonexistent-plugin-data-dir', secrets: { token: SECRET } }

  const newApiReading = await runOneOperation('q-na', 'quota', {
    id: 'relay',
    context: { ...baseContext, settings: { mode: 'newapi', endpoint, unit: 'points', quotaPerUnit: '500000', every: '20' } },
  })
  if (newApiReading.wallet?.balance !== '40M / 50M pts' || newApiReading.nextReadMinutes !== 20) {
    throw new Error(`unexpected newapi bundle result: ${JSON.stringify(newApiReading)}`)
  }

  const omniReading = await runOneOperation('q-omni', 'quota', {
    id: 'relay',
    context: { ...baseContext, settings: { mode: 'omniroute', endpoint, maxAgeHours: '24', every: '15' } },
  })
  if (!omniReading.windows || omniReading.windows.length !== 1 || omniReading.windows[0].windowMinutes !== 10_080 || omniReading.windows[0].usedPercent !== 25) {
    throw new Error(`unexpected omniroute bundle result: ${JSON.stringify(omniReading)}`)
  }

  const serialized = JSON.stringify([newApiReading, omniReading])
  if (serialized.includes(SECRET) || serialized.includes('@')) {
    throw new Error('secret or email leaked into reading output')
  }
  if (seenRequests.length < 3 || seenRequests.some((r) => !r.hasBearer)) {
    throw new Error(`expected every HTTP request to carry Bearer token in header: ${JSON.stringify(seenRequests)}`)
  }

  console.log(JSON.stringify({
    smoke: 'PASS',
    lifecycle: 'spawn-per-call -> handshake -> 1 operation -> stdin close -> self exit code 0 within 3s',
    newApi: newApiReading,
    omniRoute: omniReading,
    requests: seenRequests,
    envKeysGivenToChild: ['PATH'],
  }, null, 2))
} finally {
  await new Promise((resolve) => server.close(resolve))
}
