import { describe, expect, test } from 'bun:test'
import { atEnd, clock, timeShows, type PlayerView } from './videoPlayer.ts'
import { videoBox } from './ThreadVideo.tsx'

const view = (time: number): PlayerView => ({ key: 'a', id: 'v', state: 'playing', time, duration: 60, muted: false, started: true, error: null })

describe('a video in a reply', () => {
  test('the clock reads as a player’s does', () => {
    expect([0, 7.9, 760, 3729].map(clock)).toEqual(['0:00', '0:07', '12:40', '1:02:09'])
  })
  test('a time is drawn when the second turns or the bar moves a pixel, not ten times a second', () => {
    expect(timeShows(view(4.0), 4.1, 60)).toBe(false)
    expect(timeShows(view(4.0), 4.2, 60)).toBe(true)
    expect(timeShows(view(4.95), 5.01, 600)).toBe(true)
    expect(timeShows(view(4.0), 4.9, 600)).toBe(false)
  })
  test('play in its last instant starts it over', () => {
    expect([59.96, 60].map(time => atEnd(view(time)))).toEqual([true, true])
    expect(atEnd(view(59.8))).toBe(false)
    expect(atEnd({ ...view(0), duration: 0 })).toBe(false)
  })
  test('it keeps its shape, fills the reply and never outgrows a narrow pane', () => {
    expect(videoBox({ width: 640, height: 360 }, 700)).toEqual({ width: 560, height: 315 })
    expect(videoBox({ width: 540, height: 960 }, 700)).toEqual({ width: 225, height: 400 })
    expect(videoBox(null, 320)).toEqual({ width: 320, height: 180 })
  })
})
