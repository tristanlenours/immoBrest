// Client Gemini minimal (sans dépendance).
// Priorité :
//   1. Clé premium (GEMINI_PREMIUM_API_KEY) sur GEMINI_MODEL (par défaut gemini-4-hydrogen).
//   2. Clés gratuites (GEMINI_API_KEYS, GEMINI_API_KEY, GEMINI_API_KEY_*) sur GEMINI_FALLBACK_MODEL
//      (par défaut gemini-3.6-flash) avec rotation en cas de quota (429).
//      Si aucune clé premium n'est définie, les clés gratuites utilisent GEMINI_MODEL || gemini-3.6-flash.
//   3. Secours texte seul : DeepSeek via OpenRouter (OPENROUTER_PREMIUM_API_KEY).

const DEFAULT_PREMIUM_MODEL = 'gemini-4-hydrogen';
const DEFAULT_FREE_MODEL = 'gemini-3.6-flash';
const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';

function premiumKey(env = process.env) {
  return (env.GEMINI_PREMIUM_API_KEY || '').trim();
}

function freeGeminiKeys(env = process.env) {
  const premium = premiumKey(env);
  const raw = [];
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    if (name === 'GEMINI_API_KEYS' || name === 'GEMINI_API_KEY' || name.startsWith('GEMINI_API_KEY_')) {
      raw.push(...value.split(',').map(k => k.trim()));
    }
  }
  return [...new Set(raw.filter(k => k && k !== premium))];
}

