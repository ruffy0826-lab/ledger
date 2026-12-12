import { createLedger } from './ledger.js';
import { mountAnalysis } from './analysis.js';
import { initDatePicker } from './datepicker.js';

const SCHEMA = 5;          // 備份檔／資料格式版本。改動資料結構時 +1，並在 migrations 補上升級函式
const REMIND_DAYS = 7;     // 超過幾天沒備份就提醒
// 備份提醒的「稍後」與橫幅關閉要記在 localStorage，否則重開 App 就忘記、每天跳很多次
const BACKUP_LATER_KEY = 'ledger:backupLater', BANNER_DISMISS_KEY = 'ledger:bannerDismissed';
const todayKey = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const dismissedToday = k => { try { return localStorage.getItem(k) === todayKey(); } catch { return false; } };
// v1 → v2：新增帳戶、時間、轉帳。舊備份沒有帳戶，還原時會自動歸到「現金」帳戶
// v2 → v3：新增可自訂的分類清單。沒有 categories 的舊備份，還原時會用預設分類＋記錄裡出現過的分類
// v3 → v4：新增往來對象（代墊／借出／借入）。舊備份沒有 people，還原後就是空的
const migrations = { 1: d => ({ ...d, schemaVersion: 2 }), 2: d => ({ ...d, schemaVersion: 3 }), 3: d => ({ ...d, schemaVersion: 4 }), 4: d => ({ ...d, schemaVersion: 5 }) };
// v4 → v5：新增貸款與分期付款（loans／installs）。舊備份沒有這兩項，還原後就是空的
const TYPES = ['expense', 'income', 'transfer', 'lend', 'advance', 'collect', 'borrow', 'payback', 'loanprin'];
const $ = s => document.querySelector(s);

// ---------- IndexedDB ----------
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open('ledger-db', 1);   // 資料庫版本；新增 store 時 +1 並加在下方
  r.onupgradeneeded = e => {
    const db = r.result;
    if (e.oldVersion < 1) { db.createObjectStore('transactions', { keyPath: 'id' }); db.createObjectStore('meta'); }
    // if (e.oldVersion < 2) { ... }
  };
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = t => new Promise((res, rej) => { t.oncomplete = res; t.onerror = t.onabort = () => rej(t.error); });
const meta = {
  get: async k => req((await dbp).transaction('meta').objectStore('meta').get(k)),
  set: async (k, v) => { const t = (await dbp).transaction('meta', 'readwrite'); t.objectStore('meta').put(v, k); await done(t); },
};

let known = null;   // id → 已寫入的 JSON；只寫有變動的記錄。null 代表下次整批重寫
const legacy = () => { try { const s = JSON.parse(localStorage.getItem('ledger:v1')); return s?.transactions ? s : null; } catch { return null; } };
const storage = {
  async load() {
    const t = (await dbp).transaction(['transactions', 'meta']);
    const [transactions, budgets, accounts, categories, people, loans, installs] = await Promise.all([req(t.objectStore('transactions').getAll()), req(t.objectStore('meta').get('budgets')), req(t.objectStore('meta').get('accounts')), req(t.objectStore('meta').get('categories')), req(t.objectStore('meta').get('people')), req(t.objectStore('meta').get('loans')), req(t.objectStore('meta').get('installs'))]);
    if (!transactions.length && !budgets) {          // 第一次開啟：把舊版 localStorage 的資料搬進來
      const old = legacy();
      if (old) { await storage.save(old); return old; }
    }
    known = new Map(transactions.map(r => [r.id, JSON.stringify(r)]));
    return { transactions, budgets: budgets || {}, accounts: accounts || [], categories, people: people || [], loans: loans || [], installs: installs || [] };
  },
  async save(state) {
    const t = (await dbp).transaction(['transactions', 'meta'], 'readwrite'), s = t.objectStore('transactions');
    try {
      if (!known) { s.clear(); known = new Map(); }
      const ids = new Set();
      for (const r of state.transactions) {
        ids.add(r.id);
        const j = JSON.stringify(r);
        if (known.get(r.id) !== j) { s.put(r); known.set(r.id, j); }
      }
      for (const id of [...known.keys()]) if (!ids.has(id)) { s.delete(id); known.delete(id); }
      t.objectStore('meta').put(state.budgets, 'budgets');
      t.objectStore('meta').put(state.accounts, 'accounts');
      t.objectStore('meta').put(state.categories, 'categories');
      t.objectStore('meta').put(state.people || [], 'people');
      t.objectStore('meta').put(state.loans || [], 'loans');
      t.objectStore('meta').put(state.installs || [], 'installs');
      await done(t);
    } catch (e) { known = null; throw e; }
  },
};

