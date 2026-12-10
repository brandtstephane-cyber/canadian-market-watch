// ─────────────────────────────────────────────
//  Canadian American Market — Market Watch
//  API Proxy (Vercel Serverless Function)
//  Dépendances : ANTHROPIC_API_KEY, SERPER_API_KEY,
//                FIREBASE_API_KEY, FIREBASE_PROJECT_ID
// ─────────────────────────────────────────────

const FIREBASE_BASE = (project) =>
  `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents`;

// ── Firebase REST ──────────────────────────
async function fbGet(base, path, key) {
  try {
    const r = await fetch(`${base}/${path}?key=${key}`);
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

async function fbSet(base, path, data, key) {
  const fields = {};
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === "string")       fields[k] = { stringValue: v };
    else if (typeof v === "number")  fields[k] = { integerValue: v };
    else if (Array.isArray(v))       fields[k] = { arrayValue: { values: v.map(s => ({ stringValue: String(s) })) } };
  }
  try {
    await fetch(`${base}/${path}?key=${key}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fields })
    });
  } catch {}
}

async function fbAdd(base, col, data, key) {
  const fields = {};
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === "string")      fields[k] = { stringValue: v };
    else if (typeof v === "number") fields[k] = { integerValue: v };
    else                            fields[k] = { stringValue: JSON.stringify(v) };
  }
  try {
    await fetch(`${base}/${col}?key=${key}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fields })
    });
  } catch {}
}

// ── Serper helpers ─────────────────────────
async function serperSearch(query, serperKey, num = 5) {
  try {
    const r = await fetch("https://google.serper.dev/search", {
      method: "POST",
      headers: { "X-API-KEY": serperKey, "Content-Type": "application/json" },
      body: JSON.stringify({ q: query, num: 3, gl: "us" }),
      signal: AbortSignal.timeout(5000)
    });
    if (!r.ok) return [];
    const d = await r.json();
    return (d.organic || []).slice(0, 3);
  } catch { return []; }
}

async function serperImage(query, serperKey) {
  try {
    const r = await fetch("https://google.serper.dev/images", {
      method: "POST",
      headers: { "X-API-KEY": serperKey, "Content-Type": "application/json" },
      body: JSON.stringify({ q: query, num: 1 }),
      signal: AbortSignal.timeout(3000)
    });
    if (!r.ok) return null;
    const d = await r.json();
    const images = d.images || [];
    return images.find(img => img.imageUrl?.match(/\.(jpg|jpeg|png|webp)/i))?.imageUrl
      || images[0]?.imageUrl
      || null;
  } catch { return null; }
}

// ── Sources spécialisées ───────────────────
const SOURCES = [
  "site:bevnet.com new product launch 2026",
  "site:bevindustry.com new beverage 2026",
  "site:snackfoodandwholesalebakery.com new product 2026",
  "site:foodbusinessnews.net new product launch 2026",
  "site:supermarketnews.com new food product 2026",
  "new snack beverage candy food launch USA Canada 2026"
];

// ── Handler principal ──────────────────────
/* Le modele ecrit parfois un JSON legerement casse : virgule en trop,
   guillemet oublie dans une description, caractere de controle. Plutot que de
   tout perdre, on repare ce qui se repare, puis on recupere les produits un par
   un en ignorant ceux qui restent illisibles. */
