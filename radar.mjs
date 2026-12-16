// Радар веток Threads: находит посты, которые набирают в первые два часа, и шлёт тебе в Telegram.
//
//   node radar.mjs login     один раз: откроется окно браузера, входишь в Threads сам, окно закрыть
//   node radar.mjs scan      один обход (его запускает планировщик каждые 15 минут)
//   node radar.mjs test      проверить, что сообщение доходит в Telegram
//   node radar.mjs dry       обход без отправки: напечатать, что ушло бы
//
// Как устроено. У радара свой браузер и своя папка профиля (profile/), в ней сохраняется вход в Threads.
// Он только читает: открывает поиск по списку слов (вкладка «Топ») и ленту, считывает со страницы возраст поста,
// лайки и ответы. Ничего не лайкает, не пишет и не подписывается. Внутренние адреса Threads не вызывает.
// Между обходами помнит, что уже видел (state.json), и считает прирост лайков.
// Отправка идёт через твоего Telegram-бота: токен и номер чата лежат в .env рядом.
//
// Правило отбора выведено из 278 ответов автора за 05–14.12.2026: все 10 ответов с 10+ лайками были
// в ветках от 100 лайков, 8 из 10 в ветках от 500. В ветках до 100 лайков (164 ответа) не выстрелил ни один.
// Поэтому радар ждёт не «свежий пост», а «свежий пост, который уже летит».
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
if (!existsSync(join(HERE, 'config.json'))) { console.error('Нет config.json. Скопируй config.example.json в config.json и впиши свои слова поиска.'); process.exit(2); }
const CFG = JSON.parse(readFileSync(join(HERE, 'config.json'), 'utf8'));
// Playwright берём из этой папки (npm install). Если он уже стоит в другом месте, путь можно задать в config.json.
const { chromium } = createRequire(CFG.playwrightDir || join(HERE, 'package.json'))('playwright');
const CHROME = CFG.chromePath || undefined;
const STATE_FILE = join(HERE, 'state.json');
const LOG = join(HERE, 'radar.log');
const mode = process.argv[2] || 'scan';

const log = (s) => { const line = `${new Date().toISOString().slice(0, 19)} ${s}`; console.log(line); try { writeFileSync(LOG, line + '\n', { flag: 'a' }); } catch {} };

function readEnv(file) {
  const env = {};
  if (!existsSync(file)) return env;
  for (const l of readFileSync(file, 'utf8').split(/\r?\n/)) { const m = l.match(/^([A-Z_]+)=(.*)$/); if (m) env[m[1]] = m[2].trim(); }
  return env;
}
/** Отправка в Telegram. Обычный путь: свой бот, ключи в .env рядом. Запасной: свой сервер-посредник (relay в config.json). */
async function send(text) {
  const env = readEnv(join(HERE, '.env'));
  if (env.TG_BOT_TOKEN && env.TG_CHAT_ID) {
    const r = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text, disable_web_page_preview: true }) });
    return r.ok;
  }
  // свой сервер-посредник, если Telegram с компьютера напрямую недоступен: настройки в config.json, поле relay
  if (CFG.relay) {
    const rel = readEnv(CFG.relay.envFile);
    const r = await fetch(rel[CFG.relay.urlVar] + CFG.relay.path, { method: 'POST', headers: { 'Content-Type': 'application/json', [CFG.relay.keyHeader]: rel[CFG.relay.keyVar] }, body: JSON.stringify({ text }) });
    return r.ok;
  }
  console.error('Некуда отправлять: впиши TG_BOT_TOKEN и TG_CHAT_ID в .env');
  return false;
}

