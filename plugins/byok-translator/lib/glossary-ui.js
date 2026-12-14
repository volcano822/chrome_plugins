/* 术语库独立读写，不提交设置页中尚未保存的引擎配置。 */
import { TARGET_LANGS } from './settings.js';
import { normalizeGlossary, termKey } from './glossary.js';
import { parseTerms, serializeTerms } from './glossary-io.js';
import { BUILTIN_GLOSSARIES } from './builtin-terms.js';

const labels = new Map(TARGET_LANGS.map(lang => [lang.code, lang.label]));
const presets = BUILTIN_GLOSSARIES.flatMap(group => group.entries.map(entry => ({entry, group})));
const presetByKey = new Map(presets.map(item => [termKey(item.entry), item]));

function readRows(text, targetLang) {
  const entries = [];
  for (const [index, line] of text.split(/\r\n?|\n/).entries()) {
    if (!line.trim()) continue;
    const fields = line.split('\t');
    if (fields.length !== 2 || fields.some(value => !value.trim())) {
      throw new Error('第 ' + (index + 1) + ' 行应有两列，用制表符隔开原文和译文。');
    }
    entries.push({ source: fields[0], target: fields[1], targetLang });
    if (entries.length > 500) throw new Error('最多保存 500 条自定义术语。');
  }
  if (!entries.length) throw new Error('请粘贴原文和译文。');
  return entries;
}

