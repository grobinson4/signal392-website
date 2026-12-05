import test from "node:test";
import assert from "node:assert/strict";
import {personas,questions,recommendation} from "../discovery/scenarios.mjs";
test("eight unique personas and complete question paths",()=>{assert.equal(personas.length,8);assert.equal(new Set(personas.map(p=>p.id)).size,8);for(const p of personas){for(const problem of questions(p)[0].options){const qs=questions(p,problem);assert.equal(new Set(qs.map(q=>q.id)).size,qs.length);assert.equal(qs.length,["No comparable problem","Unsure"].includes(problem)?5:8);assert.ok(qs.every(q=>q.options.length>=2));assert.ok(recommendation(problem).length>0)}}});
