// ───────────────────────────────────────
//  Canadian American Market — Market Watch
//  Favoris : liste partagée entre les appareils
//  Dépendances : FIREBASE_API_KEY, FIREBASE_PROJECT_ID
// ───────────────────────────────────────
//
//  Les favoris vivent dans un seul document Firestore,
//  market_watch_meta/favoris, sous forme d'une liste de produits
//  enregistrés en JSON. Un document unique suffit : il y a un seul
//  commerce derrière cette application, et la liste reste courte.

const FIREBASE_BASE = (project) =>
  `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents`;

const CHEMIN = "market_watch_meta/favoris";

async function lire(base, key) {
  try {
    const r = await fetch(`${base}/${CHEMIN}?key=${key}`);
    if (!r.ok) return [];
    const doc = await r.json();
    const valeurs = doc?.fields?.produits?.arrayValue?.values || [];
    return valeurs
      .map(v => { try { return JSON.parse(v.stringValue); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
}

async function ecrire(base, key, produits) {
  const body = {
    fields: {
      produits: { arrayValue: { values: produits.map(p => ({ stringValue: JSON.stringify(p) })) } },
      maj: { stringValue: new Date().toISOString() }
    }
  };
  const r = await fetch(`${base}/${CHEMIN}?key=${key}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return r.ok;
}

const cle = p => (p?.titre || "").trim().toLowerCase();

export default async function handler(req, res) {
  const { FIREBASE_API_KEY: fbKey, FIREBASE_PROJECT_ID: fbProject = "canadian-american-stock" } = process.env;
  if (!fbKey) return res.status(500).json({ error: "FIREBASE_API_KEY manquante" });

  const base = FIREBASE_BASE(fbProject);

  try {
    if (req.method === "GET") {
      return res.status(200).json({ favoris: await lire(base, fbKey) });
    }

    if (req.method === "POST") {
      const { action, produit } = req.body || {};
      if (!produit || !cle(produit)) return res.status(400).json({ error: "Produit manquant" });

      const actuels = await lire(base, fbKey);
      let suite;

      if (action === "retirer") {
        suite = actuels.filter(p => cle(p) !== cle(produit));
      } else {
        // Ajout : on ne met jamais deux fois le même titre.
        suite = actuels.filter(p => cle(p) !== cle(produit));
        suite.unshift({ ...produit, ajoute_le: Date.now() });
        suite = suite.slice(0, 200);
      }

      const ok = await ecrire(base, fbKey, suite);
      if (!ok) return res.status(502).json({ error: "Enregistrement refusé par la base" });
      return res.status(200).json({ favoris: suite });
    }

    return res.status(405).json({ error: "Méthode non autorisée" });

  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
