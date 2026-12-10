import {chromium,expect} from '@playwright/test';
const base='https://sound.alecapu.com';const browser=await chromium.launch({channel:'msedge',headless:true});
try{
 const page=await browser.newPage({viewport:{width:1440,height:1000}});
 for(const q of ['成都','周杰伦'])for(const type of ['song','playlist']){
  const r=await page.request.get(base+'/api/search?'+new URLSearchParams({q,type}));const d=await r.json();expect(r.status(),JSON.stringify(d)).toBe(200);expect((type==='song'?d.songs:d.playlists).length).toBeGreaterThan(0);console.log(q,type,'passed');
 }
 await page.goto(base,{waitUntil:'domcontentloaded'});await page.locator('#searchInput').fill('成都');await page.locator('#searchForm button').click();await expect(page.locator('.song-title').first()).toBeVisible({timeout:30000});
 await page.locator('.song-title').first().click();await expect.poll(()=>page.locator('audio').evaluate(a=>!a.paused&&a.currentTime>0),{timeout:30000}).toBe(true);console.log('Search playback passed');
 await page.locator('#searchTypes').getByRole('button',{name:'歌单',exact:true}).click();await expect(page.locator('.song-title').first()).toBeVisible();await page.locator('.song-title').first().click();await expect(page.locator('.song-meta').first()).toBeVisible();await expect(page.locator('#playAll')).toBeVisible();console.log('Playlist detail passed');
 await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
}finally{await browser.close()}
