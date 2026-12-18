# SkinGuard Backend (Vercel + GitHub)

零外部数据库的轻量级后台：使用 **Vercel Serverless Functions** 提供成分查询与 CosDNA 抓取接口，并通过 **GitHub API** 将新查到的成分自动写回本仓库的 `data/ingredients_db.json`。

## 部署步骤（3 分钟完成）

1. 在 GitHub 新建一个仓库（例如 `skinguard-backend`），将本文件夹内的所有文件推送到仓库。
2. 打开 [Vercel](https://vercel.com/) -> **Add New Project** -> 导入该 GitHub 仓库 -> 点击 **Deploy**。
3. 部署完成后，你会获得一个域名，例如：`https://skinguard-backend.vercel.app`。
   - 浏览器访问 `https://你的域名/api/lookup`，看到 `{"status":"ok", ...}` 即表示部署成功。
4. **（开启永久写回 GitHub）** 在 Vercel 项目后台 -> **Settings** -> **Environment Variables** 添加以下环境变量并重新部署：
   - `GITHUB_TOKEN`: 你的 GitHub Personal Access Token（Fine-grained token，给该仓库勾选 `Contents: Read and write` 权限）
   - `GITHUB_REPO`: `你的GitHub用户名/skinguard-backend`
   - `GITHUB_BRANCH`: `main`（可选，默认 `main`）
5. 打开 Chrome 插件 **SkinGuard v4** 弹窗，点击右上角 **⚙️**，填入 `https://你的域名/api/lookup` 保存即可。
