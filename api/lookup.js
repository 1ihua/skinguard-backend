import fs from 'fs';
import path from 'path';

const MAX_FETCH_PER_REQUEST = 10;
const FETCH_DELAY_MS = 250;

function normalizeKey(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[()（）[\]{}]/g, ' ')
    .replace(/[.,*†‡]/g, ' ')
    .replace(/[-–—/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function toInciSlug(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[()（）[\]{}]/g, ' ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadDatabase() {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO;
  const branch = process.env.GITHUB_BRANCH || 'main';
  const filePath = process.env.GITHUB_DB_PATH || 'data/ingredients_db.json';

  if (token && repo) {
    try {
      const res = await fetch(
        `https://api.github.com/repos/${repo}/contents/${filePath}?ref=${branch}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'SkinGuard-Backend'
          }
        }
      );
      if (res.ok) {
        const json = await res.json();
        const content = Buffer.from(json.content, 'base64').toString('utf-8');
        return { db: JSON.parse(content), sha: json.sha, fromGitHub: true };
      }
    } catch (e) {
      console.warn('[SkinGuard] 读取 GitHub DB 失败，回退本地文件:', e.message);
    }
  }

  const localPath = path.join(process.cwd(), 'data', 'ingredients_db.json');
  const raw = fs.readFileSync(localPath, 'utf-8');
  return { db: JSON.parse(raw), sha: null, fromGitHub: false };
}

async function commitDatabaseToGitHub(db, sha, addedNames) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO;
  const branch = process.env.GITHUB_BRANCH || 'main';
  const filePath = process.env.GITHUB_DB_PATH || 'data/ingredients_db.json';

  if (!token || !repo || !sha) return false;

  try {
    const contentBase64 = Buffer.from(JSON.stringify(db, null, 2), 'utf-8').toString('base64');
    const res = await fetch(`https://api.github.com/repos/${repo}/contents/${filePath}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'SkinGuard-Backend'
      },
      body: JSON.stringify({
        message: `chore(db): auto-add ${addedNames.length} ingredients (${addedNames.slice(0, 3).join(', ')})`,
        content: contentBase64,
        sha,
        branch
      })
    });
    return res.ok;
  } catch (e) {
    console.warn('[SkinGuard] 提交到 GitHub 失败:', e.message);
    return false;
  }
}

/**
 * 抓取 INCIDecoder 成分页，提取评级（Superstar/Goodie/Icky）以及致痘/刺激度
 */
async function fetchFromINCIDecoder(ingredientName) {
  const slug = toInciSlug(ingredientName);
  if (!slug) return null;

  const url = `https://incidecoder.com/ingredients/${slug}`;
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9'
      }
    });

    if (!res.ok) return null;
    const html = await res.text();

    // 确认是有效成分页
    if (!html.includes('What-it-does') && !html.includes('All Functions') && !html.includes('Details')) {
      return null;
    }

    // 1. 提取 INCIDecoder 评级标签 -> 映射为插件可识别的 paula 评级
    let paula = 'Average';
    if (/>\s*superstar\s*</i.test(html)) {
      paula = 'Best';
    } else if (/>\s*goodie\s*</i.test(html)) {
      paula = 'Good';
    } else if (/>\s*icky\s*</i.test(html)) {
      paula = 'Poor';
    }

    // 2. 提取 Irritancy（刺激度）和 Comedogenicity（致痘度）分数 (0-5)
    const parseMaxScore = (label) => {
      const regex = new RegExp(`${label}[\\s\\S]{0,80}?(\\d)(?:\\s*-\\s*(\\d))?`, 'i');
      const m = html.match(regex);
      if (!m) return 0;
      const score = m[2] ? parseInt(m[2], 10) : parseInt(m[1], 10);
      return Math.min(5, Math.max(0, score));
    };

    const irritant = parseMaxScore('Irritancy:');
    const acne = parseMaxScore('Comedogenicity:');

    return {
      name: ingredientName,
      aliases: [],
      cosdna: { acne, irritant },
      paula
    };
  } catch (err) {
    console.warn(`[SkinGuard] INCIDecoder 抓取失败 (${ingredientName}):`, err.message);
    return null;
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();

  if (req.method === 'GET') {
    const { db, fromGitHub } = await loadDatabase();
    return res.status(200).json({
      status: 'ok',
      totalIngredients: db.length,
      githubSyncEnabled: fromGitHub
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const { ingredients } = req.body || {};
  if (!Array.isArray(ingredients) || ingredients.length === 0) {
    return res.status(400).json({ error: 'ingredients must be a non-empty array' });
  }

  const { db, sha, fromGitHub } = await loadDatabase();
  const index = new Map();
  for (const item of db) {
    index.set(normalizeKey(item.name), item);
    if (Array.isArray(item.aliases)) {
      for (const a of item.aliases) index.set(normalizeKey(a), item);
    }
  }

  const found = [];
  const notFound = [];
  const newlyAdded = [];
  let fetchedCount = 0;

  for (const rawName of ingredients) {
    const key = normalizeKey(rawName);
    if (!key) continue;

    if (index.has(key)) {
      found.push(index.get(key));
      continue;
    }

    if (fetchedCount >= MAX_FETCH_PER_REQUEST) {
      notFound.push(rawName);
      continue;
    }

    if (fetchedCount > 0) await sleep(FETCH_DELAY_MS);
    fetchedCount++;

    const scraped = await fetchFromINCIDecoder(rawName);
    if (scraped) {
      found.push(scraped);
      db.push(scraped);
      index.set(key, scraped);
      newlyAdded.push(scraped.name);
    } else {
      notFound.push(rawName);
    }
  }

  let persistedToGitHub = false;
  if (newlyAdded.length > 0 && fromGitHub) {
    persistedToGitHub = await commitDatabaseToGitHub(db, sha, newlyAdded);
  }

  return res.status(200).json({
    found,
    notFound,
    newlyAddedCount: newlyAdded.length,
    persistedToGitHub,
    totalIngredients: db.length
  });
}