// выполняется на странице: собрать видимые посты
const GRAB = async (rounds) => {
  const num = (s) => { s = (s || '').replace(/\s/g, '').replace(',', '.').toLowerCase(); const m = s.match(/([\d.]+)(тыс|k|млн|m)?/); if (!m) return 0; let v = parseFloat(m[1]); if (m[2] === 'тыс' || m[2] === 'k') v *= 1000; if (m[2] === 'млн' || m[2] === 'm') v *= 1e6; return Math.round(v); };
  const out = {};
  const take = () => {
    for (const t of document.querySelectorAll('time[datetime]')) {
      const a = t.closest('a[href*="/post/"]');
      if (!a) continue;
      const url = a.getAttribute('href').split('?')[0];
      let box = t;
      for (let i = 0; i < 20; i++) { const p = box.parentElement; if (!p || p.querySelectorAll('time[datetime]').length > 1) break; box = p; }
      let l = 0, r = 0;
      for (const b of box.querySelectorAll('[role="button"]')) {
        let x = (b.textContent || '').trim();
        // счётчик в момент смены числа держит старое и новое значение по цифре («3 9 4 0» это 39 и 40): берём новое
        const tok = (b.innerText || '').trim().split(/\s+/);
        if (tok.length >= 2 && tok.length % 2 === 0 && tok.every((d) => /^\d$/.test(d))) x = x.replace(/[\d\s]+$/, '') + tok.slice(tok.length / 2).join('');
        if (/^(Поставить|Не нравится|Like|Unlike)/.test(x)) l = num(x.replace(/^[^\d]*/, '')); else if (/^(Ответ|Reply)/.test(x)) r = num(x.replace(/^[^\d]*/, ''));
      }
      out[url] = { u: url, at: t.getAttribute('datetime'), l, r, t: (box.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 400) };
    }
  };
  for (let i = 0; i < rounds; i++) { take(); window.scrollBy(0, 3200); await new Promise((r) => setTimeout(r, 900 + Math.random() * 500)); }
  take();
  return Object.values(out);
};

/** Подсказка, с чем заходить в ветку: по словам поста выбирается твой опыт из config.json. Это не текст ответа. */
// слово должно начинаться с начала слова в тексте, иначе «ии» находится внутри «организации»
const hasWord = (low, w) => new RegExp('(^|[^a-zа-яё])' + w + (w.length <= 3 ? '($|[^a-zа-яё])' : ''), 'i').test(low);
function hint(text) {
  const low = text.toLowerCase();
  const found = CFG.angles.filter((a) => a.words.some((w) => hasWord(low, w))).slice(0, 2).map((a) => a.say);
  return found.length ? found.join(' Или: ') : CFG.defaultAngle;
}
/** Пост по теме: в тексте есть слово из topicWords или из подсказок angles. Без этого лента шлёт котиков и снег. */
function onTopic(text) {
  if (!CFG.topicWords?.length) return true;
  const low = text.toLowerCase();
  return [...CFG.topicWords, ...CFG.angles.flatMap((a) => a.words)].some((w) => hasWord(low, w));
}

function pick(p, prev, now) {
  const ageMin = (now - new Date(p.at)) / 60000;
  if (ageMin < 5 || ageMin > CFG.maxAgeMin) return null;
  if (p.u.includes(`/@${CFG.me}/`)) return null;
  if (CFG.skipWords.some((w) => p.t.toLowerCase().includes(w))) return null;
  if (p.r > p.l * 3 && p.r > 60) return null; // ветка-сборник: ответов втрое больше лайков, наш ответ утонет
  if (!onTopic(p.t)) return null;
  const perHour = p.l / (ageMin / 60);
  let growth = null;
  if (prev && prev.l != null) { const dt = (now - prev.seen) / 60000; if (dt >= 5) growth = (p.l - prev.l) / (dt / 60); }
  const flying = p.l >= CFG.minLikes && perHour >= CFG.minPerHour;
  const accelerating = growth != null && growth >= CFG.minGrowthPerHour && p.l >= CFG.minLikesIfGrowing;
  if (!flying && !accelerating) return null;
  return { ageMin: Math.round(ageMin), perHour: Math.round(perHour), growth: growth == null ? null : Math.round(growth) };
}

const ctx = await chromium.launchPersistentContext(join(HERE, 'profile'), {
  executablePath: CHROME, headless: mode !== 'login', viewport: { width: 1280, height: 900 }, locale: 'ru-RU',
});
const page = ctx.pages()[0] ?? (await ctx.newPage());