// ---------- 畫面 ----------
// 隱私偏好（只是介面設定，存在 localStorage 才能在畫面出現前就套用）
const PREF_KEY = 'ledger:prefs', prefs = { hide: false, hideOnStart: false, hideOnLeave: false };
try { Object.assign(prefs, JSON.parse(localStorage.getItem(PREF_KEY))); } catch {}
let hidden = prefs.hideOnStart || prefs.hide;
const savePrefs = () => { try { localStorage.setItem(PREF_KEY, JSON.stringify({ ...prefs, hide: hidden })); } catch {} };
initDatePicker();
const ledger = createLedger($('#app'), { storage, masked: hidden, onReady: refresh, onChange: refresh });
navigator.storage?.persist?.();   // 請瀏覽器把資料標為「不要自動清除」

const nf = new Intl.NumberFormat('zh-TW', { style: 'currency', currency: 'TWD', minimumFractionDigits: 0, maximumFractionDigits: 0 });
const drawAnalysis = mountAnalysis($('#analysis'), () => ledger.getState(), n => (hidden ? '•••••' : nf.format(n)), () => hidden, () => ledger.getDebt());
const setTab = t => {
  document.body.dataset.tab = t;
  document.querySelectorAll('.tabbar button').forEach(x => x.setAttribute('aria-current', String(x.dataset.tab === t)));
  scrollTo(0, 0);
  if (t === 'analysis') drawAnalysis();
};
document.querySelector('.tabbar').addEventListener('click', e => { const b = e.target.closest('button[data-tab]'); if (b) setTab(b.dataset.tab); });
$('#app').addEventListener('ledger:goto', e => setTab(e.detail));

const fmt = iso => new Date(iso).toLocaleString('zh-TW', { dateStyle: 'medium', timeStyle: 'short' });
async function refresh() {
  const n = ledger.getState().transactions.length, last = await meta.get('lastBackup');
  const days = last ? (Date.now() - new Date(last)) / 864e5 : Infinity;
  $('#stat-count').textContent = `${n} 筆`;
  $('#stat-backup').textContent = last ? fmt(last) : '尚未備份';
  $('#banner').hidden = !(n > 0 && days >= REMIND_DAYS) || dismissedToday(BANNER_DISMISS_KEY);
  $('#banner-text').textContent = last ? `已 ${Math.floor(days)} 天沒有備份` : '你還沒有備份過資料';
  updateMgmtCounts();
  renderRecurringPending();
  updatePinStatus();
  maybeAskBackup(n, last, days);
}

// ---------- 每週備份提醒視窗 ----------
// iPhone 的網頁 App 關著時不能自己跑，存檔也一定要使用者按一下，
// 所以改成：打開（或切回）App 時，超過 REMIND_DAYS 天沒備份就跳出視窗，按一下就存。
// 按「稍後」之後，當天之內不再跳出提醒視窗（之前只記在記憶體裡，重開 App 就忘記了）。
const askDlg = $('#backup-ask');
function maybeAskBackup(n, last, days) {
  if (!(n > 0 && days >= REMIND_DAYS) || askDlg.open || document.hidden) return;
  if (dismissedToday(BACKUP_LATER_KEY)) return;
  $('#backup-ask-text').textContent = last
    ? `距離上次備份已經 ${Math.floor(days)} 天了。按「立即備份」後選「儲存到檔案」，存到 iCloud 雲碟就完成。`
    : '你還沒有備份過資料。按「立即備份」後選「儲存到檔案」，存到 iCloud 雲碟就完成。';
  if (askDlg.showModal) askDlg.showModal(); else askDlg.setAttribute('open', '');
}
$('#backup-ask-go').onclick = async () => { askDlg.close(); await exportJSON(); };
$('#backup-ask-later').onclick = () => { askDlg.close(); try { localStorage.setItem(BACKUP_LATER_KEY, todayKey()); } catch {} };
$('#banner-close').onclick = () => { $('#banner').hidden = true; try { localStorage.setItem(BANNER_DISMISS_KEY, todayKey()); } catch {} };
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

