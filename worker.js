// 統合アプリ（tougouban48）Worker
// - 静的ファイル（Claude用/）の配信（/api/ 以外は、そのまま静的ファイルが返る）
// - 「文章の編集」を保存する API（Cloudflare KV）
//
// 【データの考え方】
//  KVの 'tougouban-text-overrides' に、編集した文章だけを1つのキーで保存している。
//   { "<辞書の場所を表すキー>": "編集後の文章", ... }
//  元の文章はコード（index.html）の中に残っているので、ここから消せば元に戻る。
//
// 【事故防止の仕組み】
//  1. 書き込みの直前に、いまの内容を自動でバックアップする（直近30件）
//  2. 追加・更新・削除は「1か所単位の操作」（/api/texts/set, /api/texts/reset）で行い、
//     古い全体データで丸ごと上書きしてしまう事故が起きないようにする
//
// 認証なし。誰でも読み書きできる共有データベース（友達データ帳と同じ考え方）。
// KVは友達データ帳と同じ名前空間を使うが、キー名が別なので互いに影響しない。
//
// 【API】
//  GET  /api/texts          … 編集した文章の一覧  { items: { key: text, ... }, updatedAt }
//  POST /api/texts/set      … 追加・更新。body: { items: { key: text, ... } }
//  POST /api/texts/reset    … 元に戻す。body: { keys: [key, ...] }  または { all: true }
//  GET  /api/texts/backups  … バックアップ一覧
//  POST /api/texts/restore  … バックアップから復元。body: { key: "..." }
//
// 【AI鑑定文のマーカー】（ハウスパネルの「✨ AI鑑定」に引いたマーカー）
//  鑑定文の組み合わせごとに、KVの別々のキー（'tougouban-mark:<key>'）で保存する。
//  1件ずつ独立しているので、ほかのマーカーを巻き込んで上書きすることがない。
//  書き込みの直前の内容は 'tougouban-mark-prev:<key>' に1世代だけ残す。
//  GET  /api/marks?key=K    … { marks: [...], updatedAt }
//  POST /api/marks/set      … body: { key, marks: [{i,s,e,c,t}, ...] }（marks が空ならマーカーを削除）
//
// 【マイラベル】（自分で作るラベルと、パネルに足した項目。1つのキーに全部入れる）
//  GET  /api/labels         … { data, updatedAt }（まだ無ければ data は null）
//  POST /api/labels/set     … body: { data, base }。base は直前に読んだ updatedAt。
//                             別の端末が先に更新していたら 409（古い内容での上書き事故を防ぐ）
//  書き込みの直前の内容は、日時つきのバックアップに残す（直近20件）
//
// 【人の切り替えリスト】（統合アプリの「👤 人を切り替える」のタブ。1つのキーに全部入れる）
//  GET  /api/people         … { data: { list: [...], cfg: { rows: [段1の名前, 段2の名前, 段3の名前] } }, updatedAt }（まだ無ければ data は null）
//                             list の各人は row（0=1段目, 1=2段目, 2=3段目）を持つ
//  POST /api/people/set     … body: { list, cfg, base }。base は直前に読んだ updatedAt。
//                             別の端末が先に更新していたら 409（クライアントが読み直して、自分の操作をやり直す）
//  書き込みの直前の内容は、日時つきのバックアップに残す（直近20件）

const KV_KEY = 'tougouban-text-overrides';
const BACKUP_PREFIX = 'tougouban-text-overrides-backup-';
const MAX_BACKUPS = 30;
const MAX_TEXT_LENGTH = 20000;   // 1か所あたりの文字数の上限
const MAX_ITEMS = 5000;          // 編集できる箇所数の上限
const MARK_PREFIX = 'tougouban-mark:';
const MARK_PREV_PREFIX = 'tougouban-mark-prev:';
const MAX_MARKS = 200;          // 1つの鑑定文に引けるマーカー数の上限

const LABELS_KEY = 'tougouban-custom-labels';
const LABELS_BACKUP_PREFIX = 'tougouban-custom-labels-backup-';
const MAX_LABEL_BACKUPS = 20;
const LABEL_BINDS = ['kan', 'hensei', 'nicchu', 'person'];

const PEOPLE_KEY = 'tougouban-people-switch';
const PEOPLE_BACKUP_PREFIX = 'tougouban-people-switch-backup-';
const MAX_PEOPLE_BACKUPS = 20;
const MAX_PEOPLE = 100;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

class BadRequest extends Error {}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
    },
  });
}

/* ---------- KVの読み書き ---------- */

