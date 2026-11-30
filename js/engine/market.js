// Bourse : quatre entreprises dont le cours bouge chaque minute, avec des actus qui font des sauts.
// Le serveur garde l'état et le fait avancer quand quelqu'un regarde (le hasard vient du serveur, personne ne peut prévoir).
export const FEE = 0.01; // 1 % à l'achat et à la vente
export const COMPANIES = [
  { id: 'caca', name: 'Caca Cola', sector: 'Boissons', base: 48 },
  { id: 'children', name: 'Children', sector: 'Chocolat', base: 26 },
  { id: 'peer', name: 'Peer', sector: 'Tech', base: 180 },
  // Memecoin : cours extrêmement instable (10× plus agité, actus fréquentes et sauts de 15 à 50 %).
  // goal : événement Discord, on compte l'argent total investi par tous les joueurs (achats cumulés) jusqu'à cet objectif.
  { id: 'cyber', name: 'Cyberdickk', sector: 'Crypto memecoin', base: 5, floor: 0.1, sigma: 0.03, revert: 0.004, newsP: 0.02, jump: [0.15, 0.5], goal: 300 },
];
const NEWS = {
  caca: {
    up: ['Caca Cola lance une boisson au goût « mystère » : rupture de stock', 'Un influenceur boit 40 Caca Cola en live', 'Caca Cola sponsorise la Coupe du monde de pétanque', 'La recette secrète retrouvée dans un tiroir'],
    down: ['Une canette de Caca Cola explose dans un frigo', 'Scandale : la recette contient vraiment du caca ?', 'Le nouveau logo de Caca Cola ne plaît à personne', 'Grève des livreurs de canettes'],
  },
  children: {
    up: ['Children sort un œuf surprise avec un vrai croco dedans', 'Pénurie de chocolat chez les concurrents', 'Children élu goûter préféré des bureaux', 'Les Children Bueno arrivent en taille XXL'],
    down: ['Les surprises Children sont toutes les mêmes cette année', 'Une usine Children inondée de chocolat fondu', 'Children accusé de mettre moins de chocolat dans les œufs', 'Un dentiste lance une pétition contre Children'],
  },
  peer: {
    up: ['Peer dévoile le PeerPhone 47 : il a une pomme… pardon, une poire', 'Le PeerBook se vend comme des petits pains', 'Peer rachète une start-up de jus de poire', 'Les PeerPods ne tombent plus des oreilles'],
    down: ['Le PeerPhone plie dans la poche', 'Peer supprime la prise jack… du chargeur', 'Panne mondiale du PeerCloud', 'Peer condamné : la poire était une pomme'],
  },
  cyber: {
    up: ['Un influenceur crie « To the moon » sur Cyberdickk', 'Une baleine achète tout le carnet d’ordres', 'Cyberdickk listé sur une bourse dont personne n’a entendu parler', 'Le Discord entier passe en yeux laser', 'Un milliardaire tweete un emoji de croco'],
    down: ['Le fondateur de Cyberdickk a disparu avec la caisse (rug pull)', 'Une baleine vend tout, le cours fait un plongeon', 'Cyberdickk piraté : le hacker rend 3 pièces par pitié', 'Le logo Cyberdickk refusé par Apple', 'Panique générale : « c’était une blague » dit le fondateur'],
  },
};
const MIN = 60000, HIST = 1440; // un point par minute, une journée d'historique
const SIGMA = 0.003, REVERT = 0.0005, NEWS_P = 0.012, FLOOR = 0.5; // valeurs par défaut, une entreprise peut avoir les siennes

function gauss(rng) { let u = 0; while (!u) u = rng(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng()); }
const r2 = (x) => Math.round(x * 100) / 100;

export function newMarket(now) {
  const t = Math.floor(now / MIN);
  return { t, prices: Object.fromEntries(COMPANIES.map((c) => [c.id, c.base])), hist: Object.fromEntries(COMPANIES.map((c) => [c.id, [c.base]])), news: [], pool: {} };
}

// Marché créé avant l'arrivée d'une entreprise : on la met au cours de départ, avec un historique plat
function migrate(m) {
  if (!m.pool) m.pool = {};
  const n = m.hist[COMPANIES[0].id].length;
  for (const c of COMPANIES) {
    if (m.prices[c.id] != null) continue;
    m.prices[c.id] = c.base;
    m.hist[c.id] = Array(n).fill(c.base);
    if (m.long) for (const L of [m.long.h, m.long.d]) L.p[c.id] = Array(L.t.length).fill(c.base);
  }
}

