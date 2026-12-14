/* 临时扩展来源的真实 IndexedDB。所有文本与接口都是合成样本。 */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { withBrowser } from './ui-browser.mjs';

const scope = {
  origin:'https://docs.example:8443', days:7, memoryRevision:'grant-a', incognito:false,
  sourceLang:'en', targetLang:'zh-CN', provider:'custom', baseUrl:'https://model.example/v1',
  model:'sample-model', glossaryRevision:'terms-a', presets:['dev','ai'], masking:true
};
const source = 'A synthetic source sentence.';
const target = '已缓存译文';

// 在独立扩展页里检查持久化内容，包含主键，不依赖后台返回的命中结果。
async function inspect() {
  const rows = [];
  const read = req => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  for (const {name} of await indexedDB.databases()) {
    const db = await read(indexedDB.open(name));
    try {
      for (const storeName of db.objectStoreNames) {
        const store = db.transaction(storeName).objectStore(storeName);
        const [keys, values] = await Promise.all([read(store.getAllKeys()), read(store.getAll())]);
        values.forEach((value, i) => rows.push([name, storeName, keys[i], value]));
      }
    } finally {
      db.close();
    }
  }
  return rows;
}

await withBrowser('translation-memory-test', async ({send, evaluate, until, extension}) => {
  const page = 'chrome-extension://' + extension.id + '/options.html';
  async function load() {
    await send('Page.navigate', {url:page});
    await until("location.protocol === 'chrome-extension:' && document.readyState === 'complete'");
    const loaded = await evaluate(`import('/lib/translation-memory.js').then(
      api => { Object.assign(window,api); return true; }, error => error.message)`);
    assert.equal(loaded, true, '扩展无法加载翻译记忆模块 ' + loaded);
  }
  await load();
  const call = (fn,...args) => evaluate(`(${fn})(...${JSON.stringify(args)})`);
  const read = (config = scope, texts = [source]) => call('readMemory',config,texts);
  const write = (config = scope, texts = [source], targets = [target]) => call('writeMemory',config,texts,targets);
  const clear = (...args) => call('clearMemory',...args);

  // 无权限或原文、译文不合格时，连数据库都不应创建。
  for (const patch of [
    {days:0}, {days:31}, {days:1.5}, {days:'7'}, {incognito:true}, {memoryRevision:''},
    {origin:scope.origin + '/private?token=hidden'}, {origin:'file:///tmp/sample'}
  ]) {
    const disabled = {...scope,...patch};
    assert.deepEqual(await read(disabled),[null]);
    assert.equal(await write(disabled),0);
  }
  for (const unsafe of [
    'Email private@example.org', 'sk-testCredentialHere', '令牌：abcdefg', '电话 010-22223333',
    'Contact １３８１２３４５６７８', 'IP 127.0.0.1', '123456789012345', '{{EMAIL_1}}',
    '{ { KEY_1 } }', '｛｛ＴＥＲＭ＿２｝｝', 'Read https://private.example/secret',
    'Visit docs.example/private', 'Use `privateCall()`', '<code>demo</code>', 'call demo(a)'
  ]) {
    assert.deepEqual(await read(scope,[unsafe]),[null]);
    assert.equal(await write(scope,[unsafe]),0,unsafe);
    assert.equal(await write({...scope,masking:false},[source],[unsafe]),0,unsafe);
  }
  for (const [text, translation] of [
    [source,'译文附带原文 ' + source], [source,source + ' 已翻译'],
    [source,null],[source,'  '],[source,' ' + source],[source,'伪造 ⟦1⟧'],['See ⟦1⟧','遗漏'],
    ['See ⟦1⟧','重复 ⟦1⟧⟦1⟧'],['See ⟦2⟧','越界 ⟦2⟧'],['See ⟦1⟧','错号 ⟦2⟧'],
    ['See ⟦01⟧','畸形 ⟦01⟧'],['See ⟦1⟧','畸形 ⟦1⟧⟧'],['See ⟦1⟧⟦1⟧','重复 ⟦1⟧⟦2⟧']
  ]) assert.equal(await write(scope,[text],[translation]),0, String(translation));
  assert.deepEqual(await evaluate('indexedDB.databases()'),[]);

  assert.deepEqual(await read(),[null]);
  const extras = {key:'synthetic-credential',glossary:[{source:'private-glossary-entry'}]};
  assert.equal(await write({...scope,...extras}),1);
  const rows = await call(inspect);
  assert.equal(rows.length,1);
  assert.match(JSON.stringify(rows),/已缓存译文/);
  assert.doesNotMatch(JSON.stringify(rows),
    /synthetic|docs\.example|model\.example|sample-model|terms-a|private-glossary-entry|grant-a/);
  assert.equal(await write(scope,['From ⟦1⟧ to ⟦2⟧','Failed'],['⟦2⟧ 来自 ⟦1⟧',null]),1);
  await load();
  assert.deepEqual(await read(scope,['Failed',source]),[null,'已缓存译文']);
  assert.deepEqual(await read(scope,['From ⟦1⟧ to ⟦2⟧',source,source.toUpperCase(),source]),
    ['⟦2⟧ 来自 ⟦1⟧',target,null,target]);
  for (const patch of [
    {incognito:true},{days:0},{days:30},{memoryRevision:'grant-b'},
    {origin:'http://docs.example:8443'}, {origin:'https://other.example:8443'}, {origin:'https://docs.example'},
    {sourceLang:'fr'},{targetLang:'ja'},{provider:'ollama'},{baseUrl:'https://model.example/v2'},
    {model:'different'},{glossaryRevision:'terms-b'},{presets:['dev']},{masking:false}
  ]) assert.deepEqual(await read({...scope,...patch}),[null],JSON.stringify(patch));
  assert.equal(await write(scope,[source],['更新后的译文']),1);
  assert.deepEqual(await read(),['更新后的译文']);
  assert.equal((await call(inspect)).length,2);
  console.log('translation-memory-test: 来源、配置、敏感值、编号、持久化和更新通过');

  const local = {...scope,origin:'https://docs.example',provider:'local',baseUrl:'',model:'chrome-builtin',
    glossaryRevision:'',presets:[]};
  assert.equal(await write(local),1);
  assert.equal(await clear(''),false);
  assert.equal(await clear(scope.origin + '/path'),false);
  assert.deepEqual(await read(),['更新后的译文']);
  assert.equal(await clear(scope.origin),true);
  assert.deepEqual(await read(),[null]);
  assert.deepEqual(await read(local),[target]);
  assert.equal((await call(inspect)).length,1);
  assert.equal(await clear(),true);
  assert.deepEqual(await call(inspect),[]);

  // 命中不续期。在到期瞬间访问无关原文，也要清除过期记录。
  const day = 86400000;
  const now = offset => evaluate(`Date.now = () => ${1800000000000 + offset}; true`);
  for (const days of [1,7,30]) {
    const config = {...scope,days};
    await now(0);
    assert.equal(await write(config),1);
    await now(days * day - 1);
    assert.deepEqual(await read(config),[target]);
    await now(days * day);
    assert.deepEqual(await read(config,days === 30 ? ['Other'] : [source]),[null]);
    assert.deepEqual(await call(inspect),[]);
    assert.deepEqual(await read(config),[null]);
  }
  console.log('translation-memory-test: 清除单站、全部、到期边界通过');

  // 固定同一毫秒写满十站。第二站首项先到期，淘汰时应优先于第一站更早写入的有效项。
  const site = i => ({...scope,origin:'https://docs.example:' + (8000+i)});
  const texts = Array.from({length:500}, (_,i) => 'Index ' + i);
  const results = texts.map((_,i) => '条目 ' + i);
  await now(0);
  assert.equal(await write(site(0),texts,results),500);
  assert.equal(await write({...site(1),days:1}),1);
  assert.equal(await write(site(1),texts.slice(1),results.slice(1)),499);
  for (let i=2; i<10; i++) assert.equal(await write(site(i),texts,results),500);
  await now(day);
  assert.equal(await write(site(10)),1);
  assert.deepEqual(await read(site(0),texts.slice(0,2)),['条目 0','条目 1']);
  assert.equal(await write(site(9)),1);
  assert.deepEqual(await read(site(9),[texts[0],texts[1],source]),[null,'条目 1',target]);
  assert.deepEqual(await read(site(0),[texts[0]]),['条目 0'],'单站溢出不应挤掉其他站的译文');
  assert.equal(await write(site(10),[texts[0]],[results[0]]),1);
  assert.deepEqual(await read(site(0),texts.slice(0,2)),[null,'条目 1']);
  assert.equal(await evaluate(`(${inspect})().then(rows=>rows.length)`),5000);
  console.log('translation-memory-test: 过期优先、单站 500 条和全库 5000 条上限通过');

  assert.equal(await clear(),true);
  assert.equal(await write(),1);
  // 在数据库事务提交前中止，验证写入和删除都不能提前报告成功。
  await evaluate(`window.transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function(...args) {
      const tx = transaction.apply(this,args);
      queueMicrotask(() => tx.abort());
      return tx;
    }; true`);
  try {
    assert.deepEqual(await read(),[null]);
    assert.equal(await write(scope,[source],['未提交']),0);
    assert.equal(await clear(scope.origin),false);
  } finally {
    await evaluate('IDBDatabase.prototype.transaction = window.transaction; true');
  }
  assert.deepEqual(await read(),[target]);
  await evaluate(`(async () => {
    const [{name}] = await indexedDB.databases();
    const req = indexedDB.open(name);
    await new Promise(resolve => { req.onsuccess = resolve; });
    window.held = req.result;
  })()`);
  try {
    assert.equal(await clear(),false,'有其他连接阻塞删除时不能提示成功');
  } finally {
    await evaluate('held.close()');
  }
  assert.equal(await clear(),true);
  assert.deepEqual(await read(),[null]);
  console.log('translation-memory-test: 事务失败、删除阻塞和重试通过');
  for (const stage of ['hash','write']) {
    const written=await evaluate(`(async()=>{
      const controller=new AbortController();
      const target='${stage}'==='hash' ? SubtleCrypto.prototype : IDBObjectStore.prototype;
      const method='${stage}'==='hash' ? 'digest' : 'add';
      const original=target[method];
      target[method]=function(...args){
        const pending=original.apply(this,args);
        queueMicrotask(()=>controller.abort());
        return pending;
      };
      try {
        return await writeMemory(${JSON.stringify(scope)},['Late response'],['迟到译文'],controller.signal);
      } finally {target[method]=original;}
    })()`);
    assert.equal(written,0,stage);
    assert.deepEqual(await read(scope,['Late response']),[null]);
  }
  console.log('translation-memory-test: 散列期间和写入期间取消均不留记录');
}, {extensionDir:fileURLToPath(new URL('..',import.meta.url))});