// ---------- 匯出 ----------
const stamp = () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`; };
async function saveFile(name, text, mime) {
  const file = new File([text], name, { type: mime });
  if (navigator.canShare?.({ files: [file] })) {      // iPhone：用分享表單存到「檔案」或傳給別人
    try { await navigator.share({ files: [file], title: name }); return true; }
    catch (e) { if (e.name === 'AbortError') return false; }
  }
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  return true;
}
async function exportJSON() {
  const s = ledger.getState();
  const data = { app: 'ledger', schemaVersion: SCHEMA, exportedAt: new Date().toISOString(), transactions: s.transactions, budgets: s.budgets, accounts: s.accounts, categories: s.categories, people: s.people, loans: s.loans, installs: s.installs, recurring: loadRecurring() };
  if (await saveFile(`ledger-backup-${stamp()}.json`, JSON.stringify(data, null, 2), 'application/json')) {
    await meta.set('lastBackup', data.exportedAt); refresh();
  }
}
const cell = v => {
  v = String(v);
  if (/^[=+\-@\t\r]/.test(v)) v = "'" + v;           // 避免 Excel 把備註當公式執行
  return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
};
function exportCSV() {
  const rows = ledger.getState().transactions.slice().sort((a, b) => a.date.localeCompare(b.date));
  const names = Object.fromEntries(ledger.getState().accounts.map(a => [a.id, a.name])), kind = { income: '收入', expense: '支出', transfer: '轉帳', lend: '借出', advance: '代墊', collect: '收回', borrow: '借入', payback: '還款', loanprin: '還本金' }, who = Object.fromEntries(ledger.getState().people.map(p => [p.id, p.name])), lname = Object.fromEntries(ledger.getState().loans.map(l => [l.id, l.name])), iname = Object.fromEntries(ledger.getState().installs.map(p => [p.id, p.name]));
  const csv = ['日期,時間,類型,帳戶,轉入帳戶,對象／項目,分類,金額,備註', ...rows.map(t => [t.date, t.time || '', kind[t.type], names[t.accountId] || '', names[t.toAccountId] || '', who[t.personId] || lname[t.loanId] || iname[t.installId] || '', t.category, t.amount, t.note].map(cell).join(','))].join('\r\n');
  saveFile(`ledger-${stamp()}.csv`, '\uFEFF' + csv, 'text/csv');   // BOM 讓 Excel 正確顯示中文
}

// ---------- 還原 ----------
function migrate(d) {
  if (!d || d.app !== 'ledger' || !Array.isArray(d.transactions)) throw new Error('這不是記帳 App 的備份檔。');
  let v = d.schemaVersion ?? 1;
  if (v > SCHEMA) throw new Error('這份備份來自較新版本的 App，請先更新 App 再還原。');
  while (v < SCHEMA) { d = migrations[v](d); v = d.schemaVersion; }
  return d;
}
async function restore(file) {
  let d;
  try { d = migrate(JSON.parse(await file.text())); } catch (e) { return alert(e instanceof SyntaxError ? '這不是有效的備份檔。' : e.message); }
  const valid = new Map();
  for (const t of d.transactions) {
    if (t && typeof t.id === 'string' && TYPES.includes(t.type) && (Number(t.amount) > 0 || (t.type === 'expense' && Number(t.amount) < 0)) && /^\d{4}-\d{2}-\d{2}$/.test(t.date) && typeof t.category === 'string')
      valid.set(t.id, { id: t.id, type: t.type, amount: Number(t.amount), accountId: t.accountId, toAccountId: t.toAccountId, ...(t.personId ? { personId: String(t.personId) } : {}), ...(t.settleId ? { settleId: String(t.settleId) } : {}), ...(t.loanId ? { loanId: String(t.loanId), payId: String(t.payId || ''), regular: !!t.regular, extra: !!t.extra } : {}), ...(t.installId ? { installId: String(t.installId), idx: Number(t.idx) } : {}), category: t.category, date: t.date, time: /^\d{2}:\d{2}$/.test(t.time) ? t.time : '', note: String(t.note || ''), createdAt: t.createdAt || 0 });
  }
  const skipped = d.transactions.length - valid.size, cur = ledger.getState();
  const ok = confirm(`要用備份取代目前的資料嗎？\n\n目前：${cur.transactions.length} 筆記錄\n備份：${valid.size} 筆記錄${d.exportedAt ? `（匯出於 ${fmt(d.exportedAt)}）` : ''}${skipped ? `\n略過 ${skipped} 筆格式不正確的記錄` : ''}\n\n還原後，目前的資料會被覆蓋且無法復原。建議先匯出目前的資料。`);
  if (!ok) return;
  const budgets = Object.fromEntries(Object.entries(d.budgets || {}).filter(([, v]) => Number(v) > 0).map(([k, v]) => [k, Number(v)]));
  if (Array.isArray(d.recurring)) saveRecurring(d.recurring.filter(r => r && r.name && Number(r.amount) > 0));
  ledger.replaceState({ transactions: [...valid.values()], budgets, accounts: Array.isArray(d.accounts) ? d.accounts : [], people: Array.isArray(d.people) ? d.people : [], loans: Array.isArray(d.loans) ? d.loans : [], installs: Array.isArray(d.installs) ? d.installs : [], categories: d.categories && typeof d.categories === 'object' ? d.categories : undefined });
  alert(`已還原 ${valid.size} 筆記錄。`);
}

$('#btn-json').onclick = exportJSON;
$('#banner-btn').onclick = exportJSON;
$('#btn-csv').onclick = exportCSV;
$('#btn-cats').onclick = () => { setTab('stats'); ledger.openCategoryManager(); };
$('#file').onchange = async e => { const f = e.target.files[0]; e.target.value = ''; if (f) await restore(f); };

// ---------- 隱私模式 ----------
const eye = $('#eye');
function setHidden(v) {
  hidden = v; savePrefs(); ledger.setMasked(v);
  eye.setAttribute('aria-pressed', String(v)); eye.setAttribute('aria-label', v ? '顯示金額' : '隱藏金額');
  if (document.body.dataset.tab === 'analysis') drawAnalysis();
}
eye.onclick = () => setHidden(!hidden);
setHidden(hidden);
for (const [id, key] of [['#pv-start', 'hideOnStart'], ['#pv-leave', 'hideOnLeave']]) {
  $(id).checked = prefs[key];
  $(id).onchange = e => { prefs[key] = e.target.checked; savePrefs(); };
}
const onLeave = () => { if (prefs.hideOnLeave && !hidden) setHidden(true); };
document.addEventListener('visibilitychange', () => { if (document.hidden) onLeave(); });
addEventListener('pagehide', onLeave);

// ---------- 資產頁的隱藏金額開關（ledger.js 的 toggle-mask 按鈕會送這個事件） ----------
$('#app').addEventListener('ledger:mask-toggle', () => setHidden(!hidden));

// ---------- 設定頁「管理」：五個管理入口固定顯示，不會時有時無 ----------
const escHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function updateMgmtCounts() {
  const s = ledger.getState();
  $('#mgmt-accounts-n').textContent = s.accounts.length + ' 個';
  $('#mgmt-people-n').textContent = s.people.length + ' 個';
  $('#mgmt-loans-n').textContent = (s.loans.length + s.installs.length) + ' 個';
  const nb = Object.keys(s.budgets || {}).filter(k => k !== '__total__').length + (s.budgets && s.budgets['__total__'] ? 1 : 0);
  $('#mgmt-budget-n').textContent = nb ? nb + ' 項' : '未設定';
  $('#mgmt-notes-n').textContent = ledger.listNotes().length + ' 個';
}
$('#mgmt-accounts').onclick = () => { setTab('accounts'); ledger.setAccountsView('acc'); };
$('#mgmt-people').onclick = () => { setTab('accounts'); ledger.setAccountsView('ppl'); };
$('#mgmt-loans').onclick = () => { setTab('accounts'); ledger.setAccountsView('loan'); };
$('#mgmt-budget').onclick = () => { setTab('stats'); ledger.openBudget(); };

// 常用備註管理：列出打過的備註與次數，可隱藏（不再建議）或恢復；不動任何記錄
let notesList = [];
function renderNotesMgmt() {
  const box = $('#notes-mgmt');
  notesList = ledger.listNotes();
  box.hidden = false;
  box.innerHTML = notesList.length
    ? '<ul class="ledger__catlist">' + notesList.map((n, i) => `<li><span>${escHtml(n.note)} <small class="ledger__muted">×${n.count}${n.hidden ? ' · 已隱藏' : ''}</small></span><button type="button" class="ledger__link${n.hidden ? '' : ' ledger__link--danger'}" data-note-idx="${i}">${n.hidden ? '恢復' : '隱藏'}</button></li>`).join('') + '</ul>'
    : '<p class="note">還沒有常用備註。記帳時打過的備註會出現在這裡。</p>';
}
$('#notes-mgmt').addEventListener('click', e => {
  const b = e.target.closest('[data-note-idx]'); if (!b) return;
  const n = notesList[+b.dataset.noteIdx]; if (!n) return;
  ledger.hideNote(n.key, n.note, !n.hidden);
  renderNotesMgmt(); updateMgmtCounts();
});
$('#mgmt-notes').onclick = () => { const box = $('#notes-mgmt'); if (box.hidden) renderNotesMgmt(); else box.hidden = true; };

// ---------- 固定支出（本機範本，不會自動扣款） ----------
const RECUR_KEY = 'ledger:recurring', RECUR_DONE_KEY = 'ledger:recurringDone';
const loadRecurring = () => { try { const v = JSON.parse(localStorage.getItem(RECUR_KEY)); return Array.isArray(v) ? v.filter(r => r && r.name && Number(r.amount) > 0 && Number(r.day) >= 1 && Number(r.day) <= 31) : []; } catch { return []; } };
const saveRecurring = list => { try { localStorage.setItem(RECUR_KEY, JSON.stringify(list)); } catch {} };
const loadRecurDone = () => { try { return new Set(JSON.parse(localStorage.getItem(RECUR_DONE_KEY)) || []); } catch { return new Set(); } };
const saveRecurDone = set => { try { localStorage.setItem(RECUR_DONE_KEY, JSON.stringify([...set])); } catch {} };
const recurUid = () => (globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
function renderRecurringMgmt() {
  const box = $('#recurring-mgmt'), s = ledger.getState(), list = loadRecurring();
  box.innerHTML = (list.length ? '<ul class="ledger__catlist">' + list.map(r => `<li><span>${escHtml(r.name)} · 每月 ${r.day} 日 · ${nf.format(r.amount)}</span><button type="button" class="ledger__link ledger__link--danger" data-recur-del="${escHtml(r.id)}">刪除</button></li>`).join('') + '</ul>' : '<p class="note">還沒有固定支出。</p>') +
    `<form class="ledger__catadd" id="recur-add" novalidate style="flex-wrap:wrap">
      <input name="rname" type="text" maxlength="20" placeholder="名稱（例如：房租）" aria-label="固定支出名稱" autocomplete="off" style="flex:1 1 40%">
      <input name="ramount" type="number" min="0" step="any" inputmode="decimal" placeholder="金額" aria-label="金額" style="flex:1 1 30%">
      <input name="rday" type="number" min="1" max="31" inputmode="numeric" placeholder="每月幾日" aria-label="每月幾日" style="flex:1 1 25%">
      <select name="rcat" aria-label="分類" style="flex:1 1 40%;min-height:44px;border:0;background:var(--fill);border-radius:12px;color:var(--text);font:inherit">${s.categories.expense.map(c => `<option>${escHtml(c)}</option>`).join('')}</select>
      <select name="racc" aria-label="帳戶" style="flex:1 1 40%;min-height:44px;border:0;background:var(--fill);border-radius:12px;color:var(--text);font:inherit">${s.accounts.map(a => `<option value="${escHtml(a.id)}">${escHtml(a.name)}</option>`).join('')}</select>
      <button class="ledger__btn ledger__btn--primary" type="submit" style="flex:1 1 100%">新增固定支出</button>
    </form>`;
}
$('#recurring-mgmt').addEventListener('submit', e => {
  e.preventDefault();
  const f = e.target, name = f.rname.value.trim().slice(0, 20), amount = Math.round(Number(f.ramount.value) * 100) / 100, day = Math.round(Number(f.rday.value));
  if (!name || !(amount > 0) || !(day >= 1 && day <= 31)) return alert('請輸入名稱、金額（大於 0）與每月幾日（1～31）。');
  const list = loadRecurring();
  list.push({ id: recurUid(), name, amount, day, category: f.rcat.value, accountId: f.racc.value });
  saveRecurring(list); renderRecurringMgmt(); renderRecurringPending();
});
$('#recurring-mgmt').addEventListener('click', e => {
  const b = e.target.closest('[data-recur-del]'); if (!b) return;
  if (!confirm('刪除這筆固定支出？')) return;
  saveRecurring(loadRecurring().filter(r => r.id !== b.dataset.recurDel));
  renderRecurringMgmt(); renderRecurringPending();
});
function renderRecurringPending() {
  const box = $('#recurring-pending'); if (!box) return;
  const now = new Date(), ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const dim = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const done = loadRecurDone();
  const due = loadRecurring().filter(r => now.getDate() >= Math.min(r.day, dim) && !done.has(r.id + '@' + ym));
  if (!due.length) { box.innerHTML = ''; return; }
  box.innerHTML = '<div class="ledger__sec-head"><h3>固定支出待確認</h3></div><ul>' + due.map(r => `<li class="ledger__pend"><span>${escHtml(r.name)}<small class="ledger__muted">每月 ${r.day} 日 · ${escHtml(r.category)}</small></span><span class="ledger__num">${nf.format(r.amount)}</span><span style="display:flex;gap:8px"><button class="ledger__pay" type="button" data-recur-ok="${escHtml(r.id)}">確認記帳</button><button class="ledger__btn" type="button" data-recur-skip="${escHtml(r.id)}">跳過</button></span></li>`).join('') + '</ul><p class="ledger__hint">按「確認記帳」才會記成一筆支出，本月不會再提醒。</p>';
}
$('#recurring-pending').addEventListener('click', e => {
  const ok = e.target.closest('[data-recur-ok]'), skip = e.target.closest('[data-recur-skip]');
  const id = ok?.dataset.recurOk || skip?.dataset.recurSkip; if (!id) return;
  const r = loadRecurring().find(x => x.id === id); if (!r) return;
  const now = new Date(), ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  if (ok) {
    try { ledger.addTransaction({ type: 'expense', amount: r.amount, accountId: r.accountId, category: r.category, date: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`, time: '', note: r.name }); } catch (err) { return alert(err.message); }
  }
  const done = loadRecurDone(); done.add(id + '@' + ym); saveRecurDone(done);
  renderRecurringPending();
});
renderRecurringMgmt();

