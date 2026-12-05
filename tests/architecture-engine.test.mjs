import test from "node:test";
import assert from "node:assert/strict";
import {sample,simulate,analyze,advise,validate} from "../discovery/architecture-engine.mjs";
test("transitive failure and critical impact",()=>{const r=simulate(sample,["db"]);assert.deepEqual(r.affected,["db","etl","target","review"]);assert.deepEqual(r.criticalAffected,["db","target","review"]);assert.deepEqual(r.unaffected,["erp"]);assert.equal(simulate(sample,[]).affected.length,0)});
test("cycles terminate and are identified",()=>{const m={...sample,edges:[...sample.edges,{from:"target",to:"db"}]};assert.deepEqual(analyze(m).cycles,["db","etl","target"]);assert.equal(simulate(m,["db"]).affected.length,4)});
test("invalid model and failures rejected",()=>{assert.throws(()=>validate({...sample,edges:[{from:"db",to:"db"}]}));assert.throws(()=>simulate(sample,["missing"]));assert.throws(()=>validate({...sample,nodes:[...sample.nodes,sample.nodes[0]]}))});
test("advice references model evidence",()=>{const a=advise(sample,["db"]);assert.ok(a.findings.length);assert.ok(a.findings.every(f=>f.evidence.every(id=>sample.nodes.some(n=>n.id===id))))});