async function readItems(env) {
  const raw = await env.TEXT_KV.get(KV_KEY);
  if (!raw) return { items: {}, raw: null };
  const obj = JSON.parse(raw);
  const items = obj && typeof obj === 'object' && obj.items && typeof obj.items === 'object' ? obj.items : {};
  return { items, raw };
}

async function writeItems(env, items, prevRaw) {
  if (Object.keys(items).length > MAX_ITEMS) {
    throw new BadRequest('編集した箇所が多すぎます（上限 ' + MAX_ITEMS + '）');
  }
  const body = JSON.stringify({ items, updatedAt: new Date().toISOString() });
  await backupBeforeWrite(env, prevRaw);
  await env.TEXT_KV.put(KV_KEY, body);
  return JSON.parse(body);
}

async function listKeys(env, prefix) {
  const out = [];
  let cursor;
  do {
    const res = await env.TEXT_KV.list({ prefix, cursor });
    out.push(...res.keys);
    cursor = res.list_complete ? undefined : res.cursor;
  } while (cursor);
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}

async function backupBeforeWrite(env, prevRaw) {
  if (!prevRaw) return;
  const existing = await listKeys(env, BACKUP_PREFIX);
  if (existing.length) {
    const last = await env.TEXT_KV.get(existing[existing.length - 1].name);
    if (last === prevRaw) return;   // 直近のバックアップと同じなら作らない
  }
  const name = BACKUP_PREFIX + new Date().toISOString().replace(/[:.]/g, '-');
  await env.TEXT_KV.put(name, prevRaw);
  const excess = existing.length + 1 - MAX_BACKUPS;
  for (let i = 0; i < excess; i++) {
    await env.TEXT_KV.delete(existing[i].name);
  }
}

/* ---------- 入力チェック ---------- */

async function readBody(request) {
  try {
    return await request.json();
  } catch (e) {
    throw new BadRequest('JSONとして読み取れません');
  }
}

function validateItems(items) {
  if (!items || typeof items !== 'object' || Array.isArray(items)) {
    throw new BadRequest('items は { キー: 文章 } の形で送ってください');
  }
  const keys = Object.keys(items);
  if (!keys.length) throw new BadRequest('items が空です');
  keys.forEach(function (k) {
    if (!k || k.length > 500) throw new BadRequest('キーが不正です');
    if (typeof items[k] !== 'string') throw new BadRequest('文章は文字列で送ってください');
    if (items[k].length > MAX_TEXT_LENGTH) throw new BadRequest('文章が長すぎます（上限 ' + MAX_TEXT_LENGTH + ' 文字）');
  });
}

function validateMarkKey(key) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(key)) {
    throw new BadRequest('key が不正です');
  }
}

function validateMarks(marks) {
  if (!Array.isArray(marks)) throw new BadRequest('marks は配列で送ってください');
  if (marks.length > MAX_MARKS) throw new BadRequest('マーカーが多すぎます（上限 ' + MAX_MARKS + '）');
  return marks.map(function (m) {
    if (!m || typeof m !== 'object') throw new BadRequest('marks の形が不正です');
    const i = m.i, s = m.s, e = m.e;
    if (!Number.isInteger(i) || !Number.isInteger(s) || !Number.isInteger(e) || i < 0 || s < 0 || e <= s) {
      throw new BadRequest('marks の位置が不正です');
    }
    if (typeof m.c !== 'string' || m.c.length > 8) throw new BadRequest('marks の色が不正です');
    if (typeof m.t !== 'string' || m.t.length > 2000) throw new BadRequest('marks の文字が不正です');
    return { i: i, s: s, e: e, c: m.c, t: m.t };
  });
}


