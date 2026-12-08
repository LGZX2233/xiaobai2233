// Personal appearance files contain display tokens only. All project navigation
// and writes remain on the workbench's normal actions.
const colors = {
  background: '--desk-bg', surface: '--desk-sheet', item: '--desk-item',
  text: '--desk-ink', muted: '--desk-muted', accent: '--desk-accent', line: '--desk-line',
};
function preset(id, name, light, dark) {
  return { id, name, pack: { schema: 'xiaobai-appearance/1', name, light, dark } };
}
export const APPEARANCE_PRESETS = Object.freeze([
  { id: 'default', name: '暖宣纸', pack: null },
  preset('pine', '松墨',
    { background:'#f2f5ed', surface:'#fbfcf7', item:'#e6eee0', text:'#1f3327', muted:'#495e50', accent:'#206343', line:'#b9c7b7' },
    { background:'#15201a', surface:'#1d2b22', item:'#283a2f', text:'#e5f0e5', muted:'#b1c4b6', accent:'#8fd3aa', line:'#465c4e' }),
  preset('blueprint', '工程蓝图',
    { background:'#f1f5fa', surface:'#fafcff', item:'#e4ecf5', text:'#182738', muted:'#4b5c72', accent:'#1d4f8c', line:'#b9c6d8' },
    { background:'#121a24', surface:'#192432', item:'#223042', text:'#e6edf7', muted:'#a7b9ce', accent:'#8dc1f7', line:'#3c4f67' }),
  preset('tea', '护眼茶墨',
    { background:'#f5f0e3', surface:'#fcf9f1', item:'#eae2ce', text:'#2f271c', muted:'#5d5243', accent:'#754b19', line:'#cbbda4' },
    { background:'#1c1914', surface:'#26221b', item:'#322c23', text:'#eee7d8', muted:'#beb29e', accent:'#e2b979', line:'#564b3b' }),
]);
const example = {
  schema: 'xiaobai-appearance/1', name: '松墨',
  light: { background: '#f2f5ed', surface: '#fbfcf7', item: '#e8efe2', text: '#203528', muted: '#4d6052', accent: '#246647', line: '#b9c7b7' },
  dark: { background: '#15201a', surface: '#1d2b22', item: '#293a30', text: '#e5f0e5', muted: '#b1c4b6', accent: '#9dd2ae', line: '#465c4e' },
  fontFamily: 'Microsoft YaHei', textSize: 16, rowPadding: 10,
};
const maxBytes = 32768;
const has = (object, key) => Object.hasOwn(object, key);
function objectWithKeys(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(`请把${label}写成 JSON 对象。`);
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw Error(`${label}含有未知字段「${key}」。`);
  }
}

export function parseAppearancePack(text) {
  if (typeof text !== 'string' || text.length > maxBytes || new TextEncoder().encode(text).length > maxBytes) {
    throw Error('外观文件最多 32 KB。');
  }
  let pack;
  try { pack = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw Error('无法解析 JSON，请核对括号、引号和逗号。'); }
  objectWithKeys(pack, Object.keys(example), '外观包');
  if (pack.schema !== example.schema || typeof pack.name !== 'string' || !pack.name.trim() || pack.name.length > 80) {
    throw Error('请填写外观名称（最多 80 字）并使用 xiaobai-appearance/1 格式。');
  }
  for (const mode of ['light', 'dark']) {
    if (!has(pack, mode)) continue;
    objectWithKeys(pack[mode], Object.keys(colors), mode);
    for (const [key, value] of Object.entries(pack[mode])) {
      if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) throw Error(`${mode}.${key} 需要六位十六进制颜色，如 #246647。`);
    }
  }
  if (has(pack, 'fontFamily') && (typeof pack.fontFamily !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,79}$/u.test(pack.fontFamily))) {
    throw Error('fontFamily 需要本机字体名称。');
  }
  for (const [key, min, max] of [['textSize', 12, 24], ['rowPadding', 4, 24]]) {
    if (has(pack, key) && (!Number.isInteger(pack[key]) || pack[key] < min || pack[key] > max)) {
      throw Error(`${key} 需要 ${min} 至 ${max} 之间的整数像素值。`);
    }
  }
  return { ...pack, name: pack.name.trim() };
}

export function paintAppearancePack(element, pack, mode) {
  if (!element?.style || (!pack && !element.hasAttribute('data-appearance-pack'))) return;
  const style = element.style;
  function set(key, value) {
    if (value === undefined) style.removeProperty(key);
    else style.setProperty(key, value);
  }
  element.toggleAttribute('data-appearance-pack', Boolean(pack));
  element.toggleAttribute('data-appearance-text-size', Boolean(pack?.textSize));
  for (const [key, variable] of Object.entries(colors)) set(variable, pack?.[mode]?.[key]);
  const font = pack?.fontFamily ? `"${pack.fontFamily}", system-ui, sans-serif` : undefined;
  set('--desk-personal-font', font);
  set('--ide-font-text', font);
  set('--ide-font-display', font);
  set('--desk-reading-size', pack?.textSize ? pack.textSize + 'px' : undefined);
  for (const variable of ['--desk-portal-padding','--desk-focus-padding','--desk-session-padding']) {
    set(variable, pack?.rowPadding ? pack.rowPadding + 'px' : undefined);
  }
}

export function openAppearanceImport({ dialog, closeDialog, active, mode, save }) {
  const panel = dialog('导入个人外观', `<div class="studio-form">
    <label>从本机选择 JSON 文件<input type="file" accept=".json,application/json" data-pack-file></label>
    <label>外观定义<textarea data-pack-json rows="6" spellcheck="false"></textarea></label>
    <div class="desk-pack-example" data-pack-preview>
      <strong data-pack-name></strong><p>工作依据与原始记录</p><span>查看来源 →</span>
    </div>
    <p data-error role="alert"></p><div class="modal-actions"><button type="button" class="btn primary" data-dialog-apply>应用到本机工作台</button></div></div>`,
    () => {
      const pack = preview();
      if (!pack) return;
      save(pack);
      closeDialog(panel);
    });
  const field = panel.querySelector('[data-pack-json]');
  const fileInput = panel.querySelector('[data-pack-file]');
  const sample = panel.querySelector('[data-pack-preview]');
  const error = panel.querySelector('[data-error]');
  const apply = panel.querySelector('[data-dialog-apply]');
  let generation = 0;
  function invalid(message) {
    error.textContent = message;
    apply.disabled = true;
    sample.hidden = true;
  }
  function preview() {
    try {
      const pack = parseAppearancePack(field.value);
      paintAppearancePack(sample, pack, mode());
      sample.querySelector('[data-pack-name]').textContent = '预览 · ' + pack.name;
      sample.hidden = false;
      error.textContent = '';
      apply.disabled = false;
      return pack;
    } catch (cause) { invalid(cause.message); }
  }
  field.value = JSON.stringify(active ?? example, null, 2);
  field.addEventListener('input', () => { generation++; preview(); });
  fileInput.addEventListener('change', async () => {
    const ticket = ++generation;
    const file = fileInput.files?.[0];
    if (!file) { preview(); return; }
    field.value = '';
    invalid('正在读取外观文件…');
    if (file.size > maxBytes) { invalid('外观文件最多 32 KB。'); return; }
    try {
      const text = await file.text();
      if (!panel.isConnected || generation !== ticket) return;
      field.value = text;
      preview();
    } catch { if (generation === ticket) invalid('无法读取文件，请重新选择或粘贴外观定义。'); }
  });
  preview();
}
