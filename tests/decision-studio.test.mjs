import test from "node:test";
import assert from "node:assert/strict";
import {workspaces,economics,buildBrief} from "../discovery/workspaces.mjs";
test("five unique workspaces with actionable gaps",()=>{assert.equal(workspaces.length,5);assert.equal(new Set(workspaces.map(w=>w.id)).size,5);for(const w of workspaces){const b=buildBrief(w,{}, {},null);assert.equal(b.nextSteps.length,3);assert.ok(b.reportedReadiness.every(r=>r.evidenceGap));const ready=Object.fromEntries(w.questions.map(([id,,opts])=>[id,opts[0]]));assert.equal(buildBrief(w,{},ready,null).nextSteps.length,0)}});
test("economics and invalid inputs",()=>{const input={people:8,hours:6,rate:55,weeks:48,reduction:60,investment:25000,ongoing:6000};const m=economics(input);assert.equal(m.baseline,126720);assert.equal(m.net,70032);assert.equal(economics({...input,reduction:101}),null);assert.equal(economics({...input,ongoing:100000}).paybackMonths,null)});