function validateLabelsData(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new BadRequest('data の形が不正です');
  if (!Array.isArray(d.labels) || d.labels.length > 50) throw new BadRequest('ラベルは50個までです');
  const ids = {};
  d.labels.forEach(function (L) {
    if (!L || typeof L !== 'object') throw new BadRequest('ラベルの形が不正です');
    if (typeof L.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(L.id) || ids[L.id]) throw new BadRequest('ラベルのIDが不正です');
    ids[L.id] = 1;
    if (typeof L.name !== 'string' || !L.name.trim() || L.name.length > 40) throw new BadRequest('ラベル名は1〜40文字にしてください');
    if (LABEL_BINDS.indexOf(L.bind) === -1) throw new BadRequest('結びつけの種類が不正です');
    if (typeof L.color !== 'number' || !Number.isInteger(L.color) || L.color < 0 || L.color > 9) throw new BadRequest('色が不正です');
    if (!L.texts || typeof L.texts !== 'object' || Array.isArray(L.texts)) throw new BadRequest('texts の形が不正です');
    const keys = Object.keys(L.texts);
    if (keys.length > 400) throw new BadRequest('1つのラベルに書ける文章は400件までです');
    keys.forEach(function (k) {
      if (!k || k.length > 60) throw new BadRequest('キーが不正です');
      if (typeof L.texts[k] !== 'string' || L.texts[k].length > MAX_TEXT_LENGTH) throw new BadRequest('文章が不正か長すぎます');
    });
  });
  const ex = d.extras;
  if (!ex || typeof ex !== 'object' || Array.isArray(ex)) throw new BadRequest('extras の形が不正です');
  const pkeys = Object.keys(ex);
  if (pkeys.length > 500) throw new BadRequest('項目を足したパネルが多すぎます');
  pkeys.forEach(function (k) {
    if (!k || k.length > 200) throw new BadRequest('パネルのキーが不正です');
    const arr = ex[k];
    if (!Array.isArray(arr) || arr.length > 30) throw new BadRequest('1つのパネルに足せる項目は30個までです');
    arr.forEach(function (it) {
      if (!it || typeof it !== 'object') throw new BadRequest('項目の形が不正です');
      if (typeof it.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(it.id)) throw new BadRequest('項目のIDが不正です');
      if (it.type !== 'sec' && it.type !== 'tab') throw new BadRequest('項目の種類が不正です');
      if (typeof it.title !== 'string' || !it.title.trim() || it.title.length > 60) throw new BadRequest('見出しは1〜60文字にしてください');
      if (typeof it.text !== 'string' || it.text.length > MAX_TEXT_LENGTH) throw new BadRequest('文章が不正か長すぎます');
    });
  });
  const ch = d.chips == null ? {} : d.chips;
  if (typeof ch !== 'object' || Array.isArray(ch)) throw new BadRequest('chips の形が不正です');
  const ckeys = Object.keys(ch);
  if (ckeys.length > 1500) throw new BadRequest('チップを足した場所が多すぎます');
  ckeys.forEach(function (k) {
    if (!k || k.length > 260) throw new BadRequest('チップの場所のキーが不正です');
    const arr = ch[k];
    if (!Array.isArray(arr) || arr.length > 40) throw new BadRequest('1か所に足せる数は40個までです');
    arr.forEach(function (it) {
      if (!it || typeof it !== 'object') throw new BadRequest('チップの形が不正です');
      if (typeof it.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(it.id)) throw new BadRequest('チップのIDが不正です');
      if (it.tone != null && ['pos', 'neg', 'neu'].indexOf(it.tone) < 0) throw new BadRequest('言葉の色の種類が不正です');
      const isP = /\|p$/.test(k);
      if (typeof it.text !== 'string' || !it.text.trim() || it.text.length > (isP ? 400 : 40)) throw new BadRequest(isP ? '文章は1〜400文字にしてください' : 'チップの言葉は1〜40文字にしてください');
    });
  });
  const co = d.colors == null ? {} : d.colors;
  if (typeof co !== 'object' || Array.isArray(co)) throw new BadRequest('colors の形が不正です');
  const cokeys = Object.keys(co);
  if (cokeys.length > 3000) throw new BadRequest('色を付けたチップが多すぎます');
  cokeys.forEach(function (k) {
    if (!k || k.length > 320) throw new BadRequest('色のキーが不正です');
    if (!Number.isInteger(co[k]) || co[k] < 0 || co[k] > 9) throw new BadRequest('色の番号が不正です');
  });
  const hd = d.hidden == null ? {} : d.hidden;
  if (typeof hd !== 'object' || Array.isArray(hd)) throw new BadRequest('hidden の形が不正です');
  const hkeys = Object.keys(hd);
  if (hkeys.length > 3000) throw new BadRequest('削除したチップが多すぎます');
  hkeys.forEach(function (k) {
    if (!k || k.length > 320) throw new BadRequest('削除のキーが不正です');
    if (hd[k] !== 1) throw new BadRequest('削除の値が不正です');
  });
  if (JSON.stringify(d).length > 900000) throw new BadRequest('データが大きすぎます');
  return { v: 1, labels: d.labels, extras: ex, chips: ch, colors: co, hidden: hd };
}

