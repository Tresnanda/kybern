import {describe,expect,it} from 'bun:test'
import {transcriptRowOnScreen,transcriptWindowRange,transcriptWindowRangeBy} from './windowRange.ts'
describe('transcript mount window',()=>{
 it('bounds mounted bodies independently of history length',()=>{for(const count of [1000,3000,30000]){const r=transcriptWindowRange(Array(count).fill(100),500,0,800,200);expect(r).toEqual({start:498,end:510})}})
 it('includes the visible suffix of a tall partially scrolled row',()=>{expect(transcriptWindowRange([5000,100,100,100],0,4900,800,200).end).toBe(4)})
 it('fills backwards from the native end sentinel',()=>{expect(transcriptWindowRange(Array(100).fill(100),100,0,800,200)).toEqual({start:90,end:100})})
 it('walks zero-height rows without losing the visible content',()=>{expect(transcriptWindowRange([0,0,0,200],0,0,100,0).end).toBe(4)})
 it('keeps a pixel window after prepending shifts the stable anchor',()=>{const heights=Array(3000).fill(100);expect(transcriptWindowRange(heights,2100,20,800,200)).toEqual({start:2098,end:2111})})
})

it('large histories read only the nearby height neighborhood', () => {
  let reads = 0
  const range = transcriptWindowRangeBy(36000, () => { reads++; return 160 }, 18000, 0, 800)
  expect(range.start).toBeLessThan(18000)
  expect(range.end).toBeGreaterThan(18000)
  expect(reads).toBeLessThan(40)
})

it('says which rows are on screen, at the end of the list too', () => {
  const shown = (anchor: number, offset: number) => Array.from({ length: 20 }, (_, i) => i).filter(i => transcriptRowOnScreen(20, () => 100, i, anchor, offset, 300))
  expect(shown(5, 0)).toEqual([5, 6, 7])
  expect(shown(5, 40)).toEqual([5, 6, 7, 8])
  expect(shown(21, 0)).toEqual([17, 18, 19])
})

it('counts the free space under the last row, so one it pushes out does not pass as on screen', () => {
  const shown = (tail: number) => Array.from({ length: 20 }, (_, i) => i).filter(i => transcriptRowOnScreen(20, () => 100, i, 21, 0, 300, tail))
  expect(shown(150)).toEqual([18, 19])
  expect(shown(200)).toEqual([19])
})
