// 注入到隔离环境的两个函数需要自包含，也用于离线故障样本。
export function prepare(selector, next, focus) {
  // 不保存正文，不依赖语言包下载，保留术语和行内编号。
  Object.defineProperty(globalThis,'Translator',{configurable:true,value:{
    availability:async ()=>'available',
    create:async ({targetLanguage})=>({destroy(){}, translate:async text=>{
      const phrase = targetLanguage==='en' ? 'A detailed description of the available features. ' : '这是一段用于检查排版和换行的译文。';
      const size = Math.max(5,Math.ceil(text.length*(targetLanguage==='en'?2.5:0.65)));
      return phrase.repeat(Math.ceil(size/phrase.length)).slice(0,size)+(text.match(/\{\{TERM_\d+\}\}|⟦\d+⟧/g)||[]).join('');
    }})
  }});
  const visible = el=>el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) &&
    el.getBoundingClientRect().height>0 && el.getBoundingClientRect().width>0;
  const find = (s,index=0)=>[...document.querySelectorAll(s)].filter(el=>visible(el) && el.innerText.trim().length>=2).at(index);
  const first = find(selector), later = find(next,next===selector?-1:0);
  if (!first || !later) return {missing:!first?selector:next};
  if (focus) first.scrollIntoView({block:'center',behavior:'instant'});
  // 不在公开页派发事件。保留链接本身、包住检查点的链接及正文内的链接。
  const targets = [...new Set([first,later])];
  const links = new Set(targets.flatMap(el=>[el.closest('a'), ...el.querySelectorAll('a')]).filter(Boolean));
  globalThis.probe = {
    first, later, text:first.textContent, originals:targets.map(el=>[el,el.textContent]),
    links:[...links].map(a=>[a,a.href,a.parentElement]),
    width:document.documentElement.scrollWidth, visible,
    covered:new Set(), seen:new WeakMap(), duplicates:{expectedNodes:0,extraWrappers:0}
  };
  return {size:[innerWidth,innerHeight],y:[first,later].map(e=>Math.round(e.getBoundingClientRect().top))};
}
export function inspect(step) {
  const {first,later,width,originals,links,seen,duplicates,covered}=globalThis.probe;
  const all = sel=>[...document.querySelectorAll(sel)];
  if(step==='move') {later.scrollIntoView({block:'center',behavior:'instant'});return;}
  const linksIntact = links.every(([a,url,parent])=>a.isConnected && a.href===url && a.parentElement===parent);
  if(step==='stop') return {
    residue:all('.byok-tr-wrapper,.byok-tr-source,[data-byok-id],[data-byok-for],[data-byok-error],#byok-chip,#byok-banner,'+
      '[data-byok-mode],[data-byok-style],[data-byok-scale]').length,
    restored:linksIntact && originals.every(([el,text])=>el.isConnected && el.textContent===text),
    linksChecked:links.length, linksIntact, duplicates,
    coverage:{targets:originals.length,translated:covered.size}
  };
  const sources = all('[data-byok-id]');
  const wrappers = all('.byok-tr-wrapper');
  const groups = new Map(sources.map(el=>[el.dataset.byokId,[]]));
  let orphanWrappers=0, missingWrappers=0, extraWrappers=0;
  for(const w of wrappers) {
    const group = groups.get(w.dataset.byokFor);
    if (group) group.push(w);
    else orphanWrappers++;
  }
  // 只在本轮、同一节点、同一原文内去重。切换模式后译文可能移入原文节点。
  for (const el of sources) {
    const group=groups.get(el.dataset.byokId);
    const extra=Math.max(0,group.length-1);
    if(!group.length) missingWrappers++;
    extraWrappers+=extra;
    const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);
    let text='';
    for (let n=walker.nextNode();n;n=walker.nextNode()) {
      if(!n.parentElement.closest('.byok-tr-wrapper')) text+=n.data;
    }
    const versions=seen.get(el) || new Map();
    const previous=versions.get(text);
    if(previous===undefined) duplicates.expectedNodes++;
    // 同一批多余译文在四次快照中只记一次，保留同时出现的最大多余数。
    if(extra>(previous || 0)) duplicates.extraWrappers+=extra-(previous || 0);
    versions.set(text,Math.max(previous || 0,extra));
    seen.set(el,versions);
  }
  const problems=new Set();
  const tag=e=>e.localName+'.'+String(e.className).split(' ').slice(0,2).join('.');
  const path=e=>{const a=[];for(let n=e;n&&a.length<6;n=n.parentElement)a.push(tag(n));return a.join(' < ')};
  const visible = w=>{
    const r=w.getBoundingClientRect();
    if (!globalThis.probe.visible(w) || !w.textContent.trim()) {
      problems.add('hidden or empty '+path(w.parentElement));
      return false;
    }
    for(let e=w.parentElement;e && e!==document.body;e=e.parentElement){
      const css=getComputedStyle(e), b=e.getBoundingClientRect();
      const x=['hidden','clip'].includes(css.overflowX) && (r.left<b.left-2 || r.right>b.right+2);
      const y=['hidden','clip'].includes(css.overflowY) && (r.top<b.top-2 || r.bottom>b.bottom+2);
      if(x || y){
        const bounds=x?[r.left,r.right,b.left,b.right]:[r.top,r.bottom,b.top,b.bottom];
        problems.add(path(w.parentElement)+' clipped '+(x?'x':'y')+' by '+tag(e)+' '+bounds.map(Math.round));
        return false;
      }
    }
    return true;
  };
  const translated = el=>{
    const source=el.closest('[data-byok-id]') || el.querySelector('[data-byok-id]');
    const w=source && groups.get(source.dataset.byokId)?.[0];
    if (!w && (step==='main'?el===first:el===later)) problems.add('missing '+path(el));
    if (w && !clipped.has(w) && (step==='main' && el===first || step==='scroll' && el===later)) covered.add(el);
    return !!w && !clipped.has(w);
  };
  const forbidden='pre,code,form,input,textarea,button,[role="textbox"],[contenteditable],[hidden],[aria-hidden="true"],[translate="no"],.notranslate';
  const excluded=sources.filter(e=>e.closest(forbidden));
  const clipped=new Set(wrappers.filter(w=>!visible(w)));
  return { count:wrappers.length, first:translated(first), later:translated(later),
    expectedNodes:sources.length, extraWrappers, orphanWrappers, missingWrappers, linksIntact,
    duplicateIds:sources.length-groups.size,
    clipped:clipped.size, overflow:Math.max(0,document.documentElement.scrollWidth-width),
    protected:excluded.length,
    frame:sources.filter(e=>e.closest('aside,nav,footer,[role=navigation]')).length,
    problems:[...problems].slice(0,8),
    protectDetails:excluded.slice(0,4).map(e=>[path(e),tag(e.closest(forbidden))])
  };
}

export function pagePassed(result) {
  return result.caption!==false && result.main.first && result.scroll.later && result.only.later && result.full.later &&
      !result.stop.residue && result.stop.restored && !result.main.frame && !result.scroll.frame &&
      [result.main,result.scroll,result.only,result.full].every(s=>!s.protected && !s.overflow && !s.failed && !s.clipped &&
        s.linksIntact && s.extraWrappers===0 && s.orphanWrappers===0 && s.missingWrappers===0 && s.duplicateIds===0);
}