export function initGlossary(send, downloadText) {
  const field = key => document.getElementById('term' + key);
  const form = field('Form');
  const list = field('List');
  const source = field('Source');
  const target = field('Target');
  const lang = field('Lang');
  const origin = field('Origin');
  const batch = field('Batch');
  const enabled = field('Enabled');
  const search = field('Search');
  const filter = field('Group');
  const status = field('Status');
  const retry = field('Retry');
  const preview = field('Preview');
  const defaultLang = document.getElementById('targetLang');
  for (const [code, label] of labels) lang.add(new Option(label, code));
  lang.value = defaultLang.value;

  let library;
  let editing = null;
  let template = null;
  let bulk = false;
  let pending = null;

  const switches = BUILTIN_GLOSSARIES.map(group => {
    const label = document.createElement('label');
    const input = document.createElement('input');
    const count = document.createElement('span');
    input.type = 'checkbox';
    input.dataset.preset = group.id;
    count.className = 'term-limit';
    count.textContent = group.entries.length + ' 条';
    label.append(input, group.label, count);
    field('Presets').append(label);
    filter.add(new Option(group.label, group.id));
    input.onchange = () => {
      const ids = switches.filter(box => box.checked).map(box => box.dataset.preset);
      void save({presets:ids}, (input.checked ? '已启用' : '已停用') + '「' + group.label + '」。');
    };
    return input;
  });

  function message(text, kind = '') {
    status.className = 'hint ' + kind;
    status.textContent = text;
  }

  function setBusy(value) {
    enabled.disabled = field('Fields').disabled = value;
  }

  function edit(entry = null, fromPreset = false) {
    editing = fromPreset ? null : entry;
    template = fromPreset ? entry : null;
    if (entry) lang.value = entry.targetLang;
    origin.value = entry?.origin || '';
    source.value = entry?.source || '';
    target.value = entry?.target || '';
    batch.value = '';
    setMode(false);
  }

  function startEdit(entry, fromPreset) {
    const original = editing || template;
    const dirty = source.value !== (original?.source || '') || target.value !== (original?.target || '') ||
      origin.value !== (original?.origin || '') || (original && lang.value !== original.targetLang) || batch.value;
    if (dirty && !window.confirm('放弃尚未保存的术语，改为编辑「' + entry.source + '」？')) return;
    edit(entry, fromPreset);
    form.scrollIntoView({block:'nearest'});
    target.focus();
    target.select();
  }

  function setMode(multiple) {
    bulk = multiple;
    field('SingleRow').hidden = bulk;
    field('BatchRow').hidden = !bulk;
    field('BatchMode').hidden = !!(editing || template);
    field('BatchMode').textContent = bulk ? '逐条添加' : '批量粘贴';
    field('BatchMode').setAttribute('aria-expanded', String(bulk));
    field('Cancel').hidden = !editing && !template;
    field('Submit').textContent = bulk ? '批量添加' : editing ? '保存修改' : template ? '保存自定义译法' : '添加术语';
    message('');
  }

  function syncSwitches() {
    enabled.checked = library.enabled;
    for (const box of switches) {
      box.checked = library.presets.includes(box.dataset.preset);
      box.disabled = !library.enabled;
    }
  }

  function remove(entry) {
    const preset = presetByKey.get(termKey(entry));
    const restore = preset && library.presets.includes(preset.group.id);
    const prompt = '删除「' + entry.source + '」的' + labels.get(entry.targetLang) + '自定义译法（' + (entry.origin || '全局') + '）？' +
      (restore ? '删除后将恢复预置译法「' + preset.entry.target + '」。' : '');
    if (window.confirm(prompt)) {
      void save({entries:library.entries.filter(item => item !== entry)}, '已删除自定义术语。', editing === entry);
    }
  }

  function renderList() {
    const query = search.value.trim().toLowerCase();
    const personal = new Map(library.entries.map(entry => [termKey(entry), entry]));
    const custom = library.entries.map(entry => ({entry})).reverse();
    const results = custom.concat(presets).filter(({entry, group}) => {
      if (filter.value && filter.value !== (group?.id || 'custom')) return false;
      return !query || [entry.source, entry.target, labels.get(entry.targetLang), group?.label || '自定义 ' + (entry.origin || '全局')]
        .some(value => value.toLowerCase().includes(query));
    });
    field('Count').textContent = (query ? '找到 ' : '共 ') + results.length + ' 条';
    list.replaceChildren();
    if (!results.length) {
      const empty = document.createElement('div');
      empty.className = 'site-empty';
      empty.textContent = query ? '未找到匹配的术语。' : '暂无自定义术语。';
      list.append(empty);
      return;
    }
    for (const {entry, group} of results) {
      const override = group && personal.get(termKey(entry));
      const row = document.createElement('div');
      row.className = 'term-item';
      row.setAttribute('role', 'listitem');
      const text = document.createElement('div');
      text.className = 'term-text';
      const from = document.createElement('bdi');
      const to = document.createElement('bdi');
      const language = document.createElement('small');
      from.textContent = entry.source;
      to.textContent = entry.target;
      if (group) {
        const active = library.enabled && library.presets.includes(group.id);
        language.textContent = group.label + (override ? ' · 已被覆盖' : active ? '' : ' · 已停用');
        if (override) to.className = 'term-replaced';
      } else {
        language.textContent = labels.get(entry.targetLang) + ' · ' + (entry.origin || '全局');
      }
      text.append(from, ' → ', to, language);
      const buttons = document.createElement('div');
      buttons.className = 'term-buttons';
      const actions = group ? [['customize', override ? '编辑译法' : '自定义']] : [['edit','编辑'], ['delete','删除']];
      for (const [action, label] of actions) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = action === 'delete' ? 'danger' : 'ghost';
        button.dataset.action = action;
        button.textContent = label;
        button.setAttribute('aria-label', label + ' ' + entry.source + '（' + language.textContent + '）');
        button.onclick = () => {
          if (action === 'delete') remove(entry);
          else startEdit(override || entry, !!group && !override);
        };
        buttons.append(button);
      }
      row.append(text, buttons);
      list.append(row);
    }
  }

  // 其他页面更新词表时，不再用旧词条的位置覆盖新词条。
  function apply(value) {
    if (preview.open) preview.close();
    library = normalizeGlossary(value);
    if (editing) {
      const current = library.entries.find(item => item.source === editing.source &&
        item.targetLang === editing.targetLang && item.target === editing.target && item.origin === editing.origin);
      if (current) editing = current;
      else edit();
    }
    syncSwitches();
    field('Usage').textContent = library.entries.length + ' / 500 条，预置术语不占额度';
    field('Export').disabled = !library.entries.length;
    renderList();
  }

  async function load(conflict = false) {
    const task = pending = {};
    setBusy(true);
    retry.hidden = true;
    const result = await send({type:'byok:get-glossary'});
    if (pending !== task) return;
    pending = null;
    if (!result.ok) {
      message(result.error || '读取术语库失败。', 'err');
      retry.hidden = false;
      return;
    }
    apply(task.latest || result.glossary);
    setBusy(false);
    message(conflict ? '术语库已在其他页面更新。本次未保存，请核对后重试。' : '', conflict ? 'err' : '');
  }

  async function save(patch, success, reset = false) {
    if (pending) return;
    const task = pending = {};
    setBusy(true);
    try {
      const glossary = normalizeGlossary({...library, ...patch});
      const result = await send({type:'byok:save-glossary', glossary});
      if (pending !== task) return;
      if (result.code === 'GLOSSARY_CONFLICT') return load(true);
      if (!result.ok) throw new Error(result.error || '保存术语库失败。');
      if (reset) {
        edit();
        filter.value = search.value = '';
        list.scrollTop = 0;
      }
      apply(result.glossary);
      message(success, 'ok');
    } catch (error) {
      syncSwitches();
      message(error.message, 'err');
    } finally {
      if (pending === task) {
        pending = null;
        setBusy(false);
        if (task.latest && task.latest.revision !== library.revision) changed(task.latest);
      }
    }
  }

  function changed(value) {
    if (!value) {
      // 清空数据后丢弃旧回调和草稿。
      pending = null;
      edit();
      filter.value = search.value = '';
      lang.value = defaultLang.value;
      retry.hidden = true;
      apply({});
      setBusy(false);
    } else if (pending) {
      pending.latest = value;
    } else if (library?.revision !== value.revision) {
      apply(value);
      message('已同步其他设置页的修改。');
    }
  }

  function showImport(rows) {
    if (!rows.length) throw new Error('文件中没有术语。');
    const base = library;
    const merged = new Map(base.entries.map(item => [termKey(item), item]));
    const conflicts = [];
    const items = document.createDocumentFragment();
    for (const row of rows) {
      const key = termKey(row);
      const previous = merged.get(key);
      if (previous) conflicts.push(row);
      else merged.set(key, row);
      const item = document.createElement('li');
      const scope = document.createElement('small');
      scope.textContent = (previous ? '冲突' : '新增') + ' · ' + labels.get(row.targetLang) + ' · ' + (row.origin || '全局');
      item.append(scope, row.source + ' → ' + row.target);
      if (previous) {
        const old = document.createElement('small');
        old.textContent = '现有译法　' + previous.target;
        item.append(old);
      }
      items.append(item);
    }
    if (merged.size > 500) throw new Error('导入后将超过 500 条，请先精简词表。');
    field('PreviewList').replaceChildren(items);
    const added = rows.length - conflicts.length;
    field('Summary').textContent = '共 ' + rows.length + ' 条，新增 ' + added + ' 条，冲突 ' + conflicts.length + ' 条。';
    field('Conflict').hidden = !conflicts.length;
    const overwrite = field('Overwrite');
    const confirm = field('ImportConfirm');
    const count = () => added + (overwrite.checked ? conflicts.length : 0);
    overwrite.checked = false;
    function updateCount() {
      confirm.disabled = !count();
      confirm.textContent = '确认导入 ' + count() + ' 条';
    }
    overwrite.onchange = updateCount;
    updateCount();
    confirm.onclick = () => {
      if (!preview.open || library !== base || pending || !count()) return;
      if (overwrite.checked) for (const entry of conflicts) merged.set(termKey(entry), entry);
      preview.close();
      void save({entries:[...merged.values()]}, '已导入 ' + count() + ' 条术语。');
    };
    preview.showModal();
    field('PreviewList').scrollTop = 0;
  }

  field('Export').onclick = () => {
    const format = field('Format').value;
    const types = {tsv:'text/tab-separated-values', csv:'text/csv', json:'application/json'};
    const bom = format === 'json' ? '' : '\ufeff';
    downloadText('byok-glossary.' + format, bom + serializeTerms(library.entries, format), types[format] + ';charset=utf-8');
    message('已导出 ' + library.entries.length + ' 条自定义术语。', 'ok');
  };

  const fileInput = field('File');
  preview.onclose = () => {
    if (preview.open) return;
    field('PreviewList').replaceChildren();
    field('ImportConfirm').onclick = field('Overwrite').onchange = null;
  };
  field('ImportCancel').onclick = () => preview.close();
  field('Import').onclick = () => fileInput.click();
  fileInput.onchange = async () => {
    const file = fileInput.files[0];
    fileInput.value = '';
    if (!file || pending || preview.open) return;
    const before = library;
    field('Import').disabled = true;
    message('');
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error('术语文件请控制在 2 MB 以内。');
      const data = await file.arrayBuffer();
      if (before !== library || pending) return;
      const text = new TextDecoder('utf-8', {fatal:true}).decode(data);
      showImport(parseTerms(text, file.name.split('.').pop().toLowerCase()));
    } catch (error) {
      message(error instanceof TypeError ? '请选择 UTF-8 编码的术语文件。' : error.message, 'err');
    } finally {
      field('Import').disabled = false;
    }
  };

  form.onsubmit = event => {
    event.preventDefault();
    if (pending) return;
    const entry = {source:source.value, target:target.value, targetLang:lang.value};
    try {
      const rows = bulk ? readRows(batch.value,lang.value) : [entry];
      const site = origin.value.trim();
      if (site) for (const item of rows) item.origin = site;
      if (editing && editing.origin !== entry.origin &&
          !window.confirm('确定将「' + editing.source + '」的适用范围从' + (editing.origin || '全局') +
            '改为' + (entry.origin || '全局') + '？')) return;
      const entries = editing ? library.entries.map(item => item === editing ? entry : item) :
        library.entries.concat(rows);
      void save({entries}, editing ? '已更新术语。' : '已添加 ' + rows.length + ' 条术语。', true);
    } catch (error) {
      message(error.message, 'err');
    }
  };
  enabled.onchange = () => save({enabled:enabled.checked}, enabled.checked ? '已启用术语库。' : '已停用术语库。');
  filter.onchange = search.oninput = () => {
    renderList();
    list.scrollTop = 0;
  };
  field('Cancel').onclick = () => edit();
  field('BatchMode').onclick = () => {
    setMode(!bulk);
    (bulk ? batch : source).focus();
  };
  defaultLang.addEventListener('change', () => {
    if (!editing && !source.value && !target.value && !batch.value) lang.value = defaultLang.value;
  });
  retry.onclick = () => load();
  void load();
  return { changed };
}
