import test from 'node:test';
import assert from 'node:assert/strict';
import {playlistIdFromInput as parse} from '../playlist-input.mjs';
test('QQ playlist IDs and links are resolved without keyword search',()=>{
 for(const input of ['4756780495','https://y.qq.com/n/ryqq/playlist/4756780495','https://y.qq.com/n/m/detail/taoge/index.html?id=4756780495','https://y.qq.com/w/taoge.html?disstid=4756780495','分享 https://y.qq.com/#/playlist/4756780495'])assert.equal(parse(input),'4756780495');
 for(const input of ['周杰伦','https://evil.example/?id=4756780495','https://qq.com.evil.example/playlist/4756780495','javascript:alert(1)'])assert.equal(parse(input),null);
});