// ---------- PIN 鎖（本機簡易鎖） ----------
const PIN_KEY = 'ledger:pinHash';
async function hashPin(pin) {
  try {
    if (globalThis.crypto?.subtle) {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('ledger-pin:' + pin));
      return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {}
  let h = 0; for (const c of ('ledger-pin:' + pin)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return 'simple:' + h.toString(16);
}
function pinIsSet() { try { return !!localStorage.getItem(PIN_KEY); } catch { return false; } }
function updatePinStatus() { const el = $('#pin-status'); if (el) el.textContent = pinIsSet() ? '已設定 PIN 碼（開啟 App 時要先輸入）' : '尚未設定 PIN 碼'; }
// PIN 的回饋不用 alert()：在 iOS PWA／裝置瀏覽器實測 alert 沒跳出來，
// 用畫面上的 inline 訊息才一定看得到。
function setPinMsg(text, kind) {
  const el = $('#pin-msg'); if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('is-error', kind === 'error');
  el.classList.toggle('is-ok', kind === 'ok');
}
// PIN 的確認不用 confirm()：原生 confirm 在某些瀏覽器／自動化環境會被直接取消，
// 導致「移除」按了卻沒反應。做法和 ledger.js 刪除記錄用的自訂 <dialog> 一樣，
// 用 .ledger-confirm 的樣式（已在 app.css），按鈕直接 resolve，不依賴 close 事件。
let pinDlgEl = null, pinConfirmFinish = null;
function pinConfirm({ title = '確認', text = '', okText = '確定', danger = true } = {}) {
  if (!pinDlgEl) {
    pinDlgEl = document.createElement('dialog');
    pinDlgEl.className = 'ledger-confirm';
    pinDlgEl.innerHTML = '<h2></h2><p></p><button type="button" class="lc-go"></button><button type="button" class="lc-later">取消</button>';
    document.body.append(pinDlgEl);
    // Esc 或點 backdrop 關掉對話框也算取消，不要讓 promise 永遠等不到回應
    pinDlgEl.addEventListener('close', () => { if (pinConfirmFinish) pinConfirmFinish(false); });
  }
  if (pinDlgEl.open) { try { pinDlgEl.close(); } catch {} }
  pinDlgEl.querySelector('h2').textContent = title;
  pinDlgEl.querySelector('p').textContent = text;
  const go = pinDlgEl.querySelector('.lc-go');
  go.textContent = okText; go.classList.toggle('is-danger', !!danger);
  return new Promise(res => {
    let done = false;
    const finish = v => { if (done) return; done = true; pinConfirmFinish = null; try { pinDlgEl.close(); } catch {} res(v); };
    pinConfirmFinish = finish;
    go.onclick = () => finish(true);
    pinDlgEl.querySelector('.lc-later').onclick = () => finish(false);
    if (pinDlgEl.showModal) pinDlgEl.showModal(); else pinDlgEl.setAttribute('open', '');
  });
}
async function tryUnlock() {
  const v = $('#pin-input').value.trim();
  if (v.length !== 4) { $('#pin-error').textContent = '請輸入 4 位數 PIN 碼。'; return; }
  if ((await hashPin(v)) === localStorage.getItem(PIN_KEY)) {
    $('#pin-lock').hidden = true; $('#pin-input').value = ''; $('#pin-error').textContent = '';
  } else { $('#pin-error').textContent = 'PIN 碼不正確。'; $('#pin-input').value = ''; $('#pin-input').focus(); }
}
$('#pin-unlock').onclick = tryUnlock;
$('#pin-input').addEventListener('keydown', e => { if (e.key === 'Enter') tryUnlock(); });
async function setPin() {
  const v = $('#pin-new').value.trim();
  if (!/^\d{4}$/.test(v)) { setPinMsg('PIN 碼必須是 4 位數字，請重新輸入。', 'error'); $('#pin-new').focus(); return; }
  let hash;
  try { hash = await hashPin(v); } catch { setPinMsg('無法儲存 PIN 碼，請再試一次。', 'error'); return; }
  try { localStorage.setItem(PIN_KEY, hash); } catch { setPinMsg('無法儲存 PIN 碼，請再試一次。', 'error'); return; }
  $('#pin-new').value = ''; updatePinStatus(); setPinMsg('PIN 碼已設定。下次開啟 App 時要先輸入。', 'ok');
}
$('#pin-set').onclick = setPin;
$('#pin-new').addEventListener('keydown', e => { if (e.key === 'Enter') setPin(); });
$('#pin-remove').onclick = async () => {
  if (!pinIsSet()) { setPinMsg('目前沒有設定 PIN 碼。', 'error'); return; }
  if (!await pinConfirm({ title: '移除 PIN 鎖？', text: '移除後，開啟 App 就不再需要輸入 PIN 碼。', okText: '移除', danger: true })) return;
  try { localStorage.removeItem(PIN_KEY); } catch {}
  updatePinStatus(); setPinMsg('已移除 PIN 鎖。', 'ok');
};
$('#pin-forgot').onclick = async () => {
  if (!await pinConfirm({ title: '忘記 PIN 碼？', text: '忘記 PIN 碼只能清除全部資料後重設。確定要清除全部資料嗎？', okText: '清除全部資料', danger: true })) return;
  await wipeAll();
  try { localStorage.removeItem(PIN_KEY); } catch {}
  $('#pin-lock').hidden = true; updatePinStatus(); setPinMsg('已清除全部資料，PIN 鎖也已移除。', 'ok');
};
if (pinIsSet()) { $('#pin-lock').hidden = false; setTimeout(() => $('#pin-input').focus(), 100); }

// ---------- 清除全部資料 ----------
async function wipeAll() {
  ledger.replaceState({ transactions: [], budgets: {}, accounts: [], people: [], loans: [], installs: [], categories: undefined });
  try {
    localStorage.removeItem('ledger:noteHide');
    localStorage.removeItem(BACKUP_LATER_KEY);
    localStorage.removeItem(BANNER_DISMISS_KEY);
    localStorage.removeItem(RECUR_DONE_KEY);
    await meta.set('lastBackup', null);
  } catch {}
  renderRecurringMgmt(); renderRecurringPending(); refresh();
}
$('#btn-wipe').onclick = async () => {
  if (!confirm('確定要清除全部資料嗎？全部記錄、帳戶、分類、往來、貸款與預算都會被刪除，無法復原。清除前請先匯出 JSON 備份。')) return;
  if (!confirm('真的要全部清除嗎？這是最後一次確認。')) return;
  await wipeAll(); alert('已清除全部資料。');
};

// ---------- 外觀主題 ----------
// 新增主題：在 app.css 加一段 [data-theme="id"]，再在這裡加一行 [id, 名稱, [背景, 卡片, 主色]]
const THEMES = [
  ['dark', '經典黑', ['#0a0a0a', '#232323', '#3e6ae1']],
  ['sakura', '櫻花粉', ['#fff4f7', '#fde3ec', '#e8508a']],
  ['peach', '蜜桃牛奶', ['#fff6f1', '#ffe6dc', '#f2788f']],
  ['night-sakura', '夜櫻', ['#170d12', '#33202a', '#ff7eaa']],
  ['crimson', '暗夜紅', ['#110809', '#2c171a', '#e5383b']],
  ['chrome', '鉻銀', ['#0c0d0f', '#262a30', '#d3d8df']],
];
const THEME_KEY = 'ledger:theme', look = { theme: 'dark', accent: '', hearts: false, stars: false, y2k: false };
try { Object.assign(look, JSON.parse(localStorage.getItem(THEME_KEY))); } catch {}
if (!THEMES.some(t => t[0] === look.theme)) look.theme = 'dark';   // 拿掉的舊主題自動回到經典黑
// 主色：直接點色塊（iPhone 主畫面 App 裡的系統調色盤常常叫不出來）
const ACCENTS = ['#e5383b', '#ff6b81', '#e8508a', '#ff7eaa', '#f2788f', '#f5a524', '#ffd23f', '#a4161a', '#3e6ae1', '#5ac8fa', '#8b95a3', '#d3d8df', '#ffffff'];
const root = document.documentElement;
function applyLook() {
  root.dataset.theme = look.theme;
  if (look.accent) root.style.setProperty('--blue', look.accent); else root.style.removeProperty('--blue');
  document.body.classList.toggle('is-hearts', look.hearts);
  document.body.classList.toggle('is-stars', look.stars);
  document.body.classList.toggle('is-y2k', look.y2k);
  root.style.setProperty('--mark', JSON.stringify(' ' + (look.hearts ? '♡' : '') + (look.stars ? '☆' : '') + (look.y2k ? '★' : '')));
  const cs = getComputedStyle(root);
  document.querySelector('meta[name="theme-color"]').content = cs.getPropertyValue('--bg').trim();
  const cur = (look.accent || cs.getPropertyValue('--blue').trim()).toLowerCase();
  $('#accents').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.c === cur)));
  $('#themes').querySelectorAll('.theme').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.theme === look.theme)));
  $('#hearts').checked = look.hearts;
  $('#stars').checked = look.stars;
  $('#y2k').checked = look.y2k;
  try { localStorage.setItem(THEME_KEY, JSON.stringify(look)); } catch {}
}
$('#themes').innerHTML = THEMES.map(([id, name, [a, b, c]]) =>
  `<button class="theme" type="button" data-theme="${id}"><i aria-hidden="true"><b style="background:${a}"></b><b style="background:${b}"></b><b style="background:${c}"></b></i>${name}</button>`).join('');
$('#themes').onclick = e => { const b = e.target.closest('.theme'); if (b) { look.theme = b.dataset.theme; look.accent = ''; applyLook(); } };
$('#accents').innerHTML = ACCENTS.map(c => `<button type="button" data-c="${c}" style="background:${c}" aria-label="主色 ${c}"></button>`).join('');
$('#accents').onclick = e => { const b = e.target.closest('button'); if (b) { look.accent = b.dataset.c; applyLook(); } };
$('#accent-reset').onclick = () => { look.accent = ''; applyLook(); };
$('#hearts').onchange = e => { look.hearts = e.target.checked; applyLook(); };
$('#stars').onchange = e => { look.stars = e.target.checked; applyLook(); };
$('#y2k').onchange = e => { look.y2k = e.target.checked; applyLook(); };
applyLook();

// ---------- 離線 ----------
// 有新版就自動套用：App 從背景切回來時也檢查一次；新版接手後自動重新整理（只在原本已經有舊版時才重整，第一次安裝不會）
if ('serviceWorker' in navigator) {
  const hadSW = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadSW && !reloaded) { reloaded = true; location.reload(); } });
  addEventListener('load', () => navigator.serviceWorker.register('./service-worker.js').then(reg => {
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
  }));
}
