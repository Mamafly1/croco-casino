# Serveur multijoueur de Croco Casino

Le site reste sur GitHub Pages. Ce dossier contient le petit serveur qui permet de jouer ensemble :
solde commun à tous les jeux, classement partagé, fil des parties en direct, roulette en tours partagés
et table de blackjack visible par tous.

Il tourne sur **Cloudflare Workers** avec un **Durable Object** (base SQLite intégrée). Les tirages
(roulette, cartes, caisses…) sont faits sur le serveur avec les mêmes règles que le mode solo
(`js/engine/`), pour que personne ne puisse tricher au classement en modifiant la page.

Tant que `js/config.js` est vide, le site fonctionne en **mode solo** : rien ne casse.

## Mettre le serveur en ligne (une seule fois, tout depuis le navigateur)

Le serveur tourne chez Cloudflare, pas sur ton PC. C'est GitHub qui l'envoie, rien à installer.

1. Crée un compte gratuit sur <https://dash.cloudflare.com/sign-up>. Les Durable Objects avec stockage
   SQLite sont disponibles sur l’offre gratuite ; vérifie les limites du moment sur
   <https://developers.cloudflare.com/durable-objects/platform/pricing/>.
2. Dans Cloudflare : **Workers et Pages**, note ton **Account ID** (colonne de droite).
3. Toujours dans Cloudflare : ton profil, **API Tokens**, **Create Token**, modèle
   **« Edit Cloudflare Workers »**, puis **Create**. Copie la clé (elle ne s'affiche qu'une fois).
4. Sur GitHub, dans le dépôt : **Settings**, **Secrets and variables**, **Actions**,
   **New repository secret**, et crée deux secrets :
   - `CLOUDFLARE_API_TOKEN` : la clé de l’étape 3 ;
   - `CLOUDFLARE_ACCOUNT_ID` : l’identifiant de l’étape 2.
5. Sur GitHub : onglet **Actions**, **Déployer le serveur**, **Run workflow**. Au bout d’une minute,
   le journal affiche une adresse du type `https://croco-casino.TON-NOM.workers.dev`.
6. Vérifie qu’il répond : ouvre `https://croco-casino.TON-NOM.workers.dev/health`, tu dois voir `ok`.
7. Mets cette adresse dans `js/config.js` (bouton crayon sur GitHub) :

   ```js
   export const SERVER_URL = 'https://croco-casino.TON-NOM.workers.dev';
   ```

   GitHub Pages republie le site, et tout le monde joue ensemble sur
   <https://mamafly1.github.io/croco-casino/>.

Ensuite, chaque modification du serveur poussée sur `main` est renvoyée automatiquement.

Ne mets jamais la clé Cloudflare dans un fichier du dépôt : il est public. Seulement dans les secrets.

Variante en ligne de commande, si un jour tu préfères : `cd server`, `npx wrangler login`, `npx wrangler deploy`.

## Panneau admin

`admin.html` (pas de lien dans le menu) permet de voir tous les joueurs, changer un solde, redonner des
tâches de travail pour la journée, effacer un code oublié, déconnecter ou supprimer un compte, et remettre tout le monde à zéro.

Il est protégé par un mot de passe : crée le secret **`ADMIN_KEY`** sur GitHub (même page que les autres
secrets), puis relance « Déployer le serveur ». Après 5 mauvais mots de passe, l'admin est bloqué 1 minute.

## Recherche de gifs (Klipy)

La recherche de gifs passe par le serveur, qui garde la clé Klipy. Crée une clé d’API sur
[partner.klipy.com](https://partner.klipy.com), puis le secret **`KLIPY_KEY`** sur GitHub (même page que les autres
secrets) et relance « Déployer le serveur ». Sans ce secret, seuls le gif du croco, l’import d’image et les liens marchent.

## Réglages

- `ALLOWED_ORIGINS` dans `wrangler.toml` : les sites qui ont le droit de se connecter. Si tu changes
  d’adresse de site, ajoute-la ici et refais `npx wrangler deploy`.
- Le serveur ne garde ni mot de passe ni e-mail : chaque navigateur reçoit un jeton aléatoire
  (stocké chez le joueur) lié à son pseudo. Si quelqu’un efface les données de son navigateur,
  il repart avec un nouveau pseudo.
- Argent fictif uniquement : aucun paiement n’existe. Le travail du jour (3 tâches, 90 à 120 €) remplit le compte en banque, et le dépôt simulé le verse au casino.

## Tester en local

```bash
cd server
npx wrangler dev --port 8787          # serveur local
# dans un autre terminal, à la racine du dépôt :
python -m http.server 8000            # le site
```

Mets temporairement `SERVER_URL = 'http://127.0.0.1:8787'` dans `js/config.js` et ouvre
<http://localhost:8000> dans deux navigateurs différents. Pense à remettre l’adresse de production
(ou une chaîne vide) avant de pousser.

## Evergreen 2 (le jeu 3DS) : l'adresse `/ds`

Les consoles (2DS, 3DS) jouent au vrai Croco Casino depuis le jeu Evergreen 2, avec le même compte que sur le site
(pseudo + code à 4 chiffres) : `POST https://croco-casino.TON-NOM.workers.dev/ds`, un JSON dans le corps, une réponse
JSON « à plat » (facile à lire en C). Mêmes règles (`js/engine/`), même historique, même classement.

- `{ t: 'login' | 'register', name, pin, token }` : connexion (ou nouveau compte) ; `token` est un jeton tiré au hasard
  par la console, gardé dans sa sauvegarde (comme le jeton du navigateur).
- `{ t: 'users' }` : la liste des comptes (par classement, 60 au plus : `names` séparés par `|`), pour que la console
  montre « qui es-tu ? » au lieu de faire écrire le pseudo.
- `{ t: 'moi' | 'market' | 'logout', token }` : le compte (solde, rang, actions, cosmétiques), la bourse, la déconnexion.
- `{ t: 'req', token, game, action, params }` : un coup, seulement dans les jeux solo (`DS_GAMES` : machine à sous,
  Plinko, chifoumi contre le croco, blackjack, fusée, caisse, bourse) ; la caisse (`cases` / `dsopen`) est ouverte et
  revendue d'un coup.
- `{ t: 'sync', token, sid, r: [{ g, n, b, p, m, w }, …] }` (04/12) : les tours joués **sur la console** (`SYNC_GAMES` : machine à
  sous, Plinko, blackjack, fusée, chifoumi), envoyés d'un coup quand le joueur ferme la machine, au lieu d'une requête par
  coup. Pour chaque jeu : `n` tours, `b` total misé, `p` total gagné, `m` meilleur multiplicateur (×100), `w` meilleur
  gain net, tout en centimes. Le serveur applique le total (`applySync` dans `js/engine/games.js` : solde jamais sous 0,
  parties jouées ; puis `Casino.dsSync` : records et une ligne d'historique par jeu) avec des contrôles légers (forme,
  mise minimum par tour, gain ≤ 1 000 × la mise). `sid` identifie l'envoi : s'il arrive deux fois (réponse perdue), le
  second n'est pas compté. **Le serveur ne tire plus ces tours : il croit la console** (ils sont quelques potes ; ne pas
  ouvrir ça au public sans un vrai contrôle). Les caisses et la bourse restent une requête par action (`req`).
- `game: 'evergreen'`, `action: 'buy'` : la **boutique VIP** du jeu (`DS_COSM`) : des cosmétiques d'Evergreen 2 payés
  avec l'argent du site. Jamais de pièces du jeu : les deux argents ne se mélangent pas.
