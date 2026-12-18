import fs from 'fs';
import path from 'path';

const MAX_FETCH_PER_REQUEST = 10;
const FETCH_DELAY_MS = 350;

function normalizeKey(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[()（）[\]{}]/g, ' ')
    .replace(/[.,*†‡]/g, ' ')
    .replace(/[-–—]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 读取成分库：若配置了 GITHUB_REPO + GITHUB_TOKEN，优先从 GitHub 读取最新文件；
 * 否则回退读取本地打包的 data/ingredients_db.json。
 */
async function loadDatabase() {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO; // 格式：username/repo-name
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

/**
 * 将新增成分自动提交回 GitHub 仓库的 data/ingredients_db.json
 */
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
 * 抓取 CosDNA 搜索页
 */
async function fetchFromCosDNA(ingredientName) {
  const url = `https://www.cosdna.com/eng/stuff.php?q=${encodeURIComponent(ingredientName)}`;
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

    const rowMatch = html.match(/<tr[^>]*class="[^"]*(?:tr-i|chem-row)[^"]*"[^>]*>([\s\S]*?)<\/tr>/i);
    if (!rowMatch) return null;

    const cells = [...rowMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) =>
      m[1].replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
    );
    if (cells.length < 4) return null;

    const parseScore = (str) => {
      const m = String(str || '').match(/\d/);
      return m ? Math.min(5, Math.max(0, parseInt(m[0], 10))) : 0;
    };

    return {
      name: ingredientName,
      aliases: [],
      cosdna: {
        acne: parseScore(cells[2]),
        irritant: parseScore(cells[3])
      },
      paula: null
    };
  } catch (err) {
    console.warn(`[SkinGuard] CosDNA 抓取失败 (${ingredientName}):`, err.message);
    return null;
  }
}

export default async function handler(req, res) {
  // CORS 允许 Chrome 插件跨域调用
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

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

    // 1. 先查云端库
    if (index.has(key)) {
      found.push(index.get(key));
      continue;
    }

    // 2. 云端库没有则实时抓取 CosDNA（单次请求上限 10 个）
    if (fetchedCount >= MAX_FETCH_PER_REQUEST) {
      notFound.push(rawName);
      continue;
    }

    if (fetchedCount > 0) await sleep(FETCH_DELAY_MS);
    fetchedCount++;

    const scraped = await fetchFromCosDNA(rawName);
    if (scraped) {
      found.push(scraped);
      db.push(scraped);
      index.set(key, scraped);
      newlyAdded.push(scraped.name);
    } else {
      notFound.push(rawName);
    }
  }

  // 3. 若有新抓到的成分且配置了 GitHub Token，自动写回 GitHub 仓库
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
