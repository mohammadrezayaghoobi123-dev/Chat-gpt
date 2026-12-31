import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { canonicalizeReplayV2 } from "../src/replay-receipt-v2.js";
import { verifyTransitionAuthorityKeysetV1, validateTransitionAuthorityTrustRoots } from "../src/replay-transition-authority-v1.js";
const enc=new TextEncoder(), ZERO="0".repeat(64), b64=b=>Buffer.from(b).toString("base64url");
const pub=async k=>b64(new Uint8Array(await crypto.subtle.exportKey("raw",k)));
async function hash(domain,v){const p=enc.encode(domain+"\0"),b=enc.encode(canonicalizeReplayV2(v)),x=new Uint8Array(p.length+b.length);x.set(p);x.set(b,p.length);return [...new Uint8Array(await crypto.subtle.digest("SHA-256",x))].map(v=>v.toString(16).padStart(2,"0")).join("");}
async function sign(k,d,h){const p=enc.encode(d+"\0"),b=Uint8Array.from(h.match(/../g),x=>parseInt(x,16)),m=new Uint8Array(p.length+b.length);m.set(p);m.set(b,p.length);return b64(new Uint8Array(await crypto.subtle.sign("Ed25519",k,m)));}
async function fixture(role="THIRD_DOMAIN"){
 const rootKey=await crypto.subtle.generateKey({name:"Ed25519"},true,["sign","verify"]);
 const root={authority_id:"authority-a",authority_role:role,bootstrap_key_id:"root-a",public_key:await pub(rootKey.publicKey)};
 const keys=[];
 for(const [signer_id,key_id] of [["anchor","anchor-key"],["archive","archive-key"]]){
  const pair=await crypto.subtle.generateKey({name:"Ed25519"},true,["sign","verify"]);
  keys.push({signer_id,key_id,algorithm:"Ed25519",public_key:await pub(pair.publicKey),key_epoch:1,activated_at_ms:100,revoked_at_ms:0});
 }
 const make=async(epoch=1,previous=ZERO,issued=1000,records=keys,authorityRole=role,authorityId=root.authority_id,bootstrapKeyId=root.bootstrap_key_id)=>{
  const core={schema_version:1,authority_id:authorityId,authority_role:authorityRole,bootstrap_key_id:bootstrapKeyId,keyset_epoch:epoch,previous_checkpoint_hash:previous,issued_at_ms:issued,keys:records};
  const keyset_hash=await hash("MASTER-BRAIN-TRANSITION-AUTHORITY-KEYSET-V1",core);
  const signature=await sign(rootKey.privateKey,"MASTER-BRAIN-TRANSITION-AUTHORITY-KEYSET-SIGNATURE-V1",keyset_hash);
  return {raw:JSON.stringify({keyset_core:core,keyset_hash,signature}),keyset_hash};
 };
 return {root,keys,make};
}
test("validates THIRD_DOMAIN genesis and returns key-epoch history",async()=>{
 const f=await fixture(),cp=await f.make(),r=await verifyTransitionAuthorityKeysetV1(cp.raw,f.root);
 assert.ok(r);assert.equal(r.state.keyset_epoch,1);assert.equal(r.state.keyset_hash,cp.keyset_hash);assert.equal(r.state.key_epoch_high_water.length,2);
});
test("supports ROUTING only with its separately pinned root role",async()=>{
 const f=await fixture("ROUTING"),cp=await f.make();assert.ok(await verifyTransitionAuthorityKeysetV1(cp.raw,f.root));
 assert.equal(await verifyTransitionAuthorityKeysetV1(cp.raw,{...f.root,authority_role:"THIRD_DOMAIN"}),false);
});
test("enforces monotonic checkpoint chain and exact idempotent retry",async()=>{
 const f=await fixture(),a=await f.make(1,ZERO,1000,f.keys),s=await verifyTransitionAuthorityKeysetV1(a.raw,f.root);
 const retry=await verifyTransitionAuthorityKeysetV1(a.raw,f.root,s.state);assert.equal(retry?.idempotent,true);
 assert.ok(await verifyTransitionAuthorityKeysetV1((await f.make(2,a.keyset_hash,1000,f.keys)).raw,f.root,s.state));
 assert.equal(await verifyTransitionAuthorityKeysetV1((await f.make(3,a.keyset_hash,1100)).raw,f.root,s.state),false);
 assert.equal(await verifyTransitionAuthorityKeysetV1((await f.make(2,"f".repeat(64),1100)).raw,f.root,s.state),false);
 assert.equal(await verifyTransitionAuthorityKeysetV1((await f.make(2,a.keyset_hash,999)).raw,f.root,s.state),false);
});
test("rejects key epoch rollback, duplicate pairs, unsorted keys and invalid intervals",async()=>{
 const f=await fixture(),a=await f.make(1,ZERO,1000,f.keys),s=await verifyTransitionAuthorityKeysetV1(a.raw,f.root);
 const revoked=f.keys.map((k,i)=>i===0?{...k,revoked_at_ms:1050}:k);
 const second=await f.make(2,a.keyset_hash,1100,revoked),state2=await verifyTransitionAuthorityKeysetV1(second.raw,f.root,s.state);assert.ok(state2);
 const fresh=await crypto.subtle.generateKey({name:"Ed25519"},true,["sign","verify"]);
 const rotated=[{...revoked[0],public_key:await pub(fresh.publicKey),key_epoch:2,activated_at_ms:1100,revoked_at_ms:0},revoked[1]];
 const third=await f.make(3,second.keyset_hash,1200,rotated),state3=await verifyTransitionAuthorityKeysetV1(third.raw,f.root,state2.state);assert.ok(state3);
 assert.equal(await verifyTransitionAuthorityKeysetV1((await f.make(4,third.keyset_hash,1300,revoked)).raw,f.root,state3.state),false);
 assert.equal(await verifyTransitionAuthorityKeysetV1((await f.make(1,ZERO,1000,[f.keys[0],{...f.keys[0],key_epoch:2}])).raw,f.root),false);
 assert.equal(await verifyTransitionAuthorityKeysetV1((await f.make(1,ZERO,1000,[...f.keys].reverse())).raw,f.root),false);
 assert.equal(await verifyTransitionAuthorityKeysetV1((await f.make(1,ZERO,1000,f.keys.map(k=>({...k,revoked_at_ms:100})))).raw,f.root),false);
 });