function lireEdition(brut) {
  const debut = brut.indexOf("{"), fin = brut.lastIndexOf("}");
  if (debut === -1 || fin === -1) return null;
  const bloc = brut.substring(debut, fin + 1);

  try { return JSON.parse(bloc); } catch {}

  const nettoye = bloc
    .replace(/[\u0000-\u001f]+/g, " ")   // caracteres de controle
    .replace(/,\s*([}\]])/g, "$1");       // virgule avant une fermeture
  try { return JSON.parse(nettoye); } catch {}

  // Dernier recours : extraire les objets du tableau "produits" un par un.
  const i = nettoye.indexOf('"produits"');
  if (i === -1) return null;
  const crochet = nettoye.indexOf("[", i);
  if (crochet === -1) return null;

  const produits = [];
  let profondeur = 0, depart = -1, dansTexte = false, echappe = false;
  for (let k = crochet; k < nettoye.length; k++) {
    const c = nettoye[k];
    if (dansTexte) {
      if (echappe) echappe = false;
      else if (c === "\\") echappe = true;
      else if (c === '"') dansTexte = false;
      continue;
    }
    if (c === '"') { dansTexte = true; continue; }
    if (c === "{") { if (profondeur === 0) depart = k; profondeur++; continue; }
    if (c === "}") {
      profondeur--;
      if (profondeur === 0 && depart !== -1) {
        try { produits.push(JSON.parse(nettoye.substring(depart, k + 1))); } catch {}
        depart = -1;
      }
      continue;
    }
    if (c === "]" && profondeur === 0) break;
  }
  return produits.length ? { produits } : null;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  const { ANTHROPIC_API_KEY: anthropicKey, SERPER_API_KEY: serperKey,
          FIREBASE_API_KEY: fbKey, FIREBASE_PROJECT_ID: fbProject = "canadian-american-stock" } = process.env;

  if (!anthropicKey) return res.status(500).json({ error: "ANTHROPIC_API_KEY manquante" });

  try {
    const today = new Date().toLocaleDateString("fr-CA", { month: "long", year: "numeric" });
    const fbBase = FIREBASE_BASE(fbProject);

    // 1. Historique Firebase : date + titres déjà vus
    let lastDate = null, seenTitles = [];
    if (fbKey) {
      const meta = await fbGet(fbBase, "market_watch_meta/last_journal", fbKey);
      if (meta?.fields) {
        lastDate = meta.fields.date?.stringValue || null;
        seenTitles = (meta.fields.titles?.arrayValue?.values || []).map(v => v.stringValue);
      }
    }

    const sinceText = lastDate
      ? `Cherche UNIQUEMENT les produits lancés APRÈS le ${lastDate}. Exclus : ${seenTitles.slice(0, 15).join(", ")}.`
      : "Priorité aux lancements 2025-2026.";

    // 2. Recherche web sur les sources spécialisées + sources perso
    const customSources = (req.body?.custom_sources || [])
      .filter(s => typeof s === "string" && s.startsWith("http"))
      .map(s => {
        try { return `site:${new URL(s).hostname} nouveauté 2026`; } catch { return null; }
      })
      .filter(Boolean);

    const allSources = [...SOURCES, ...customSources];

    let webContext = "";
    if (serperKey) {
      const results = await Promise.all(allSources.map(q => serperSearch(q, serperKey)));
      webContext = results.flat()
        .slice(0, 20) // Max 20 résultats
        .map(i => `- ${i.title}: ${(i.snippet||"").substring(0, 120)}`) // Pas d URL, pas de guillemets
        .join("\n")
        .replace(/[{}\[\]]/g, "") // Supprimer les caractères JSON
        .substring(0, 3000); // Limiter à 3000 caractères max
    }

    // 3. Génération Claude
    const prompt = `Tu es un expert en veille de marché pour les épiceries fines nord-américaines.

${webContext ? `Actualités récentes (2025-2026) :\n${webContext}\n\n` : ""}${sinceText}

Identifie le maximum de produits lancés en 2026 UNIQUEMENT (vise 25 à 40 produits répartis équitablement entre boissons, snacks, épicerie et tendances) pour Canadian American Market — épicerie fine à Vevey et Genève Eaux-Vives, Suisse.

RÈGLES STRICTES — RESPECTE-LES ABSOLUMENT :
- Inclus UNIQUEMENT des produits réels dont tu peux confirmer le lancement en 2026
- N'invente JAMAIS un produit, une marque ou une date — si tu n'es pas certain, exclus-le
- Rejette tout produit lancé avant janvier 2026
- Rejette les anciens produits et les simples reformulations ; une extension de gamme est acceptee si elle est nouvelle et verifiable
- Utilise l outil de recherche web pour verifier chaque produit avant de le retenir
- Il vaut mieux retourner 5 vrais produits que 20 inventés
- Chaque produit doit être trouvable en ligne avec son vrai nom de marque

Réponds UNIQUEMENT avec du JSON valide, sans backticks. Dans les textes, n emploie ni guillemets doubles ni retours a la ligne :
{"edition":"${today}","produits":[{"titre":"Nom","marque":"Marque","pays":"Canada ou USA","categorie":"boissons","date_lancement":"mois 2026","description":"2-3 phrases en français","interet":"1 phrase pour Genève/Vevey","source":"nom site"}]}`;

    /* Le modele cherche lui-meme sur le web. Sans cela il ne dispose que
       d'extraits tronques, ne peut rien verifier, et renvoie une liste vide
       plutot que d'inventer des produits. L'outil de recherche doit etre
       active dans la console Anthropic du compte. */
    const outils = [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }];
    const messages = [{ role: "user", content: prompt }];

    let claudeData = null;
    /* La recherche tourne cote serveur et peut demander une reprise
       (stop_reason "pause_turn") : on relance jusqu'a trois fois. */
    for (let tour = 0; tour < 3; tour++) {
      const claudeRes = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": anthropicKey, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 6000, tools: outils, messages })
      });

      if (!claudeRes.ok) return res.status(claudeRes.status).json(await claudeRes.json().catch(() => ({})));

      claudeData = await claudeRes.json();
      if (claudeData.stop_reason !== "pause_turn") break;
      messages.push({ role: "assistant", content: claudeData.content });
    }

    // 4. Lire le JSON renvoye par le modele, en tolerant les defauts
    const brut = (claudeData.content || [])
      .filter(b => b.type === "text").map(b => b.text).join("")
      .replace(/```json|```/g, "").trim();

    let parsedEdition = lireEdition(brut);
    if (!parsedEdition) {
      /* Le modele a repondu, mais son JSON est illisible meme apres reparation.
         On le dit clairement plutot que de renvoyer la reponse brute, que
         l'application ne sait pas afficher. */
      return res.status(502).json({ error: "Le modele a repondu dans un format illisible. Retentez : relancer suffit en general." });
    }
    let products = parsedEdition.produits || [];

    // 5. Images produits via Serper
    if (serperKey && products.length) {
      const imageUrls = await Promise.all(
        products.map(p => serperImage(`${p.titre} ${p.marque} product packaging`, serperKey))
      );
      parsedEdition.produits = products.map((p, i) => ({ ...p, image_url: imageUrls[i] || null }));
      products = parsedEdition.produits;
    }

    // 6. Sauvegarder dans Firebase
    if (fbKey && products.length) {
      const nowStr = new Date().toLocaleDateString("fr-CA", { day: "numeric", month: "long", year: "numeric" });
      await fbSet(fbBase, "market_watch_meta/last_journal", {
        date: nowStr,
        titles: [...seenTitles, ...products.map(p => p.titre)].slice(-100),
        count: products.length
      }, fbKey);
      await fbAdd(fbBase, "market_watch_journals", {
        edition: parsedEdition.edition || today,
        count: products.length,
        timestamp: Date.now(),
        data: JSON.stringify(parsedEdition)
      }, fbKey);
    }

    parsedEdition.last_search_date = lastDate;

    return res.status(200).json({
      ...claudeData,
      content: [{ type: "text", text: JSON.stringify(parsedEdition) }]
    });

  } catch(e) {
    return res.status(500).json({ error: e.message });
  }
}
