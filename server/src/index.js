// Serveur multijoueur de Croco Casino : un Worker Cloudflare + un Durable Object (stockage SQLite).
// Le site reste sur GitHub Pages ; il se connecte ici en WebSocket quand js/config.js donne l'adresse.
import { DurableObject } from 'cloudflare:workers';
import { run, newPlayer, score, inventoryValue, stocksValue, readRouletteBets, readBet, GameError, money, GAMES, WELCOME_BONUS, activeBoost, addBoost, applyBoost, applySync, historyLabel, rpsOutcome, RPS_MOVES, RPS_MULT, GIF_MODES } from '../../js/engine/games.js';
import { newMarket, advance, setMarks, series, COMPANIES } from '../../js/engine/market.js';
import { timeTo } from '../../js/engine/crash.js';
import * as c4 from '../../js/engine/c4.js';
import { workDay, TASK_TYPES } from '../../js/engine/work.js';
import * as roulette from '../../js/engine/roulette.js';
import { view as bjView } from '../../js/engine/blackjack.js';
import { rng } from '../../js/engine/rng.js';
import caseData from '../../data/cases.json';
import { rarity } from '../../js/engine/cases.js';
const CASE_BY_ID = new Map(caseData.cases.map((c) => [c.id, c]));
// Parties jouées vite à la suite (moins de 5 s entre deux) : une seule ligne d'historique
const QUICK = { plinko: (n) => `Plinko : ${n} billes`, rps: (n) => `Chifoumi : ${n} parties` };

const BET_MS = 15000;   // durée des mises d'un tour de roulette
const SHOW_MS = 10000;  // affichage du résultat avant le tour suivant
const ROUND_MS = 30000;   // temps pour jouer une manche de chifoumi entre joueurs
const WIN_POINTS = 3;     // points pour gagner une partie de chifoumi
// Couleurs possibles pour sa carte au classement (sinon : couleur du rang)
// Plusieurs nuances par couleur, toutes différentes des couleurs de rang ; une couleur n'appartient qu'à un joueur
const CARD_COLORS = [
  '#8ab4ff', '#1e5bd8', '#6fd3ff', // bleus
  '#ffb3d9', '#c2187a', '#ff8fa3', // roses
  '#ffe066', '#ff8c1a', '#c99700', // jaunes et orange
  '#ff6b6b', '#a30d0d', '#ff4f1f', // rouges
  '#a8f07a', '#138a36', '#00c9a7', // verts
  '#c7a3ff', '#7a3dff', '#d94dff', // violets
  '#f0f0e6', '#9a9a90', // blanc et gris
];
// Classements secondaires : chacun a un titre, donné à celui qui est en tête
const BOARDS = [
  { key: 'win', label: 'Le plus gros gain en une seule partie', col: 'GAIN', title: 'Le Gros Coup', unit: 'eur' },
  { key: 'mult', label: 'Le plus gros multiplicateur gagné (×)', col: 'MULTI', title: 'Kamikaze', unit: 'x' },
  { key: 'rps', label: 'Parties de chifoumi gagnées', col: 'VICTOIRES', title: 'Maître Caillou', unit: 'n' },
  { key: 'tasks', label: 'Tâches de travail réussies', col: 'TÂCHES', title: 'Le Stagiaire', unit: 'n' },
  { key: 'stock', label: 'Argent gagné en revendant des actions', col: 'GAINS', title: 'Yomi Denzel', unit: 'eur' },
  { key: 'gifts', label: 'Argent dépensé en gifs', col: 'DÉPENSÉ', title: 'Sonion', unit: 'eur' },
  { key: 'parties', label: 'Nombre de parties jouées', col: 'PARTIES', title: 'The Gambler', unit: 'n' },
  { key: 'rare', label: 'L’objet le plus rare du casino (encore dans l’inventaire)', col: 'RARETÉ', title: 'Ich Ich', unit: 'rare' },
];
// Evergreen 2 : les jeux joués depuis la console, et la boutique VIP (prix en euros du site)
const DS_GAMES = ['slots', 'plinko', 'rps', 'blackjack', 'crash', 'cases', 'stocks', 'evergreen', 'c4'];
const DS_COSM = [
  { id: 'lunettes', nom: 'Lunettes de soleil', prix: 15 },
  { id: 'couronne', nom: 'Couronne de croco', prix: 30 },
  { id: 'chapeau', nom: 'Haut-de-forme doré', prix: 60 },
];
const NAME_RE = /^[\p{L}\p{N} _.\-]{2,16}$/u;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/health') return new Response('ok');
    if (url.pathname === '/admin') return adminRoute(request, env);
    if (url.pathname === '/gifs') return gifRoute(request, env, ctx, url);
    if (url.pathname === '/gifproxy') return gifProxyRoute(request, env, ctx, url);
    if (url.pathname === '/media' || url.pathname.startsWith('/media/')) return mediaRoute(request, env, url);
    if (url.pathname === '/ds') return dsRoute(request, env);
    if (url.pathname !== '/ws') return new Response('Croco Casino : rien ici.', { status: 404 });
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('WebSocket attendu', { status: 426 });
    const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const origin = request.headers.get('Origin') || '';
    if (allowed.length && !allowed.includes(origin)) return new Response('Origine refusée', { status: 403 });
    const stub = env.CASINO.get(env.CASINO.idFromName('main'));
    return stub.fetch(request);
  },
};

// Panneau admin : requêtes POST depuis admin.html, protégées par le secret ADMIN_KEY
function cors(request, env) {
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((x) => x.trim()).filter(Boolean);
  const origin = request.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': !allowed.length || allowed.includes(origin) ? origin || '*' : 'null',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
}
async function adminRoute(request, env) {
  const h = cors(request, env);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  if (request.method !== 'POST') return new Response('POST attendu', { status: 405, headers: h });
  const stub = env.CASINO.get(env.CASINO.idFromName('main'));
  const res = await stub.fetch(new Request('https://do/admin', { method: 'POST', body: await request.text() }));
  return new Response(res.body, { status: res.status, headers: { ...h, 'Content-Type': 'application/json' } });
}

