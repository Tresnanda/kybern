import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'

/**
 * A pretend GitHub: whoever asks is signed in as `github.user` and has already said yes, as on the real one after the
 * first time. It checks what the real one checks: the client, the address to return to, the code and its PKCE verifier.
 */
export async function startGithub({ port = 0, clientId = 'client', clientSecret = 'secret', user = { id: 1001, login: 'mona' } } = {}) {
  const codes = new Map()
  const tokens = new Map()
  /** `cancels`: the person presses Cancel. `down`: nothing works. `asked`: the authorize requests so far. */
  const github = { user, cancels: false, down: false, asked: [], issued: [] }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://github')
    const json = (status, body) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    let text = ''
    for await (const chunk of request) text += chunk
    if (github.down) return json(500, { message: 'down' })

    if (url.pathname === '/login/oauth/authorize') {
      const asked = Object.fromEntries(url.searchParams)
      github.asked.push(asked)
      if (asked.client_id !== clientId) return json(404, { message: 'no such client' })
      const back = new URL(asked.redirect_uri)
      back.searchParams.set('state', asked.state)
      if (github.cancels) back.searchParams.set('error', 'access_denied')
      else {
        const code = randomUUID()
        codes.set(code, { user: github.user, asked })
        back.searchParams.set('code', code)
      }
      return response.writeHead(302, { location: back.href }).end()
    }
    if (url.pathname === '/login/oauth/access_token' && request.method === 'POST') {
      const body = JSON.parse(text)
      const grant = codes.get(body.code)
      codes.delete(body.code)
      const right = grant && body.client_id === clientId && body.client_secret === clientSecret
        && body.redirect_uri === grant.asked.redirect_uri
        && createHash('sha256').update(body.code_verifier ?? '').digest('base64url') === grant.asked.code_challenge
      if (!right) return json(200, { error: 'bad_verification_code' })
      const token = `gho_${randomUUID()}`
      tokens.set(token, grant.user)
      github.issued.push(token)
      return json(200, { access_token: token, token_type: 'bearer', scope: '' })
    }
    if (url.pathname === '/user') {
      const who = tokens.get(request.headers.authorization?.replace('Bearer ', ''))
      return who ? json(200, { ...who, name: 'Somebody', email: null }) : json(401, { message: 'Bad credentials' })
    }
    return json(404, { message: 'Not Found' })
  })
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve))
  return Object.assign(github, {
    url: `http://127.0.0.1:${server.address().port}`,
    stop: () => new Promise(resolve => {
      server.close(resolve)
      server.closeAllConnections()
    }),
  })
}