try {
  if (mode === 'login') {
    await page.goto('https://www.threads.com/login', { waitUntil: 'domcontentloaded' });
    log('Окно открыто. Войди в Threads и закрой окно. Пароль вводишь только ты.');
    await new Promise((r) => ctx.on('close', r));
    process.exit(0);
  }
  if (mode === 'test') {
    log('проверка Telegram: ' + ((await send('Радар веток Threads на связи. Это проверочное сообщение.')) ? 'доставлено' : 'НЕ доставлено'));
    await ctx.close();
    process.exit(0);
  }

  await page.goto('https://www.threads.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3500);
  const loggedIn = await page.evaluate(() => !!document.querySelector('a[href="/search"], a[href*="/activity"], svg[aria-label="Создать"], svg[aria-label="Create"]') && !document.querySelector('a[href*="/login"]'));
  if (!loggedIn) {
    const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : { seen: {}, sent: {} };
    const day = new Date().toISOString().slice(0, 10);
    if (state.loginWarned !== day && mode === 'scan') { state.loginWarned = day; writeFileSync(STATE_FILE, JSON.stringify(state)); await send('Радар веток не видит входа в Threads. Запусти вход: в папке threads/radar команда node radar.mjs login.'); }
    log('нет входа в Threads, обход пропущен');
    await ctx.close();
    process.exit(3);
  }

  const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : { seen: {}, sent: {} };
  const now = Date.now();
  const all = {};
  const add = (list, src) => { for (const p of list) if (!all[p.u] || p.l > all[p.u].l) all[p.u] = { ...p, src }; };

  add(await page.evaluate(GRAB, CFG.feedRounds), 'лента');
  // за один обход берём часть слов по кругу: меньше запросов, ровнее нагрузка
  const start = (state.cursor ?? 0) % CFG.queries.length;
  const todo = Array.from({ length: Math.min(CFG.queriesPerScan, CFG.queries.length) }, (_, i) => CFG.queries[(start + i) % CFG.queries.length]);
  state.cursor = (start + todo.length) % CFG.queries.length;
  for (const q of todo) {
    await page.goto(`https://www.threads.com/search?q=${encodeURIComponent(q)}&serp_type=default`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2500 + Math.random() * 1500);
    add(await page.evaluate(GRAB, CFG.searchRounds), q);
  }

  // наблюдения на диск: по ним потом считаем, какие ранние цифры предсказывают взлёт
  if (mode === 'scan') {
    const dir = CFG.obsDir || join(HERE, 'data');
    mkdirSync(dir, { recursive: true });
    const rows = Object.values(all).filter((p) => (now - new Date(p.at)) / 60000 <= 1440).map((p) => JSON.stringify({ seen: new Date(now).toISOString(), u: p.u, at: p.at, l: p.l, r: p.r, src: p.src, t: p.t.slice(0, 200) }));
    if (rows.length) writeFileSync(join(dir, `obs-${new Date(now).toISOString().slice(0, 10)}.jsonl`), rows.join('\n') + '\n', { flag: 'a' });
  }

  const picked = [];
  for (const p of Object.values(all)) {
    const prev = state.seen[p.u];
    const why = pick(p, prev, now);
    state.seen[p.u] = { l: p.l, seen: now };
    if (why && !state.sent[p.u]) picked.push({ ...p, ...why });
  }
  picked.sort((a, b) => b.perHour - a.perHour);
  // не больше maxPerHour сообщений в час, чтобы радар не превращался в шум
  const lastHour = Object.values(state.sent).filter((t) => now - t < 3600e3).length;
  const out = picked.slice(0, Math.max(0, Math.min(CFG.maxPerScan, CFG.maxPerHour - lastHour)));
  for (const p of out) {
    const author = (p.u.match(/@([^/]+)/) || [])[1] || '';
    const body = p.t.replace(new RegExp('^' + author + '\\s*'), '').replace(/^\d+\s*(мин|ч|дн)\.?\s*/, '').replace(/(\s+[\d,.]+(\s*тыс\.?)?)+\s*$/, '').slice(0, 260);
    const text = [
      `Ветка летит: ${p.l} лайков за ${p.ageMin} мин (${p.perHour} в час)${p.growth != null ? `, сейчас +${p.growth} в час` : ''}, ответов ${p.r}`,
      '',
      `@${author}: ${body}`,
      '',
      `С чем зайти: ${hint(p.t)}`,
      '',
      `https://www.threads.com${p.u}`,
    ].join('\n');
    if (mode === 'dry') { console.log('\n' + text + '\n'); continue; }
    if (await send(text)) state.sent[p.u] = now;
  }
  // чистим память: посты старше суток больше не нужны
  for (const k of Object.keys(state.seen)) if (now - state.seen[k].seen > 86400e3) delete state.seen[k];
  for (const k of Object.keys(state.sent)) if (now - state.sent[k] > 3 * 86400e3) delete state.sent[k];
  if (mode !== 'dry') writeFileSync(STATE_FILE, JSON.stringify(state));
  const fresh = Object.values(all).filter((p) => (now - new Date(p.at)) / 60000 <= CFG.maxAgeMin).length;
  log(`обход: слова ${todo.join(', ')}; постов ${Object.keys(all).length}, моложе ${CFG.maxAgeMin} мин ${fresh}, подошло ${picked.length}, отправлено ${mode === 'dry' ? 0 : out.length}`);
} catch (e) {
  log('ошибка: ' + String(e).slice(0, 300));
  process.exitCode = 1;
} finally {
  await ctx.close().catch(() => {});
}