// Fait avancer le marché jusqu'à maintenant (une étape par minute écoulée). Renvoie true si quelque chose a bougé.
export function advance(m, now, rng) {
  const t = Math.floor(now / MIN);
  migrate(m);
  if (!m.long) seedLong(m);
  let steps = t - m.t;
  if (steps <= 0) return false;
  if (steps > HIST) steps = HIST;
  for (let s = steps; s > 0; s--) {
    const at = (t - s + 1) * MIN;
    for (const c of COMPANIES) {
      let p = m.prices[c.id];
      let lr = -(c.revert ?? REVERT) * Math.log(p / c.base) + (c.sigma ?? SIGMA) * gauss(rng);
      if (rng() < (c.newsP ?? NEWS_P)) {
        const [j0, j1] = c.jump || [0.04, 0.16];
        const upNews = rng() < 0.5, jump = j0 + rng() * (j1 - j0);
        lr += Math.log(upNews ? 1 + jump : 1 - jump);
        const list = NEWS[c.id][upNews ? 'up' : 'down'];
        m.news.unshift({ at, co: c.id, text: list[Math.floor(rng() * list.length)], pct: r2((upNews ? jump : -jump) * 100) });
      }
      p = Math.max(c.floor ?? FLOOR, p * Math.exp(lr));
      m.prices[c.id] = r2(p);
      const h = m.hist[c.id];
      h.push(m.prices[c.id]);
      if (h.length > HIST) h.splice(0, h.length - HIST);
    }
    addLong(m, t - s + 1);
  }
  m.news.length = Math.min(m.news.length, 12);
  m.t = t;
  return true;
}

// Historique long : un point par heure (60 jours) et un par jour (10 ans), pour les durées 7 j, 30 j et Tout
const HOURS = 60 * 24, DAYS = 3650, MAX_PTS = 360;
const blank = () => ({ t: [], p: Object.fromEntries(COMPANIES.map((c) => [c.id, []])) });
function push(L, tm, prices, cap) {
  L.t.push(tm);
  for (const c of COMPANIES) L.p[c.id].push(prices[c.id]);
  if (L.t.length > cap) { L.t.splice(0, L.t.length - cap); for (const c of COMPANIES) L.p[c.id].splice(0, L.p[c.id].length - cap); }
}
function addLong(m, tm) {
  if (tm % 60) return;
  push(m.long.h, tm, m.prices, HOURS);
  if (tm % 1440 === 0) push(m.long.d, tm, m.prices, DAYS);
}
// marché d'avant l'historique long : on reprend les heures pleines de la dernière journée
function seedLong(m) {
  m.long = { h: blank(), d: blank() };
  const n = m.hist[COMPANIES[0].id].length;
  for (let i = 0; i < n; i++) {
    const tm = m.t - (n - 1 - i);
    if (tm % 60 === 0) push(m.long.h, tm, Object.fromEntries(COMPANIES.map((c) => [c.id, m.hist[c.id][i]])), HOURS);
  }
}
// Cours sur une durée (en minutes, 0 = depuis le début), au plus MAX_PTS points : { t: [minutes], p: { id: [cours] } }
export function series(m, span) {
  if (!m.long) seedLong(m);
  const from = span ? m.t - span : -Infinity, out = blank();
  const n = m.hist[COMPANIES[0].id].length, firstMin = m.t - (n - 1), firstH = m.long.h.t.length ? m.long.h.t[0] : firstMin;
  const add = (L, i) => { out.t.push(L.t[i]); for (const c of COMPANIES) out.p[c.id].push(L.p[c.id][i]); };
  m.long.d.t.forEach((tm, i) => { if (tm >= from && tm < firstH) add(m.long.d, i); });
  m.long.h.t.forEach((tm, i) => { if (tm >= from && tm < firstMin) add(m.long.h, i); });
  const mins = { t: Array.from({ length: n }, (_, i) => firstMin + i), p: m.hist };
  for (let i = 0; i < n; i++) if (mins.t[i] >= from) add(mins, i);
  if (out.t.length <= MAX_PTS) return out;
  const step = (out.t.length - 1) / (MAX_PTS - 1), keep = Array.from({ length: MAX_PTS }, (_, i) => Math.round(i * step));
  return { t: keep.map((i) => out.t[i]), p: Object.fromEntries(COMPANIES.map((c) => [c.id, keep.map((i) => out.p[c.id][i])])) };
}

// Derniers cours connus : servent à compter les actions dans le score
export const marks = {};
export function setMarks(prices) { Object.assign(marks, prices); }
