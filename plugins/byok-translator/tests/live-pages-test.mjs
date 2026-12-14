/* 手动联网测试。临时 Chrome 只访问指定的公开网页，翻译结果由隔离环境内的测试替身生成。 */
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { withBrowser } from './ui-browser.mjs';
import { prepare, inspect, pagePassed } from './live-page-probe.mjs';

// 每页检查特定阅读区域，避免仅凭译文计数判为成功。
const cases = [
  ['sam','https://blog.samaltman.com/','.posthaven-post-body p','article.post:nth-of-type(2) .post-body'],
  ['tencent','https://cloud.tencent.com/solution/la','.tpm-solution-hero h1','.product-features h2','en'],
  ['anthropic','https://www.anthropic.com/','main h1','main article article'],
  ['hn','https://news.ycombinator.com/','.athing .titleline > a','.athing:nth-of-type(28) .titleline > a'],
  ['comments','https://news.ycombinator.com/newcomments','.commtext','.commtext'],
  ['go','https://go.dev/blog/','p.blogsummary','p.blogsummary'],
  ['github','https://github.com/golang/go','.markdown-body p','.markdown-body p'],
  ['python','https://docs.python.org/3/library/json.html','#module-json p','#encoders-and-decoders p'],
  ['python-zh','https://docs.python.org/zh-cn/3/library/json.html','#module-json p','#encoders-and-decoders p','en'],
  ['mdn','https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/map','main p','main h2#examples'],
  ['wiki','https://en.wikipedia.org/wiki/Translation','.mw-parser-output p','.mw-parser-output h2'],
  ['rust','https://doc.rust-lang.org/book/ch01-01-installation.html','main p','main h2'],
  ['w3','https://www.w3schools.com/html/html_tables.asp','#main > p','#main > h2:nth-of-type(2)'],
  ['table','https://www.iana.org/assignments/http-status-codes/http-status-codes.xhtml','table:not(.navigation) td:nth-child(2)','table:not(.navigation) td:nth-child(2)'],
  ['wai','https://www.w3.org/WAI/tutorials/tables/one-header/','main h1','main > h2, main > p'],
  ['example','https://www.iana.org/help/example-domains','h1','main p'],
  ['forms','https://www.w3.org/WAI/tutorials/forms/labels/','main h1','main > p'],
  ['magazine','https://www.smashingmagazine.com/','article h2','article h2'],
  ['towardsai','https://pub.towardsai.net/','article h2','article h3']
];
const root = fileURLToPath(new URL('..', import.meta.url));
const photoCaption = {
  source:'Here is a photo of my family. I love them more than anything.',
  target:'这是我们全家的照片。我最爱的人就是他们。',
  targetLang:'zh-CN'
};

