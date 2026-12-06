import {test,expect} from 'bun:test'
import { plan, verdict } from './gate2-stats.ts'
test('plan: every arm once per round, even rounds reverse the previous round, same seed same plan',()=>{
 const arms=['window','sidebar','solid','solid-aa'],scenarios=['streaming','thread-scroll','sidebar-scroll','idle-home']
 const p=plan(arms,scenarios,4,7)
 expect(p).toHaveLength(16)
 for(let r=1;r<=4;r++)expect(p.filter(x=>x.round===r).map(x=>x.arm).sort()).toEqual([...arms].sort())
 const order=(r:number)=>p.filter(x=>x.round===r).map(x=>x.arm)
 expect(order(2)).toEqual([...order(1)].reverse());expect(order(4)).toEqual([...order(3)].reverse())
 expect(p.every(x=>[...x.scenarios].sort().join()===[...scenarios].sort().join())).toBe(true)
 expect(plan(arms,scenarios,4,7)).toEqual(p);expect(plan(arms,scenarios,4,8)).not.toEqual(p)
})
test('verdict: fails only above threshold by CI lower bound; A/A reaching the threshold makes it uninformative',()=>{
 const ci=(est:number,lo:number,hi:number,n=4)=>({est,lo,hi,n})
 expect(verdict(ci(3,2,4),1.5,{hi:0.5})).toBe('FAIL')
 expect(verdict(ci(1,0,2),1.5,{hi:0.5})).toBe('unresolved')
 expect(verdict(ci(0.2,-0.5,0.9),1.5,{hi:0.5})).toBe('pass')
 expect(verdict(ci(3,2,4),1.5,{hi:2})).toBe('uninformative')
 expect(verdict(ci(3,2,4,2),1.5,{hi:0})).toBe('insufficient');expect(verdict(null,1,null)).toBe('insufficient')
})
