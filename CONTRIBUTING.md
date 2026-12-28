# ZeroDrop 多人协作开发指南（Antigravity 反重力版）

欢迎一起维护 **ZeroDrop**！本仓库已配置好 **分支保护 + 自动编译质检 + 团队共享的反重力规则（`AGENTS.md` 与 `.agents/skills/`）**。你拉下代码后，本机的 Antigravity 会自动读取项目红线，按下面 3 步就能直接丝滑协作。

---

## 一、分支结构（必看）

```text
你的个人分支 (feat/你的名字-功能)  ──提 PR──▶  future (开发汇总池)  ──管理员合版──▶  main (稳定发版线)
```

- **`main`**：正式发版分支（已锁死），只由仓库管理员合并发版。
- **`future`**：公共开发集成分支（受保护，仅允许通过 PR 且自动构建通过后合入）。
- **个人分支**：每次开发新功能或修 Bug，都从最新的 `origin/future` 切一个自己的独立分支，避免多人互相覆盖代码。

---

## 二、首次拉取项目

```bash
git clone https://github.com/huilygyc/ZeroDrop.git
cd ZeroDrop
npm install
```

用 **Antigravity（反重力）** 打开 `ZeroDrop` 文件夹，它会自动加载根目录的 `AGENTS.md` 与 `.agents/skills/` 规范。

---

## 三、日常开发标准流程（附反重力现成话术）

### 第 1 步：每次开工前先同步 `future` 并切个人分支
直接在反重力里发这句话即可：
> **“先帮我拉取最新的 `origin/future`，从它切出一个新分支 `feat/你的名字-功能名`（或 `fix/你的名字-问题名`），然后再开始开发。”**

或手动执行：
```bash
git fetch origin
git checkout -b feat/xiaoming-new-tool origin/future
```

### 第 2 步：开发与本地校验
- 如果要**新增工具**，直接跟反重力说“按 `.agents/skills/add-tool` 规范新增一个 xxx 工具”即可，它会自动完成引擎、UI、路由注册、手机端保存按钮和中英文文档。
- 提交前必须确保本地编译通过：
  ```bash
  npm run typecheck
  npm run build
  ```

### 第 3 步：推送个人分支并提 Pull Request 到 `future`
```bash
git push -u origin feat/xiaoming-new-tool
```
打开 GitHub 仓库页面，点击弹出的 **Compare & pull request**：
1. **重要**：把左上角合并目标 `base` 改成 **`future`**（`base: future` ← `compare: feat/你的名字-功能名`）！
2. 填写简短说明，提交 PR。
3. 等待下方 **`Typecheck & Production Build`** 自动检查变绿后即可合并进 `future`！

---

## 四、团队协作红线（切记）

1. **不要直接推送 `main` 或 `future`**（GitHub Ruleset 会直接拦截）。
2. **不要自行修改版本号或推送 `v*` 标签**（`v*` 标签会触发全平台 7 个安装包自动发布，统一由仓库管理员发版）。
3. **开工前先在群里或 GitHub Issues 认领任务**，尽量错开修改同一个工具目录（`src/tools/<工具名>/`），减少合并冲突。
4. **坚守 ZeroDrop 核心底线**：100% 本地零上传、桌面端严格隐藏手机端「本地文件库」（工具输出使用通用点击触发的「保存本地」）、兼容安卓 7–9 老机型（不破坏 `vite.config.ts` 的 `iife` Worker 与 `ocr.ts`/`ffmpeg.ts` 回退逻辑）。