// ---------- gifs : recherche Klipy (la clé reste sur le serveur, secret KLIPY_KEY) ----------
function json(status, obj, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { ...headers, 'Content-Type': 'application/json' } });
}
function getCors(request, env) { return { ...cors(request, env), 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' }; }
async function gifRoute(request, env, ctx, url) {
  const h = getCors(request, env);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  if (!env.KLIPY_KEY) return json(503, { error: 'Recherche de gifs pas encore configurée (secret KLIPY_KEY).' }, h);
  const q = String(url.searchParams.get('q') || '').trim().slice(0, 60);
  const page = Math.max(1, Math.min(50, parseInt(url.searchParams.get('page'), 10) || 1));
  const per = Math.max(1, Math.min(48, parseInt(url.searchParams.get('per'), 10) || 24));
  const cacheKey = new Request(`https://cache.croco/gifs?q=${encodeURIComponent(q.toLowerCase())}&page=${page}&per=${per}`);
  const cache = caches.default;
  let res = await cache.match(cacheKey);
  if (!res) {
    const qs = new URLSearchParams({ page: String(page), per_page: String(per), customer_id: 'croco-casino', locale: 'fr' });
    if (q) qs.set('q', q);
    const api = `https://api.klipy.com/api/v1/${encodeURIComponent(env.KLIPY_KEY)}/gifs/${q ? 'search' : 'trending'}?${qs}`;
    let data;
    try {
      const r = await fetch(api, { headers: { Accept: 'application/json' } });
      if (!r.ok) return json(502, { error: `Klipy ne répond pas (${r.status}).` }, h);
      data = await r.json();
    } catch { return json(502, { error: 'Klipy ne répond pas.' }, h); }
    res = json(200, klipyItems(data), { 'Cache-Control': 'public, max-age=1800' });
    ctx.waitUntil(cache.put(cacheKey, res.clone()));
  }
  return new Response(res.body, { status: res.status, headers: { ...h, 'Content-Type': 'application/json' } });
}
// Secours pour les réseaux qui bloquent les serveurs de gifs (wifi d'école…) : le gif passe par notre serveur.
// Seulement depuis des hébergeurs de gifs connus (pas un relais ouvert vers n'importe quel site), gardé un jour en cache.
const GIF_HOSTS = /(^|\.)(klipy\.com|tenor\.com|giphy\.com)$/;
async function gifProxyRoute(request, env, ctx, url) {
  const h = getCors(request, env);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  let src;
  try { src = new URL(String(url.searchParams.get('u') || '')); } catch { return json(400, { error: 'Lien invalide.' }, h); }
  if (src.protocol !== 'https:' || !GIF_HOSTS.test(src.hostname)) return json(403, { error: 'Hébergeur de gif non autorisé.' }, h);
  const cacheKey = new Request('https://cache.croco/gifproxy?u=' + encodeURIComponent(src.toString()));
  let res = await caches.default.match(cacheKey);
  if (!res) {
    let r;
    try { r = await fetch(src.toString(), { headers: { Accept: 'image/*,video/*' } }); } catch { return json(502, { error: 'Gif introuvable.' }, h); }
    const type = r.headers.get('Content-Type') || '';
    if (!r.ok || !/^(image|video)\//.test(type)) return json(502, { error: 'Gif introuvable.' }, h);
    res = new Response(r.body, { headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' } });
    ctx.waitUntil(caches.default.put(cacheKey, res.clone()));
  }
  return new Response(res.body, { status: 200, headers: { ...h, 'Content-Type': res.headers.get('Content-Type'), 'Cache-Control': 'public, max-age=86400' } });
}
// Réponse Klipy -> { items: [{ id, title, url, preview, w, h }], hasNext }. Lecture prudente : plusieurs formes possibles.
function klipyItems(d) {
  const box = d && typeof d.data === 'object' && d.data !== null ? d.data : d || {};
  const list = Array.isArray(box) ? box : Array.isArray(box.data) ? box.data : Array.isArray(d && d.results) ? d.results : [];
  const items = [];
  for (const it of list) {
    if (!it || typeof it !== 'object' || it.type === 'ad') continue;
    const f = it.file || it.files || it.media_formats || {};
    const find = (sizes, fmts) => {
      for (const sz of sizes) for (const fm of fmts) {
        const x = (f[sz] && f[sz][fm]) || (sz === fm ? f[fm] : null);
        if (x && x.url) return x;
      }
      return null;
    };
    const main = find(['md', 'hd', 'sm', 'gif', 'mediumgif'], ['gif', 'webp']) || find(['tinygif', 'nanogif'], ['tinygif', 'nanogif']);
    const prev = find(['sm', 'xs', 'md'], ['gif', 'webp']) || find(['tinygif'], ['tinygif']) || main;
    if (!main) continue;
    const dims = Array.isArray(main.dims) ? main.dims : [main.width, main.height];
    items.push({ id: String(it.id ?? it.slug ?? main.url), title: String(it.title || it.content_description || it.slug || 'gif').slice(0, 60),
      url: main.url, preview: prev.url, w: Number(dims[0]) || 0, h: Number(dims[1]) || 0 });
  }
  const out = { items, hasNext: box.has_next !== undefined ? !!box.has_next : items.length > 0 };
  if (!items.length && list.length) out.debug = Object.keys(list[0]); // forme inconnue : aide au diagnostic
  return out;
}
// Images importées depuis le téléphone : gardées dans le stockage du serveur
async function mediaRoute(request, env, url) {
  const h = getCors(request, env);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  const stub = env.CASINO.get(env.CASINO.idFromName('main'));
  if (request.method === 'POST' && url.pathname === '/media') {
    const type = request.headers.get('Content-Type') || '';
    if (!/^image\/(gif|png|jpeg|webp)$/.test(type)) return json(415, { error: 'Seulement des images (gif, png, jpg, webp).' }, h);
    const body = await request.arrayBuffer();
    if (body.byteLength > 1.5 * 1024 * 1024) return json(413, { error: 'Image trop lourde (1,5 Mo max).' }, h);
    const res = await stub.fetch(new Request('https://do/media', { method: 'POST', body, headers: { 'Content-Type': type } }));
    return new Response(res.body, { status: res.status, headers: { ...h, 'Content-Type': 'application/json' } });
  }
  if (request.method === 'GET') {
    const res = await stub.fetch(new Request('https://do' + url.pathname));
    return new Response(res.body, { status: res.status, headers: { ...h, 'Content-Type': res.headers.get('Content-Type') || 'text/plain', 'Cache-Control': res.ok ? 'public, max-age=31536000, immutable' : 'no-store' } });
  }
  return json(405, { error: 'Méthode non autorisée.' }, h);
}

// Evergreen 2 (le jeu 3DS de Mamafly1) : les consoles jouent ici en HTTPS (POST JSON), avec les mêmes comptes et les
// mêmes règles que le site (voir Casino.ds). Pas de CORS : ce ne sont pas des navigateurs.
async function dsRoute(request, env) {
  if (request.method !== 'POST') return new Response('POST attendu', { status: 405 });
  const stub = env.CASINO.get(env.CASINO.idFromName('main'));
  return stub.fetch(new Request('https://do/ds', { method: 'POST', body: await request.text() }));
}

// Résultat d'un coup, mis à plat pour la console (des nombres et des textes, pas d'objets imbriqués)
const DS_TIERS = ['milspec', 'restricted', 'classified', 'covert', 'rare'];
function dsInv(p) {
  const o = { n: p.inventory.length, tot: inventoryValue(p) };
  p.inventory.slice(0, 5).forEach((x, i) => { o['n' + i] = x.n; o['t' + i] = DS_TIERS.indexOf(x.t); o['v' + i] = x.value; o['w' + i] = x.wear || ''; o['s' + i] = x.st ? 1 : 0; });
  return o;
}
function dsView(game, r) {
  if (game === 'slots') return { stops: r.stops, payout: r.payout, mult: r.mult };
  if (game === 'plinko') return { path: r.path, k: r.k, mult: r.mult, payout: r.payout };
  if (game === 'rps') return { other: ['pierre', 'feuille', 'ciseaux'].indexOf(r.other), payout: r.payout };
  if (game === 'crash') return { flying: r.flying ? 1 : 0, done: r.done ? 1 : 0, idle: r.idle ? 1 : 0, mult: r.mult || 0, point: r.point || 0, payout: r.payout || 0 };
  if (game === 'blackjack') {
    const h = r.hand, o = { d: h.dealer.join(','), ph: h.phase === 'done' ? 2 : 1, act: h.active, can: h.can.join(','), nh: h.hands.length, payout: r.payout || 0 };
    h.hands.forEach((x, i) => { o['h' + i] = x.cards.join(','); o['b' + i] = x.bet; o['r' + i] = x.result || ''; });
    return o;
  }
  return { payout: r.payout || 0 };
}
// La bourse pour la console : les 4 cours, les 48 dernières minutes de chacun, les 2 dernières actus
function dsMarket(m) {
  const o = { p: COMPANIES.map((c) => m.prices[c.id]) };
  COMPANIES.forEach((c, i) => { o['h' + i] = m.hist[c.id].slice(-48); });
  (m.news || []).slice(0, 2).forEach((n, i) => { o['nc' + i] = COMPANIES.findIndex((c) => c.id === n.co); o['np' + i] = n.pct; o['nt' + i] = n.text; });
  return o;
}

async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const colorOf = (style) => { try { return JSON.parse(style || '{}').color || null; } catch { return null; } };
const totalPlayed = (p) => Object.values(p.played || {}).reduce((a, b) => a + b, 0);
// Jeux dont une ligne d'historique est un gain net (comptés pour « Le Gros Coup »)
const WIN_GAMES = ['plinko', 'slots', 'rps', 'crash', 'blackjack', 'roulette', 'c4'];
// Jeux où le boost des gifs s'applique (pas les duels entre joueurs, ni les caisses, ni la bourse)
const BOOST_GAMES = ['plinko', 'slots', 'roulette', 'blackjack', 'crash'];
// Parties en plusieurs temps : la mise ouvre une ligne d'historique, le résultat la ferme (voir roundHist).
// Le graphique du solde ne bouge donc qu'au résultat, du gain ou de la perte nette.
const LOST_LABEL = { crash: 'Fusée : perdu', blackjack: 'Blackjack : perdu', roulette: 'Roulette : perdu', c4: 'Croco 4 : perdu' };
function roundPhase(game, action, res) {
  const r = res.result || {};
  if (game === 'crash') return action === 'start' ? { start: true } : r.done ? { done: true } : null;
  if (game === 'blackjack') return { start: action === 'deal', done: !!res.feed };
  if (game === 'roulette' && action === 'bet') return {};
  return null;
}

export class Casino extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS players (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      token TEXT NOT NULL UNIQUE,
      data TEXT NOT NULL,
      score REAL NOT NULL DEFAULT 0,
      games TEXT NOT NULL DEFAULT '[]',
      created INTEGER NOT NULL)`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS players_score ON players(score DESC)');
    // Comptes : un code à 4 chiffres par joueur, et un jeton par appareil (le site s'en souvient)
    this.sql.exec('CREATE TABLE IF NOT EXISTS tokens (token TEXT PRIMARY KEY, player_id INTEGER NOT NULL, created INTEGER NOT NULL)');
    for (const col of ['pin TEXT', 'seen INTEGER NOT NULL DEFAULT 0', "style TEXT NOT NULL DEFAULT '{}'"]) {
      try { this.sql.exec(`ALTER TABLE players ADD COLUMN ${col}`); } catch { /* colonne déjà là */ }
    }
    this.fails = new Map(); // essais de code ratés, par pseudo
    // Historique du solde de chaque joueur (graphique du profil) : les 500 derniers mouvements
    this.sql.exec(`CREATE TABLE IF NOT EXISTS hist (id INTEGER PRIMARY KEY AUTOINCREMENT, player_id INTEGER NOT NULL,
      at INTEGER NOT NULL, d REAL NOT NULL, b REAL NOT NULL, l TEXT NOT NULL, g TEXT NOT NULL)`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS hist_player ON hist(player_id, id)');
    try { this.sql.exec('ALTER TABLE hist ADD COLUMN open INTEGER NOT NULL DEFAULT 0'); } catch { /* colonne déjà là : partie pas encore réglée */ }
    this.feed = [];         // derniers événements, gardés aussi dans le stockage (l'objet peut s'endormir)
    this.table = new Map(); // mains de blackjack visibles par tous (éphémère)
    ctx.blockConcurrencyWhile(async () => { this.feed = (await ctx.storage.get('feed')) || []; });
    this.rate = new Map();
    this.boardTimer = 0;
    // Gifs reçus (affichés sur l'écran du destinataire jusqu'à ce qu'il les jette) et images importées
    this.sql.exec(`CREATE TABLE IF NOT EXISTS gifts (id INTEGER PRIMARY KEY AUTOINCREMENT, to_id INTEGER NOT NULL, from_name TEXT NOT NULL,
      mode TEXT NOT NULL, url TEXT NOT NULL, name TEXT NOT NULL, w INTEGER NOT NULL DEFAULT 0, h INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL, expires INTEGER NOT NULL DEFAULT 0)`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS gifts_to ON gifts(to_id, id)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, type TEXT NOT NULL, data BLOB NOT NULL, created INTEGER NOT NULL)');
    // Compteurs des classements (record = maximum, ou total cumulé)
    this.sql.exec('CREATE TABLE IF NOT EXISTS records (player_id INTEGER NOT NULL, k TEXT NOT NULL, v REAL NOT NULL DEFAULT 0, PRIMARY KEY (player_id, k))');
    try { this.sql.exec('ALTER TABLE records ADD COLUMN g TEXT'); } catch { /* colonne déjà là : jeu où le record a été fait */ }
    this.runs = new Map(); // séries auto en cours (Plinko, machine à sous, caisses), par joueur et par jeu : une ligne d'historique et du fil par série
    this.duels = [];
    this.matches = [];
    this.dsAt = new Map();    // Evergreen 2 (08/12) : les consoles vues dans les 75 dernières secondes (id -> { name, at })
    this.rpsDone = new Map(); // la dernière partie de chifoumi finie de chaque joueur (la console la lit en redemandant l'état)
    this.mk = null;
    ctx.blockConcurrencyWhile(async () => {
      this.duels = (await ctx.storage.get('duels')) || [];
      this.matches = (await ctx.storage.get('matches')) || [];
      this.c4 = (await ctx.storage.get('c4')) || { invites: [], games: [] };
      for (const g of this.c4.games) if (g.phase === 'play') this.c4Timer(g);
      this.mk = (await ctx.storage.get('market')) || newMarket(Date.now());
      setMarks(this.mk.prices);
      // Une seule fois : compteurs de départ à partir de l'historique, et score recalculé en « argent total »
      if (!this.sql.exec("SELECT 1 FROM records WHERE k = '_v2'").toArray().length) {
        for (const r of this.sql.exec('SELECT id, data FROM players').toArray()) {
          const p = JSON.parse(r.data);
          const parties = Object.values(p.played || {}).reduce((a, b) => a + b, 0);
          if (parties) this.rec(r.id, 'parties', parties);
          if (p.spent) this.rec(r.id, 'gifts', p.spent);
          this.sql.exec('UPDATE players SET score = ? WHERE id = ?', score(p), r.id);
        }
        this.rec(0, '_v2', 1);
      }
      // Migrations : tout ou rien (transaction), et une migration qui plante ne doit jamais empêcher le serveur de démarrer
      for (const [flag, fn] of [['_v3', this.migrateV3], ['_v4', this.migrateV4], ['_v5', this.migrateV5], ['_v6', this.migrateV6], ['_v7', this.migrateV7]]) {
        if (this.sql.exec('SELECT 1 FROM records WHERE k = ?', flag).toArray().length) continue;
        try { ctx.storage.transactionSync(() => { fn.call(this); this.rec(0, flag, 1); }); } catch (e) { console.error('migration', flag, e); }
      }
    });
  }

  // Compteur d'un joueur : mode 'max' garde le plus haut (et le jeu où il a été fait), sinon on additionne
  rec(id, k, v, mode = 'add', g = null) {
    const op = mode === 'max' ? 'v = MAX(records.v, excluded.v), g = CASE WHEN excluded.v > records.v THEN excluded.g ELSE records.g END' : 'v = records.v + excluded.v';
    this.sql.exec(`INSERT INTO records (player_id, k, v, g) VALUES (?, ?, ?, ?) ON CONFLICT(player_id, k) DO UPDATE SET ${op}`, id, k, v, g);
  }
  // Une seule fois (v3) :
  // 1) le jeu des records « Le Gros Coup » et « Kamikaze » déjà faits, retrouvé dans l'historique ;
  // 2) les anciennes billes de Plinko regroupées par paquets de 25 (à la suite, sans autre jeu entre) dans l'historique,
  //    et le compteur de parties ramené à une partie par paquet, comme une série auto aujourd'hui.
  migrateV3() {
    for (const r of this.sql.exec("SELECT player_id, k, v FROM records WHERE k IN ('win', 'mult') AND g IS NULL").toArray()) {
      let g = null;
      if (r.k === 'win') g = (this.sql.exec("SELECT g FROM hist WHERE player_id = ? AND d = ? AND g NOT IN ('wallet', 'admin') ORDER BY id DESC LIMIT 1", r.player_id, r.v).toArray()[0] || {}).g;
      else {
        const x = this.sql.exec('SELECT g FROM hist WHERE player_id = ? AND l LIKE ? ORDER BY id DESC LIMIT 1', r.player_id, `%×${String(r.v).replace('.', ',')}`).toArray()[0];
        g = x ? x.g : r.v === 36 ? 'roulette' : r.v === RPS_MULT ? 'rps' : null;
      }
      if (g) this.sql.exec('UPDATE records SET g = ? WHERE player_id = ? AND k = ?', g, r.player_id, r.k);
    }
    const rows = this.sql.exec('SELECT id, player_id, d, g FROM hist ORDER BY player_id, id').toArray();
    const removed = new Map();
    let streak = [];
    const flush = () => {
      for (let i = 0; i < streak.length; i += 25) {
        const pack = streak.slice(i, i + 25);
        if (pack.length < 2) continue;
        const keep = pack[pack.length - 1];
        this.sql.exec('UPDATE hist SET d = ?, l = ? WHERE id = ?', money(pack.reduce((a, x) => a + x.d, 0)), `Plinko : ${pack.length} billes`, keep.id);
        const ids = pack.slice(0, -1).map((x) => x.id);
        this.sql.exec(`DELETE FROM hist WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids);
        removed.set(keep.player_id, (removed.get(keep.player_id) || 0) + pack.length - 1);
      }
      streak = [];
    };
    for (const r of rows) {
      if (streak.length && (r.g !== 'plinko' || r.player_id !== streak[0].player_id)) flush();
      if (r.g === 'plinko') streak.push(r);
    }
    flush();
    for (const [id, n] of removed) {
      this.sql.exec("UPDATE records SET v = MAX(0, v - ?) WHERE player_id = ? AND k = 'parties'", n, id);
      const row = this.sql.exec('SELECT data FROM players WHERE id = ?', id).toArray()[0];
      if (!row) continue;
      const p = JSON.parse(row.data);
      if (p.played && p.played.plinko) { p.played.plinko = Math.max(1, p.played.plinko - n); this.sql.exec('UPDATE players SET data = ? WHERE id = ?', JSON.stringify(p), id); }
    }
  }
  // Une seule fois (v4) : les parties en deux temps déjà jouées (fusée, blackjack, roulette en ligne) n'ont plus qu'une ligne
  // d'historique (la mise fondue dans le résultat, ou marquée perdue), et « Le Gros Coup » est recalculé en gain net.
  // Le gain net se calcule avec les soldes (b), jamais modifiés : le résultat est juste même si une version ratée de
  // cette migration avait déjà touché aux montants (d).
  migrateV4() {
    const players = new Map(this.sql.exec('SELECT id, data FROM players').toArray().map((r) => [r.id, JSON.parse(r.data)]));
    const rows = this.sql.exec('SELECT id, player_id, at, d, b, l, g FROM hist ORDER BY player_id, id').toArray();
    const upd = [], del = [];
    const isBet = (r) => (r.g === 'crash' && r.l === 'Fusée : mise') || (r.g === 'blackjack' && /^Blackjack : (mise|double|séparation)$/.test(r.l)) || (r.g === 'roulette' && r.l === 'Roulette : mise');
    let seq = [], pend = {};
    // ferme une partie : ses lignes de mise (et son résultat s'il y en a un) deviennent une seule ligne, la dernière
    const finish = (g, endIdx, loss, last = false) => {
      const grp = pend[g].idx, end = seq[endIdx], first = seq[grp[0]], inGrp = new Set([...grp, endIdx]);
      let other = 0;
      for (let i = grp[0] + 1; i < endIdx; i++) if (!inGrp.has(i)) other += seq[i].d;
      const net = money(end.b - first.b + first.d - other);
      const p = players.get(end.player_id) || {};
      const live = loss && last && ((g === 'crash' && p.crash) || (g === 'blackjack' && p.bj && p.bj.phase === 'player'));
      upd.push([end.id, net, loss && !live ? LOST_LABEL[g] : null, live ? 1 : 0]);
      for (const i of grp) if (i !== endIdx) del.push(seq[i].id);
      delete pend[g];
    };
    const flush = () => { for (const g of Object.keys(pend)) finish(g, pend[g].idx[pend[g].idx.length - 1], true, true); seq = []; };
    for (const r of rows) {
      if (seq.length && seq[0].player_id !== r.player_id) flush();
      const i = seq.push(r) - 1;
      if (!LOST_LABEL[r.g]) continue;
      const g = r.g, pd = pend[g];
      const start = r.l === 'Fusée : mise' || r.l === 'Blackjack : mise' || (r.l === 'Roulette : mise' && (!pd || r.at - pd.at > 25000));
      if (start && pd) finish(g, pd.idx[pd.idx.length - 1], true);
      if (isBet(r)) { (pend[g] ||= { idx: [], at: 0 }).idx.push(i); pend[g].at = r.at; continue; }
      if (pend[g]) finish(g, i, false);
    }
    flush();
    for (const [id, d, l, open] of upd) {
      if (l) this.sql.exec('UPDATE hist SET d = ?, l = ?, open = ? WHERE id = ?', d, l, open, id);
      else this.sql.exec('UPDATE hist SET d = ?, open = ? WHERE id = ?', d, open, id);
    }
    for (let i = 0; i < del.length; i += 50) { const ids = del.slice(i, i + 50); this.sql.exec(`DELETE FROM hist WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids); } // 100 paramètres au plus par requête
    // « Le Gros Coup » : plus gros gain net d'une partie. On garde les records Plinko et machine à sous (déjà nets, bille par bille).
    const keep = this.sql.exec("SELECT player_id, v, g FROM records WHERE k = 'win' AND g IN ('plinko', 'slots')").toArray();
    const best = this.sql.exec(`SELECT player_id, g, MAX(d) AS v FROM hist WHERE d > 0 AND open = 0 AND g IN (${WIN_GAMES.map(() => '?').join(',')})
      AND l NOT LIKE 'Chifoumi contre%' AND l NOT LIKE 'Plinko auto%' AND l NOT LIKE 'Plinko : %' GROUP BY player_id`, ...WIN_GAMES).toArray();
    this.sql.exec("DELETE FROM records WHERE k = 'win'");
    for (const r of [...keep, ...best]) this.rec(r.player_id, 'win', money(r.v), 'max', r.g);
  }
  // Une seule fois (v5) : comme les billes de Plinko (v3), les anciens tours de machine à sous joués à la suite (sans autre
  // jeu entre) sont regroupés par paquets de 25 dans l'historique, et le compteur de parties compte un paquet pour une partie.
  migrateV5() {
    const rows = this.sql.exec('SELECT id, player_id, d, g FROM hist ORDER BY player_id, id').toArray();
    const removed = new Map();
    let streak = [];
    const flush = () => {
      for (let i = 0; i < streak.length; i += 25) {
        const pack = streak.slice(i, i + 25);
        if (pack.length < 2) continue;
        const keep = pack[pack.length - 1], ids = pack.slice(0, -1).map((r) => r.id);
        this.sql.exec('UPDATE hist SET d = ?, l = ? WHERE id = ?', money(pack.reduce((a, r) => a + r.d, 0)), `Machine à sous : ${pack.length} tours`, keep.id);
        this.sql.exec(`DELETE FROM hist WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids); // 24 au plus : sous la limite de 100
        removed.set(keep.player_id, (removed.get(keep.player_id) || 0) + ids.length);
      }
      streak = [];
    };
    for (const r of rows) {
      if (streak.length && (r.g !== 'slots' || r.player_id !== streak[0].player_id)) flush();
      if (r.g === 'slots') streak.push(r);
    }
    flush();
    for (const [id, n] of removed) {
      this.sql.exec("UPDATE records SET v = MAX(0, v - ?) WHERE player_id = ? AND k = 'parties'", n, id);
      const row = this.sql.exec('SELECT data FROM players WHERE id = ?', id).toArray()[0];
      if (!row) continue;
      const p = JSON.parse(row.data);
      if (p.played && p.played.slots) { p.played.slots = Math.max(1, p.played.slots - n); this.sql.exec('UPDATE players SET data = ? WHERE id = ?', JSON.stringify(p), id); }
    }
  }
  // Efface les ajustements admin de l'historique d'un joueur ; les lignes suivantes ne comptent plus leur montant
  cleanAdminHist(id) {
    const rows = this.sql.exec("SELECT id, d FROM hist WHERE player_id = ? AND g = 'admin' ORDER BY id", id).toArray();
    for (const r of rows) {
      this.sql.exec('UPDATE hist SET b = ROUND(b - ?, 2) WHERE player_id = ? AND id > ?', r.d, id, r.id);
      this.sql.exec('DELETE FROM hist WHERE id = ?', r.id);
    }
    return rows.length;
  }
  // Une seule fois (v6) : le +67 676 767 € de troll de Bifidus (et son retrait) sort de son graphique
  migrateV6() {
    const row = this.sql.exec("SELECT id FROM players WHERE name = 'Bifidus'").toArray()[0];
    if (row) this.cleanAdminHist(row.id);
  }
  // Une seule fois (v7) : les anciennes parties de Plinko à la main et de chifoumi contre le croco jouées
  // à moins d'une minute d'écart (sans autre jeu entre) ne font plus qu'une ligne ; et le classement « Ich Ich » est rempli.
  migrateV7() {
    const single = { plinko: /^Plinko ×/, rps: /^Chifoumi : (gagné|perdu|égalité)$/ };
    const rows = this.sql.exec('SELECT id, player_id, at, d, l, g, open FROM hist ORDER BY player_id, id').toArray();
    let grp = [];
    const flush = () => {
      if (grp.length > 1) {
        const keep = grp[grp.length - 1], ids = grp.slice(0, -1).map((r) => r.id);
        this.sql.exec('UPDATE hist SET d = ?, l = ? WHERE id = ?', money(grp.reduce((a, r) => a + r.d, 0)), QUICK[keep.g](grp.length), keep.id);
        for (let i = 0; i < ids.length; i += 50) { const part = ids.slice(i, i + 50); this.sql.exec(`DELETE FROM hist WHERE id IN (${part.map(() => '?').join(',')})`, ...part); }
      }
      grp = [];
    };
    for (const r of rows) {
      const ok = single[r.g] && !r.open && single[r.g].test(r.l), prev = grp[grp.length - 1];
      if (prev && (!ok || r.g !== prev.g || r.player_id !== prev.player_id || r.at - prev.at >= 60000)) flush();
      if (ok) grp.push(r);
    }
    flush();
    for (const r of this.sql.exec('SELECT id, data FROM players').toArray()) this.rareRec(r.id, JSON.parse(r.data));
  }
  // Ligne d'historique d'une partie en plusieurs temps (voir roundPhase) : start = nouvelle partie (une ancienne restée
  // ouverte est perdue), done = résultat connu (la ligne se ferme, avec le gain ou la perte nette).
  roundHist(id, g, d, b, l, { start = false, done = false } = {}) {
    let open = this.sql.exec('SELECT id, d FROM hist WHERE player_id = ? AND g = ? AND open = 1 ORDER BY id DESC LIMIT 1', id, g).toArray()[0];
    if (open && start) { this.sql.exec('UPDATE hist SET open = 0, l = ? WHERE id = ?', LOST_LABEL[g] || l, open.id); open = null; }
    if (!d && !done) return;
    if (open) {
      const nd = money(open.d + d);
      if (done) this.sql.exec('UPDATE hist SET at = ?, d = ?, b = ?, l = ?, open = 0 WHERE id = ?', Date.now(), nd, b, l, open.id);
      else this.sql.exec('UPDATE hist SET at = ?, d = ?, b = ? WHERE id = ?', Date.now(), nd, b, open.id);
      if (done) this.winRec(id, nd, g);
      return;
    }
    if (!d) return;
    this.sql.exec('INSERT INTO hist (player_id, at, d, b, l, g, open) VALUES (?, ?, ?, ?, ?, ?, ?)', id, Date.now(), money(d), b, l, g, done ? 0 : 1);
    if (done) this.winRec(id, d, g);
  }
  // (le bonus du boost de la partie en cours, this.bonusNow, ne compte pas pour le record)
  winRec(id, d, g) { d -= this.bonusNow || 0; if (d > 0 && WIN_GAMES.includes(g)) this.rec(id, 'win', money(d), 'max', g); }
  // Boost des gifs sur une partie qui vient de se finir : bonus ajouté au solde et au gain affiché
  boostGame(pl, game, action, res) {
    const f = res.feed;
    if (!f || !(BOOST_GAMES.includes(game) || (game === 'rps' && action === 'bot'))) return 0;
    const bonus = applyBoost(pl.p, f.bet, f.payout, Date.now());
    if (bonus) { res.result.boost = bonus; res.result.payout = money((res.result.payout || 0) + bonus); }
    return bonus;
  }
  // Série auto (Plinko, machine à sous, caisses) : chaque coup met à jour la même ligne d'historique (« Plinko auto 25 »)
  // et la même ligne du fil. Les records restent comptés coup par coup.
  autoRunHist(pl, game, d, res) {
    const f = res.feed, key = pl.id + ':' + game;
    let a = this.runs.get(key);
    if (!a || a.run !== f.run) { a = { run: f.run, n: 0, bet: 0, payout: 0, best: 0, d: 0, hist: 0 }; this.runs.set(key, a); }
    a.n++; a.bet = money(a.bet + f.bet); a.payout = money(a.payout + f.payout); a.d = money(a.d + d); a.best = Math.max(a.best, f.mult || 0);
    this.winRec(pl.id, d, game);
    res.feed = { game, run: a.run, n: a.n, bet: a.bet, payout: a.payout, mult: a.best };
    const l = historyLabel(game, '', {}, res.result, res.feed);
    if (a.hist) this.sql.exec('UPDATE hist SET at = ?, d = ?, b = ?, l = ? WHERE id = ?', Date.now(), a.d, pl.p.balance, l, a.hist);
    else {
      this.sql.exec('INSERT INTO hist (player_id, at, d, b, l, g) VALUES (?, ?, ?, ?, ?, ?)', pl.id, Date.now(), a.d, pl.p.balance, l, game);
      a.hist = this.sql.exec('SELECT last_insert_rowid() AS id').one().id;
    }
  }
  // Courbe du solde depuis « since » (parties réglées seulement). Au-delà de 1200 points, on garde pour chaque tranche
  // le point le plus haut et le plus bas : la forme de la courbe reste la même.
  curve(id, since) {
    const rows = this.sql.exec('SELECT id, at, d, b, l, g FROM hist WHERE player_id = ? AND at >= ? AND open = 0 ORDER BY id', id, since).toArray();
    const MAX = 1200;
    if (rows.length <= MAX) return rows;
    const out = [rows[0]], per = Math.ceil((rows.length - 2) / (MAX / 2));
    for (let i = 1; i < rows.length - 1; i += per) {
      let lo = rows[i], hi = rows[i];
      for (let j = i; j < Math.min(rows.length - 1, i + per); j++) { if (rows[j].b < lo.b) lo = rows[j]; if (rows[j].b > hi.b) hi = rows[j]; }
      out.push(...(lo === hi ? [lo] : lo.id < hi.id ? [lo, hi] : [hi, lo]));
    }
    out.push(rows[rows.length - 1]);
    return out;
  }
  // Profit sur les jeux pendant les ms dernières millisecondes (dépôts, gifs et ajustements admin à part)
  profitSince(id, ms) {
    return money(this.sql.exec("SELECT COALESCE(SUM(d), 0) AS s FROM hist WHERE player_id = ? AND at >= ? AND open = 0 AND g NOT IN ('wallet', 'admin', 'gifs')", id, Date.now() - ms).one().s);
  }
  // Ce qui se passe après chaque action : records et compteurs
  track(id, game, action, res, played) {
    const f = res.feed || {}, r = res.result || {};
    if (f.bet > 0 && f.payout > f.bet) this.rec(id, 'mult', money(f.payout / f.bet), 'max', game); // seulement les gains
    if (played > 0 && !(game === 'rps' && action !== 'bot') && game !== 'c4') this.rec(id, 'parties', played); // un duel est compté à sa fin
    if (game === 'rps' && f.outcome === 'win') this.rec(id, 'rps', 1);
    if (game === 'work' && action === 'submit' && r.pay) this.rec(id, 'tasks', r.pay > 0 ? 1 : 0);
    if (game === 'stocks' && f.act === 'sell') this.rec(id, 'stock', f.gain || 0);
    if (game === 'gifs' && r.cost) this.rec(id, 'gifts', r.cost);
  }
  // Têtes de classement, et titres détenus (pour l'affichage à côté du pseudo)
  boardData() {
    const list = BOARDS.map((b) => ({
      key: b.key, label: b.label, col: b.col, title: b.title, unit: b.unit,
      rows: this.sql.exec('SELECT r.v AS v, r.g AS g, p.name AS name, p.style AS style FROM records r JOIN players p ON p.id = r.player_id WHERE r.k = ? AND r.v > 0 ORDER BY r.v DESC, p.id ASC LIMIT 10', b.key).toArray()
        .map((x) => ({ name: x.name, v: x.v, color: colorOf(x.style), ...(x.g ? { g: x.g } : {}) })),
    }));
    const titles = {};
    for (const b of list) if (b.rows[0]) (titles[b.rows[0].name] ||= []).push(b.title);
    return { list, titles };
  }
  // Titres affichés : ceux que le joueur a choisis parmi ceux qu'il détient (tous par défaut)
  shownTitles(held, style) {
    let st = style;
    if (typeof st === 'string') { try { st = JSON.parse(st); } catch { st = {}; } }
    return st && Array.isArray(st.titles) ? held.filter((t) => st.titles.includes(t)) : held;
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/admin') return this.admin(request);
    if (path === '/ds') return this.ds(request);
    if (path === '/media' && request.method === 'POST') {
      const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
      this.sql.exec('INSERT INTO media (id, type, data, created) VALUES (?, ?, ?, ?)', id, request.headers.get('Content-Type'), await request.arrayBuffer(), Date.now());
      this.sql.exec('DELETE FROM media WHERE id NOT IN (SELECT id FROM media ORDER BY created DESC LIMIT 300)');
      return new Response(JSON.stringify({ id }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (path.startsWith('/media/')) {
      const row = this.sql.exec('SELECT type, data FROM media WHERE id = ?', path.slice(7)).toArray()[0];
      return row ? new Response(row.data, { headers: { 'Content-Type': row.type } }) : new Response('Image introuvable', { status: 404 });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  // ---------- joueurs ----------
  load(id) {
    const row = this.sql.exec('SELECT id, name, data FROM players WHERE id = ?', id).toArray()[0];
    if (!row) return null;
    return { id: row.id, name: row.name, p: JSON.parse(row.data) };
  }
  save(pl) {
    const games = GAMES.filter((g) => pl.p.played[g]);
    this.sql.exec('UPDATE players SET data = ?, score = ?, games = ? WHERE id = ?', JSON.stringify(pl.p), score(pl.p), JSON.stringify(games), pl.id);
    this.rareRec(pl.id, pl.p);
  }
  // Classement « Ich Ich » : l'objet le plus rare que le joueur a encore dans son inventaire (1 chance sur N)
  rareRec(id, p) {
    let best = null, v = 0;
    for (const it of p.inventory || []) { const r = rarity(it, CASE_BY_ID.get(it.caseId)); if (r > v) { v = r; best = it; } }
    if (!best) { this.sql.exec("DELETE FROM records WHERE player_id = ? AND k = 'rare'", id); return; }
    const name = `${best.st ? 'StatTrak™ ' : ''}${best.n}${best.wear ? ' (' + best.wear + ')' : ''}`;
    this.sql.exec("INSERT INTO records (player_id, k, v, g) VALUES (?, 'rare', ?, ?) ON CONFLICT(player_id, k) DO UPDATE SET v = excluded.v, g = excluded.g", id, v, name);
  }
  me(pl) {
    const p = pl.p, sc = score(p);
    const rank = this.sql.exec('SELECT COUNT(*) AS n FROM players WHERE score > ?', sc).one().n + 1;
    return {
      name: pl.name, balance: p.balance, deposits: p.deposits, score: sc, rank,
      inventory: p.inventory, inventoryValue: inventoryValue(p), played: p.played, bj: bjView(p.bj),
      gifs: p.gifs || {}, spent: p.spent || 0, stocks: p.stocks || {}, stocksValue: stocksValue(p), bank: p.bank || 0, style: this.styleOf(pl.id),
      boost: this.boostView(p),
    };
  }
  boostView(p) {
    const b = activeBoost(p, Date.now());
    return b ? { pct: b.pct, cap: b.cap, left: b.until - Date.now() } : null;
  }
  board() {
    const titles = this.boardData().titles;
    return this.sql.exec('SELECT name, score, games, style FROM players ORDER BY score DESC, id ASC LIMIT 25').toArray()
      .map((r) => ({ name: r.name, score: r.score, games: JSON.parse(r.games), titles: this.shownTitles(titles[r.name] || [], r.style), color: colorOf(r.style) }));
  }
  boardMsg() { return { t: 'board', board: this.board(), boards: this.boardData().list }; }

  // Changer de pseudo (admin ou joueur) : le nouveau nom suit partout (fil, table, roulette, défis, parties)
  async renamePlayer(id, newName) {
    if (!NAME_RE.test(newName)) return 'Pseudo : 2 à 16 caractères (lettres, chiffres, espace, _ . -).';
    if (this.sql.exec('SELECT 1 FROM players WHERE name = ? AND id != ?', newName, id).toArray().length) return 'Pseudo déjà pris.';
    const oldName = this.sql.exec('SELECT name FROM players WHERE id = ?', id).one().name;
    this.sql.exec('UPDATE players SET name = ? WHERE id = ?', newName, id);
    for (const ws of this.ctx.getWebSockets()) {
      const w = ws.deserializeAttachment();
      if (w && w.id === id) ws.serializeAttachment({ ...w, name: newName });
    }
    for (const e of this.feed) if (e.name === oldName) e.name = newName;
    await this.ctx.storage.put('feed', this.feed);
    const seat = this.table.get(id); if (seat) seat.name = newName;
    const r = await this.getRound();
    if (r.bets && r.bets[id]) { r.bets[id].name = newName; await this.ctx.storage.put('round', r); }
    for (const d of this.duels) { if (d.fromId === id) d.from = newName; if (d.to === oldName) d.to = newName; }
    for (const m of this.matches) for (const x of m.p) if (x.id === id) x.name = newName;
    await this.ctx.storage.put('duels', this.duels);
    await this.ctx.storage.put('matches', this.matches);
    this.broadcast(this.boardMsg());
    this.broadcast({ t: 'feedAll', feed: this.feed });
    this.broadcast({ t: 'table', table: [...this.table.values()] });
    this.broadcast({ t: 'round', round: await this.roundView(r) });
    this.broadcast({ t: 'duels', duels: this.duelView() });
    this.broadcast(this.online());
    return null;
  }
  // couleurs déjà prises par les autres joueurs : { couleur: pseudo }
  takenColors(id) {
    const out = {};
    for (const r of this.sql.exec("SELECT name, style FROM players WHERE id != ? AND style LIKE '%color%'", id).toArray()) { const c = colorOf(r.style); if (c) out[c] = r.name; }
    return out;
  }
  styleOf(id) { try { return JSON.parse(this.sql.exec('SELECT style FROM players WHERE id = ?', id).one().style || '{}'); } catch { return {}; } }
  // Réglages du joueur : pseudo, couleur de sa carte au classement, titres affichés
  async account(pl, action, params) {
    if (action === 'rename') {
      const name = String(params.name || '').trim();
      if (name === pl.name) return { result: { payout: 0, name } };
      const err = await this.renamePlayer(pl.id, name);
      if (err) throw new GameError(err);
      pl.name = name;
      return { result: { payout: 0, name } };
    }
    if (action === 'style') {
      const st = this.styleOf(pl.id);
      if ('color' in params) {
        const c = CARD_COLORS.includes(params.color) ? params.color : null;
        if (c && this.sql.exec('SELECT 1 FROM players WHERE id != ? AND style LIKE ?', pl.id, `%"color":"${c}"%`).toArray().length) throw new GameError('Cette couleur est déjà prise par un autre joueur.');
        st.color = c;
      }
      if ('titles' in params) st.titles = Array.isArray(params.titles) ? params.titles.map(String).slice(0, 10) : null;
      this.sql.exec('UPDATE players SET style = ? WHERE id = ?', JSON.stringify(st), pl.id);
      this.boardSoon();
      return { result: { payout: 0, style: st } };
    }
    throw new GameError('Action inconnue.');
  }

  // ---------- admin ----------
  async admin(request) {
    const reply = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
    if (!this.env.ADMIN_KEY) return reply(503, { error: 'Le mot de passe admin n’est pas configuré (secret ADMIN_KEY).' });
    let msg;
    try { msg = await request.json(); } catch { return reply(400, { error: 'Requête illisible.' }); }
    const lock = this.adminLock || { n: 0, until: 0 };
    if (lock.until > Date.now()) return reply(429, { error: 'Trop d’essais, réessaie dans 1 min.' });
    if ((await sha256(String(msg.key || ''))) !== (await sha256(this.env.ADMIN_KEY))) {
      lock.n++;
      if (lock.n >= 5) { lock.n = 0; lock.until = Date.now() + 60000; }
      this.adminLock = lock;
      return reply(401, { error: 'Mot de passe admin incorrect.' });
    }
    this.adminLock = { n: 0, until: 0 };
    const byName = (name) => this.sql.exec('SELECT id FROM players WHERE name = ?', String(name || '')).toArray()[0];
    const refresh = (id) => {
      // Le joueur concerné voit tout de suite son nouveau solde, tout le monde voit le classement
      const pl = this.load(id);
      for (const ws of this.ctx.getWebSockets()) {
        const who = ws.deserializeAttachment();
        if (who && who.id === id) { if (pl) this.send(ws, { t: 'me', me: this.me(pl) }); else this.askLogin(ws); }
      }
    };
    const op = msg.op;
    if (op === 'list') {
      const rows = this.sql.exec('SELECT id, name, data, score, created, seen, pin IS NOT NULL AS haspin FROM players ORDER BY score DESC').toArray();
      const devices = Object.fromEntries(this.sql.exec('SELECT player_id, COUNT(*) AS n FROM tokens GROUP BY player_id').toArray().map((r) => [r.player_id, r.n]));
      return reply(200, { players: rows.map((r) => {
        const p = JSON.parse(r.data);
        return { name: r.name, balance: p.balance, deposits: p.deposits, inventory: p.inventory.length, inventoryValue: inventoryValue(p),
          score: r.score, played: p.played, created: r.created, seen: r.seen, hasPin: !!r.haspin, devices: devices[r.id] || 0,
          bank: p.bank || 0, workToday: p.work && p.work.day === workDay() ? p.work.tasks.filter((t) => t.done).reduce((a, t) => a + t.pay, 0) : 0 };
      }) });
    }
    if (op === 'resetAll') {
      for (const r of this.sql.exec('SELECT id FROM players').toArray()) {
        const pl = this.load(r.id); pl.p = newPlayer(); this.save(pl); refresh(r.id);
      }
      this.feed = []; await this.ctx.storage.put('feed', this.feed);
      this.sql.exec('DELETE FROM hist');
      this.broadcast(this.boardMsg());
      return reply(200, { ok: true, message: 'Tout le monde repart de zéro (comptes et codes gardés).' });
    }
    const row = byName(msg.name);
    if (!row) return reply(404, { error: 'Joueur introuvable.' });
    if (op === 'setBalance' || op === 'addBalance') {
      const v = money(Number(msg.amount));
      if (!Number.isFinite(v)) return reply(400, { error: 'Montant invalide.' });
      const pl = this.load(row.id);
      const before = pl.p.balance;
      pl.p.balance = money(Math.max(0, op === 'setBalance' ? v : pl.p.balance + v));
      this.save(pl); refresh(row.id); this.boardSoon();
      this.addHist(row.id, pl.p.balance - before, pl.p.balance, 'Ajustement admin', 'admin');
      return reply(200, { ok: true, message: `${pl.name} : solde ${pl.p.balance} €` });
    }
    // Efface les ajustements admin de l'historique (graphique du profil), comme s'ils n'avaient jamais eu lieu :
    // les lignes suivantes ne comptent plus leur montant dans leur solde. Le solde actuel ne change pas.
    // Test : aujourd'hui, ce joueur a les 12 tâches (10 € chacune) ; demain, il revient à 3 tâches normales
    if (op === 'allTasks') {
      const pl = this.load(row.id);
      pl.p.work = { day: workDay(), tasks: TASK_TYPES.map((type) => ({ type, seed: Math.floor(Math.random() * 2 ** 31), pay: 10, done: false })) };
      this.save(pl); refresh(row.id);
      return reply(200, { ok: true, message: `${pl.name} a les ${TASK_TYPES.length} tâches aujourd’hui` });
    }
    if (op === 'cleanAdmin') {
      const n = this.cleanAdminHist(row.id);
      return reply(200, { ok: true, message: `${n} ajustement(s) admin effacé(s) de l'historique` });
    }
    if (op === 'rename') {
      const err = await this.renamePlayer(row.id, String(msg.newName || '').trim());
      if (err) return reply(400, { error: err });
      refresh(row.id);
      return reply(200, { ok: true, message: `Renommé en ${String(msg.newName).trim()}.` });
    }
    if (op === 'resetDeposits') {
      const pl = this.load(row.id);
      pl.p.depDay = null; pl.p.work = null;
      this.save(pl); refresh(row.id);
      return reply(200, { ok: true, message: `${pl.name} a de nouvelles tâches de travail aujourd’hui.` });
    }
    if (op === 'resetPin') {
      this.sql.exec('UPDATE players SET pin = NULL, token = ? WHERE id = ?', 'compte:' + crypto.randomUUID(), row.id);
      this.sql.exec('DELETE FROM tokens WHERE player_id = ?', row.id);
      refresh(row.id);
      for (const ws of this.ctx.getWebSockets()) { const w = ws.deserializeAttachment(); if (w && w.id === row.id) this.askLogin(ws); }
      return reply(200, { ok: true, message: 'Code effacé : le prochain code tapé deviendra le sien.' });
    }
    if (op === 'logout') {
      this.sql.exec('DELETE FROM tokens WHERE player_id = ?', row.id);
      for (const ws of this.ctx.getWebSockets()) { const w = ws.deserializeAttachment(); if (w && w.id === row.id) this.askLogin(ws); }
      return reply(200, { ok: true, message: 'Déconnecté de tous ses appareils.' });
    }
    if (op === 'delete') {
      const gone = this.sql.exec('SELECT name FROM players WHERE id = ?', row.id).one().name;
      this.sql.exec('DELETE FROM tokens WHERE player_id = ?', row.id);
      this.sql.exec('DELETE FROM players WHERE id = ?', row.id);
      this.sql.exec('DELETE FROM hist WHERE player_id = ?', row.id);
      this.sql.exec('DELETE FROM records WHERE player_id = ?', row.id); // ses classements
      this.sql.exec('DELETE FROM gifts WHERE to_id = ?', row.id);
      this.feed = this.feed.filter((e) => e.name !== gone); // ses lignes du fil en direct
      await this.ctx.storage.put('feed', this.feed);
      this.duels = this.duels.filter((d) => d.fromId !== row.id);
      await this.ctx.storage.put('duels', this.duels);
      for (const ws of this.ctx.getWebSockets()) { const w = ws.deserializeAttachment(); if (w && w.id === row.id) this.askLogin(ws); }
      this.broadcast(this.boardMsg());
      this.broadcast({ t: 'feedAll', feed: this.feed });
      this.broadcast({ t: 'duels', duels: this.duelView() });
      this.broadcast(this.online());
      return reply(200, { ok: true, message: 'Compte supprimé.' });
    }
    return reply(400, { error: 'Action inconnue.' });
  }

  // Joueurs actifs : joueurs DIFFÉRENTS, connectés, qui ont joué ou ouvert le site dans les 5 dernières minutes.
  // (Deux onglets du même joueur, un écran de connexion ou un téléphone en veille ne comptent pas en plus.)
  activeCount(except = null) { return this.activeNames(except).length; }
  activeNames(except = null) {
    // en ligne = page du site ouverte et visible : le navigateur envoie un signe de vie toutes les 30 s
    const names = new Map(), since = Date.now() - 75000;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      const w = ws.deserializeAttachment();
      if (w && w.id && (w.at || 0) > since) names.set(w.id, w.name);
    }
    return [...names.values()];
  }
  // Evergreen 2 (08/12) : les joueurs sur la console comptent aussi « en ligne » (pour les inviter au Croco 4, au chifoumi),
  // mais pas pour les gifs (la console ne les reçoit pas) : activeNames reste le site seul
  dsNames() { const since = Date.now() - 75000; return [...this.dsAt.values()].filter((x) => x.at > since).map((x) => x.name); }
  onlineNames(except = null) { return [...new Set([...this.activeNames(except), ...this.dsNames()])]; }
  online(except = null) { const names = this.onlineNames(except); return { t: 'online', n: names.length, names }; }

  addHist(id, d, b, l, g) {
    if (!d) return;
    if (!l.startsWith('Chifoumi contre')) this.winRec(id, d, g); // un duel arrive en brut (mise prise avant) : pas compté
    // Plinko à la main, chifoumi contre le croco (la roulette fait déjà une ligne par tour) : les coups à moins de 5 s d'écart font une seule ligne
    const now = Date.now(), quick = QUICK[g] && !l.startsWith('Chifoumi contre');
    this.quick ||= new Map();
    if (quick) {
      const q = this.quick.get(id);
      if (q && q.g === g && now - q.at < 5000) {
        q.n++; q.at = now; q.d = money(q.d + d);
        this.sql.exec('UPDATE hist SET at = ?, d = ?, b = ?, l = ? WHERE id = ?', now, q.d, b, QUICK[g](q.n), q.hist);
        return;
      }
    }
    this.sql.exec('INSERT INTO hist (player_id, at, d, b, l, g) VALUES (?, ?, ?, ?, ?, ?)', id, now, money(d), b, l, g);
    if (quick) this.quick.set(id, { g, hist: this.sql.exec('SELECT last_insert_rowid() AS id').one().id, n: 1, at: now, d: money(d) });
    else this.quick.delete(id);
    if (Math.random() < 0.01) this.sql.exec('DELETE FROM hist WHERE player_id = ? AND id NOT IN (SELECT id FROM hist WHERE player_id = ? ORDER BY id DESC LIMIT 20000)', id, id);
  }
  // Profil public d'un joueur : stats, inventaire CS, historique du solde
  profile(name) {
    const row = this.sql.exec('SELECT id, name, data, score, created, seen, style FROM players WHERE name = ?', String(name || '')).toArray()[0];
    if (!row) return null;
    const p = JSON.parse(row.data);
    const rank = this.sql.exec('SELECT COUNT(*) AS n FROM players WHERE score > ?', row.score).one().n + 1;
    const hist = this.sql.exec('SELECT id, at, d, b, l, g, open FROM hist WHERE player_id = ? ORDER BY id DESC LIMIT 400', row.id).toArray().reverse();
    return {
      name: row.name, created: row.created, seen: row.seen, rank, score: row.score, balance: p.balance, deposits: p.deposits,
      titles: this.shownTitles(this.boardData().titles[row.name] || [], row.style), heldTitles: this.boardData().titles[row.name] || [],
      style: JSON.parse(row.style || '{}'), colors: CARD_COLORS, takenColors: this.takenColors(row.id), online: this.onlineNames().includes(row.name),
      inventoryValue: inventoryValue(p), played: p.played,
      profit: { m10: this.profitSince(row.id, 6e5), h1: this.profitSince(row.id, 36e5), h24: this.profitSince(row.id, 864e5) },
      inventory: [...p.inventory].sort((a, b) => b.value - a.value).map((x) => ({ uid: x.uid, n: x.n, t: x.t, i: x.i, ph: x.ph, wear: x.wear, float: x.float, range: x.range, st: x.st, value: x.value, caseId: x.caseId, at: x.at })),
      hist,
    };
  }

  // ---------- comptes ----------
  playerList() {
    return this.sql.exec('SELECT name, games FROM players ORDER BY seen DESC, name LIMIT 300').toArray()
      .map((r) => ({ name: r.name, games: JSON.parse(r.games) }));
  }
  askLogin(ws, error = '') {
    ws.serializeAttachment(null);
    this.send(ws, { t: 'login', players: this.playerList(), error });
  }
  async pinHash(pin, salt) { return sha256(`croco-casino:${salt}:${pin}`); }
  async checkToken(token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
    const hash = await sha256(token);
    return this.sql.exec('SELECT player_id AS id FROM tokens WHERE token = ?', hash).toArray()[0]
      || this.sql.exec('SELECT id FROM players WHERE token = ?', hash).toArray()[0] || null; // anciens comptes
  }
  async remember(token, id) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) return;
    this.sql.exec('INSERT OR REPLACE INTO tokens (token, player_id, created) VALUES (?, ?, ?)', await sha256(token), id, Date.now());
  }
  async welcome(ws, id) {
    const pl = this.load(id);
    if (!pl) return this.askLogin(ws);
    this.sql.exec('UPDATE players SET seen = ? WHERE id = ?', Date.now(), id);
    ws.serializeAttachment({ id: pl.id, name: pl.name, at: Date.now() });
    this.send(ws, {
      t: 'welcome', me: this.me(pl), board: this.board(), boards: this.boardData().list, feed: this.feed,
      round: await this.roundView(), table: [...this.table.values()], online: this.onlineNames().length, onlineNames: this.onlineNames(),
      duels: this.duelView(), c4: this.c4View(pl.id),
    });
    // Les gifs qu'on lui a envoyés et qu'il n'a pas encore jetés
    this.sql.exec('DELETE FROM gifts WHERE expires > 0 AND expires < ?', Date.now());
    const gifts = this.sql.exec('SELECT id, from_name AS "from", mode, url, name, w, h, expires FROM gifts WHERE to_id = ? ORDER BY id', pl.id).toArray();
    if (gifts.length) this.send(ws, { t: 'gifs', add: gifts, initial: true });
    await this.checkMatches();
    const m = this.matchOf(pl.id);
    if (m) this.send(ws, { t: 'match', match: this.matchView(m, pl.id) });
    this.broadcast(this.online());
  }
  // Appareil déjà connu : on entre directement
  async hello(ws, msg) {
    const row = await this.checkToken(msg.token);
    if (row) return this.welcome(ws, row.id);
    this.askLogin(ws);
  }
  // Nouveau compte : { id } ou { error } (site et Evergreen 2)
  async createPlayer(nameIn, pinIn) {
    const name = String(nameIn || '').trim(), pin = String(pinIn || '');
    if (!NAME_RE.test(name)) return { error: 'Pseudo : 2 à 16 caractères.' };
    if (!/^\d{4}$/.test(pin)) return { error: 'Le code fait 4 chiffres.' };
    if (this.sql.exec('SELECT 1 FROM players WHERE name = ?', name).toArray().length) return { error: 'Pseudo déjà pris.' };
    const salt = crypto.randomUUID();
    const start = newPlayer();
    start.balance = WELCOME_BONUS; // cadeau de bienvenue : ce n'est pas un dépôt
    this.sql.exec('INSERT INTO players (name, token, data, created, pin, score) VALUES (?, ?, ?, ?, ?, ?)',
      name, 'compte:' + crypto.randomUUID(), JSON.stringify(start), Date.now(), `${salt}:${await this.pinHash(pin, salt)}`, score(start));
    const id = this.sql.exec('SELECT id FROM players WHERE name = ?', name).one().id;
    this.addHist(id, WELCOME_BONUS, WELCOME_BONUS, 'Cadeau de bienvenue', 'wallet'); // le graphique du profil part de là
    return { id };
  }
  async register(ws, msg) {
    const r = await this.createPlayer(msg.name, msg.pin);
    if (r.error) return this.askLogin(ws, r.error);
    await this.remember(msg.token, r.id);
    return this.welcome(ws, r.id);
  }
  // Le nom et le code : { id } si c'est bon, sinon { error } (site et Evergreen 2)
  async checkPin(nameIn, pinIn) {
    const name = String(nameIn || '').trim(), pin = String(pinIn || '');
    const row = this.sql.exec('SELECT id, name, pin FROM players WHERE name = ?', name).toArray()[0];
    if (!row) return { error: 'Joueur inconnu.' };
    const key = row.name.toLowerCase(), f = this.fails.get(key) || { n: 0, until: 0 };
    if (f.until > Date.now()) return { error: 'Trop d’essais, réessaie dans 1 min.' };
    if (!row.pin) {
      // Compte créé avant les codes : le premier code tapé devient le sien
      if (!/^\d{4}$/.test(pin)) return { error: 'Le code fait 4 chiffres.' };
      const salt = crypto.randomUUID();
      this.sql.exec('UPDATE players SET pin = ? WHERE id = ?', `${salt}:${await this.pinHash(pin, salt)}`, row.id);
    } else {
      const [salt, hash] = row.pin.split(':');
      if ((await this.pinHash(pin, salt)) !== hash) {
        f.n++;
        if (f.n >= 5) { f.n = 0; f.until = Date.now() + 60000; }
        this.fails.set(key, f);
        return { error: f.until > Date.now() ? 'Trop d’essais, réessaie dans 1 min.' : 'Code incorrect.' };
      }
    }
    this.fails.delete(key);
    return { id: row.id };
  }
  async login(ws, msg) {
    const r = await this.checkPin(msg.name, msg.pin);
    if (r.error) return this.askLogin(ws, r.error);
    await this.remember(msg.token, r.id);
    return this.welcome(ws, r.id);
  }
  async logout(ws, msg) {
    if (typeof msg.token === 'string') this.sql.exec('DELETE FROM tokens WHERE token = ?', await sha256(msg.token));
    this.askLogin(ws);
  }

  // ---------- messages ----------
  async webSocketMessage(ws, data) {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (msg.t === 'hello') return this.hello(ws, msg);
    if (msg.t === 'login') return this.login(ws, msg);
    if (msg.t === 'register') return this.register(ws, msg);
    if (msg.t === 'logout') return this.logout(ws, msg);
    const who = ws.deserializeAttachment();
    if (!who) return this.askLogin(ws);
    if (msg.t === 'ping') {
      const was = this.activeNames().join('|');
      ws.serializeAttachment({ ...who, at: Date.now() });
      if (this.activeNames().join('|') !== was) this.broadcast(this.online());
      if (this.matches.length) await this.checkMatches();
      if (this.c4.games.length || this.c4.invites.length) await this.checkC4();
      return;
    }
    if (msg.t === 'gifrm') { this.sql.exec('DELETE FROM gifts WHERE id = ? AND to_id = ?', Number(msg.gid), who.id); return; }
    if (msg.t === 'players') {
      const on = new Set(this.onlineNames());
      const list = this.sql.exec('SELECT name FROM players ORDER BY seen DESC LIMIT 300').toArray().map((r) => ({ name: r.name, online: on.has(r.name) }));
      return this.send(ws, { t: 'res', id: msg.id, ok: true, result: list });
    }
    if (msg.t === 'market') {
      const m = await this.market();
      return this.send(ws, { t: 'res', id: msg.id, ok: true, result: { prices: m.prices, hist: m.hist, news: m.news, pool: m.pool, t: m.t, s: msg.span != null ? series(m, Math.max(0, Number(msg.span) || 0)) : undefined } });
    }
    if (msg.t === 'hist') {
      // 400 mouvements plus anciens que « before » (le plus récent d'abord)
      const row = this.sql.exec('SELECT id FROM players WHERE name = ?', String(msg.name || '')).toArray()[0];
      const list = row ? this.sql.exec('SELECT id, at, d, b, l, g, open FROM hist WHERE player_id = ? AND id < ? ORDER BY id DESC LIMIT 400', row.id, Number(msg.before) || 9e15).toArray() : [];
      return this.send(ws, { t: 'res', id: msg.id, ok: true, result: list });
    }
    if (msg.t === 'curve') {
      const row = this.sql.exec('SELECT id FROM players WHERE name = ?', String(msg.name || '')).toArray()[0];
      return this.send(ws, { t: 'res', id: msg.id, ok: true, result: row ? this.curve(row.id, Math.max(0, Number(msg.since) || 0)) : [] });
    }
    if (msg.t === 'profit') {
      const row = this.sql.exec('SELECT id FROM players WHERE name = ?', String(msg.name || '')).toArray()[0];
      const ms = Math.max(6e4, Math.min(3650 * 864e5, Number(msg.ms) || 0));
      return this.send(ws, { t: 'res', id: msg.id, ok: true, result: row ? this.profitSince(row.id, ms) : 0 });
    }
    if (msg.t === 'profile') {
      const prof = this.profile(msg.name);
      return this.send(ws, prof ? { t: 'res', id: msg.id, ok: true, result: prof } : { t: 'res', id: msg.id, ok: false, error: 'Joueur introuvable.' });
    }
    if (msg.t !== 'req') return;
    if (!this.allow(who.id)) return this.send(ws, { t: 'res', id: msg.id, ok: false, error: 'Doucement : trop de requêtes.' });
    const pl = this.load(who.id);
    if (!pl) return;
    if (Date.now() - (who.at || 0) > 60000) {
      const wasActive = this.activeCount();
      ws.serializeAttachment({ ...who, at: Date.now() });
      const n = this.activeCount();
      if (n !== wasActive) this.broadcast(this.online());
    }
    this.send(ws, { t: 'res', id: msg.id, ...(await this.play(pl, msg)) });
  }
  // Un coup dans un jeu (site et Evergreen 2) : { ok: true, result, me } ou { ok: false, error }
  async play(pl, msg) {
    try {
      let res;
      const before = pl.p.balance, playedBefore = totalPlayed(pl.p);
      const ctx = { rng, caseList: caseData.cases, now: Date.now() };
      if (msg.game === 'roulette' && msg.action === 'bet') res = await this.rouletteBet(pl, msg.params);
      else if (msg.game === 'roulette') throw new GameError('En ligne, la roulette se joue en tours partagés.');
      else if (msg.game === 'gifs' && msg.action === 'send') res = this.sendGifs(pl, msg.params || {}, ctx);
      else if (msg.game === 'account') res = await this.account(pl, msg.action, msg.params || {});
      else if (msg.game === 'rps' && ['duel', 'accept', 'cancel', 'move', 'decline'].includes(msg.action)) res = await this.duel(pl, msg.action, msg.params || {});
      else if (msg.game === 'c4') res = await this.c4Action(pl, msg.action, msg.params || {});
      else if (msg.game === 'evergreen') res = this.dsShop(pl, msg.action, msg.params || {});
      else {
        if (msg.game === 'stocks') { const m = await this.market(); ctx.prices = m.prices; ctx.pool = m.pool; }
        res = run(pl.p, msg.game, msg.action, msg.params || {}, ctx);
        if (msg.game === 'stocks' && msg.action === 'buy') await this.ctx.storage.put('market', this.mk); // garde le total investi
      }
      this.bonusNow = this.boostGame(pl, msg.game, msg.action, res);
      this.save(pl);
      this.track(pl.id, msg.game, msg.action, res, totalPlayed(pl.p) - playedBefore); // avant autoRunHist : records coup par coup
      const d = pl.p.balance - before, label = res.label || historyLabel(msg.game, msg.action, msg.params || {}, res.result, res.feed), round = roundPhase(msg.game, msg.action, res);
      if (res.noHist) { /* Croco 4 : l'historique est tenu par la partie elle-même */ }
      else if (res.feed && res.feed.run) this.autoRunHist(pl, msg.game, d, res);
      else if (round) this.roundHist(pl.id, msg.game, d, pl.p.balance, label, round);
      else this.addHist(pl.id, d, pl.p.balance, label, msg.game);
      if (msg.game === 'crash' && msg.action === 'start') this.crashTimer(pl.id);
      const out = { ok: true, result: res.result, me: this.me(pl) };
      if (msg.game === 'blackjack') this.updateTable(pl);
      if (res.feed) this.pushFeed({ name: pl.name, at: Date.now(), ...res.feed });
      this.boardSoon();
      this.bonusNow = 0;
      return out;
    } catch (e) {
      this.bonusNow = 0;
      const error = e instanceof GameError ? e.message : 'Erreur du serveur.';
      if (!(e instanceof GameError)) console.error(e);
      return { ok: false, error };
    }
  }

  // ---------- Evergreen 2 (le jeu 3DS de Mamafly1) ----------
  // Les consoles envoient { t, token, ... } en POST sur /ds et reçoivent un JSON plat, facile à lire en C.
  // Mêmes comptes, mêmes règles, même historique que le site ; seuls les jeux solo y sont (pas la roulette partagée
  // ni les duels). La boutique VIP vend des cosmétiques du jeu (jamais de pièces du jeu : les deux argents ne se
  // mélangent pas).
  async ds(request) {
    const rep = (o) => new Response(JSON.stringify(o), { headers: { 'Content-Type': 'application/json' } });
    let msg;
    try { msg = JSON.parse(await request.text()); } catch { return rep({ ok: 0, err: 'Requête illisible.' }); }
    if (msg.t === 'login' || msg.t === 'register') {
      if (typeof msg.token !== 'string' || msg.token.length < 20) return rep({ ok: 0, err: 'Jeton manquant.' });
      const r = msg.t === 'login' ? await this.checkPin(msg.name, msg.pin) : await this.createPlayer(msg.name, msg.pin);
      if (r.error) return rep({ ok: 0, err: r.error });
      await this.remember(msg.token, r.id);
      return rep({ ok: 1, ...this.dsMe(this.load(r.id)) });
    }
    if (msg.t === 'users') {  // la liste des comptes (par classement), pour choisir le sien sur la console
      const rows = this.sql.exec('SELECT name FROM players ORDER BY score DESC LIMIT 60').toArray();
      return rep({ ok: 1, n: rows.length, names: rows.map((r) => r.name).join('|') });
    }
    if (msg.t === 'lb') {  // un classement du site, une page à la fois (public : noms et chiffres, jamais de codes) ; p = 0 « argent total », puis les 8 autres
      const list = this.boardData().list, n = list.length + 1, p = Math.max(0, Math.min(n - 1, msg.p | 0));
      const grp = (v, d) => { const [a, b] = Math.abs(v).toFixed(d).split('.'); return a.replace(/\B(?=(\d{3})+$)/g, ' ') + (b ? ',' + b : ''); };
      const eu = (v) => (v < 0 ? '-' : '') + grp(v, 2) + ' €';
      let titre, sous, col, noms, vals;
      if (p === 0) {
        const rows = this.board().slice(0, 10);
        titre = 'ARGENT TOTAL'; sous = 'Le plus riche du casino'; col = 'ARGENT';
        noms = rows.map((r) => r.name); vals = rows.map((r) => (r.score > 0.004 ? '+' : '') + eu(r.score));
      } else {
        const b = list[p - 1];
        titre = b.title.toUpperCase(); sous = b.label; col = b.col || '';
        noms = b.rows.map((r) => r.name);
        vals = b.rows.map((r) => (b.unit === 'eur' ? eu(r.v) : b.unit === 'x' ? '×' + grp(r.v, r.v < 10 ? 2 : 0) : b.unit === 'rare' ? '1 sur ' + grp(r.v, 0) : grp(r.v, 0)));
      }
      return rep({ ok: 1, n, p, titre, sous, col, k: noms.length, noms: noms.join('|'), vals: vals.join('|') });
    }
    const row = await this.checkToken(msg.token);
    const pl = row && this.load(row.id);
    if (!pl) return rep({ ok: 0, err: 'Connecte-toi.', login: 1 });
    this.sql.exec('UPDATE players SET seen = ? WHERE id = ?', Date.now(), pl.id);
    if (msg.t === 'req' || msg.t === 'moi' || msg.t === 'market') {  // la console est là : « en ligne » pendant 75 s
      const was = this.dsNames().includes(pl.name);
      this.dsAt.set(pl.id, { name: pl.name, at: Date.now() });
      if (!was) this.broadcast(this.online());
    }
    if (msg.t === 'moi') return rep({ ok: 1, ...this.dsMe(pl) });
    if (msg.t === 'market') return rep({ ok: 1, ...dsMarket(await this.market()), ...this.dsMe(pl) });
    if (msg.t === 'logout') { this.sql.exec('DELETE FROM tokens WHERE token = ?', await sha256(msg.token)); return rep({ ok: 1 }); }
    if (msg.t !== 'req' && msg.t !== 'sync') return rep({ ok: 0, err: 'Requête inconnue.' });
    if (!this.allow(pl.id)) return rep({ ok: 0, err: 'Doucement : trop de requêtes.' });
    if (msg.t === 'sync') {  // les tours joués sur la console, envoyés d'un coup quand le joueur ferme la machine
      try { this.dsSync(pl, msg); } catch (e) {
        if (!(e instanceof GameError)) console.error(e);
        return rep({ ok: 0, err: e instanceof GameError ? e.message : 'Erreur du serveur.' });
      }
      return rep({ ok: 1, ...this.dsMe(this.load(pl.id)) });
    }
    // la roulette d'Evergreen 2 (08/12) : la console joue ses tours elle-même (envoi « sync »), mais montre les jetons posés par
    // les autres joueurs sur le tour partagé du site : rn les noms, rc les mises « clé,centimes » de tous les autres joueurs
    if (msg.game === 'roulette' && msg.action === 'dsetat') {
      const v = await this.roundView(), others = v.players.filter((x) => x.name !== pl.name), cs = [];
      for (const o of others) for (const [k, a] of Object.entries(o.bets || {})) if (cs.length < 28) cs.push(`${k},${Math.round(a * 100)}`);
      return rep({ ok: 1, rn: others.map((x) => x.name).join('|'), rc: cs.join('|'), rph: v.phase, ...this.dsMe(pl) });  // (listes en « a|b|c » : la console les lit comme les autres)
    }
    if (!DS_GAMES.includes(msg.game)) return rep({ ok: 0, err: 'Ce jeu se joue sur le site.' });
    // la caisse : sur la console, l'objet est revendu tout de suite (une seule requête) ; avec keep (Evergreen 2, 08/12),
    // il reste dans l'inventaire du site (comme sur le site), et se vend ensuite avec « sell » / all
    if (msg.game === 'cases' && msg.action === 'dsopen') {
      const keep = !!(msg.params || {}).keep;
      const o = await this.play(pl, { game: 'cases', action: 'open', params: { caseId: (msg.params || {}).caseId } });
      if (!o.ok) return rep({ ok: 0, err: o.error });
      const it = o.result.item;
      if (!keep) {
        const s = await this.play(this.load(pl.id), { game: 'cases', action: 'sell', params: { uid: it.uid } });
        if (!s.ok) return rep({ ok: 0, err: s.error });
      }
      return rep({ ok: 1, n: it.n, tier: DS_TIERS.indexOf(it.t), wear: it.wear || '', st: it.st ? 1 : 0, value: it.value, keep: keep ? 1 : 0, ...this.dsMe(this.load(pl.id)) });
    }
    // l'inventaire pour la console (08/12) : le nombre d'objets, leur valeur, les 5 derniers arrivés
    if (msg.game === 'cases' && msg.action === 'dsinv') return rep({ ok: 1, ...dsInv(pl.p), ...this.dsMe(pl) });
    // les duels entre joueurs (08/12) : Croco 4 et chifoumi contre quelqu'un, site ou console. La console redemande l'état
    // (dsetat, sans rien jouer) toutes les 1,5 s ; chaque coup répond aussi avec l'état, à plat (des clés qui ne servent qu'ici)
    if (msg.game === 'c4' || (msg.game === 'rps' && ['dsetat', 'duel', 'accept', 'cancel', 'move', 'decline'].includes(msg.action))) {
      if (msg.action === 'dsetat') { if (msg.game === 'c4') await this.checkC4(); else await this.checkMatches(); }
      else {
        const r = await this.play(pl, { game: msg.game, action: msg.action, params: msg.params || {} });
        if (!r.ok) return rep({ ok: 0, err: r.error });
      }
      const P = this.load(pl.id);
      return rep({ ok: 1, ...(msg.game === 'c4' ? this.dsC4(P) : this.dsRps(P)), ...this.dsMe(P) });
    }
    const r = await this.play(pl, { game: msg.game, action: msg.action, params: msg.params || {} });
    if (!r.ok) return rep({ ok: 0, err: r.error });
    return rep({ ok: 1, ...dsView(msg.game, r.result), ...this.dsMe(this.load(pl.id)) });
  }
  dsRps(pl) {
    const me = pl.name.toLowerCase(), mv = (x) => RPS_MOVES.indexOf(x);
    const ds = this.duels.filter((d) => d.fromId === pl.id || !d.to || d.to.toLowerCase() === me).slice(0, 6);
    const o = { ron: this.onlineNames().filter((n) => n !== pl.name).slice(0, 12).join('|'), rdn: ds.length, rdi: ds.map((d) => d.id).join('|'),
      rdf: ds.map((d) => d.from).join('|'), rdb: ds.map((d) => d.bet), rdm: ds.map((d) => (d.fromId === pl.id ? 1 : 0)), rdt: ds.map((d) => (d.to ? 1 : 0)) };
    let m = this.matchOf(pl.id);
    if (!m) { const x = this.rpsDone.get(pl.id); if (x && Date.now() - x.end < 60000) m = x; }
    if (!m) return { ...o, rmid: '' };
    const v = this.matchView(m, pl.id), l = v.last;
    return { ...o, rmid: v.id, rmop: v.opp, rmbet: v.bet, rms0: v.score[0], rms1: v.score[1], rmrd: v.round, rmmy: mv(v.myMove), rmoc: v.oppChosen ? 1 : 0,
      rmleft: v.left, rmfin: v.phase === 'done' ? 1 : 0, rmcib: v.target, rmres: v.result ? ['cancel', 'win', 'lose'].indexOf(v.result) : -1,
      rlrd: l ? l.round : 0, rlmy: l ? mv(l.mine) : -1, rlop: l ? mv(l.theirs) : -1, rlres: l ? ['draw', 'win', 'lose'].indexOf(l.outcome) : -1, rlto: l && l.timeout ? 1 : 0 };
  }
  // le plateau en 42 chiffres (colonne par colonne, de bas en haut) : 0 vide, 1 mon pion, 2 le sien
  dsC4(pl) {
    const v = this.c4View(pl.id), inv = v.invites.slice(0, 6);
    const o = { qon: this.onlineNames().filter((n) => n !== pl.name).slice(0, 12).join('|'), qin: inv.length, qii: inv.map((x) => x.id).join('|'),
      qiw: inv.map((x) => (x.mine ? x.to : x.from)).join('|'), qiv: inv.map((x) => x.val), qim: inv.map((x) => (x.mine ? 1 : 0)) };
    const g = v.game;
    if (!g) return { ...o, qgid: '' };
    const cell = (x) => (x == null ? '0' : x === g.me ? '1' : '2');
    return { ...o, qgid: g.id, qop: g.names[1 - g.me], qval: g.val, qb: g.board.map((col) => [0, 1, 2, 3, 4, 5].map((r) => cell(col[r])).join('')).join(''),
      qtour: g.turn === g.me ? 1 : 0, qpot: g.pot, qpaid: g.paid[g.me], qleft: g.left, qfin: g.phase === 'done' ? 1 : 0,
      qwin: g.winner == null ? -1 : g.winner === -1 ? 0 : g.winner === g.me ? 1 : 2, qline: (g.line || []).flat(), qlast: g.last || [], qwhy: g.why };
  }
  // Les tours d'une console (voir applySync) : un envoi déjà pris (même sid, réponse perdue) n'est pas compté deux fois.
  // Une ligne d'historique par jeu, et les records / parties comme si les tours avaient été joués ici.
  dsSync(pl, msg) {
    const p = pl.p;
    if (!p.evergreen) p.evergreen = { cosm: [] };
    if (typeof msg.sid === 'number' && msg.sid > 0 && p.evergreen.sync === msg.sid) return;
    let b = p.balance;
    const { rounds } = applySync(p, msg.r);
    if (typeof msg.sid === 'number' && msg.sid > 0) p.evergreen.sync = msg.sid;
    this.save(pl);
    const LABEL = { slots: (n) => `Machine à sous : ${n} tours`, plinko: (n) => `Plinko : ${n} billes`, blackjack: (n) => `Blackjack : ${n} mains`, crash: (n) => `Fusée : ${n} vols`, rps: (n) => `Chifoumi : ${n} parties`, roulette: (n) => `Roulette : ${n} tours` };
    this.bonusNow = 0;
    for (const r of rounds) {
      b = money(b + r.d);
      this.rec(pl.id, 'parties', r.n);
      if (r.mult > 1) this.rec(pl.id, 'mult', money(r.mult), 'max', r.g);
      if (r.win > 0) this.winRec(pl.id, r.win, r.g);
      if (r.d) this.sql.exec('INSERT INTO hist (player_id, at, d, b, l, g, open) VALUES (?, ?, ?, ?, ?, ?, 0)', pl.id, Date.now(), r.d, b, LABEL[r.g](r.n), r.g);
      if (r.tb > 0) {  // le totem croco d'Evergreen 2 : une ligne à part dans l'historique
        b = money(b + r.tb);
        this.sql.exec('INSERT INTO hist (player_id, at, d, b, l, g, open) VALUES (?, ?, ?, ?, ?, ?, 0)', pl.id, Date.now(), r.tb, b, 'Bonus totem croco', r.g);
      }
    }
    this.boardSoon();
  }
  dsMe(pl) {
    const p = pl.p, sc = score(p);
    const rank = this.sql.exec('SELECT COUNT(*) AS n FROM players WHERE score > ?', sc).one().n + 1;
    const st = p.stocks || {};
    return {
      nom: pl.name, bal: p.balance, rang: rank, score: sc,
      sh: COMPANIES.map((c) => (st[c.id] ? st[c.id].sh : 0)), ct: COMPANIES.map((c) => (st[c.id] ? st[c.id].cost : 0)),
      cosm: ((p.evergreen || {}).cosm || []).join(','),
    };
  }
  // La boutique VIP d'Evergreen 2 : des cosmétiques du jeu, payés avec l'argent du site
  dsShop(pl, action, params) {
    const p = pl.p;
    if (!p.evergreen) p.evergreen = { cosm: [] };
    if (action !== 'buy') throw new GameError('Action inconnue.');
    const c = DS_COSM.find((x) => x.id === params.id);
    if (!c) throw new GameError('Objet inconnu.');
    if (p.evergreen.cosm.includes(c.id)) throw new GameError('Tu l’as déjà.');
    if (c.prix > p.balance + 1e-9) throw new GameError('Solde insuffisant.');
    p.balance = money(p.balance - c.prix);
    p.evergreen.cosm.push(c.id);
    return { result: { id: c.id, payout: 0, balance: p.balance }, label: `Evergreen 2 : ${c.nom}` };
  }
  async webSocketClose(ws) {
    try { ws.close(); } catch {}
    this.broadcast(this.online(ws));
  }
  async webSocketError(ws) { await this.webSocketClose(ws); }

  allow(id) {
    const now = Date.now(), r = this.rate.get(id) || { t: now, n: 0 };
    if (now - r.t > 1000) { r.t = now; r.n = 0; }
    r.n++;
    this.rate.set(id, r);
    return r.n <= 15;
  }

  send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch {} }
  broadcast(obj) {
    const s = JSON.stringify(obj);
    for (const ws of this.ctx.getWebSockets()) { try { ws.send(s); } catch {} }
  }
  pushFeed(e) {
    if (e.run) this.feed = this.feed.filter((x) => !(x.run === e.run && x.name === e.name)); // série auto : la ligne est remplacée
    this.feed.unshift(e);
    this.feed.length = Math.min(this.feed.length, 30);
    this.ctx.storage.put('feed', this.feed);
    this.broadcast({ t: 'feed', e });
  }
  boardSoon() {
    if (this.boardTimer) return;
    this.boardTimer = setTimeout(() => { this.boardTimer = 0; this.broadcast(this.boardMsg()); }, 1200);
  }
  updateTable(pl) {
    const v = bjView(pl.p.bj);
    if (v) this.table.set(pl.id, { name: pl.name, hand: v, at: Date.now() });
    for (const [k, s] of this.table) if (Date.now() - s.at > 120000) this.table.delete(k);
    this.broadcast({ t: 'table', table: [...this.table.values()] });
  }

  // ---------- gifs ----------
  sendGifs(pl, params, ctx) {
    const target = this.sql.exec('SELECT id, name FROM players WHERE name = ?', String(params.to || '')).toArray()[0];
    if (!target) throw new GameError('Joueur introuvable.');
    if (target.id === pl.id) throw new GameError('Tu ne peux pas t’envoyer un gif à toi-même.');
    if (!this.activeNames().includes(target.name)) throw new GameError(`${target.name} n’est pas en ligne : les gifs ne s’envoient qu’aux joueurs connectés.`);
    const g = params.gif || {};
    const url = String(g.url || '');
    if (url.length > 2000 || !/^https?:\/\//.test(url)) throw new GameError('Lien de gif invalide.');
    const name = String(g.name || 'gif').replace(/\s+/g, ' ').trim().slice(0, 60) || 'gif';
    const r = run(pl.p, 'gifs', 'send', { mode: params.mode, qty: params.qty }, ctx);
    const qty = r.result.qty, mode = r.result.mode, now = Date.now();
    const w = Math.max(0, Math.min(4000, Number(g.w) || 0)), h = Math.max(0, Math.min(4000, Number(g.h) || 0));
    const add = [];
    for (let i = 0; i < qty; i++) {
      this.sql.exec('INSERT INTO gifts (to_id, from_name, mode, url, name, w, h, created, expires) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        target.id, pl.name, mode, url, name, w, h, now, mode === 'full' ? now + 20000 : 0);
      add.push({ id: this.sql.exec('SELECT last_insert_rowid() AS id').one().id, from: pl.name, mode, url, name, w, h, expires: mode === 'full' ? now + 20000 : 0 });
    }
    // au-delà de 120 gifs à l'écran, les plus vieux partent (sinon le téléphone rame)
    this.sql.exec('DELETE FROM gifts WHERE to_id = ? AND id NOT IN (SELECT id FROM gifts WHERE to_id = ? ORDER BY id DESC LIMIT 120)', target.id, target.id);
    // le receveur est boosté (voir addBoost)
    const tp = this.load(target.id), boost = tp && addBoost(tp.p, mode, qty, now);
    if (boost) this.save(tp);
    const mins = boost ? Math.max(1, Math.round((boost.until - now) / 60000)) : 0;
    const note = `${pl.name} t’a envoyé ${qty}x ${name}` + (boost ? ` : boost +${boost.pct} % sur tes gains pendant ${mins} min` : '');
    for (const ws of this.ctx.getWebSockets()) {
      const w2 = ws.deserializeAttachment();
      if (w2 && w2.id === target.id) { this.send(ws, { t: 'gifs', add, note }); if (tp) this.send(ws, { t: 'me', me: this.me(tp) }); }
    }
    return { result: { ...r.result, to: target.name }, feed: { game: 'gifs', bet: 0, payout: 0, to: target.name, qty, gif: name, mode } };
  }

  // ---------- fusée : fin du vol annoncée par le serveur ----------
  crashTimer(id) {
    const pl = this.load(id);
    const c = pl && pl.p.crash;
    if (!c) return;
    const end = Math.min(c.at + timeTo(c.point), c.auto && c.auto <= c.point ? c.at + timeTo(c.auto) : Infinity);
    setTimeout(() => this.crashEnd(id), Math.max(0, end - Date.now()) + 40);
  }
  crashEnd(id) {
    const pl = this.load(id);
    if (!pl || !pl.p.crash) return;
    const before = pl.p.balance;
    const res = run(pl.p, 'crash', 'state', {}, { rng, now: Date.now() });
    if (!res.result.done) { this.crashTimer(id); return; }
    this.bonusNow = this.boostGame(pl, 'crash', 'state', res);
    this.save(pl);
    this.roundHist(pl.id, 'crash', pl.p.balance - before, pl.p.balance, historyLabel('crash', 'state', {}, res.result), { done: true });
    this.bonusNow = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const w = ws.deserializeAttachment();
      if (w && w.id === id) this.send(ws, { t: 'crash', result: res.result, me: this.me(pl) });
    }
    if (res.feed) this.pushFeed({ name: pl.name, at: Date.now(), ...res.feed });
    this.boardSoon();
  }

  // ---------- chifoumi : défis entre joueurs, partie en 3 points ----------
  // Un défi (mise + adversaire facultatif) attend qu'un joueur l'accepte. La partie se joue alors manche par manche :
  // chacun choisit son coup en secret, le serveur révèle les deux, le premier à 3 points gagne les deux mises.
  // 30 s par manche : celui qui ne joue pas perd le point ; si personne ne joue deux manches de suite, tout est remboursé.
  duelView() { return this.duels.map(({ id, from, bet, to, at }) => ({ id, from, bet, to, at })); }
  async saveDuels() { await this.ctx.storage.put('duels', this.duels); this.broadcast({ t: 'duels', duels: this.duelView() }); }
  notify(id, obj) { for (const ws of this.ctx.getWebSockets()) { const w = ws.deserializeAttachment(); if (w && w.id === id) this.send(ws, obj); } }
  matchOf(id) { return this.matches.find((m) => m.phase === 'play' && m.p.some((x) => x.id === id)); }
  matchView(m, id) {
    const i = m.p[0].id === id ? 0 : 1, j = 1 - i, mv = (x) => (x == null ? null : RPS_MOVES[x]);
    const l = m.last;
    return {
      id: m.id, opp: m.p[j].name, bet: m.bet, score: [m.score[i], m.score[j]], round: m.round, myMove: mv(m.moves[i]), oppChosen: m.moves[j] != null,
      left: Math.max(0, m.deadline - Date.now()), phase: m.phase, target: WIN_POINTS,
      last: l ? { round: l.round, mine: mv(l.moves[i]), theirs: mv(l.moves[j]), outcome: l.w === -1 ? 'draw' : l.w === i ? 'win' : 'lose', timeout: l.timeout } : null,
      result: m.phase === 'done' ? (m.winner === -1 ? 'cancel' : m.winner === i ? 'win' : 'lose') : null,
    };
  }
  pushMatch(m) { for (const x of m.p) this.notify(x.id, { t: 'match', match: this.matchView(m, x.id) }); }
  async saveMatches() { this.matches = this.matches.filter((m) => m.phase === 'play'); await this.ctx.storage.put('matches', this.matches); }
  matchTimer(m) { setTimeout(() => this.matchTick(m.id), Math.max(0, m.deadline - Date.now()) + 100); }
  async matchTick(id) {
    const m = this.matches.find((x) => x.id === id && x.phase === 'play');
    if (!m || Date.now() < m.deadline - 50) return;
    this.resolveRound(m, true, null);
    this.pushMatch(m);
    await this.saveMatches();
    if (m.phase === 'play') this.matchTimer(m);
  }
  // Manches en retard (le serveur a pu s'endormir) : réglées au prochain signe de vie
  async checkMatches() { for (const m of this.matches.filter((x) => x.phase === 'play' && x.deadline < Date.now())) await this.matchTick(m.id); }
  resolveRound(m, timeout, pl) {
    const [a, b] = m.moves;
    let w;
    if (a == null && b == null) { m.idle = (m.idle || 0) + 1; w = -1; }
    else {
      m.idle = 0;
      if (a == null) w = 1; else if (b == null) w = 0;
      else { const o = rpsOutcome(a, b); w = o === 'win' ? 0 : o === 'lose' ? 1 : -1; }
    }
    if (w >= 0) m.score[w]++;
    m.last = { round: m.round, moves: [a, b], w, timeout: timeout && (a == null || b == null) };
    m.moves = [null, null]; m.round++; m.deadline = Date.now() + ROUND_MS;
    if (w >= 0 && m.score[w] >= WIN_POINTS) return this.finishMatch(m, w, pl);
    if (m.idle >= 2) return this.finishMatch(m, -1, pl);
    return null;
  }
  // Fin de partie : le gagnant prend les deux mises ; partie abandonnée par les deux = remboursée
  finishMatch(m, w, pl) {
    m.phase = 'done'; m.winner = w; m.end = Date.now();
    for (const x of m.p) this.rpsDone.set(x.id, m);
    let mine = null;
    for (let k = 0; k < 2; k++) {
      const cur = pl && pl.id === m.p[k].id, P = cur ? pl : this.load(m.p[k].id);
      if (!P) continue;
      const pay = w === -1 ? m.bet : w === k ? money(m.bet * 2) : 0, b0 = P.p.balance;
      P.p.balance = money(b0 + pay);
      P.p.played.rps = (P.p.played.rps || 0) + 1;
      this.rec(P.id, 'parties', 1);
      if (w === k) this.rec(P.id, 'rps', 1);
      const outcome = w === -1 ? 'draw' : w === k ? 'win' : 'lose';
      const label = `Chifoumi contre ${m.p[1 - k].name} : ${w === -1 ? 'annulé' : outcome === 'win' ? 'gagné' : 'perdu'} (${m.score[k]}–${m.score[1 - k]})`;
      if (cur) mine = { outcome, label, payout: pay };
      else { this.save(P); this.addHist(P.id, pay, P.p.balance, label, 'rps'); this.notify(P.id, { t: 'me', me: this.me(P) }); }
    }
    if (w >= 0) this.pushFeed({ name: m.p[w].name, at: Date.now(), game: 'rps', bet: m.bet, payout: money(m.bet * 2), outcome: 'win', vs: m.p[1 - w].name, score: `${m.score[w]}–${m.score[1 - w]}` });
    this.boardSoon();
    return mine;
  }
  async duel(pl, action, params) {
    // défis de plus de 30 min sans réponse : remboursés
    for (const d of this.duels.filter((x) => Date.now() - x.at > 30 * 60000)) await this.refundDuel(d, pl);
    await this.checkMatches();
    if (action === 'duel') {
      if (this.duels.filter((d) => d.fromId === pl.id).length >= 3) throw new GameError('3 défis ouverts maximum.');
      let to = null;
      if (params.to) {
        const t = this.sql.exec('SELECT id, name FROM players WHERE name = ?', String(params.to)).toArray()[0];
        if (!t) throw new GameError('Joueur introuvable.');
        if (t.id === pl.id) throw new GameError('Tu ne peux pas te défier toi-même.');
        to = t.name;
      }
      const bet = readBet(pl.p, params.bet);
      pl.p.balance = money(pl.p.balance - bet);
      const d = { id: crypto.randomUUID().slice(0, 8), from: pl.name, fromId: pl.id, bet, to, at: Date.now() };
      this.duels.push(d);
      await this.saveDuels();
      if (to) { const t = this.sql.exec('SELECT id FROM players WHERE name = ?', to).one(); this.notify(t.id, { t: 'duelOffer', duel: { id: d.id, from: d.from, bet: d.bet, to: d.to } }); }
      return { result: { duel: d.id, bet, payout: 0, label: 'défi lancé' } };
    }
    if (action === 'move') {
      const m = this.matches.find((x) => x.id === params.mid && x.phase === 'play');
      if (!m) throw new GameError('Cette partie est terminée.');
      const i = m.p.findIndex((x) => x.id === pl.id);
      if (i < 0) throw new GameError('Ce n’est pas ta partie.');
      const move = RPS_MOVES.indexOf(params.move);
      if (move < 0) throw new GameError('Choisis pierre, feuille ou ciseaux.');
      if (m.moves[i] != null) throw new GameError('Tu as déjà joué cette manche.');
      m.moves[i] = move;
      let end = null;
      if (m.moves[1 - i] != null) end = this.resolveRound(m, false, pl);
      this.pushMatch(m);
      await this.saveMatches();
      if (m.phase === 'play' && m.moves.every((x) => x == null)) this.matchTimer(m);
      return { result: { payout: 0, ...(end ? { outcome: end.outcome, label: end.label } : { label: 'coup joué' }) } };
    }
    const d = this.duels.find((x) => x.id === params.id);
    if (!d) throw new GameError('Ce défi n’existe plus.');
    if (action === 'decline') {
      if (!d.to || d.to.toLowerCase() !== pl.name.toLowerCase()) throw new GameError('Ce défi ne t’est pas adressé.');
      await this.refundDuel(d, null);
      this.notify(d.fromId, { t: 'note', text: `${pl.name} a refusé ton défi : ta mise est rendue.` });
      return { result: { declined: true, payout: 0, label: 'défi refusé' } };
    }
    if (action === 'cancel') {
      if (d.fromId !== pl.id) throw new GameError('Ce n’est pas ton défi.');
      pl.p.balance = money(pl.p.balance + d.bet);
      this.duels = this.duels.filter((x) => x !== d);
      await this.saveDuels();
      return { result: { cancelled: true, payout: 0 } };
    }
    // accept : la partie commence
    if (d.fromId === pl.id) throw new GameError('C’est ton propre défi.');
    if (d.to && d.to.toLowerCase() !== pl.name.toLowerCase()) throw new GameError('Ce défi est pour quelqu’un d’autre.');
    if (this.matchOf(pl.id)) throw new GameError('Finis d’abord ta partie en cours.');
    if (this.matchOf(d.fromId)) throw new GameError(`${d.from} est déjà en pleine partie, réessaie dans un instant.`);
    readBet(pl.p, d.bet);
    pl.p.balance = money(pl.p.balance - d.bet);
    this.duels = this.duels.filter((x) => x !== d);
    const m = { id: crypto.randomUUID().slice(0, 8), p: [{ id: d.fromId, name: d.from }, { id: pl.id, name: pl.name }], bet: d.bet,
      score: [0, 0], round: 1, moves: [null, null], deadline: Date.now() + ROUND_MS, phase: 'play', idle: 0, last: null };
    this.matches.push(m);
    await this.saveDuels();
    await this.saveMatches();
    this.notify(d.fromId, { t: 'note', text: `${pl.name} a accepté ton défi : la partie commence dans Chifoumi !` });
    this.pushMatch(m);
    this.matchTimer(m);
    return { result: { match: m.id, bet: d.bet, payout: 0, label: 'duel accepté' } };
  }
  // ---------- Croco 4 (quatre à la suite, en duel) ----------
  // Pas de mise de départ : chaque pion posé coûte la valeur choisie à l'invitation, et le gagnant ramasse tous les pions
  // du plateau (les siens et ceux de l'autre). Plateau plein : chacun reprend ses pions. 30 s par coup, sinon perdu.
  c4Game(id) { return this.c4.games.find((g) => g.phase === 'play' && g.p.some((q) => q.id === id)); }
  c4View(id) {
    const invites = this.c4.invites.filter((x) => x.fromId === id || x.toId === id)
      .map((x) => ({ id: x.id, from: x.from, to: x.to, val: x.val, mine: x.fromId === id }));
    const g = this.c4Game(id) || this.c4.games.filter((x) => x.p.some((q) => q.id === id) && Date.now() - (x.end || 0) < 120000).pop();
    if (!g) return { invites, game: null };
    const me = g.p[0].id === id ? 0 : 1;
    return { invites, game: { id: g.id, me, names: g.p.map((q) => q.name), val: g.val, board: g.board, turn: g.turn, paid: g.paid, pot: g.pot,
      left: Math.max(0, g.deadline - Date.now()), phase: g.phase, winner: g.winner, line: g.line, last: g.last, why: g.why || '' } };
  }
  pushC4(ids) { for (const id of new Set(ids)) this.notify(id, { t: 'c4', c4: this.c4View(id) }); }
  async saveC4() {
    this.c4.games = this.c4.games.filter((g) => g.phase === 'play' || Date.now() - (g.end || 0) < 120000);
    await this.ctx.storage.put('c4', this.c4);
  }
  c4Timer(g) { setTimeout(() => this.c4Tick(g.id), Math.max(0, g.deadline - Date.now()) + 100); }
  async c4Tick(gid) {
    const g = this.c4.games.find((x) => x.id === gid && x.phase === 'play');
    if (!g || Date.now() < g.deadline - 50) return;
    this.c4Finish(g, 1 - g.turn, 'temps écoulé', null); // celui qui devait jouer perd
    await this.saveC4();
    this.pushC4(g.p.map((q) => q.id));
  }
  // Coups en retard (le serveur a pu s'endormir) et invitations trop vieilles : réglés au prochain signe de vie
  async checkC4() {
    for (const g of this.c4.games.filter((x) => x.phase === 'play' && x.deadline < Date.now())) await this.c4Tick(g.id);
    const old = this.c4.invites.filter((x) => Date.now() - x.at > 10 * 60000);
    if (old.length) { this.c4.invites = this.c4.invites.filter((x) => !old.includes(x)); await this.saveC4(); this.pushC4(old.flatMap((x) => [x.fromId, x.toId])); }
  }
  // Fin de partie : w = gagnant (0 ou 1) ou -1 (égalité : chacun reprend ses pions)
  c4Finish(g, w, why, pl) {
    Object.assign(g, { phase: 'done', winner: w, why, end: Date.now() });
    for (let k = 0; k < 2; k++) {
      const cur = pl && pl.id === g.p[k].id, P = cur ? pl : this.load(g.p[k].id);
      if (!P) continue;
      const pay = w === -1 ? g.paid[k] : w === k ? g.pot : 0;
      P.p.balance = money(P.p.balance + pay);
      if (g.pot > 0) { P.p.played.c4 = (P.p.played.c4 || 0) + 1; this.rec(P.id, 'parties', 1); }
      this.save(P);
      const label = `Croco 4 contre ${g.p[1 - k].name} : ${w === -1 ? 'égalité' : w === k ? 'gagné' : 'perdu'}`;
      this.roundHist(P.id, 'c4', pay, P.p.balance, label, { done: true });
      if (!cur) this.notify(P.id, { t: 'me', me: this.me(P) });
    }
    if (w >= 0 && g.pot > 0) this.pushFeed({ name: g.p[w].name, at: Date.now(), game: 'c4', bet: g.paid[w], payout: g.pot, outcome: 'win', vs: g.p[1 - w].name });
    this.boardSoon();
  }
  async c4Action(pl, action, params) {
    await this.checkC4();
    const out = (result) => ({ result: { payout: 0, ...result }, noHist: true });
    if (action === 'state') return out({ c4: this.c4View(pl.id) });
    if (action === 'invite') {
      const t = this.sql.exec('SELECT id, name FROM players WHERE name = ?', String(params.to || '')).toArray()[0];
      if (!t) throw new GameError('Joueur introuvable.');
      if (t.id === pl.id) throw new GameError('Tu ne peux pas te défier toi-même.');
      if (!this.onlineNames().includes(t.name)) throw new GameError(`${t.name} n’est pas en ligne.`);
      const val = money(Number(params.val));
      if (!(val >= c4.C4_MIN && val <= c4.C4_MAX)) throw new GameError('Un pion vaut entre 0,10 € et 100 €.');
      if (val > pl.p.balance + 1e-9) throw new GameError('Il te faut au moins de quoi poser un pion.');
      if (this.c4Game(pl.id)) throw new GameError('Finis d’abord ta partie en cours.');
      this.c4.invites = this.c4.invites.filter((x) => !(x.fromId === pl.id && x.toId === t.id));
      if (this.c4.invites.filter((x) => x.fromId === pl.id).length >= 3) throw new GameError('3 invitations en attente maximum.');
      const inv = { id: crypto.randomUUID().slice(0, 8), fromId: pl.id, from: pl.name, toId: t.id, to: t.name, val, at: Date.now() };
      this.c4.invites.push(inv);
      await this.saveC4();
      this.pushC4([pl.id, t.id]);
      this.notify(t.id, { t: 'c4offer', inv: { id: inv.id, from: inv.from, val } });
      return out({ label: 'invitation envoyée' });
    }
    if (action === 'drop' || action === 'resign') {
      const g = this.c4Game(pl.id);
      if (!g) throw new GameError('Aucune partie en cours.');
      const i = g.p[0].id === pl.id ? 0 : 1;
      if (action === 'resign') this.c4Finish(g, 1 - i, 'abandon', pl);
      else {
        if (g.turn !== i) throw new GameError('Ce n’est pas ton tour.');
        const col = Number(params.col);
        if (!c4.canDrop(g.board, col)) throw new GameError('Cette colonne est pleine.');
        if (pl.p.balance + 1e-9 < g.val) throw new GameError(`Solde insuffisant : un pion coûte ${String(g.val).replace('.', ',')} €.`);
        pl.p.balance = money(pl.p.balance - g.val);
        g.paid[i] = money(g.paid[i] + g.val); g.pot = money(g.pot + g.val);
        const r = c4.drop(g.board, col, i);
        g.last = [col, r];
        this.save(pl);
        this.roundHist(pl.id, 'c4', -g.val, pl.p.balance, `Croco 4 contre ${g.p[1 - i].name} : en cours`, { start: g.paid[i] === g.val });
        const line = c4.winLine(g.board, col, r);
        if (line) { g.line = line; this.c4Finish(g, i, 'quatre à la suite', pl); }
        else if (c4.full(g.board)) this.c4Finish(g, -1, 'plateau plein', pl);
        else { g.turn = 1 - i; g.deadline = Date.now() + c4.C4_MOVE_MS; this.c4Timer(g); }
      }
      await this.saveC4();
      this.pushC4(g.p.map((q) => q.id));
      return out({ c4: this.c4View(pl.id) });
    }
    const inv = this.c4.invites.find((x) => x.id === params.id);
    if (!inv) throw new GameError('Cette invitation n’existe plus.');
    this.c4.invites = this.c4.invites.filter((x) => x !== inv);
    if (action === 'decline' || action === 'cancel') {
      if (action === 'decline' && inv.toId !== pl.id) throw new GameError('Cette invitation ne t’est pas adressée.');
      if (action === 'cancel' && inv.fromId !== pl.id) throw new GameError('Ce n’est pas ton invitation.');
      await this.saveC4();
      this.pushC4([inv.fromId, inv.toId]);
      if (action === 'decline') this.notify(inv.fromId, { t: 'note', text: `${pl.name} a refusé ta partie de Croco 4.` });
      return out({ label: action === 'decline' ? 'invitation refusée' : 'invitation annulée' });
    }
    // accept : la partie commence, celui qui a invité joue en premier
    if (inv.toId !== pl.id) throw new GameError('Cette invitation est pour quelqu’un d’autre.');
    if (this.c4Game(pl.id)) throw new GameError('Finis d’abord ta partie en cours.');
    if (this.c4Game(inv.fromId)) throw new GameError(`${inv.from} est déjà en pleine partie.`);
    const g = { id: crypto.randomUUID().slice(0, 8), p: [{ id: inv.fromId, name: inv.from }, { id: pl.id, name: pl.name }], val: inv.val,
      board: c4.newBoard(), turn: 0, paid: [0, 0], pot: 0, deadline: Date.now() + c4.C4_MOVE_MS, phase: 'play', winner: null, line: null, last: null };
    this.c4.games.push(g);
    await this.saveC4();
    this.c4Timer(g);
    this.notify(inv.fromId, { t: 'note', text: `${pl.name} a accepté : la partie de Croco 4 commence, à toi de jouer !` });
    this.pushC4([inv.fromId, pl.id]);
    return out({ label: 'partie acceptée', c4: this.c4View(pl.id) });
  }
  async refundDuel(d, current) {
    this.duels = this.duels.filter((x) => x !== d);
    if (current && current.id === d.fromId) current.p.balance = money(current.p.balance + d.bet);
    else { const o = this.load(d.fromId); if (o) { o.p.balance = money(o.p.balance + d.bet); this.save(o); this.notify(o.id, { t: 'me', me: this.me(o) }); } }
    await this.saveDuels();
  }

  // ---------- bourse : le marché avance quand quelqu'un regarde ----------
  async market() {
    const m = this.mk;
    if (advance(m, Date.now(), rng)) {
      setMarks(m.prices);
      await this.ctx.storage.put('market', m);
      // le score des joueurs qui ont des actions suit le cours
      for (const r of this.sql.exec(`SELECT id, data FROM players WHERE data LIKE '%"sh":%'`).toArray()) {
        this.sql.exec('UPDATE players SET score = ? WHERE id = ?', score(JSON.parse(r.data)), r.id);
      }
      this.boardSoon();
    }
    return m;
  }

  // ---------- roulette en tours partagés ----------
  async getRound() {
    return (await this.ctx.storage.get('round')) || { id: 0, phase: 'idle', bets: {}, history: [] };
  }
  async roundView(r) {
    r = r || (await this.getRound());
    return {
      id: r.id, phase: r.phase, endsAt: r.endsAt || 0, n: r.n ?? null, history: r.history.slice(0, 12),
      players: Object.values(r.bets).map((b) => ({ name: b.name, total: b.total, bets: b.bets, payout: b.payout ?? null })),
    };
  }
  async rouletteBet(pl, params) {
    const r = await this.getRound();
    if (r.phase === 'spun') throw new GameError('La bille roule : attends le prochain tour.');
    const { bets, total } = readRouletteBets(pl.p, params && params.bets);
    pl.p.balance = money(pl.p.balance - total);
    if (r.phase === 'idle') {
      r.id++; r.phase = 'betting'; r.endsAt = Date.now() + BET_MS; r.bets = {}; r.n = null;
      await this.ctx.storage.setAlarm(r.endsAt);
    }
    const mine = r.bets[pl.id] || { name: pl.name, bets: {}, total: 0 };
    for (const [k, v] of Object.entries(bets)) mine.bets[k] = money((mine.bets[k] || 0) + v);
    mine.total = money(mine.total + total);
    r.bets[pl.id] = mine;
    this.save(pl); // le solde est débité avant d'enregistrer le tour
    await this.ctx.storage.put('round', r);
    this.broadcast({ t: 'round', round: await this.roundView(r) });
    return { result: { placed: bets, bet: total, payout: 0, balance: pl.p.balance, round: r.id } };
  }
  async alarm() {
    const r = await this.getRound();
    if (r.phase === 'betting') {
      const n = roulette.spin(rng);
      r.n = n; r.phase = 'spun'; r.endsAt = Date.now() + SHOW_MS;
      r.history = [n, ...r.history].slice(0, 30);
      const events = [];
      for (const [id, b] of Object.entries(r.bets)) {
        const pl = this.load(+id);
        if (!pl) continue;
        const payout = roulette.settle(b.bets, n);
        pl.p.balance = money(pl.p.balance + payout);
        this.bonusNow = applyBoost(pl.p, b.total, payout, Date.now()); // boost des gifs
        b.payout = money(payout + this.bonusNow);
        pl.p.played.roulette = (pl.p.played.roulette || 0) + 1;
        this.save(pl);
        this.roundHist(pl.id, 'roulette', b.payout, pl.p.balance, `Roulette : ${n}`, { done: true });
        this.bonusNow = 0;
        events.push({ name: pl.name, at: Date.now(), game: 'roulette', bet: b.total, payout, n });
      }
      await this.ctx.storage.put('round', r);
      await this.ctx.storage.setAlarm(r.endsAt);
      this.broadcast({ t: 'round', round: await this.roundView(r) });
      // Chacun reçoit son nouveau solde
      for (const ws of this.ctx.getWebSockets()) {
        const who = ws.deserializeAttachment();
        if (who && r.bets[who.id]) { const pl = this.load(who.id); if (pl) this.send(ws, { t: 'me', me: this.me(pl) }); }
      }
      for (const e of events) this.pushFeed(e);
      this.broadcast(this.boardMsg());
    } else if (r.phase === 'spun') {
      r.phase = 'idle'; r.bets = {}; r.endsAt = 0;
      await this.ctx.storage.put('round', r);
      this.broadcast({ t: 'round', round: await this.roundView(r) });
    }
  }
}