function validatePeopleList(list) {
  if (!Array.isArray(list)) throw new BadRequest('list は配列で送ってください');
  if (list.length > MAX_PEOPLE) throw new BadRequest('切り替えリストは ' + MAX_PEOPLE + ' 人までです');
  const ids = {};
  const str = function (v, max, what) {
    if (v == null) return '';
    if (typeof v !== 'string' || v.length > max) throw new BadRequest(what + 'が不正です');
    return v;
  };
  return list.map(function (p) {
    if (!p || typeof p !== 'object') throw new BadRequest('人の形が不正です');
    if (typeof p.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(p.id) || ids[p.id]) throw new BadRequest('人のIDが不正です');
    ids[p.id] = 1;
    if (p.src !== 'friend' && p.src !== 'manual') throw new BadRequest('人の種類が不正です');
    return {
      id: p.id, src: p.src,
      name: str(p.name, 60, '名前'),
      fid: str(p.fid, 60, '友達ID'),
      date: str(p.date, 20, '生年月日'),
      time: str(p.time, 10, '時刻'),
      place: str(p.place, 60, '出生地'),
      text: str(p.text, 100, '入力'),
      row: (p.row === 1) ? 1 : ((p.row === 2) ? 2 : 0),
      mark: (p.mark === '\u2600\uFE0F' || p.mark === '\uD83C\uDF19' || p.mark === '\u2753') ? p.mark : '',
    };
  });
}

/* 人の切り替えタブの「段の名前」（2段ぶん）。無い／不正なときは空の名前にする */
function validatePeopleCfg(cfg) {
  const rows = (cfg && Array.isArray(cfg.rows)) ? cfg.rows : [];
  const one = function (v) { return (typeof v === 'string') ? v.slice(0, 20) : ''; };
  const marks = {};
  if (cfg && cfg.marks && typeof cfg.marks === 'object' && !Array.isArray(cfg.marks)) {
    let n = 0;
    for (const k of Object.keys(cfg.marks)) {
      const v = cfg.marks[k];
      if (n >= 300 || k.length > 60) continue;
      if (v === '\u2600\uFE0F' || v === '\uD83C\uDF19' || v === '\u2753') { marks[k] = v; n++; }
    }
  }
  const pl = {};
  if (cfg && cfg.pl && typeof cfg.pl === 'object' && !Array.isArray(cfg.pl)) {
    let n = 0;
    for (const k of Object.keys(cfg.pl)) {
      if (n >= 300 || k.length > 60 || (cfg.pl[k] !== 1 && cfg.pl[k] !== 2)) continue;
      pl[k] = cfg.pl[k]; n++;
    }
  }
  return { rows: [one(rows[0]), one(rows[1]), one(rows[2])], marks, pl };
}

/* ---------- ルーティング ---------- */

