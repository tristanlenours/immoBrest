// Analyse d'une annonce par Gemini : caractéristiques à trois états (oui / non / inconnu),
// état du bien, complément de titre et points forts / faibles.
// Le résultat est rangé dans immo_listings.ai_analysis et lu par le scoring.

const crypto = require('node:crypto');
const { normalizeComplement } = require('./listing_utils');

// À incrémenter quand le prompt ou le schéma change : les annonces sont alors réanalysées.
const AI_VERSION = 2;

const TRI = { type: 'STRING', enum: ['oui', 'non', 'inconnu'] };

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    complement_titre: {
      type: 'STRING',
      description: "Complément du titre, 45 caractères max, commençant par « avec » (ex. « avec vue mer et garage », « avec terrasse, dernier étage », « avec jardin, à rénover »). Les 1 ou 2 atouts les plus distinctifs, par ordre de priorité : vue mer ou rade > terrasse ou jardin > garage ou parking > dernier étage ou seul à l'étage > balcon. Jamais : cave, ascenseur, vue dégagée, proximité des commerces ou du tram. Ajoute « , à rénover » s'il y a de gros travaux. Ne répète ni le type de bien, ni la surface, ni le quartier. Chaîne vide si aucun de ces atouts."
    },
    accroche: {
      type: 'STRING',
      description: "Une phrase factuelle et dense (160 caractères max) qui synthétise pour un acheteur les 3 ou 4 faits les plus décisifs du bien (volumes/pièce de vie, atout majeur, état réel, éventuelle limite). Zéro superlatif publicitaire."
    },
    dernier_etage: { ...TRI, description: "Appartement au dernier étage de l'immeuble (y compris duplex/triplex au dernier niveau, ou quand étage == nb_etages > 0). « non » si étage inférieur au dernier ou RDC d'un immeuble à étages. « oui » pour une maison." },
    seul_a_l_etage: { ...TRI, description: "Seul logement du palier / un appartement par étage. « oui » pour une maison." },
    ascenseur: { ...TRI, description: "Immeuble avec ascenseur. « oui » pour une maison." },
    exterieur: {
      type: 'STRING',
      enum: ['terrasse', 'balcon', 'jardin', 'aucun', 'inconnu'],
      description: "Meilleur espace extérieur privatif du logement : jardin > terrasse > balcon (une cour commune ou un jardin partagé ne compte pas)."
    },
    stationnement: {
      type: 'STRING',
      enum: ['garage', 'parking', 'aucun', 'inconnu'],
      description: "Garage / box fermé, place de parking privative (aérienne, sous-sol ou couverte), ou rien. Le stationnement dans la rue ou « facilité de stationnement » ne compte pas."
    },
    vue_mer: { ...TRI, description: 'Vue sur la mer, la rade ou le port depuis le logement (une simple « proximité mer/port » ne suffit pas).' },
    etat: {
      type: 'STRING',
      enum: ['neuf', 'renove', 'bon', 'a_rafraichir', 'travaux', 'inconnu'],
      description: "État intérieur réel (au-delà du jargon d'agence) : neuf (< 5 ans ou VEFA), renove (rénovation récente complète ou prestations refaites à neuf), bon (habitable en l'état sans travaux), a_rafraichir (décoration datée, cuisine/SdB à reprendre, « à remettre au goût du jour », « beau potentiel »), travaux (gros travaux / rénovation complète)."
    },
    dpe: { type: 'STRING', enum: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'inconnu'], description: 'Classe énergie (DPE).' },
    etage: { type: 'INTEGER', nullable: true, description: "Étage du logement (0 = rez-de-chaussée / rez-de-jardin), null si inconnu ou maison." },
    nb_etages: { type: 'INTEGER', nullable: true, description: "Nombre d'étages de l'immeuble (hors RDC : un R+4 vaut 4), null si inconnu." },
    chambres: { type: 'INTEGER', nullable: true, description: 'Nombre de chambres (hors bureau non compté comme chambre sauf mention claire), null si inconnu.' },
    annee_construction: { type: 'INTEGER', nullable: true, description: 'Année ou décennie de construction (ex. 1930, 1955), null si inconnue.' },
    points_forts: { type: 'ARRAY', items: { type: 'STRING' }, description: '2 à 4 points forts concrets et discriminants (volumes, exposition, vue, extérieur, stationnement, prestations rares, DPE performant), 7 mots max chacun.' },
    points_faibles: {
      type: 'ARRAY',
      items: { type: 'STRING' },
      description: "1 à 4 points faibles, risques ou angles morts décisifs pour un acheteur (travaux, DPE/chauffage énergivore, charges ou copro, pas d'ascenseur/parking/extérieur, étage bas, peu de chambres, information clé absente comme l'étage ou le DPE…), 7 mots max chacun."
    }
  },
  required: [
    'complement_titre', 'accroche', 'dernier_etage', 'seul_a_l_etage', 'ascenseur', 'exterieur', 'stationnement',
    'vue_mer', 'etat', 'dpe', 'etage', 'nb_etages', 'chambres', 'annee_construction', 'points_forts', 'points_faibles'
  ]
};

