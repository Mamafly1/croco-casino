// Page Bourse : Caca Cola, Children, Peer, Cyberdickk. Le cours vient du serveur (ou du navigateur en solo).
import { casino, mountShell, $, eur, nf2, esc, toast, sfx } from '../core.js';
import { mountFeed, betControl } from '../widgets.js';
import { COMPANIES, FEE } from '../engine/market.js';

mountShell('stocks');
mountFeed($('feed'), { game: 'stocks', limit: 8 });
// Montant en euros pour acheter ou vendre (minimum 10 € à l'achat)
const amount = betControl({ initial: 10, min: 10 });
function setQty() {
  if (!mk) return;
  const a = amount.get(), price = mk.prices[sel];
  $('qtyCost').textContent = `${eur(a)} = ${nf2.format((a * (1 - FEE)) / price)} action${a * (1 - FEE) / price >= 2 ? 's' : ''} (1 % de frais compris)`;
  $('sellN').textContent = `Vendre pour ${eur(a)}`;
  const h = (casino.me.stocks || {})[sel];
  $('sellN').disabled = !h || h.sh * price * (1 - FEE) < a - 0.005;
}
$('bet').addEventListener('change', setQty);
$('half').addEventListener('click', setQty);
$('double').addEventListener('click', setQty);

export const LOGOS = {
  // fond rouge, écriture blanche penchée
  caca: '<svg viewBox="0 0 120 46" aria-hidden="true"><rect width="120" height="46" fill="#de0607"/><path d="M0 34c30-10 60 8 120-6v18H0z" fill="#fff" opacity=".9"/><path d="M0 37c30-10 60 8 120-6" stroke="#de0607" stroke-width="2" fill="none"/><text x="60" y="27" text-anchor="middle" font-family="Brush Script MT, Segoe Script, cursive" font-style="italic" font-weight="700" font-size="22" fill="#fff">Caca Cola</text></svg>',
  // façon Kinder : le C en noir, le reste en rouge, sur blanc
  children: '<svg viewBox="0 0 120 46" aria-hidden="true"><rect width="120" height="46" fill="#fff"/><text x="60" y="31" text-anchor="middle" font-family="DM Sans, Arial Rounded MT Bold, Arial, sans-serif" font-weight="800" font-size="23" letter-spacing="-0.5"><tspan fill="#181818">C</tspan><tspan fill="#de0607">hildren</tspan></text></svg>',
  // une poire croquée, comme une pomme célèbre
  // le memecoin : sa mascotte (image du jeu)
  cyber: '<img src="img/cyberdickk.webp" alt="" width="46" height="46" loading="lazy" decoding="async">',
  peer: '<svg viewBox="0 0 120 46" aria-hidden="true"><rect width="120" height="46" fill="#1d1d1f"/><g transform="translate(46 4)" fill="#d6d6d6"><path d="M14 9c-1-4 1-7 5-8-1 4-2 6-5 8z"/><path d="M14 10c-4 0-6 3-6 7 0 3-6 6-6 13 0 6 5 10 12 10s12-4 12-10c0-7-6-10-6-13 0-1-.3-2-.7-3a4 4 0 1 1-3.6-4H14z"/></g><text x="84" y="28" font-family="DM Sans, Arial, sans-serif" font-weight="700" font-size="13" fill="#d6d6d6">Peer</text></svg>',
};

let mk = null, sel = 'caca', span = 60;
const pctTxt = (x) => (x > 0 ? '+' : '') + nf2.format(x) + ' %';
const change = (id, mins) => { const h = mk.hist[id]; const a = h[Math.max(0, h.length - 1 - mins)], b = h[h.length - 1]; return a ? ((b - a) / a) * 100 : 0; };

