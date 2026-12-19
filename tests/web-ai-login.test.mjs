import assert from 'node:assert';
import { decideLoginAction, isLoginWallUrl } from '../src/lib/webAiLoginCore.ts';
const now=Date.now();
// screenshot: page not loaded yet -> wait, then proceed (never handoff)
assert.equal(decideLoginAction({url:'',ready:false,loggedIn:false},0,now,0),'wait-retry');
assert.equal(decideLoginAction({url:'',ready:false,loggedIn:false},0,now,4),'proceed');
assert.equal(decideLoginAction(undefined,0,now,4),'proceed');
// true wall
assert.equal(decideLoginAction({url:'https://accounts.google.com/v3/signin/identifier',ready:true,loggedIn:false},now,now,0),'handoff');
assert.ok(isLoginWallUrl('https://auth.openai.com/authorize'));
// logged in / recent login
assert.equal(decideLoginAction({url:'https://gemini.google.com/app',ready:true,loggedIn:true},0,now,0),'proceed');
assert.equal(decideLoginAction({url:'https://gemini.google.com/app',ready:true,loggedIn:false},now-86400000,now,0),'proceed');
// stale unknown -> handoff after retries
assert.equal(decideLoginAction({url:'https://gemini.google.com/app',ready:true,loggedIn:false},0,now,2),'handoff');
console.log('web-ai-login ok');