async function handleApi(request, env, url) {
  if (!env.TEXT_KV) {
    return json({ error: 'KV（TEXT_KV）が接続されていません' }, 500);
  }
  const path = url.pathname.replace(/\/+$/, '');
  const method = request.method;

  if (path === '/api/texts' && method === 'GET') {
    const cur = await readItems(env);
    const parsed = cur.raw ? JSON.parse(cur.raw) : {};
    return json({ items: cur.items, updatedAt: parsed.updatedAt || null });
  }

  if (path === '/api/texts/set' && method === 'POST') {
    const body = await readBody(request);
    validateItems(body.items);
    const cur = await readItems(env);
    const next = Object.assign({}, cur.items, body.items);
    const saved = await writeItems(env, next, cur.raw);
    return json({ ok: true, count: Object.keys(saved.items).length, updatedAt: saved.updatedAt });
  }

  if (path === '/api/texts/reset' && method === 'POST') {
    const body = await readBody(request);
    const cur = await readItems(env);
    let next;
    if (body.all === true) {
      next = {};
    } else if (Array.isArray(body.keys) && body.keys.length) {
      next = Object.assign({}, cur.items);
      body.keys.forEach(function (k) { delete next[k]; });
    } else {
      throw new BadRequest('keys（配列）か all:true を送ってください');
    }
    const saved = await writeItems(env, next, cur.raw);
    return json({ ok: true, count: Object.keys(saved.items).length, updatedAt: saved.updatedAt });
  }

  if (path === '/api/marks' && method === 'GET') {
    const key = url.searchParams.get('key') || '';
    validateMarkKey(key);
    const raw = await env.TEXT_KV.get(MARK_PREFIX + key);
    if (!raw) return json({ marks: [], updatedAt: null });
    const obj = JSON.parse(raw);
    return json({ marks: obj.marks || [], updatedAt: obj.updatedAt || null });
  }

  if (path === '/api/marks/set' && method === 'POST') {
    const body = await readBody(request);
    validateMarkKey(body.key);
    const marks = validateMarks(body.marks);
    const kvKey = MARK_PREFIX + body.key;
    const prev = await env.TEXT_KV.get(kvKey);
    if (prev) await env.TEXT_KV.put(MARK_PREV_PREFIX + body.key, prev);
    if (!marks.length) {
      await env.TEXT_KV.delete(kvKey);
      return json({ ok: true, count: 0 });
    }
    const updatedAt = new Date().toISOString();
    await env.TEXT_KV.put(kvKey, JSON.stringify({ marks, updatedAt }));
    return json({ ok: true, count: marks.length, updatedAt });
  }

  if (path === '/api/labels' && method === 'GET') {
    const raw = await env.TEXT_KV.get(LABELS_KEY);
    if (!raw) return json({ data: null, updatedAt: null });
    const obj = JSON.parse(raw);
    return json({ data: obj.data, updatedAt: obj.updatedAt });
  }

  if (path === '/api/labels/set' && method === 'POST') {
    const body = await readBody(request);
    const data = validateLabelsData(body.data);
    const raw = await env.TEXT_KV.get(LABELS_KEY);
    if (raw) {
      const cur = JSON.parse(raw);
      if ((body.base || null) !== (cur.updatedAt || null)) {
        return json({ error: 'conflict', updatedAt: cur.updatedAt }, 409);
      }
      const existing = await listKeys(env, LABELS_BACKUP_PREFIX);
      const name = LABELS_BACKUP_PREFIX + new Date().toISOString().replace(/[:.]/g, '-');
      await env.TEXT_KV.put(name, raw);
      const excess = existing.length + 1 - MAX_LABEL_BACKUPS;
      for (let i = 0; i < excess; i++) {
        await env.TEXT_KV.delete(existing[i].name);
      }
    } else if (body.base) {
      return json({ error: 'conflict', updatedAt: null }, 409);
    }
    const updatedAt = new Date().toISOString();
    await env.TEXT_KV.put(LABELS_KEY, JSON.stringify({ data, updatedAt }));
    return json({ ok: true, updatedAt });
  }

  if (path === '/api/people' && method === 'GET') {
    const raw = await env.TEXT_KV.get(PEOPLE_KEY);
    if (!raw) return json({ data: null, updatedAt: null });
    const obj = JSON.parse(raw);
    return json({ data: { list: obj.list || [], cfg: obj.cfg || null }, updatedAt: obj.updatedAt || null });
  }

  if (path === '/api/people/set' && method === 'POST') {
    const body = await readBody(request);
    const list = validatePeopleList(body.list);
    const cfg = validatePeopleCfg(body.cfg);
    const raw = await env.TEXT_KV.get(PEOPLE_KEY);
    if (raw) {
      const cur = JSON.parse(raw);
      if ((body.base || null) !== (cur.updatedAt || null)) {
        return json({ error: 'conflict', updatedAt: cur.updatedAt || null }, 409);
      }
      const existing = await listKeys(env, PEOPLE_BACKUP_PREFIX);
      const name = PEOPLE_BACKUP_PREFIX + new Date().toISOString().replace(/[:.]/g, '-');
      await env.TEXT_KV.put(name, raw);
      const excess = existing.length + 1 - MAX_PEOPLE_BACKUPS;
      for (let i = 0; i < excess; i++) {
        await env.TEXT_KV.delete(existing[i].name);
      }
    } else if (body.base) {
      return json({ error: 'conflict', updatedAt: null }, 409);
    }
    const updatedAt = new Date().toISOString();
    await env.TEXT_KV.put(PEOPLE_KEY, JSON.stringify({ list, cfg, updatedAt }));
    return json({ ok: true, updatedAt });
  }

  if (path === '/api/texts/backups' && method === 'GET') {
    const keys = await listKeys(env, BACKUP_PREFIX);
    return json({ backups: keys.map(function (k) { return k.name; }).reverse() });
  }

  if (path === '/api/texts/restore' && method === 'POST') {
    const body = await readBody(request);
    if (!body.key || String(body.key).indexOf(BACKUP_PREFIX) !== 0) {
      throw new BadRequest('バックアップのキーが不正です');
    }
    const raw = await env.TEXT_KV.get(body.key);
    if (!raw) throw new BadRequest('そのバックアップは見つかりません');
    const cur = await readItems(env);
    await backupBeforeWrite(env, cur.raw);
    await env.TEXT_KV.put(KV_KEY, raw);
    return json({ ok: true });
  }

  return json({ error: 'not found' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) {
      // 念のため。通常は run_worker_first の設定で /api/ 以外はここに来ない
      return env.ASSETS.fetch(request);
    }
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    try {
      return await handleApi(request, env, url);
    } catch (e) {
      if (e instanceof BadRequest) return json({ error: e.message }, 400);
      return json({ error: 'サーバーでエラーが起きました', detail: String(e && e.message || e) }, 500);
    }
  },
};