function analysisInput(row) {
  return {
    type: row.type || 'Appartement',
    surface: row.surface ? Number(row.surface) : null,
    pieces: row.pieces || null,
    etage: row.floor || null,
    prestations: row.prestations || null,
    localisation: row.location || null,
    description: (row.description || '').slice(0, 6000)
  };
}

// Empreinte des données envoyées : l'analyse n'est refaite que si l'annonce a changé.
function analysisHash(row) {
  return crypto.createHash('sha1').update(JSON.stringify({ v: AI_VERSION, ...analysisInput(row) })).digest('hex').slice(0, 16);
}

function needsAnalysis(row) {
  return Boolean(row.description) && (!row.ai_analysis || row.ai_analysis.input_hash !== analysisHash(row));
}

function buildPrompt(row) {
  return [
    "Tu es un analyste immobilier indépendant qui évalue une annonce à Brest pour un acheteur exigeant (budget 300-600 k€, 85-150 m²).",
    "Réponds uniquement à partir des informations fournies, avec un regard lucide qui décode le jargon d'agence sans jamais inventer de fait.",
    "Règles strictes :",
    "- Si une caractéristique n'est pas clairement affirmée ni niée, réponds « inconnu » (ne déduis jamais un « non » par simple omission, sauf contradiction logique claire comme un 2e étage sur 5 qui exclut le dernier étage).",
    "- Une négation explicite (« sans ascenseur », « pas de garage », « aucun extérieur ») vaut « non » / « aucun ».",
    "- Recoupe les champs structurés (`etage`, `prestations`, `pieces`) et le corps de la description : un indice fiable dans l'un des deux suffit (ex. « 4/4 » => `etage: 4`, `nb_etages: 4`, `dernier_etage: oui`).",
    "- Pour `points_forts` et `points_faibles`, privilégie les éléments concrets qui aident à décider d'une visite (luminosité/exposition, volumes, nuisances, travaux à prévoir, charges/copropriété, DPE/chauffage, informations clés manquantes) plutôt que des banalités.",
    '',
    'Annonce (JSON) :',
    JSON.stringify(analysisInput(row), null, 2)
  ].join('\n');
}

function clean(list, max) {
  return (Array.isArray(list) ? list : []).map(s => String(s).trim()).filter(Boolean).slice(0, max);
}

function buildAnalysisRecord(row, raw, model = 'antigravity-agent') {
  let complement = normalizeComplement(raw.complement_titre);
  if (complement.length > 60) complement = '';
  return {
    ...raw,
    complement_titre: complement,
    accroche: String(raw.accroche || '').trim(),
    points_forts: clean(raw.points_forts, 4),
    points_faibles: clean(raw.points_faibles, 4),
    model,
    version: AI_VERSION,
    input_hash: analysisHash(row),
    analyzed_at: new Date().toISOString()
  };
}

async function analyzeListing(gemini, row) {
  if (typeof gemini.generateJsonWithMeta === 'function') {
    const { data, model } = await gemini.generateJsonWithMeta(buildPrompt(row), SCHEMA);
    return buildAnalysisRecord(row, data, model || gemini.model);
  }
  const raw = await gemini.generateJson(buildPrompt(row), SCHEMA);
  return buildAnalysisRecord(row, raw, gemini.model);
}

module.exports = { analyzeListing, buildAnalysisRecord, analysisInput, needsAnalysis, analysisHash, AI_VERSION };
