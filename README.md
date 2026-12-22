# Coachello Email Agent

> **Catégorie : Pro** (Coachello). En prod sur https://coachello-mail-agent.netlify.app

Agent email autonome : lit Gmail, classifie avec Claude, propose des brouillons, l'équipe valide.

---

## Architecture

```
Netlify
├── Frontend React (inbox Gmail + filtres par priorité + panneau de réponse)
├── Netlify Functions (API endpoints)
└── poll-emails-background : cron horaire qui analyse les non-lus restants

Supabase (PostgreSQL gratuit)
└── Base de données (emails, guide, exemples, règles)
```

---

## Fonctionnalités

- **Classification automatique** : chaque email reçu est classé par Claude (Urgent / Important / Normal / Faible)
- **Catégorie** : en plus de la priorité, Claude donne le thème de l'email : Recrutement de coach, Bug, Commercial (démarchage/pub souvent Faible), Facturation, Modification de séance (annuler/décaler une séance) ou Autre (tout le reste). Filtre par catégorie : section « Catégories » de la barre de gauche, sous les priorités, combinable avec le filtre du dessus (ex. Urgent + Bug ; recliquer la catégorie active la retire). Les deux se répondent : les nombres des catégories suivent le filtre du dessus, et les compteurs du dessus se limitent à la catégorie choisie (sauf « Read Faible » qui reste global). Colonne catégorie dans la liste (entre le point non lu et l'expéditeur), badge dans le détail, catégorie rappelée dans l'alerte URGENT. Colonne `emails.category` (ajoutée automatiquement si la base n'est pas migrée) : NULL = pas encore catégorisé
- **Rattrapage des catégories** : les emails analysés avant l'ajout des catégories sont catégorisés en tâche de fond par le dashboard (`POST /api/categorize`, lots de 20, Haiku 5.5, priorité et brouillon inchangés), jusqu'à ce qu'il n'en reste plus
- **Correction manuelle** : dans le détail d'un email analysé, les pastilles priorité et catégorie sont des menus déroulants. Le changement est enregistré en base (`POST /api/emails/:id/labels`) et mis à jour tout de suite dans la liste et les compteurs. Il n'apprend rien à Claude (pour un expéditeur récurrent, créer une règle dans Admin > Règles)
- **Modèle Claude** : choix dans Admin > Modèle : Opus 5.5 (défaut code), Sonnet 5.5, Haiku 5.5, + anciens Sonnet 4.6 / Haiku 4.5
- **Brouillon de réponse** : Claude rédige un brouillon basé sur le guide de réponses et les exemples
- **Dashboard Kanban** : 4 colonnes par priorité, palette rose Coachello (#F0024F)
- **Reply All** : les réponses incluent tous les destinataires (To + CC) sauf l'expéditeur Coachello
- **Redraft avec contexte** : possibilité de donner des instructions à Claude pour régénérer le brouillon
- **Envoyer & Enregistrer** : envoyer la réponse et sauvegarder l'échange comme exemple pour Claude
- **Analyse de tous les non lus** : chaque thread non lu de l'inbox est analysé (toutes pages, quelle que soit sa date). L'analyse est conservée tant que l'email reste non lu dans Gmail
- **Mark as read / Read Faible** : marque le thread comme lu dans Gmail puis supprime l'email de la DB (repasse en non lu dans Gmail → ré-analysé automatiquement). Read Faible traite aussi les emails Faible encore non lus quel que soit leur statut (ex. `rejected`) ; un thread non confirmé par Gmail reste en DB, l'échec est affiché et le thread est repris au clic suivant
- **Alerte URGENT** : notification email automatique quand un email est classé comme urgent
- **Signaler comme spam** : marque l'email comme spam dans Gmail
- **Brouillon Gmail** : enregistre la réponse comme brouillon dans Gmail (pour URGENT/IMPORTANT)
- **Administration** : gestion du guide de réponses, exemples, et règles de classification
- **Encodage UTF-8** : sujets non-ASCII correctement encodés (RFC 2047)
- **Messages cités** : jamais supprimés de l'affichage. Visibles d'office sur le plus ancien message du thread et sur les `Fwd:`/`TR:` (seule trace du message d'origine), derrière « Voir le message cité » ailleurs

---

## Mise en place (une seule fois)

### 1. Supabase — Base de données

1. Créer un compte sur [supabase.com](https://supabase.com) (gratuit)
2. Créer un nouveau projet PostgreSQL
3. Dans l'onglet **SQL Editor**, coller et exécuter le contenu de `schema.sql`
4. Aller dans **Project Settings → Database → Transaction pooler**
5. Copier la connection string au format `postgres://postgres.xxxx:[PASSWORD]@...pooler.supabase.com:6543/postgres`
   → c'est votre `DATABASE_URL` (**port 6543**, pas 5432)

---

### 2. Google Cloud — Credentials Gmail

1. Aller sur [console.cloud.google.com](https://console.cloud.google.com)
2. Créer un nouveau projet (ex : "Coachello Email Agent")
3. Activer l'**API Gmail** : APIs & Services → Enable APIs → Gmail API
4. Créer des credentials OAuth 2.0 :
   - APIs & Services → Credentials → Create Credentials → OAuth 2.0 Client ID
   - Application type : **Web application**
   - Authorized redirect URIs : `https://developers.google.com/oauthplayground`
5. Copier le `Client ID` et le `Client Secret`

**Obtenir le Refresh Token :**
1. Aller sur [developers.google.com/oauthplayground](https://developers.google.com/oauthplayground)
2. Cliquer sur l'engrenage ⚙️ → cocher "Use your own OAuth credentials"
3. Entrer votre Client ID et Client Secret
4. Dans le champ de gauche, chercher "Gmail API v1" → sélectionner `https://mail.google.com/`
5. Cliquer "Authorize APIs" → se connecter avec la boîte partagée
6. Cliquer "Exchange authorization code for tokens"
7. Copier le **Refresh token**

**Erreur `invalid_grant` / « Connexion Gmail expirée »** : le refresh token a été révoqué ou a expiré, plus aucun appel Gmail ne passe (inbox vide, compteurs à 0). Refaire les étapes ci-dessus, remplacer `GMAIL_REFRESH_TOKEN` dans Netlify puis **Trigger deploy** (les fonctions ne relisent les variables qu'au déploiement). Causes possibles :
- Écran de consentement OAuth en **External + Testing** : Google fait expirer le token au bout de **7 jours**. Correctif durable : Google Cloud → APIs & Services → OAuth consent screen → User type **Internal** (compte Workspace coachello.io, pas de vérification Google), ou publier l'app « In production ».
- Mot de passe de la boîte changé, accès révoqué dans myaccount.google.com/permissions, ou token inutilisé pendant 6 mois.

---

### 3. Anthropic — Clé API Claude

1. Aller sur [platform.anthropic.com](https://platform.anthropic.com)
2. Créer un compte et ajouter des crédits (5$ suffisent pour démarrer)
3. API Keys → Create Key → copier la clé `sk-ant-...`

---

### 4. GitHub — Dépôt du projet

```bash
git init
git add .
git commit -m "Initial commit — Coachello Email Agent"
git remote add origin https://github.com/TON_USERNAME/coachello-email-agent.git
git push -u origin main
```

---

### 5. Netlify — Déploiement

1. Aller sur [netlify.com](https://netlify.com) → s'inscrire (plan gratuit suffisant pour tester)
2. **New site from Git** → connecter GitHub → sélectionner le dépôt
3. Build settings (détectés automatiquement depuis `netlify.toml`) :
   - Build command : `npm run build`
   - Publish directory : `dist`
4. Cliquer **Deploy site**

**Variables d'environnement** (Site Settings → Environment Variables) :

| Variable              | Valeur                                                        |
|-----------------------|---------------------------------------------------------------|
| `DATABASE_URL`        | Connection string Supabase Transaction pooler (port **6543**) |
| `GMAIL_CLIENT_ID`     | ID OAuth Google                                               |
| `GMAIL_CLIENT_SECRET` | Secret OAuth Google                                           |
| `GMAIL_REFRESH_TOKEN` | Refresh token obtenu via OAuth Playground                     |
| `GMAIL_ADDRESS`       | Adresse Gmail surveillée (ex: contact@coachello.io)           |
| `ANTHROPIC_API_KEY`   | `sk-ant-...`                                                  |
| `URGENT_ALERT_EMAIL`  | Adresse qui reçoit les alertes urgentes (optionnel)           |
| `APP_PASSWORD`        | Mot de passe du dashboard, vérifié côté serveur (voir Sécurité) |

Après avoir ajouté les variables : **Trigger deploy** → le site est en ligne.

---

### 6. Domaine personnalisé (optionnel)

Dans Netlify : Domain Settings → Add custom domain → `agent.coachello.io`

---

## Utilisation au quotidien

### Dashboard
- Accéder via l'URL Netlify (mot de passe requis, session de 30 jours)
- 4 colonnes Kanban : **Urgent** (rose vif) / **Important** (rose) / **Normal** (rose clair) / **Faible** (rose pâle)
- Cliquer sur un email pour voir l'original + le brouillon proposé par Claude
- Actions disponibles :
  - **Envoyer** : envoie la réponse (direct pour Normal/Faible, brouillon Gmail pour Urgent/Important)
  - **Envoyer & Enregistrer** : envoie + sauvegarde comme exemple dans le guide
  - **Brouillon Gmail** : crée un brouillon dans Gmail sans envoyer
  - **Marquer comme lu** : supprime de la DB et marque comme lu dans Gmail
  - **Signaler** : marque comme spam dans Gmail
  - **Donner du contexte** : ajouter des instructions pour régénérer le brouillon
- Colonne Faible : bouton **Tout lire** pour marquer tous les emails faibles comme lus d'un coup

### Analyse des emails (comment ça marche)
- **Règle** : tout thread non lu de l'inbox doit avoir une analyse (le dernier message du thread est analysé, avec l'historique du thread en contexte). Une analyse n'est supprimée que quand l'email est lu dans Gmail (`sync-read`), jamais parce qu'il est ancien ou en page 2.
- **Automatique (dashboard ouvert)** : au chargement puis toutes les 2 min, le dashboard demande à `manual-poll` la liste des non-lus non analysés, puis appelle `analyze-email` pour chacun (2 en parallèle). Un email en erreur n'est pas retenté automatiquement dans la même session (coût Claude).
- **Automatique (dashboard fermé)** : cron horaire `poll-emails-background`. Une fonction planifiée Netlify est coupée à 30 s : il traite ~3 emails en parallèle pendant 12 s puis s'arrête, le reste passe au run suivant.
- **Bouton « Analyser tous les non lus »** : même traitement que l'automatique, mais retente aussi les emails en erreur.
- **Alerte URGENT** : envoyée uniquement à la création de l'analyse (pas de doublon si le cron et le dashboard analysent le même email en même temps).
- **Actualiser** recharge la liste (sans relancer d'analyse).

### Administration (panneau Admin)
- **Guide** : uploader ou éditer le document de référence (.docx ou texte)
- **Exemples** : gérer les emails d'exemple utilisés par Claude pour s'améliorer
- **Règles** : définir des règles de classification automatique par expéditeur, domaine ou mot-clé

---

## Sécurité

- **Toute l'API exige une session** : `/api/login` vérifie le mot de passe (`APP_PASSWORD`, côté serveur uniquement) et pose un cookie `session` signé (HMAC, HttpOnly, Secure, SameSite=Strict, 30 jours). Chaque fonction appelle `requireAuth(req)` (`netlify/functions/_auth.ts`) et répond 401 sans session valide. Seule exception : le cron `poll-emails-background`.
- **Changer `APP_PASSWORD`** dans Netlify (puis redéployer) invalide toutes les sessions.
- Le mot de passe n'est jamais dans le front ni dans le repo (public). Ne jamais préfixer un secret par `VITE_` : Vite l'intègre au JS du site.
- `VITE_APP_PASSWORD` (ancienne variable, exposée dans l'ancien JS du site) est encore lue en secours si `APP_PASSWORD` est absent : la supprimer une fois `APP_PASSWORD` défini.
- **Login limité** à 20 requêtes/min par IP (rate limit Netlify dans `login.mts`, 429 au-delà), en plus du délai d'1s par mauvais mot de passe. Le mot de passe doit quand même être long et aléatoire.
- **Pièces jointes** (`/api/attachment`) : le type vient de l'expéditeur, donc seuls les images bitmap et les PDF s'affichent dans le navigateur ; tout le reste (SVG, HTML…) part en téléchargement, avec `nosniff` et un CSP `sandbox`. Réponses en `Cache-Control: private` (le CDN Netlify ignore les cookies dans sa clé de cache : un cache `public` resservirait la pièce jointe sans session).
- **HTML des emails** nettoyé par DOMPurify (pas de `<script>`, `<style>`, `<iframe>`, `<form>`) : garder `dompurify` à jour (`npm audit`).

---

## Structure des fichiers

```
coachello-email-agent/
├── netlify/functions/
│   ├── _db.ts                      ← Helper connexion Supabase (postgres.js)
│   ├── _gmail.ts                   ← Helper client Gmail + buildRawEmail (RFC 2047)
│   ├── _claude.ts                  ← Helper appel Claude (claude-sonnet-4-6)
│   ├── _processOne.ts              ← Quoi analyser (findUnanalyzed), purge des lus, analyse d'1 email
│   ├── _auth.ts                    ← Session : cookie signé + requireAuth (appelé par chaque route)
│   ├── login.mts                   ← POST/GET/DELETE /api/login (connexion, vérif session, déconnexion)
│   ├── manual-poll.mts             ← Liste des non-lus à analyser (+ compteurs non-lus / brouillons)
│   ├── analyze-email.mts           ← Analyse Claude d'1 email (appelée par le dashboard)
│   ├── sync-read.mts               ← Supprime les analyses des emails lus dans Gmail
│   ├── poll-emails-background.mts  ← Cron horaire : analyse les non-lus restants
│   ├── get-emails.mts              ← GET /api/emails
│   ├── email-action.mts            ← POST /api/emails/:id/:action (lock, validate, draft, reject, report, labels, ask)
│   ├── categorize-emails.mts       ← POST /api/categorize : rattrapage des catégories manquantes (Haiku)
│   ├── email-redraft-background.mts ← Background function pour redraft Claude
│   ├── bulk-action.mts             ← POST /api/bulk-action (mark all as read)
│   ├── upload-guide.mts            ← GET/POST /api/guide
│   ├── manage-examples.mts         ← GET/POST/PUT/DELETE /api/examples
│   └── manage-rules.mts            ← GET/POST/DELETE /api/rules
├── src/
│   ├── App.tsx                     ← Login + routing
│   ├── main.tsx
│   ├── index.css
│   ├── types.ts                    ← Types + CLASSIFICATION_CONFIG (palette rose)
│   └── components/
│       ├── Dashboard.tsx            ← Kanban 4 colonnes + polling
│       ├── EmailCard.tsx            ← Carte email avec bordure colorée
│       ├── EmailDetail.tsx          ← Modal détail + actions + redraft + priorité/catégorie modifiables
│       ├── Dropdown.tsx             ← Menu déroulant (priorité/catégorie d'un email)
│       └── AdminPanel.tsx           ← Guide + Exemples + Règles
├── public/
│   ├── logo-coachello.png
│   └── sigle-coachello.png         ← Favicon
├── schema.sql
├── netlify.toml
├── package.json
├── tsconfig.json
├── tailwind.config.js
├── postcss.config.js
├── vite.config.ts
└── index.html
```

---

## Polling automatique (cron)

Déjà actif : `poll-emails-background` tourne toutes les heures (`schedule = "0 * * * *"` dans `netlify.toml`).
Pour une analyse plus réactive quand personne n'a le dashboard ouvert, passer le schedule à `*/15 * * * *`.

---

## Migration vers Railway (si nécessaire un jour)

Si le volume dépasse les 15 min par run :

1. Créer un compte Railway → nouveau projet → connecter le même dépôt GitHub
2. Convertir les Netlify Functions en routes FastAPI (Python) ou Express (Node)
3. Convertir le polling en script avec `node-cron` ou `APScheduler`
4. Changer l'URL de l'API dans les variables d'environnement du frontend Netlify
5. La base Supabase **ne change pas** — même `DATABASE_URL`

Migration estimée : 2-3 heures de développement.

---

## Coûts estimés

### Phase test (plan gratuit)

| Service        | Coût mensuel             |
|----------------|--------------------------|
| Netlify Free   | Gratuit                  |
| Supabase Free  | Gratuit                  |
| Claude Sonnet  | ~3€ pour 300 emails/mois |
| Google Cloud   | Gratuit                  |
| **Total**      | **~3€/mois**             |

### Production (cron automatique)

| Service        | Coût mensuel             |
|----------------|--------------------------|
| Netlify Pro    | $19/mois                 |
| Supabase Free  | Gratuit                  |
| Claude Sonnet  | ~3€ pour 300 emails/mois |
| Google Cloud   | Gratuit                  |
| **Total**      | **~22€/mois**            |
