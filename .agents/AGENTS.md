# Consignes de Naming et Règles de Localisation

Ce document regroupe les règles de formatage et de naming à appliquer sur les annonces immobilières de Brest.

## Règle de Naming (Titre Personnalisé)

> [!IMPORTANT]
> Pour chaque annonce immobilière, le titre de la fiche markdown **doit inclure la localisation précise** (le quartier ou secteur) dès qu'il est identifiable dans le titre d'origine, la description ou les métadonnées. Il ne faut pas se contenter de la mention générique "Brest".
> 
> **Exclusion stricte pour absence de quartier** : Toute annonce pour laquelle **aucun quartier reconnu ne peut être identifié** est **strictement éliminée**. Elle est ignorée au fetch (`fetch_listings.js`) et déplacée automatiquement en `corbeille/` lors du scoring (`score_listings.js`).

### Quartiers reconnus et prioritaires
Les quartiers suivants doivent être extraits et insérés au centre du titre :
- **Siam** / **Triangle d'Or** / **Saint-Louis**
- **Place Wilson** / **Gare** / **Branda**
- **Saint-Michel** / **Gambetta** / **Pasteur**
- **Capucins** / **Recouvrance** / **Kerbonne** / **La Corniche**
- **Saint-Marc** (Hors secteur) / **Guelmeur** / **Saint-Martin**
- **Kérinou** / **Lanrédec** / **Linois**
- **Harteloire** / **Bellevue** / **Pilier Rouge**
- **Port de Commerce**

### Format du Titre
Le titre (`immo_listings.title`) suit le format `Type surface Quartier complément` : type, surface et quartier sont des données fiables qui identifient le bien, le complément donne les 1 ou 2 atouts distinctifs (analyse IA, à défaut mots-clés). Il est calculé par `buildHeadline` (`shared/listing_utils.js`).

Exemples :
- `Maison 141 m² Saint-Michel avec jardin et garage`
- `Appartement 97 m² Capucins avec vue mer et terrasse`
- `Appartement 120 m² Gare avec balcon, seul à l'étage`

## Restitution des Résultats du Fetch

> [!IMPORTANT]
> Après chaque exécution du script de fetch (`fetch_listings.js`), l'agent doit **systématiquement et explicitement** présenter à l'utilisateur la liste des nouvelles annonces découvertes et placées dans le sas d'attente (`review_status = 'sas'` dans Supabase).
> Pour chaque annonce découverte, il convient d'indiquer :
> - La source (Leboncoin, Agence Henry, Luxior, Barraine, Human)
> - Le type de bien, quartier, surface, prix (ou "Prix sur demande")
> - Le score calculé automatiquement
> - Le lien de l'annonce (si disponible)

---

# Architecture, Mécanismes et Skills ImmoBrest

Ce document décrit le fonctionnement global de la plateforme d'analyse et de recherche immobilière sur Brest.

## 1. Ce que propose l'application ImmoBrest

ImmoBrest est une plateforme automatisée de recherche, d'évaluation et de consultation de biens immobiliers sur Brest centre. Elle permet de :
- **Agréger les annonces** issues de plusieurs sources (Leboncoin, Agence Henry, Luxior, Barraine, Laforêt, Century 21, Espaces Atypiques, Foncia, Human Immobilier).
- **Filtrer strictement** selon la surface (85–150m²) et le budget (300k–600k€).
- **Dédoublonner automatiquement** les annonces publiées sur plusieurs portails.
- **Sécuriser la base active via un Sas d'attente** afin de vérifier les nouvelles annonces avant publication.
- **Évaluer et noter chaque bien sur 10 points** selon une grille multicritères (Tiers 1: Siam/Wilson/Gare..., Tiers 2: Saint-Michel/Gambetta/Fac de médecine/Facultés/Yves Collet/Capucins..., Tiers 3: Autres). Exclusions strictes: Croix-Rouge, Bellevue, Saint-Marc, Lambézellec, Bohars, Saint-Pierre, Quatre Moulins, Kerbonne, Fontaine Margot, Les Jardins de la Falaise, Rive Droite (hors Capucins/Recouvrance).
- **Croiser avec les ventes réelles DVF (DGFiP)** géolocalisées sur Brest.
- **Générer un site statique dynamique VitePress** proposant un tableau de bord interactif, des filtres et des fiches détaillées avec historique des prix.

