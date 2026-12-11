# 补课管理系统

跑在 **Cloudflare Workers + D1** 上的补课（课时）管理系统：登记缴费、自动排课、每天确认上课自动扣课时、粘贴老师评语、请假、课时往后顺延、生成只读链接给老师核对。

手机 / iPad / 电脑全自适应，数据存在 Cloudflare D1（SQLite），**永久保留**，不依赖任何一台电脑。

> 本仓库只放**部署必需**的文件。本地预览版（`本地预览版.html`）、本地调试脚本（`dev/`）、截图、数据库升级脚本都不在仓库里。

---

## 一、仓库结构

```
├── wrangler.jsonc        Worker 配置（D1 绑定、静态资源）★ 要填 database_id
├── package.json          依赖：只有 wrangler
├── schema.sql            D1 建表 + 初始管理员，必须执行一次
├── src/
│   └── index.js          后端全部接口（登录、缴费、排课、确认、评语、分享、账号）
└── public/               前端静态页面（纯 HTML/CSS/JS，无框架）
    ├── index.html
    ├── app.js
    └── style.css
```

## 二、部署（GitHub → Cloudflare 自动构建）

### 第 1 步：建 D1 数据库，拿 database_id

Cloudflare 控制台 → **Storage & Databases → D1 → Create database**，名字填 `buke_db`。

建好后进入这个库，右上角能看到 **Database ID**（一串 UUID），复制它，填进 `wrangler.jsonc`：

```jsonc
"d1_databases": [
  {
    "binding": "DB",
    "database_name": "buke_db",
    "database_id": "把这里换成你的 Database ID"
  }
]
```

> 必须在 Connect to Git 之前填好并推送，否则构建会报 `database_id` 无效。

### 第 2 步：把代码推到 GitHub

新建一个**空的私有仓库**（不要勾选 README / .gitignore），然后在本项目目录执行：

```bash
git init
git add .
git commit -m "init: 补课管理系统"
git branch -M main
git remote add origin https://github.com/你的用户名/buke-system.git
git push -u origin main
```

推上去只有一个 commit，包含上面列的 9 个文件，没有别的东西。

### 第 3 步：Cloudflare 连 GitHub 自动构建

控制台 → **Workers & Pages → Create → Workers → Connect to Git**：

1. 授权并选中刚推的仓库 `buke-system`
2. **Project name**：`buke-system`（决定网址 `buke-system.xxx.workers.dev`）
3. **Root directory**：留空（仓库根就是项目根）
4. **Build command**：`npm install`
5. **Deploy command**：`npx wrangler deploy`
6. 点 **Deploy**

> 构建时 Cloudflare 会自动装 Node 22 和 `wrangler`，读取 `wrangler.jsonc` 完成部署，不需要你本机装任何东西。

### 第 4 步：建表（只做一次）

部署成功后数据库还是空的，要建表：

Cloudflare 控制台 → **Storage & Databases → D1 → buke_db → Console**，把仓库里 `schema.sql` 的全部内容粘进去，点 **Execute**。

执行完会有 `users / auth_tokens / share_tokens / payments / lessons` 五张表 + 一个管理员账号。

> 这一步只能在部署后做（表要先有库）。建表之前打开网址会登录失败，属正常。

### 第 5 步：上线检查

打开 `https://buke-system.你的子域.workers.dev`：

1. 用 `admin` / `admin123` 登录 → **设置 → 修改我的密码**，立刻改掉默认密码
2. **设置 → 账号管理** → 添加老师账号，角色选 **只读**（只能看，不能改、不能删）
3. **设置 → 分享给老师** → 生成链接，发给老师核对（只读视图：只有概览，没有确认上课、没有缴费金额）

---

## 三、以后改代码怎么上线

```bash
git add .
git commit -m "改了什么"
git push
```

推上去 Cloudflare 自动重新构建部署，**D1 里的数据一条都不会动**。

在 **Workers & Pages → buke-system → Deployments** 能看到每次构建记录和日志；构建失败点进去看 Build log。

---

## 四、使用要点

**缴费登记**
- 填缴费日期、金额，**开始补课日期**单独选（可以和缴费日期不是同一天，课表从这天开始排）
- 总课时默认 32 小时

**自动排课规则**
- 周一：自习，晚上 1 小时（时段可改上午 / 中午 / 晚上）。晚上＝自习默认**不计课时**；改成上午 / 中午就按正课扣课时
- 周二～周五：每天 1 小时，默认晚上（可改时段、可改 2 小时）
- 周六、周日：每天 2 小时，默认上午（可改时段、可改 1 小时）
- 时长只有 1 小时 / 2 小时两档，没有半小时
- 课时不够那天的默认时长时，那天照样排上并标橙色「差1h」提醒；**周一自习日也不会跳过**，剩不到 2 小时就停在周一并标「可补Xh」

**每天补完课**
- 概览页中间就是下一节，点「确认上课」，时段和时长按默认预填，改了就点按钮切换，保存后已补课时自动加、未补自动减
- 周一自习有两个按钮：「确认自习」（一键，不扣课时）/「取消自习」（打开完整表单，改成补课才扣课时）
- 状态里有四个选项：待上课 / 已上完 / 请假 / **自习**（任何一天都能标成自习，不扣课时；改回「已上完」就恢复扣课时）

**请假**
- 点「请假」，只标记当天，不扣课时，剩下的课自动往后排，周期自己变长

**老师评语**
- 确认上课时可直接把老师写的评语粘进「老师评语」框保存，在「评语」页能按关键词搜索、按月汇总

**删除**
- 删掉某天的课，未补课时会往回加，可以重新排到别的时间

---

## 五、数据备份（建议每月一次）

控制台 → **Storage & Databases → D1 → buke_db → Export**，导出成 `.sql` 文件存本地；需要恢复时用 **Import** 导回去。

---

## 六、想在本机改代码（可选）

需要 Node.js 20+：

```bash
npm install
npx wrangler login
npx wrangler d1 execute buke_db --local --file=./schema.sql
npx wrangler dev
```

打开 http://localhost:8787 就是和线上一模一样的真环境（本地库）。改完 push 即可。