function geminiKeys(env = process.env) {
  const premium = premiumKey(env);
  const free = freeGeminiKeys(env);
  return premium ? [premium, ...free] : free;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Secours payant : DeepSeek V4.1 Flash via OpenRouter (clé OPENROUTER_PREMIUM_API_KEY, la même que
// DraftMaster ; modèle FALLBACK_MODEL), sans images. Le mode JSON ne prend pas de schéma : il est
// donné dans le prompt.
const FALLBACK_MODEL = 'deepseek/deepseek-v4.1-flash';

function fallbackKey() {
  return process.env.OPENROUTER_PREMIUM_API_KEY || process.env.OPENROUTER_API_KEY || '';
}

async function deepseekJson(prompt, schema, { temperature, maxOutputTokens }) {
  const model = process.env.FALLBACK_MODEL || FALLBACK_MODEL;
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fallbackKey()}` },
    signal: AbortSignal.timeout(90_000),
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: `${prompt}\n\nRéponds uniquement par un objet JSON conforme à ce schéma :\n${JSON.stringify(schema)}` }],
      response_format: { type: 'json_object' },
      temperature,
      max_tokens: maxOutputTokens
    })
  });
  if (!res.ok) throw new Error(`DeepSeek : HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  try {
    return { data: JSON.parse(data.choices?.[0]?.message?.content || ''), model };
  } catch {
    throw new Error(`DeepSeek : réponse illisible (${data.choices?.[0]?.finish_reason || 'sans motif'})`);
  }
}

function extractResponseText(data) {
  const parts = data.candidates?.[0]?.content?.parts || [];
  // Les modèles avec réflexion (thinking: true, ex. gemini-4-hydrogen) peuvent inclure des blocs thought.
  return parts.filter(p => !p.thought).map(p => p.text || '').join('');
}

function createGemini({
  premium = premiumKey(),
  freeKeys = freeGeminiKeys(),
  model = process.env.GEMINI_MODEL || (premium ? DEFAULT_PREMIUM_MODEL : DEFAULT_FREE_MODEL),
  fallbackModel = process.env.GEMINI_FALLBACK_MODEL || DEFAULT_FREE_MODEL
} = {}) {
  const tiers = [];
  if (premium) tiers.push({ label: 'premium', model, keys: [premium], attempts: 3 });
  if (freeKeys.length > 0) {
    tiers.push({
      label: 'gratuit',
      model: premium ? fallbackModel : model,
      keys: freeKeys,
      attempts: 3
    });
  }
  const cooldowns = new Map();
  const cursors = new Map();

  function availableKeys(tier) {
    const now = Date.now();
    const cursor = cursors.get(tier.label) || 0;
    const ordered = tier.keys.map((_, i) => tier.keys[(cursor + i) % tier.keys.length]);
    cursors.set(tier.label, (cursor + 1) % Math.max(tier.keys.length, 1));
    return ordered.filter(k => (cooldowns.get(k) || 0) <= now);
  }

  async function tryTier(tier, parts, schema, { temperature, maxOutputTokens }) {
    const body = JSON.stringify({
      contents: [{ parts }],
      generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature, maxOutputTokens }
    });
    let lastError = 'aucune clé disponible (quotas atteints)';
    for (let attempt = 0; attempt < tier.attempts; attempt++) {
      const usable = availableKeys(tier);
      if (usable.length === 0) {
        const wait = Math.min(...tier.keys.map(k => cooldowns.get(k) || 0)) - Date.now();
        if (wait > 120_000) break;
        await sleep(Math.max(1_000, wait));
        continue;
      }
      for (const key of usable) {
        const res = await fetch(`${ENDPOINT}/${tier.model}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          signal: AbortSignal.timeout(120_000),
          body
        }).catch(err => ({ ok: false, status: 0, text: async () => err.message }));

        if (res.ok) {
          const data = await res.json();
          const text = extractResponseText(data);
          try {
            return { ok: true, data: JSON.parse(text), model: tier.model };
          } catch {
            lastError = `réponse illisible (${data.candidates?.[0]?.finishReason || 'sans motif'})`;
            continue;
          }
        }
        const detail = await res.text();
        lastError = `HTTP ${res.status} ${detail.slice(0, 200)}`;
        if (res.status === 429) {
          const daily = detail.includes('PerDay');
          if (daily) lastError = 'quota quotidien atteint';
          cooldowns.set(key, Date.now() + (daily ? 12 * 3_600_000 : 60_000));
          continue;
        }
        if (res.status >= 500 || res.status === 0) break;
        return { ok: false, error: lastError, fatal: tier.label !== 'premium' };
      }
      if (attempt < tier.attempts - 1) await sleep(5_000 * (attempt + 1));
    }
    return { ok: false, error: lastError, fatal: false };
  }

  // Envoie le prompt (texte, ou liste de parts pour joindre une image) et renvoie { data, model }.
  async function generateJsonWithMeta(prompt, schema, { temperature = 0.1, maxOutputTokens = 8192 } = {}) {
    if (tiers.length === 0) throw new Error('Aucune clé Gemini (GEMINI_PREMIUM_API_KEY / GEMINI_API_KEYS) configurée.');
    const parts = Array.isArray(prompt) ? prompt : [{ text: prompt }];

    let lastError = 'aucun fournisseur Gemini disponible';
    for (let i = 0; i < tiers.length; i++) {
      const tier = tiers[i];
      const res = await tryTier(tier, parts, schema, { temperature, maxOutputTokens });
      if (res.ok) return { data: res.data, model: res.model };
      lastError = `${tier.model} (${tier.label}) : ${res.error}`;
      if (i + 1 < tiers.length) {
        console.log(`[IA] ${lastError.slice(0, 100)}, repli sur ${tiers[i + 1].model} (${tiers[i + 1].label}).`);
      }
    }

    // Tous les paliers Gemini ont échoué : DeepSeek prend le relais (texte seulement).
    if (fallbackKey() && parts.every(p => p.text !== undefined)) {
      console.log(`[IA] Gemini indisponible (${lastError.slice(0, 80)}), repli sur DeepSeek.`);
      return deepseekJson(parts.map(p => p.text).join('\n'), schema, { temperature, maxOutputTokens });
    }
    throw new Error(`Gemini : ${lastError}`);
  }

  async function generateJson(prompt, schema, opts) {
    const { data } = await generateJsonWithMeta(prompt, schema, opts);
    return data;
  }

  const primaryModel = tiers[0]?.model || model;
  const totalKeys = tiers.reduce((acc, t) => acc + t.keys.length, 0);
  return { model: primaryModel, keyCount: totalKeys, hasPremium: Boolean(premium), generateJson, generateJsonWithMeta };
}

module.exports = { createGemini, geminiKeys, premiumKey, freeGeminiKeys };
