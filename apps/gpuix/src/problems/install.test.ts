import { describe, expect, test } from 'bun:test'
import { installPlan } from './install.ts'

const noBrew = () => false
const brew = (path: string) => path === '/opt/homebrew/bin/brew'

describe('install plans', () => {

  test('a Mac with Homebrew installs with brew, and one without opens the download page', () => {
    expect(installPlan('tailscale', true, 'darwin', brew)).toMatchObject({ kind: 'command', command: 'brew install --cask tailscale' })
    expect(installPlan('tailscale', true, 'darwin', noBrew)).toEqual({ kind: 'page', url: 'https://tailscale.com/download' })
  })

  test('only a page opens when there is no installer to run', () => {
    expect(installPlan('git', true, 'linux')).toEqual({ kind: 'page', url: 'https://git-scm.com/downloads' })
    // Another computer's own OS is unknown, so its system installers are never guessed.
    expect(installPlan('git', false, 'win32')).toEqual({ kind: 'page', url: 'https://git-scm.com/downloads' })
  })

})