test("rejects wrong authority, root id, role, algorithm, unknown fields and signature",async()=>{
 const f=await fixture(),cp=await f.make();
 for(const raw of [(await f.make(1,ZERO,1000,f.keys,"POLICY")).raw,(await f.make(1,ZERO,1000,f.keys,"THIRD_DOMAIN","other")).raw,(await f.make(1,ZERO,1000,f.keys,"THIRD_DOMAIN",f.root.authority_id,"wrong-root")).raw,(await f.make(1,ZERO,1000,f.keys.map(k=>({...k,algorithm:"RSA"})))).raw]){
  assert.equal(await verifyTransitionAuthorityKeysetV1(raw,f.root),false);
 }
 const unknown=JSON.parse(cp.raw);unknown.keyset_core.extra=1;assert.equal(await verifyTransitionAuthorityKeysetV1(JSON.stringify(unknown),f.root),false);
 const tampered=JSON.parse(cp.raw);tampered.signature=b64(new Uint8Array(64));assert.equal(await verifyTransitionAuthorityKeysetV1(JSON.stringify(tampered),f.root),false);
});
test("trust-root registry rejects root reuse and duplicate authority-role identities",async()=>{
 const f=await fixture(),pair=await crypto.subtle.generateKey({name:"Ed25519"},true,["sign","verify"]);
 const other={authority_id:"authority-b",authority_role:"ROUTING",bootstrap_key_id:"root-b",public_key:await pub(pair.publicKey)};
 assert.equal(validateTransitionAuthorityTrustRoots([f.root,other]),true);
 assert.equal(validateTransitionAuthorityTrustRoots([f.root,{...other,public_key:f.root.public_key}]),false);
 assert.equal(validateTransitionAuthorityTrustRoots([f.root,{...other,authority_id:f.root.authority_id,authority_role:f.root.authority_role}]),false);
});
test("requires explicit revocation before a key disappears from a full keyset",async()=>{
 const f=await fixture(),a=await f.make(),s=await verifyTransitionAuthorityKeysetV1(a.raw,f.root);
 assert.equal(await verifyTransitionAuthorityKeysetV1((await f.make(2,a.keyset_hash,1100,[f.keys[1]])).raw,f.root,s.state),false);
});
test("retains key-version history and rejects revocation reversal or key-material reuse",async()=>{
 const f=await fixture(),revoked=f.keys.map((k,i)=>i===0?{...k,revoked_at_ms:1100}:k);
 const a=await f.make(1,ZERO,1000,revoked),s=await verifyTransitionAuthorityKeysetV1(a.raw,f.root);
 assert.ok(s);
 const reversed=await f.make(2,a.keyset_hash,1200,f.keys);
 assert.equal(await verifyTransitionAuthorityKeysetV1(reversed.raw,f.root,s.state),false);
 const freshPair=await crypto.subtle.generateKey({name:"Ed25519"},true,["sign","verify"]);
 const rotated=[{...revoked[0],public_key:await pub(freshPair.publicKey),key_epoch:2,activated_at_ms:1100,revoked_at_ms:0},revoked[1]];
 const next=await verifyTransitionAuthorityKeysetV1((await f.make(2,a.keyset_hash,1200,rotated)).raw,f.root,s.state);
 assert.ok(next);assert.equal(next.state.key_epoch_high_water.length,3);
 const reused=[{...rotated[0],public_key:revoked[0].public_key,key_epoch:3,activated_at_ms:1200},rotated[1]];
 assert.equal(await verifyTransitionAuthorityKeysetV1((await f.make(3,next.keyset_hash,1300,reused)).raw,f.root,next.state),false);
});
test("exact retry rejects an incomplete or tampered high-water state",async()=>{
 const f=await fixture(),a=await f.make(),s=await verifyTransitionAuthorityKeysetV1(a.raw,f.root);
 const corrupt={...s.state,key_epoch_high_water:[]};
 assert.equal(await verifyTransitionAuthorityKeysetV1(a.raw,f.root,corrupt),false);
});
test("rejects a successor when persisted key high-water history is empty",async()=>{
 const f=await fixture(),first=await f.make(),state=await verifyTransitionAuthorityKeysetV1(first.raw,f.root);
 const successor=await f.make(2,first.keyset_hash,1100,f.keys);
 assert.equal(await verifyTransitionAuthorityKeysetV1(successor.raw,f.root,{...state.state,key_epoch_high_water:[]}),false);
});
test("uses UTF-8 byte ordering after NFC normalization and rejects duplicate JSON members",async()=>{
 const f=await fixture();
 const ordered=[{...f.keys[0],signer_id:"z-signer"},{...f.keys[1],signer_id:"\u00e9-signer"}];
 const valid=await f.make(1,ZERO,1000,ordered);
 assert.ok(await verifyTransitionAuthorityKeysetV1(valid.raw,f.root));
 assert.equal(await verifyTransitionAuthorityKeysetV1((await f.make(1,ZERO,1000,[...ordered].reverse())).raw,f.root),false);
 const duplicateMember=valid.raw.replace('"keyset_hash":','"keyset_hash":"'+valid.keyset_hash+'","keyset_hash":');
 assert.equal(await verifyTransitionAuthorityKeysetV1(duplicateMember,f.root),false);
 const collision=[{...f.keys[0],signer_id:"\u00e9",key_id:"same-key"},{...f.keys[1],signer_id:"e\u0301",key_id:"same-key"}];
 assert.equal(await verifyTransitionAuthorityKeysetV1((await f.make(1,ZERO,1000,collision)).raw,f.root),false);
});
test("does not treat a future-dated revocation as effective for key removal",async()=>{
 const f=await fixture(),future=f.keys.map((k,i)=>i===0?{...k,revoked_at_ms:1500}:k);
 const first=await f.make(1,ZERO,1000,future),state=await verifyTransitionAuthorityKeysetV1(first.raw,f.root);
 assert.ok(state);
 assert.equal(await verifyTransitionAuthorityKeysetV1((await f.make(2,first.keyset_hash,1400,[f.keys[1]])).raw,f.root,state.state),false);
 assert.ok(await verifyTransitionAuthorityKeysetV1((await f.make(2,first.keyset_hash,1500,[f.keys[1]])).raw,f.root,state.state));
});
test("does not conflate distinct signer/key tuples containing NUL separators",async()=>{
 const f=await fixture();
 const pairs=[{...f.keys[0],signer_id:"a",key_id:"b\u0000c"},{...f.keys[1],signer_id:"a\u0000b",key_id:"c"}];
 const first=await f.make(1,ZERO,1000,pairs),state=await verifyTransitionAuthorityKeysetV1(first.raw,f.root);
 assert.ok(state);
 assert.equal(await verifyTransitionAuthorityKeysetV1((await f.make(2,first.keyset_hash,1100,[pairs[0]])).raw,f.root,state.state),false);
});
test("rejects one Ed25519 public key aliased under distinct signer identities",async()=>{
 const f=await fixture();
 const aliased=[f.keys[0],{...f.keys[1],public_key:f.keys[0].public_key}];
 assert.equal(await verifyTransitionAuthorityKeysetV1((await f.make(1,ZERO,1000,aliased)).raw,f.root),false);
});
test("rejects persisted high-water histories with skipped epochs or duplicate key material",async()=>{
 const f=await fixture(),first=await f.make(),state=await verifyTransitionAuthorityKeysetV1(first.raw,f.root);
 const gap={...state.state,key_epoch_high_water:[...state.state.key_epoch_high_water.map(k=>({...k})),{...state.state.key_epoch_high_water[0],key_epoch:3,public_key:state.state.key_epoch_high_water[1].public_key}]};
 gap.key_epoch_high_water.sort((a,b)=>a.signer_id.localeCompare(b.signer_id)||a.key_id.localeCompare(b.key_id)||a.key_epoch-b.key_epoch);
 assert.equal(await verifyTransitionAuthorityKeysetV1(first.raw,f.root,gap),false);
 const rootAlias={...state.state,key_epoch_high_water:state.state.key_epoch_high_water.map((k,i)=>i===0?{...k,public_key:f.root.public_key}:k)};
 assert.equal(await verifyTransitionAuthorityKeysetV1(first.raw,f.root,rootAlias),false);
});
test("rejects bootstrap root key or bootstrap id substitution across a persisted chain",async()=>{
 const original=await fixture(),first=await original.make(),state=await verifyTransitionAuthorityKeysetV1(first.raw,original.root);
 assert.ok(state);
 assert.equal(await verifyTransitionAuthorityKeysetV1(first.raw,original.root,{...state.state,bootstrap_root_digest:"0".repeat(64)}),false);
 assert.equal(await verifyTransitionAuthorityKeysetV1(first.raw,original.root,{...state.state,bootstrap_key_id:"root-b"}),false);
 const replacement=await fixture(),next=await replacement.make(2,first.keyset_hash,1100);
 assert.equal(await verifyTransitionAuthorityKeysetV1(next.raw,replacement.root,state.state),false);
 const renamedRoot={...original.root,bootstrap_key_id:"root-b"};
 const renamed=await original.make(2,first.keyset_hash,1100,original.keys,"THIRD_DOMAIN","authority-a","root-b");
 assert.equal(await verifyTransitionAuthorityKeysetV1(renamed.raw,renamedRoot,state.state),false);
});
const vector=JSON.parse(readFileSync(new URL("./fixtures/replay-transition-authority-v1.json",import.meta.url),"utf8"));
test("matches the shared signed Transition Authority Keyset v1 golden vector",async()=>{
 assert.equal(canonicalizeReplayV2(vector.keyset_core),vector.keyset_canonical_utf8);
 const result=await verifyTransitionAuthorityKeysetV1(vector.envelope_raw,vector.bootstrap_root);
 assert.ok(result);assert.equal(result.keyset_hash,vector.expected_digest);
 const expectedState={...vector.expected_state,keyset_hash:vector.expected_state.checkpoint_digest};delete expectedState.checkpoint_digest;
 assert.deepEqual(result.state,expectedState);
 const tampered=JSON.parse(vector.envelope_raw);tampered.signature="A".repeat(86);
 assert.equal(await verifyTransitionAuthorityKeysetV1(JSON.stringify(tampered),vector.bootstrap_root),false);
});