const LONG = (sp) => sp === 0 || sp > 1440; // 7 j, 30 j, Tout : points horaires ou journaliers demandés au serveur
async function refresh() {
  try { mk = await casino.market(LONG(span) ? span : undefined); render(); } catch (e) { $('msg').textContent = e.message; }
}
function render() {
  if (!mk) return;
  $('cos').innerHTML = COMPANIES.map((c) => {
    const ch = change(c.id, 60);
    return `<button type="button" class="co" data-co="${c.id}" aria-pressed="${c.id === sel}"><span class="logo">${LOGOS[c.id]}</span>
      <span class="px2">${nf2.format(mk.prices[c.id])} €</span><small class="${ch >= 0 ? 'up' : 'down'}">${pctTxt(ch)} (1 h)</small></button>`;
  }).join('');
  const c = COMPANIES.find((x) => x.id === sel), pts = points(), ch = pts.v[0] ? ((pts.v[pts.v.length - 1] - pts.v[0]) / pts.v[0]) * 100 : 0;
  $('coName').innerHTML = `<b style="font:inherit;font-weight:800">${esc(c.name)}</b> <span class="muted">· ${esc(c.sector)}</span>`;
  $('coPrice').textContent = nf2.format(mk.prices[sel]) + ' €';
  $('coChg').innerHTML = `<span class="${ch >= 0 ? 'up' : 'down'}">${pctTxt(ch)}</span>`;
  chart(pts);
  goalBar(c);
  $('news').innerHTML = mk.news.length ? mk.news.map((n) => {
    const co = COMPANIES.find((x) => x.id === n.co);
    return `<li><time>${new Date(n.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}</time><span><b>${esc(co ? co.name : '')}</b> : ${esc(n.text)}</span><span class="${n.pct >= 0 ? 'up' : 'down'}">${pctTxt(n.pct)}</span></li>`;
  }).join('') : '<li><span></span><span class="muted">Pas d’actu pour l’instant.</span><span></span></li>';
  holdings();
}
// Barre « argent total investi » : seulement pour une entreprise qui a un objectif (Cyberdickk), total de tous les joueurs
function goalBar(c) {
  const el = $('goal');
  el.hidden = !c.goal;
  if (!c.goal) return;
  const got = (mk.pool && mk.pool[c.id]) || 0, done = got >= c.goal;
  el.classList.toggle('done', done);
  el.innerHTML = `<div class="gh"><span class="h-label" style="margin:0">Argent total investi</span><b>${eur(got)} / ${eur(c.goal)}</b></div>
    <div class="bar" role="progressbar" aria-label="Argent total investi" aria-valuemin="0" aria-valuemax="${c.goal}" aria-valuenow="${Math.min(got, c.goal)}"><i style="width:${Math.min(100, (got / c.goal) * 100).toFixed(1)}%"></i></div>${done ? '<small class="up">Objectif atteint !</small>' : ''}`;
}
// cours affichés : { v: cours, t: minute de chaque point }
function points() {
  if (LONG(span) && mk.s) return { v: mk.s.p[sel], t: mk.s.t };
  const v = mk.hist[sel].slice(-span - 1);
  return { v, t: v.map((_, i) => mk.t - (v.length - 1 - i)) };
}
const dayTxt = (d) => d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
const hourTxt = (d) => d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
function chart({ v: h, t: ts }) {
  const W = 640, H = 220, L = 46, R = 8, T = 10, B = 20;
  let lo = Math.min(...h), hi = Math.max(...h);
  if (hi - lo < 0.01) { hi += 0.5; lo -= 0.5; }
  const pad = (hi - lo) * 0.1; lo -= pad; hi += pad;
  const x = (i) => L + (h.length > 1 ? i / (h.length - 1) : 1) * (W - L - R), y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const d = h.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  const up = h[h.length - 1] >= h[0];
  const col = up ? '#3ddc5f' : '#ff6f6f';
  const ticks = [lo + pad, (lo + hi) / 2, hi - pad];
  $('chart').innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Cours">
    ${ticks.map((v) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="tick" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${nf2.format(v)}</text>`).join('')}
    <path d="${d}L${x(h.length - 1)},${H - B}L${L},${H - B}Z" fill="${col}" opacity=".12"/><path d="${d}" fill="none" stroke="${col}" stroke-width="2.5" stroke-linejoin="round"/>
    <text class="tick" x="${L}" y="${H - 4}">${LONG(span) ? (span ? '' : 'depuis le ') + dayTxt(new Date(ts[0] * 60000)) : 'il y a ' + span / 60 + ' h'}</text><text class="tick" x="${W - R}" y="${H - 4}" text-anchor="end">maintenant</text>
    <line class="cross" id="bx" y1="${T}" y2="${H - B}" visibility="hidden"/><circle class="dot" id="bd" r="5" fill="${col}" visibility="hidden"/>
    <rect x="${L}" y="0" width="${W - L - R}" height="${H}" fill="transparent"/></svg><div class="tip" id="btip" hidden></div>`;
  // au survol (ou au doigt) : le cours exact, l'heure et l'écart avec le début de la période
  const svg = $('chart').querySelector('svg'), tip = $('btip');
  const show = (clientX) => {
    const r = svg.getBoundingClientRect();
    const i = Math.max(0, Math.min(h.length - 1, Math.round((((clientX - r.left) / r.width) * W - L) / (W - L - R) * (h.length - 1))));
    const at = new Date(ts[i] * 60000);
    const d = h[0] ? ((h[i] - h[0]) / h[0]) * 100 : 0;
    $('bx').setAttribute('x1', x(i)); $('bx').setAttribute('x2', x(i)); $('bx').setAttribute('visibility', 'visible');
    $('bd').setAttribute('cx', x(i)); $('bd').setAttribute('cy', y(h[i])); $('bd').setAttribute('visibility', 'visible');
    tip.innerHTML = `<b>${nf2.format(h[i])} €</b><small>${LONG(span) ? dayTxt(at) + ' ' : ''}${hourTxt(at)} · <span class="${d >= 0 ? 'up' : 'down'}">${pctTxt(d)}</span></small>`;
    tip.hidden = false;
    tip.style.left = Math.max(0, Math.min(r.width - tip.offsetWidth, (x(i) / W) * r.width - tip.offsetWidth / 2)) + 'px';
  };
  svg.addEventListener('pointermove', (e) => show(e.clientX));
  svg.addEventListener('pointerdown', (e) => show(e.clientX));
  svg.addEventListener('pointerleave', () => { tip.hidden = true; $('bx').setAttribute('visibility', 'hidden'); $('bd').setAttribute('visibility', 'hidden'); });
}
function holdings() {
  const st = casino.me.stocks || {}, h = st[sel];
  const c = COMPANIES.find((x) => x.id === sel);
  $('buy').textContent = `Acheter ${c.name}`;
  if (h && h.sh > 0) {
    const val = h.sh * mk.prices[sel] * (1 - FEE), pl = val - h.cost;
    $('hold').innerHTML = `<div><span>Tes actions ${esc(c.name)}</span><b>${Number.isInteger(h.sh) ? h.sh : nf2.format(h.sh)}</b></div><div><span>Payé</span><b>${eur(h.cost)}</b></div>
      <div><span>Si tu vends maintenant</span><b class="${pl >= 0 ? 'up' : 'down'}">${eur(val)} (${pl >= 0 ? '+' : ''}${eur(pl)})</b></div>`;
    $('sell').parentElement.hidden = false; $('sell').textContent = `Tout vendre (${eur(val)})`;
  } else { $('hold').innerHTML = `<div><span class="muted">Tu n’as pas d’actions ${esc(c.name)}.</span></div>`; $('sell').parentElement.hidden = true; }
  setQty();
  const rows = COMPANIES.filter((x) => st[x.id] && st[x.id].sh > 0).map((x) => `<div><span>${esc(x.name)}</span><b>${eur(st[x.id].sh * mk.prices[x.id])}</b></div>`);
  $('wallet2').innerHTML = rows.length ? rows.join('') : '<div><span class="muted">Aucune action.</span></div>';
}

$('cos').addEventListener('click', (e) => { const b = e.target.closest('[data-co]'); if (b) { sel = b.dataset.co; render(); } });
document.querySelector('[aria-label="Durée"]').addEventListener('click', (e) => {
  const b = e.target.closest('[data-span]'); if (!b) return;
  span = +b.dataset.span;
  document.querySelectorAll('[data-span]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  if (LONG(span)) refresh(); else render();
});
$('buy').addEventListener('click', async () => {
  $('msg').textContent = '';
  try {
    const r = await casino.play('stocks', 'buy', { co: sel, amount: amount.get() });
    sfx.play('chipHandle');
    toast(`Acheté ${nf2.format(r.sh)} action${r.sh >= 2 ? 's' : ''} ${COMPANIES.find((c) => c.id === sel).name} pour ${eur(r.amount)}`);
    await refresh();
  } catch (e) { $('msg').textContent = e.message; if (/Solde insuffisant/.test(e.message)) casino.nudgeDeposit(); }
});
const sell = async (params) => {
  $('msg').textContent = '';
  try {
    const r = await casino.play('stocks', 'sell', { co: sel, ...params });
    if (r.gain >= 0) sfx.gain(true); else sfx.play('chipLay');
    toast(`Vendu pour ${eur(r.proceeds)} (${r.gain >= 0 ? '+' : ''}${eur(r.gain)})`);
    await refresh();
  } catch (e) { $('msg').textContent = e.message; }
};
$('sell').addEventListener('click', () => sell({ all: true }));
$('sellN').addEventListener('click', () => sell({ amount: amount.get() }));
casino.on('me', () => { if (mk) holdings(); });
if (!casino.online) refresh();
casino.on('status', (s) => { if (s === 'online') refresh(); });
setInterval(() => { if (!document.hidden && (casino.status === 'online' || !casino.online)) refresh(); }, 20000);