export async function runCase({evaluate},[name,url,selector,next,targetLang='zh-CN']) {
  const result={name};
  const tabId=await evaluate('chrome.tabs.create({active:true,url:'+JSON.stringify(url)+'}).then(t=>t.id)');
  const onPage=(fn,...args)=>evaluate('chrome.scripting.executeScript({target:{tabId:'+tabId+'},func:'+fn.toString()+',args:'+JSON.stringify(args)+'}).then(r=>r[0].result)');
  const msg=(type,opts={})=>evaluate('chrome.tabs.sendMessage('+tabId+','+JSON.stringify({type:'byok:'+type,...opts})+')');
  const toggle=(action,scope='main')=>evaluate('chrome.runtime.sendMessage('+JSON.stringify({
    type:'byok:toggle',tabId,action,scope,targetLang,expectedProvider:'local'
  })+')');
  async function check(step){
    for(let i=0;i<25;i++){
      await sleep(i===0?500:180);
      const {stats}=await msg('get-stats');
      if(stats.providerId!=='local') throw Error('没有使用本机模拟翻译');
      if(!stats.pending) {
        if (stats.scope !== (step==='full'?'full':'main') ||
            stats.mode !== (step==='only'?'translation':'bilingual') ||
            stats.translationScale !== (step==='only'?130:100)) throw Error('未切换到指定的翻译范围或显示方式');
        const report = await onPage(inspect,step);
        if(stats.failed) report.failed=stats.failed;
        return report;
      }
    }
    throw Error('队列未清空');
  }
  try {
    for(let i=0;i<70;i++){
      await sleep(350);
      const state=await onPage(()=>({status:performance.getEntriesByType('navigation')[0]?.responseStatus,
        ready:document.readyState!=='loading' && !!document.body?.innerText.trim()})).catch(()=>null);
      if(state?.ready) {result.http=state.status;break;}
    }
    if(result.http!==200) return {...result,status:'unavailable'};
    await sleep(900);
    for(let i=0;i<5;i++){
      result.page=await onPage(prepare,selector,next,['github','table'].includes(name));
      if(!result.page.missing) break;
      await sleep(500);
    }
    if(result.page.missing) return {...result,status:'missing target'};
    const start=await toggle('start');
    if(!start.ok) throw Error(start.code);
    result.main=await check('main');
    if(name==='sam'){
      // 博客更新后仍验证首篇。截图中的原句存在时，另核对真实词库的固定译文。
      result.caption=await onPage(({source,target})=>{
        const el=globalThis.probe.first;
        if(globalThis.probe.text.trim()!==source) return null;
        return [...document.querySelectorAll('.byok-tr-wrapper')].some(w=>
          w.dataset.byokFor===el.dataset.byokId && w.textContent===target && w.getBoundingClientRect().height>0);
      },photoCaption);
    }
    await onPage(inspect,'move');
    result.scroll=await check('scroll');
    await msg('set-mode',{mode:'translation'});
    await msg('set-style',{translationScale:130});
    result.only=await check('only');
    await msg('set-mode',{mode:'bilingual'});
    await msg('set-style',{translationScale:100});
    await toggle('start','full');
    result.full=await check('full');
    await toggle('stop');
    await sleep(270);
    const {duplicates,...stop}=await onPage(inspect,'stop');
    result.duplicates=duplicates;
    result.stop=stop;
    result.status=pagePassed(result)?'pass':'review';
    return result;
  } catch(error){return {...result,status:'error',detail:error.message.slice(0,160)};}
  finally {await evaluate('chrome.tabs.remove('+tabId+')').catch(()=>{});}
}

export async function withLiveBrowser(selected, run) {
  const copy = mkdtempSync(join(tmpdir(),'byok-live-'));
  try {
    // 在临时副本里只为本次样本声明来源。发布清单和用户的浏览器配置保持不变。
    for(const f of readdirSync(root).filter(f=>/\.(js|html|css)$/.test(f)||['icons','lib'].includes(f))) {
      cpSync(join(root,f),join(copy,f),{recursive:true});
    }
    const manifest=JSON.parse(readFileSync(join(root,'manifest.json'),'utf8'));
    const origins=new Set(selected.map(([,url])=>new URL(url).origin+'/*'));
    // 禁止临时扩展的后台和扩展页调用接口，网页本身仍能正常加载。
    manifest.host_permissions=[...origins];
    manifest.content_security_policy={extension_pages:"script-src 'self'; object-src 'self'; connect-src 'none'"};
    writeFileSync(join(copy,'manifest.json'),JSON.stringify(manifest));
    let ran=false;
    await withBrowser('live-pages-test',async ctx=>{
      ran=true;
      await ctx.send('Page.navigate',{url:'chrome-extension://'+ctx.extension.id+'/options.html'});
      await ctx.until('!!document.querySelector("#provider") && document.readyState==="complete"');
      if(selected.some(([name])=>name==='sam')){
        const glossary={revision:'',enabled:true,entries:[photoCaption]};
        const saved=await ctx.evaluate('chrome.runtime.sendMessage('+JSON.stringify({type:'byok:save-glossary',glossary})+')');
        if(!saved.ok) throw Error('测试词条保存失败');
      }
      await run(ctx);
    },{extensionDir:copy,windowSize:process.env.BYOK_NARROW?'500,900':'1536,950'});
    if(!ran) throw Error('没有运行 Chrome 网页检查');
  } finally {
    rmSync(copy,{recursive:true,force:true});
  }
}

if(process.argv[1]===fileURLToPath(import.meta.url)) {
  const names = process.argv.slice(2);
  const selected = cases.filter(([name])=>!names.length || names.includes(name));
  if (!selected.length || names.some(name=>!cases.some(c=>c[0]===name))) throw Error('未知测试样本');
  await withLiveBrowser(selected,async ctx=>{
    for(const c of selected){
      const result=await runCase(ctx,c);
      console.log(JSON.stringify(result));
      if(result.status!=='pass') process.exitCode=1;
    }
  });
}