---

## 2. Structure des Données

Les annonces vivent dans le projet **Supabase partagé** (avec DraftMaster et Quiz), tables préfixées `immo_`. Les scripts utilisent la clé `service_role` lue dans `.env` (voir `.env.example`) : lancer avec `node --env-file=.env <script>`. Le schéma est dans `supabase/migrations/`.

- `immo_listings` : une ligne par annonce. `ref` est sa référence lisible, attribuée une fois pour toutes par un trigger à l'insertion : `A` (appartement) ou `M` (maison), date d'arrivée dans la base `AAAAMMJJ`, puis `-2`, `-3`… si plusieurs annonces du même type arrivent le même jour (ex. `M20261029`, `A20261111-2`). L'app accepte `/annonces/<ref>` et `manage_sas.js` accepte une ref. `review_status` vaut `sas` (**sas d'attente**, nouvelles annonces à valider), `approved` (**base active** publiée sur le site) ou `rejected` (**corbeille**, sert aussi d'anti-doublon pour ne jamais ré-ingérer une annonce rejetée). `market_status` porte l'état sur le marché (Actif, Vendu ou retiré de la vente...).
  - Dates : `first_seen_at` = première fois que les relevés ont vu l'annonce (entrée dans le référentiel), `last_seen_at` = dernier relevé où elle était en ligne, `published_at` = date de publication indiquée par la source (Leboncoin).
  - `photos` : URLs des photos (la première sert de vignette), relevées par le fetch ou par l'enrichissement.
  - `ai_analysis` : analyse Gemini de la description (caractéristiques oui/non/inconnu, état, DPE, complément de titre, points forts/faibles), utilisée par le scoring.
- `immo_price_history` : historique des prix par annonce.
- `immo_dvf_sales` : transactions réelles DGFiP sur Brest.
- `immo_run_log` : journal des exécutions du fetch (date de dernière recherche, statistiques, erreurs). `stats.sourceRuns` donne le résultat par source et `stats.events` la piste d'audit annonce par annonce (nouvelle, prix, vendue, écartée, filtrée et pourquoi...), affichés sur les pages **Relevés** de l'app.
- `immo_allowed_emails` : e-mails autorisés à consulter et modérer.
- `leboncoin_searches/<id>/latest_screenshot.jpg` : captures d'écran des annonces à fort score (JPEG, 1280 px de large au plus).
- `dvf_data/` et `docs/public/dvf/` : données DVF brutes et parsées ; `docs/` : site statique VitePress (`docs/biens/`, `docs/public/listings_data.json`), généré depuis la base.

---

## 3. Principaux Mécanismes du Pipeline

```mermaid
flowchart TD
    A[Scraper / Fetch Multi-sources] --> B{A déjà été vus?}
    B -- Non --> C[Sas d'attente : immo_listings review_status = sas]
    B -- Oui (Base Active) --> D[Mise à jour historique / prix : immo_listings + immo_price_history]
    B -- Oui (Corbeille) --> E[Ignoré / Non ingéré]
    
    C --> F[Scoring automatique sur 10]
    C --> G[Revue & Validation via manage_sas.js]
    G -- Approuvé --> D
    G -- Rejeté --> E
    
    D --> H[Génération Site VitePress docs/biens & JSON]
    H --> I[Interface Web VitePress]
```

1. **Ingestion (Fetch & Multi-dédoublonnage)** :
   - Scan Chrome Debugging sur Leboncoin + requêtes HTTP sur agences partenaires. Leboncoin utilise une recherche fixe alignée sur les critères (`LEBONCOIN_SEARCH_URL`, toutes les pages à chaque passage, jusqu'à `LEBONCOIN_MAX_PAGES`) : la dernière vue de chaque annonce, donc la détection des ventes, en dépend. Le minimum de 300 k€ ne vaut que pour les nouvelles annonces : un bien déjà suivi le reste s'il passe dessous (recherche Leboncoin à partir de 250 k€ pour cela). Pour limiter les pages chargées (et le contrôle anti-robot), une annonce Leboncoin écartée après ouverture de sa fiche (secteur exclu, quartier non reconnu, surface) est mémorisée dans `.cache/leboncoin_filtered.json` (local, non versionné) : sa fiche n'est rouverte que si son prix ou sa date d'indexation change, ou après 30 jours.
   - Contrôle anti-doublon global (toutes les annonces de `immo_listings`, quel que soit leur `review_status`), par `areDuplicates` (`fetch_listings.js`). Même type de bien, puis : même texte d'annonce (surfaces à 10 %), ou prix à 3 % et même terrain, ou prix à 3 % dans un même secteur avec la même surface au m² près, ou une surface à 6 % et deux indices concordants (chambres, pièces, année de construction, étage). Les agences mesurent souvent différemment (98 / 103 m²). Un étage, un terrain ou un nombre de chambres incompatibles excluent le doublon.
   - **Doublons possibles** : en fin de relevé, `flagDuplicateSuspects` compare chaque annonce du sas aux annonces connues (hors rejets automatiques et ancien import Castorus) avec `duplicateSuspicion`, plus large que la fusion automatique. Les annonces ressemblantes sont rangées dans `duplicate_suspects` ([{ id, reason }]). L'app affiche un encart « Doublon possible » avec le lien vers l'autre fiche. **C'est un doublon** met l'annonce du sas en corbeille (motif « Doublon de <ref> ») et ajoute ses liens à l'annonce gardée. **Pas un doublon** range l'autre annonce dans `duplicate_dismissed`, qui ne sera plus signalée. Colonnes créées par la migration `20261111150000` ; sans elle, le relevé ignore cette étape avec un avertissement.
   - **Liens** : une annonce garde tous ses liens (`url` = premier lien Leboncoin, sinon Agence Henry…, et `additional_links`), y compris plusieurs annonces Leboncoin d'agences différentes pour le même bien (clés internes `leboncoin~1`, `~2`…). Un lien rattaché à une annonce gardée la met à jour, même si sa fiche d'origine est en corbeille. Une annonce Leboncoin est reconnue par n'importe lequel de ces liens : un lien secondaire n'ouvre ni fiche ni page 2, et le prix du bien reste celui de l'annonce principale (celui du lien secondaire n'est repris que si un relevé complet ne trouve plus la principale).
2. **Sas d'attente (Staging)** :
   - Toute nouvelle propriété entre dans `immo_listings` avec `review_status = 'sas'`.
   - Le scoring est immédiatement calculé pour faciliter la décision.
   - Une nouvelle annonce notée **5 ou moins** est écartée d'office (`rejected`, `decided_by = 'auto'`, motif `NOTE ≤ 5 (x/10)`) : elle reste en corbeille (section « Écartées d'office » de l'app) pour ne pas être reproposée et pour vérifier les critères. Remise dans le sas à la main (`decided_by` renseigné), elle n'est plus écartée. Le fetch met à jour sa dernière vue et la **supprime** (sans archive) quand elle n'est plus vue depuis 14 jours.
3. **Validation / Modération** :
   - L'utilisateur ou l'agent valide (`manage_sas.js approve`) ou rejette (`manage_sas.js reject`).
4. **Enrichissement** (`listing_enrich`, lancé par le fetch avant le scoring) :
   - Photos manquantes, analyse Gemini des annonces nouvelles ou modifiées (empreinte `input_hash`), titre normalisé.
5. **Scoring Multicritères** :
   - Note initiale de 10/10 déduite des maluses (Tiers localisation, prestations manquantes).
   - Avec l'analyse IA, chaque critère vaut oui / non / non précisé : « non précisé » coûte 3/4 du malus (au lieu du malus complet quand le texte ne mentionne rien). Le bonus qualité vient de l'état réel (neuf/rénové +0.5, à rafraîchir −0.5, gros travaux −1) et de la vue mer (+0.5), plafonné à +1 ; DPE F/G −0.5.
   - Sans analyse IA (pas de clé, échec), repli sur les expressions régulières et les mots-clés (+0.2 par mot-clé, max +1.0).
6. **Publication HTML (VitePress)** :
   - Exécution de `generate_site.js` pour créer les fiches markdown dans `docs/biens/` et la base JSON `docs/public/listings_data.json`.

---

## 4. Catalogue des Skills & Helper Scripts

### 🔍 `leboncoin_fetch` (Ingestion & Gestion du Sas)
- **Scraper d'annonces** : `node --env-file=.env .agents/skills/leboncoin_fetch/scripts/fetch_listings.js`
  - `--sources=leboncoin,henry,luxior,barraine,laforet,century21,espaces_atypiques,foncia,human` (ou alias `agencies` pour les 7 agences actives, `http_agencies` pour les 6 agences sans Chrome).
  - `--mode=recent|full` (`recent` : mode léger Leboncoin sur `300-600 k€`, 1 page max par défaut — 35 annonces les plus récentes — sans détection des ventes ; `full` : relevé complet `250-600 k€` pour la détection des ventes), `--price-min=<€>`, `--price-max=<€>`, `--max-pages=<n>` pour découper en tranches plus fines.
  - L'ensemble de la veille quotidienne s'exécute en local sur le PC RAFIKII via `scripts/run_local_fetch.ps1` (Chrome en debug pour Leboncoin et Luxior) et les automatisations Antigravity, qui publient le bilan ou les alertes d'échec dans Slack `#immobrest` via `scripts/notify_slack.js`. Le dossier étant synchronisé entre PC, le script ne fait rien sur un autre poste (sauf variable `IMMO_FETCH_HOST`). Le workflow `.github/workflows/fetch-cloud.yml` est conservé en déclenchement manuel uniquement. **Human est en pause** : son site répond 403 aux scrapers (cloud comme PC). Un agent peut le consulter dans le Chrome de Tristan, lentement (une page à la fois, plusieurs secondes entre deux pages) pour ne pas déclencher la protection ; si un contrôle s'affiche, laisser Tristan le passer.
  - `--dry-run` : exécute tout le pipeline sans rien écrire dans la base.
  - Le scoring est lancé automatiquement à la fin, et chaque exécution est tracée dans `immo_run_log`.
- **Lister le Sas d'attente** : `node --env-file=.env .agents/skills/leboncoin_fetch/scripts/manage_sas.js list`
- **Valider une annonce du Sas** : `node --env-file=.env .agents/skills/leboncoin_fetch/scripts/manage_sas.js approve <id|all>`
- **Rejeter une annonce du Sas** : `node --env-file=.env .agents/skills/leboncoin_fetch/scripts/manage_sas.js reject <id|all> [motif]`

### 📊 `leboncoin_scoring` (Calcul des Notes)
- **Scorer toutes les annonces (actives + sas)** : `node --env-file=.env .agents/skills/leboncoin_scoring/scripts/score_listings.js` (`--dry-run` pour simuler)

### 🤖 `listing_enrich` (Photos, analyse IA, titres)
- **Enrichir les annonces actives et du sas** : `node --env-file=.env .agents/skills/listing_enrich/scripts/enrich_listings.js`
  - `--dry-run` (aucune écriture), `--force` (réanalyse tout), `--only=<id>`, `--no-ai`, `--no-photos`.
  - Clé Gemini premium `GEMINI_PREMIUM_API_KEY` utilisée en priorité sur `GEMINI_MODEL` (`gemini-4-hydrogen` par défaut) ; repli automatique sur les clés gratuites `GEMINI_API_KEYS` / `GEMINI_API_KEY*` avec `GEMINI_FALLBACK_MODEL` (`gemini-3.6-flash`, rotation sur quota 429). Dans le cloud, ajouter le secret GitHub `GEMINI_PREMIUM_API_KEY` (ou `GEMINI_API_KEYS`), sinon l'analyse est ignorée. Quand Gemini est indisponible, l'analyse texte passe par DeepSeek (DeepSeek V4.1 Flash via OpenRouter) si `OPENROUTER_PREMIUM_API_KEY` est défini (même clé que DraftMaster, modèle `FALLBACK_MODEL`, secret GitHub du même nom).
  - Annonces Henry : la première photo de la fiche Henry est lue par Gemini ; un bandeau « offre acceptée / sous offre / vendu » fait passer l'annonce en « Vendu ou retiré de la vente » (résultat gardé par photo dans `ai_analysis.photo_banner`). DeepSeek ne lit pas les images : sans quota Gemini, la vérification attend le relevé suivant.
  - Leboncoin : quand Chrome est ouvert en mode debug, les fiches sans photos ou sans date de publication sont ouvertes pour relever les photos et la date de création de l'annonce.
  - Relancer ensuite le scoring pour appliquer les nouvelles analyses (le fetch le fait automatiquement).

### 📍 `listing_geolocate` (Géolocalisation & Audit bâtiment)
- **Trouver les candidats DPE ADEME d'une annonce** : `node --env-file=.env .agents/skills/listing_geolocate/scripts/geolocate_listing.js candidates <ref|id>`
- **Télécharger l'imagerie de vérification (OrthoHR IGN + Plan IGN + Panoramax 360°)** : `node --env-file=.env .agents/skills/listing_geolocate/scripts/geolocate_listing.js imagery "<adresse ou lat,lon>"`
- **Auditer un bâtiment (BAN, BDNB, copro RNIC, syndic, DPE, PLU, ABF, DVF immeuble)** : `node --env-file=.env .agents/skills/listing_geolocate/scripts/geolocate_listing.js audit "<adresse>" [--dpe=<num>]`
- **Capitaliser l'adresse vérifiée et le diagnostic en base Supabase** : `node --env-file=.env .agents/skills/listing_geolocate/scripts/geolocate_listing.js save <ref|id> "<adresse>" [--dpe=<num>] [--visual="..."]`
  - `fetch_listings.js` préserve toute adresse précise enregistrée dans `location` (et l'étage dans `floor`), et n'écrase jamais `notes`. Sur l'app Next.js, une adresse vérifiée affiche un lien direct vers `/enquete?q=<adresse>`.

### 💻 `leboncoin_display` (Consultation CLI)
- **Afficher les annonces actives** : `node --env-file=.env .agents/skills/leboncoin_display/scripts/display_listings.js`
- **Afficher les annonces du Sas d'attente** : `node --env-file=.env .agents/skills/leboncoin_display/scripts/display_listings.js --sas`

### 🌐 `leboncoin_generate_site` (Génération Web)
- **Régénérer les fiches et données du site depuis la base** : `npm run generate`
- **Lancer le serveur de développement VitePress** : `npm run dev`
- `npm run build` compile uniquement le site à partir des fichiers déjà générés (utilisé par le déploiement GitHub Pages, sans accès à la base) ; `npm run build:full` régénère puis compile.

### 📱 `app/` (Application privée Next.js, à déployer sur Railway)
- Site protégé par mot de passe (`SITE_PASSWORD`, cookie signé avec `SESSION_SECRET`) : **Sas** (Accepter / Rejeter avec motif), **Annonces**, fiche détaillée (historique de prix, comparaison DVF), **Archives**, **Corbeille** (remettre dans le sas).
- Lit et écrit dans Supabase côté serveur uniquement (clé `service_role`, jamais envoyée au navigateur). Variables : voir `app/.env.example`.
- Local : `cd app && npm install && npm run dev` (variables dans `app/.env.local`, ignoré par git).
- Production : projet Railway `immoBrest`, service `web`, https://web-production-72ad5c.up.railway.app . Redéployer depuis `app/` : `railway up --service web --detach` (déploiement par envoi du dossier, pas encore relié à GitHub). Variables Railway : `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SITE_PASSWORD`, `SESSION_SECRET`.

### 🗄️ `supabase_sync` (Migration)
- **Migration unique des fiches markdown vers Supabase** : `node --env-file=.env .agents/skills/supabase_sync/scripts/migrate_files_to_supabase.js [--apply]` (dry-run par défaut ; n'insère que les lignes absentes).

### 🗺️ `dvf` (Données Ventes Réelles DGFiP)
- **Télécharger et géolocaliser les données DVF sur Brest** : Voir instructions dans `.agents/skills/dvf/SKILL.md`.

