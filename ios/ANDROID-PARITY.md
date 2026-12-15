# Veyra 安卓手机端 vs iOS 原生版全量审计（ANDROID-PARITY）

> 审计日期：2026-12-15。范围：安卓手机端 `app/src/mobile/assets/{app.html,app.js,app.css,sunny-theme.css,appearance.js}`（含同目录 `card-transition.js/dock-glass.js/dock-refract.js/seg-glass.js/relay-input.*`）+ `app/src/main/java/com/veyra/gybeyond/{PlayerActivity,CommentPanel,DanmakuView,DownloadManager,Remote*,HotUpdateManager,UpdateManager,DeviceLink,HongguoCaster,ProxySettings,PlaybackDecoders,ContentMode,MainActivity}.java` + `app/src/mobile/java/com/veyra/gybeyond/{BingeActivity,BingeEngine,SmbRemoteClient,FtpRemoteClient}.java`；iOS `ios/Veyra/*.swift`（约 2700 行）；后端 `server/{index.js,device-hub.js,storages.js,app-updater.js,downloader.js,sources/index.js}`。
> 目标（Gy 定）：功能、UI、交互逻辑全还原安卓手机端，用起来一模一样。
> 状态图例：**已齐**＝行为基本一致；**部分**＝有骨架但形态/细节/覆盖面差一截；**缺失**＝iOS 完全没有；**替代**＝iOS 平台做不了原样，必须用等价替代方案并明说。

## 0. 总体结论（先说清差距有多大）

1. **iOS 现在是「能用的精简版」，不是安卓的复刻。** 数据层（登录/七天校验/片单同步/预约/后端下载）大体对齐，但信息架构完全不同：安卓是「顶栏搜索 + 悬浮液态玻璃 dock（首页/剧场/漫剧/我的）+ 设置藏在头像后」，iOS 是系统 `TabView`（首页/搜索/我的/设置）+ 深色强制 + 系统导航栏。第一眼就不是同一个 App。
2. **整块缺失的功能**：刷剧随机流、投屏发送、弹幕、评论、手机直下与本地合并、下载到电脑/其他设备/远程服务器（SMB/FTP/WebDAV）、设备注册/轮询/被推送下载、账号头像更换、设备管理（改名/移除）、外观设置全套、取址方式（本地优先/后端优先+链路诊断）、代理三态、更新检查、热更新、预约上线提醒气泡（iOS 只有预约开关、无 check 提醒）、私密切源过渡视频、18+ 年龄门、搜索历史、首页 hero 轮播/继续观看/标签栏/精选与热门漫剧双板块、剧场/漫剧榜单页结构。
3. **架构性差异（决定很多缺口能不能补）**：安卓是「本地优先」——红果内容/取流/演员/弹幕/评论由原生层直连上游签名接口（`Hongguo*`/`HongguoCaster`），后端只管账号/片单/设备/下载中枢；关掉后端也能播。iOS 是「全部走后端转发」（`API.swift` 文件头自述），后端不在就什么都没有。要做到一模一样有两条路：(a) 把安卓本地签名链移植到 Swift（工作量大、且签名逻辑持续跟上游变）；(b) 接受后端转发，但在 UI/交互层 100% 复刻，并把「取址方式」做成只有后端一档的降级说明。**本报告按 (b) 给接口路径，(a) 单列为可选大项。**
4. **播放器是差距第二大的地方**：安卓是全屏沉浸式自绘控件（滑控进度/上下滑切集/长按 2×/双击暂停/选集抽屉/倍速面板/弹幕/评论/投屏/收藏/续作推荐/seek 预览小窗）；iOS 是 16:9 内嵌 `AVPlayerViewController` + 页面下方选集网格，控件是系统样式，没有任何滑控手势。
5. UI 参数层面 iOS 几乎没有对齐任何一个安卓数值：配色（安卓默认浅色 soft 材质+品牌金 `#d9a441`，iOS 强制深色 `#0e1116`+青 `#12b8a6` 为主色）、圆角、字号、密度、卡片尺寸、dock 形态全部不同。第 4 节给出可直接照抄的数值表。

---

## 1. 信息架构与导航

| 项 | 安卓手机端 | iOS 现状 | 状态 |
|---|---|---|---|
| 底栏四项 | 公开模式：**首页 / 剧场 / 漫剧 / 我的**（`app.html` 里第三项写的是 AI，启动时 `app.js` 改名为「漫剧」；图标依次：房子、场记板、星芒、人物）。私密模式只剩**首页 / 我的**两项（CSS `html[data-mode=private]` 隐藏 adult/ai，dock 收成 2 列） | 首页 / 搜索 / 我的 / 设置（系统 TabBar，SF Symbols `house.fill/magnifyingglass/person.crop.circle.fill/gearshape.fill`） | **缺失**（名称、图标语义、项数全不同；搜索与设置在安卓都不占底栏） |
| 底栏形态 | 悬浮液态玻璃 dock：左右各留 14px、底部 12px+安全区、高 64px、圆角 22px、4% 表面色+`blur(2.2px) saturate(.85)`+折射透镜；选中态是一块可拖动的玻璃 blob（宽 25%、高 calc(100%-10px)、圆角 17px，`transform .46s cubic-bezier(.32,1.34,.28,1)` 弹性滑动）；按住拖动 blob 撑大（左右各外扩 8px、上下溢出 12/10px、圆角变 22px），拖到哪项哪项高亮、其余 `opacity:.62`，松手落位切换；点按图标有 `dock-pop .46s` 缩放动画 | 系统 TabBar，无拖动、无 blob、无玻璃折射 | **缺失** |
| 顶栏 | 全局悬浮顶栏高 58px+状态栏：左侧头像（首页/分类/我的页显示，点进设置，带角色角标 管理员/特权组/普通用户）、中间搜索框（高 43px、圆角 15px、玻璃材质、左侧放大镜、右侧扫码图标金色）、设置齿轮默认隐藏。详情页顶栏隐藏、dock 隐藏 | 每页系统导航栏（标题 Veyra/搜索/我的/设置 + 左上切源菜单 + 右上扫码） | **缺失** |
| 搜索入口 | 顶栏搜索框常驻所有根页；我的页里搜索框变片单内搜索（输入即过滤历史+收藏） | 独立「搜索」Tab，`.searchable` | **部分**（功能在，位置与行为不同） |
| 设置入口 | 头像 → 设置（弹窗或页面）；设置六项：账号管理 / 取址方式 / 内容与网络 / 远程服务器 / 外观 / 关于 Veyra | 独立「设置」Tab，内容只有账号/改密/同步/后端地址/版本/退出 | **部分** |
| 页面横滑 | 根页之间整页左右滑跟手切换（微信式双页跟随，含子 tab：剧场两榜、漫剧两榜、我的三子页都可滑）；阈值：快甩 ≥40px 或拖过屏宽 22%、时长 ≤900ms；目标页有 DOM 缓存+localStorage 快照预热，滑动中 dock blob 与分段 blob 同步跟随 | 无（Tab 点按切换，各 Tab 独立导航栈） | **缺失** |
| 返回层级 | 无返回按钮，靠系统侧滑/预测性返回，逐层关：演员弹窗→外观/账号/切源/代理/关于/诊断/远程/远程选择→设置弹窗→出品方浮层→下载弹层→动态码→登录→确认→更新→退出刷剧→详情栈（详情→详情先退栈）→来源页快照（滚动位置原样恢复）→根列（首页/我的，公开模式含剧场/漫剧）才退出到桌面。私密模式分类页是二级页，返回回首页不退桌面。预测性返回有跟手预览（上一页快照垫底、当前页缩小左移） | 系统导航栏返回按钮+左滑返回（`NavigationView` 自带）；Tab 根页无返回概念；弹窗用 sheet/alert | **部分**（能返回，但层级拓扑、快照恢复、预测预览、无按钮原则全不同） |
| 转场 | 卡片→详情共享元素转场（`card-transition.js`，海报飞入详情位、模糊背景同参数交接）；页间 View Transition 320ms；hero 滑动 330ms；按钮按压 `scale(.985)`、dock 按压 `scale(.96)` | 系统 push 动画 | **缺失** |
| Toast | 底部居中胶囊（padding 10/15px、圆角 8px、13px/600、z 90），info 态带标记 | 底部黑胶囊（`.footnote`、padding 16/10、距底 90、2.6s 消失） | **部分** |

## 2. 功能逐项对照

### 2.1 启动 / 登录 / 账号

| 项 | 安卓 | iOS | 后端接口 | 状态 |
|---|---|---|---|---|
| 冷启动 | 启动图（最长 9s 兜底）→ 热更新 trial 健康确认（15s 超时回滚）→ 若上次停在刷剧形态，先垫上次海报防闪首页（4s 兜底撤）→ 恢复上次页面/快照 | `boot()`：无后端→填地址页；无 token→登录页；七天到期验 `/api/me` | `GET /api/health`、`GET /api/me` | 部分 |
| 七天强校验 | 登录起算 7 天，未满不校验；满 7 天打开先验后端，连不上/失效踢回登录页、后端地址保留预填；存量无时间戳首开验一次 | 同规则已实现（`lastVerifiedAt`，401/403 与断网都踢） | `GET /api/me` | **已齐** |
| 登录页形态 | 海报墙压暗背景+品牌区（logo+「veyra 短剧聚合平台」+副题「短剧与漫剧，一处聚合」+7 张扇形海报 58×88px 圆角 8px+三卖点 海量短剧/智能聚合/极速播放）+落地页（显示登录二维码按钮+登录/注册双实心按钮）→ 表单页（服务器地址/账号 3–24 位/密码不限长/注册动态码）+忘记密码提示+联系开发者（GitHub issues）+版本号 | 纯深色表单：Veyra 字标+副题+账号/密码/(注册)动态码+登录按钮+扫码按钮+更换后端地址；后端地址是独立前置页 | `POST /api/login`、`POST /api/register`（body 含 `device`） | 部分（功能齐，形态完全不同；安卓服务器地址在表单内，iOS 拆成两步） |
| 本机显示二维码被扫登录 | 有：落地页「显示登录二维码」，另一台已登录设备扫本机即登录（`tv-login` 流程，手机端同样可用） | 无（只能扫别人） | `POST /api/qr/start`、`GET /api/qr/image`、`GET /api/qr/poll`（后端充当被扫设备） | **缺失** |
| 扫码给电视/网页登录 | 顶栏搜索框右侧扫码图标 → 原生扫码页；协议 `veyra://tv-login?h=&p=&s=&t=&c=&n=`，回传 token 到对方后端 `POST /login?t=` | 有（登录页+首页右上入口，`QRScannerView` AVCapture） | `POST /login?t=`（对方后端） | **已齐**（入口位置不同） |
| 注册动态码 | 注册必填 6 位动态码 | 同 | `POST /api/register` | 已齐 |
| 账号管理 | 头像（56px 圆形，点头像从相册换头像，HEIC 归一化）+用户名+角色（管理员红/特权组金/普通用户灰）+修改密码（旧/新，相同报错）+立即同步片单+退出登录 | 设置页：首字头像 44px+用户名+角色文案+修改密码+立即同步片单+退出登录；**不能换头像** | `POST /api/change-password`、`POST /api/avatar`、`GET /api/avatar/:name`、`POST /api/logout`、`GET/PUT /api/library` | 部分 |
| 角色权限 | admin/vip/普通：走后端转发仅 admin/vip（普通用户选项灰掉）、下载到 NAS 仅 admin、私密免动态码看角色 | 仅私密解锁文案提及；下载 dispatch 固定 `target:{kind:"nas"}` 未做角色判断 | `GET /api/me` 返回 role | 部分 |

### 2.2 内容源 / 私密模式

| 项 | 安卓 | iOS | 后端接口 | 状态 |
|---|---|---|---|---|
| 公开/私密双模式 | 红果（公开）⇄ 黄果（私密）整机模式切换：底栏项数、分类、搜索筛选、详情演员区、投屏可用性全随模式变；私密解锁只存内存，进程被杀回公开需重新验动态码；管理员视为已解锁 | `source` 持久化到 UserDefaults（重启仍停在私密源），`privateUnlocked` 仅内存但启动不强制回公开、且 `wallPage` 不校验解锁状态——**重启后可能绕过动态码直接看私密源**（与安卓语义不一致，属待修） | `POST /api/otp/verify` | 部分（且有语义漏洞） |
| 切源过渡视频 | 进私密先播全屏 `intro.mp4`（黑底 contain、保留声音、先静音起播再取消静音、吞掉一切输入、播完/出错/9s 超时后淡出 0.26s 再 reload） | 无，直接切换 | 静态资源 `GET /intro.mp4`（后端有）或打包进 IPA | **缺失** |
| 18+ 年龄门 | 首次进私密弹全屏年龄确认（18+ 符号+「我已年满 18 周岁」/「退出应用」），确认后持久化 | 无 | —（本地状态） | **缺失** |
| 私密源清单 | 五个：剧果 / 禁果短剧 / 黄果旧版 / 黄果 AI / 帝果，后端下发、原生兜底同序；设置「内容与网络」里切源，首页两板块=当前源前两个分类 | 首页左上菜单切源（红果+源清单） | `GET /api/sources` | 部分（入口与首页结构不同） |
| 私密分类 | 源站分类进底栏二级（adult/ai 两列被隐藏后，分类从首页板块「更多」进列表页）；标签页 7 组（热门类型/故事题材/场景与身份/人物与关系/外形风格/情节元素/更多标签） | 首页顶部横滑胶囊（源分类平铺） | `GET /api/sources/:source/categories`、`/home`、`/category?slug=&page=` | 部分 |
| 代理/网络模式 | 三态显式选择、切换立即生效：**仅直连 / 仅代理（host:port，带检测按钮测通断与耗时）/ 走后端转发**（默认转发，仅 admin/vip）；仅私密源生效，公开永远直连；普通用户被强制回直连 | 固定后端转发（`net=3` 写死），设置页一句说明，无代理地址、无检测 | `GET/POST /api/huangguo-proxy`、`POST /api/admin/proxy-test`（管理员）；源站取流 `GET /api/sources/:source/episode?...&net=` | **缺失**（iOS 可用 `URLSession` 代理配置做仅代理档，直连档即不经后端需源站直连能力，见 §5） |
| 取址方式（红果取流路由） | 本地优先（关掉后端也能播）⇄ 后端优先开关 + 链路诊断（逐条真实请求：本地≤3 次/后端 2 次/CDN 1 次，显示每项 ms 与结论） | 无（恒后端） | 后端侧 `GET /api/web/hongguo/stream`；本地链无后端接口 | **缺失/替代**（取决于是否移植本地签名链） |

### 2.3 首页 / 剧场 / 漫剧 / 标签 / 列表

| 项 | 安卓 | iOS | 后端接口 | 状态 |
|---|---|---|---|---|
| 首页结构 | hero 轮播（高 235px、左右 margin 16、圆角 15、3s 自动切、左右滑跟手、圆点指示+「01 / 05」序号、左下「本周焦点·独家精选」标+标题 26px+简介 2 行+「立即观看」金按钮；运营 campaign 位可插首位）→ 标签栏（8 个热门标签胶囊+「全部类型」入口）→ 继续观看卡（单卡：50×66 海报+剧名+进度文案+继续观看按钮）→「精选推荐」横滑行（卡 106×143 海报）→「热门漫剧」横滑行；每板块标题 20px+「更多」进列表页 | 分类胶囊横滑（全部/短剧/漫剧+题材）+三列海报墙无限滚动；无 hero、无继续观看、无双板块 | 首页数据：安卓本地链；后端等价 `GET /api/web/hongguo/home`、`GET /api/web/hongguo/category?type=&slug=&page=`、`GET /api/web/hongguo/tags` | **缺失**（结构完全不同） |
| 私密首页 | hero 同形态（只轮播当前源）+两板块=源前两个分类（标题即分类名，如剧果「成人/都市」），本地快照秒出、后台刷新替换 | 胶囊+海报墙（`private-home` 取 items/recommend 混排） | `GET /api/sources/:source/home` | 部分 |
| 剧场页 | 底栏第二项：顶部二选一分段（热播榜/真人榜，玻璃分段可拖）+三列瀑布流（gap 17/9、左右 padding 18）+触底加载（哨兵 rootMargin 320px）+页脚（正在加载更多/已经到底了/失败重试）；榜单卡带名次角标 | 无此页（首页胶囊里有短剧/漫剧/题材，无榜单概念） | `GET /api/web/hongguo/category?type=hot-drama/hot-real-drama&page=`（需确认后端 type 取值与安卓本地榜单 id 对应关系） | **缺失** |
| 漫剧页 | 底栏第三项：分段（漫剧榜/AI榜）+同上瀑布流 | 无 | 同上 `hot-comic-drama/hot-ai-drama` | **缺失** |
| 标签页 | 「全部类型」：公开分短剧类型/漫剧类型两组、私密 7 组；4 列胶囊网格（min-height 43px、圆角 22、长名跨列）；点标签进列表；搜索框输 `#标签` 直达 | 首页胶囊只有题材一排，无全部类型页、无 `#` 语法 | `GET /api/web/hongguo/tags` | 部分 |
| 列表页（更多/标签/分类） | 标题+计数+三列网格+触底分页+返回恢复滚动位 | 海报墙即列表，无独立列表页 | `category` 接口分页 | 部分 |
| 封面加载 | 原生封面磁盘缓存+HEIC 归一化+失败重试（回前台/联网恢复自动重试）+骨架屏（首页/网格骨架） | `AsyncImage` 无磁盘缓存策略、无骨架（只有菊花）、HEIC 模板归一化已做 | `GET /api/web/hongguo/cover?url=`、`GET /api/sources/:source/cover?url=` | 部分 |

### 2.4 刷剧（随机流）

| 项 | 安卓 | iOS | 后端接口 | 状态 |
|---|---|---|---|---|
| 入口/形态 | 公开首页右下悬浮按钮（52px 玻璃圆钮，距底 96px，图标双向箭头⇄房子切换）；刷剧是首页第二形态，与首页平级且记忆：切 tab/进详情只暂停不退出，冷启动直接恢复到上次那部（海报垫底防闪），只有再点悬浮钮才退出 | 无 | — | **缺失** |
| 随机流取数 | 原生 `HongguoRandomFeed`：随机题材+随机页全库取样，一批 300 部、池子缓存 8 分钟、已看 id 记忆 800 个去重、剩 ≤30 部静默补 200 部（失败 60s 内不重试）；私密源退回首页池 | 无 | **后端无随机流接口**（`server/index.js` 无 random 路由）；iOS 需后端新增（如基于 category 随机页拼装）或本地用 category 接口随机页自拼 | **缺失**（且后端缺接口，见 §6） |
| 播放与手势 | 全屏竖屏视频垫在透明 UI 后；上下滑跟手换剧（慢滑过屏高 22% 切、快滑速度 >780px/s 切、边界位移打三折回弹、卡片视差）；单击暂停/继续等原生引擎行为；邻集详情/封面预取 | 无 | 取流同详情 `GET /api/web/hongguo/stream` | 缺失 |
| 信息卡 | 左下玻璃卡（margin 0 70px 92px 14px、padding 12、圆角 10、材质同 dock）：海报小图+标题 16px+简介 12px 两行+「查看详情」玻璃钮+「观看全集」金钮；详情返回自动 resume 不闪首页 | 无 | — | 缺失 |

### 2.5 搜索

| 项 | 安卓 | iOS | 后端接口 | 状态 |
|---|---|---|---|---|
| 联想行为 | 输入停顿 300ms 触发、6s 超时、序号防竞态；浮层在搜索框正下方（top 58px、左右 18px、圆角、88% 表面色+`blur(28px) saturate(1.15)` 玻璃）；「联想结果」标题+最多 8 条（缩略图+标题 13px 两行+集数标），点条直达详情；聚焦空输入显示搜索历史 | 独立搜索页内联列表（300ms 防抖已做）；无浮层、无历史 | `GET /api/suggest?q=`（公开）；私密用源搜索第一页前 8 条 | 部分 |
| 搜索历史 | localStorage 存 20 条、去重置顶、单条删除（×）、一键清空、时钟图标；提交搜索才入历史 | 无 | —（本地） | **缺失** |
| 结果页 | 标题「搜索结果」+「关键词 · N 部作品」+筛选胶囊（公开：全部/短剧/漫剧；私密：全部/成人短剧/成人漫剧/AI换脸/AI魔改）+三列网格单条平铺（同系列相邻、季号递增，不合集）+空态文案 | 标题+计数+全部/短剧/漫剧筛选+网格平铺+季号排序（`SeriesSort`） | `GET /api/web/hongguo/search?q=`、`GET /api/sources/:source/search?q=&page=` | 部分（私密筛选缺失；形态差） |
| 拼音/补全 | 通用补全（联想接口承担，含拼音首字母等由上游/后端处理） | 文案称支持，实际靠后端 suggest | `GET /api/suggest` | 部分 |

### 2.6 详情页

| 项 | 安卓 | iOS | 后端接口 | 状态 |
|---|---|---|---|---|
| 布局 | 全屏模糊背景固定视口（`fixed inset:-80px`、图 `blur(16px) saturate(1.4) brightness(1.05) scale(1.14)`、取景 center 30%、滚动不动、src 锁定不二次取图）+左上封面 150×208 圆角 12 阴影+标题 27px/800 白字三行+meta（评分·集数等）+出品方胶囊（标题区右下）+简介（首行缩进两全角空格）+演员横排+按钮行+选集+相关作品；无顶栏无 dock | 顶部 520px 高模糊区（blur16/sat1.4/brightness0.05+黑渐变到 bg，随滚动走）+封面 128 宽+标题 title3+出品方胶囊+简介（可展开）+按钮行+演员+选集+相关；有系统导航栏标题 | `GET /api/web/hongguo/detail?id=`、`GET /api/sources/:source/detail?id=` | 部分（参数接近但背景不固定、尺寸/字号/结构差） |
| 按钮行 | 主按钮（金/蓝：立即播放/继续播放第 N 集/已预约·点此取消/立即预约）+从头播放圆钮（有进度才显）+收藏星钮（★/☆）+下载钮 | 播放（青）+下载+收藏星；无从头播放；预约在无集时以文案+按钮承担（需核对完整性） | 预约见下 | 部分 |
| 续播逻辑 | 只认最后看的集+秒数，无 5 秒门槛；该集看完顺延下一集从头；回前台刷新进度与收藏态改按钮文案 | 有续播（resumeSec），门槛规则未对齐 | `GET/PUT /api/library` | 部分 |
| 选集 | 8 列网格、钮高 38px、圆角 9、12.5px、半透明白底、当前集金底 `#e9c46a`；集数多时分组选择器（ep-picker 下拉） | 自适应网格（min 52、间距 10、圆角 10、当前集青底）+分组菜单（每组集数段） | detail 返回 episodes/vids | 部分 |
| 演员/出品方 | 横排卡 66px 宽、头像 62px 圆、名 12px/角色 11px（出品方排第一、主演/配角分组）；点演员弹详情层（头像+名+职责+简介+参演作品网格，同系列合集卡可展开季列表，返回逐层退）；出品方点开作品浮层（z75、宽 min(560,92vw)、列表行）；私密模式整块隐藏 | 演员横排（72 宽）+出品方胶囊，点进新页面（ActorView 作品网格）；无合集展开、无浮层 | `GET /api/web/hongguo/cast?id=`、`GET /api/web/hongguo/cast-works?uid=&encId=`（安卓本地链为 `HongguoCaster` 直连上游，契约一致） | 部分 |
| 相关作品 | 3 列网格（gap 16/10、海报 114/153）+系列归并合集卡（季数角标、点开季列表浮层）+同 IP/同出品方排序规则 | 搜索同名拼相关（取前 14、季号排序），无合集卡 | 无专用接口（安卓本地 related；后端靠 search 拼） | 部分 |
| 预约 | 无集可播时主按钮变「立即预约/已预约·点此取消」；账号级预约；启动/回前台调 check，上线弹右上气泡（z120、top62 right12、「您预约的剧已上线」+立即播放/知道了、7s 自动消失、多条排队逐条弹、点播放进详情自动起播第 1 集） | 有预约开关与接口调用；**无 check、无上线气泡提醒** | `GET/POST/DELETE /api/reservations`、`POST /api/reservations/check` | 部分（提醒缺失） |
| 待上线/空集 | 保留条目带标、详情走预约；加载中「正在获取选集…」、失败重试、空态说明 | 有空集文案与重试 | detail `unavailable` 字段 | 部分 |

### 2.7 播放器

| 项 | 安卓（PlayerActivity，手机形态） | iOS | 后端接口 | 状态 |
|---|---|---|---|---|
| 形态 | 独立全屏页、黑底、视频铺满（竖屏剧全屏）、控件自绘；横屏视频全屏转横屏并隐状态栏 | 页面内 16:9 内嵌+下方选集/简介；「画中画」按钮实际打开 fullScreenCover 的系统播放器；竖屏剧被压成 16:9 黑边 | 取流 `GET /api/web/hongguo/stream?vid=&series=&episode=&title=&album=`；私密 `GET /api/sources/:source/episode?id=&episode=&net=` | **缺失**（形态根本不同） |
| 控件布局 | 顶栏（返回+标题+时钟，高 70、top margin 24）；底栏玻璃条（高 52、圆角、内边距 15/38/15/16 渐变罩）：播放/暂停、下一集、时间 54px、进度条（竖屏独立一行高 37/条 34，横屏内嵌宽 90）、音量钮+音量条 68px（仅横屏）、选集钮 40px、倍速钮 34px（金字 12px）、收藏、弹幕、评论、投屏、全屏；控件 3s 无操作自动隐，隐藏后底部留 3px 迷你进度条（左右 margin 5） | 系统 AVPlayerViewController 控件（播放/进度/全屏/PiP/AirPlay 系统样式）+页面内倍速菜单/上下集按钮 | — | 缺失 |
| 手势 | 单击显隐控件（双击判定窗内等待）；双击暂停/继续（72dp 范围）；左右滑控进度（全屏宽=时长 1/5、带 seek 预览小窗 136×105 圆角+时间、5s 分桶预览帧）；上下滑切集（跟手双层平移、阈值 max(76dp,屏高12%)、260ms 落位/220ms 回弹、到头 toast「已经是第一/最后一集」）；长按 2×（系统长按超时触发、松手恢复、长按中下滑 >64dp 锁定 2× 并震动+toast「已锁定 2×」）；边缘手势区让行系统返回（上下各留 64/88dp+系统手势区） | 无自定义手势（系统控件手势） | — | **缺失** |
| 倍速 | 面板 6 档 0.5/0.75/1/1.25/2/3（钮 67×39），手动倍速与长按锁定 2× 分开记 | 菜单 5 档 0.75/1/1.25/1.5/2（多了 1.5、缺 0.5/3） | — | 部分 |
| 选集抽屉 | 播放器内选集面板（分组分页、当前集高亮），不离开播放页 | 页面下方网格 | — | 部分 |
| 自动连播/续作 | 本集完自动下一集（无缝预载 standby 播放器）；全剧完弹续作推荐层（候选季/续作卡、点播第一候选或展开列表） | 自动下一集有；无续作推荐、无无缝预载（切集重新取流） | 相关靠 search/related 拼 | 部分 |
| 进度回写 | 播放中节流回写、切集/退出/暂停回写，片单多端同步 | 有（recordProgress） | `PUT /api/library` | 已齐 |
| 收藏 | 播放器内收藏钮与详情同步 | 播放页无收藏钮 | `PUT /api/library` | 缺失 |
| 画中画/后台 | 手机形态无 PiP 钮（Pad 有）；后台暂停保位 | PiP+后台音频（UIBackgroundModes audio） | — | 部分（iOS 反而多，但入口语义错位：按钮叫画中画、行为是全屏） |
| 解码方式 | 硬解优先（默认，失败自动降级）/兼容软解两档（电视菜单键切，手机无显式入口但引擎同套）；ExoPlayer 缓存、预取下一集 | AVPlayer 系统硬解，无档位 | — | **替代**（iOS 无软解档可切，绿屏类问题靠后端转封装规避；报告明说即可） |
| 本地文件播放 | LocalPlayerActivity 播下载成品（合并整剧/分集），控件同播放器 | LocalPlayerView 16:9 系统控件播拉回的合并文件 | — | 部分 |

### 2.8 弹幕 / 评论

| 项 | 安卓 | iOS | 后端接口 | 状态 |
|---|---|---|---|---|
| 弹幕渲染 | 自绘 DanmakuView：轨道飞行 9s 穿屏、行高=字号×1.55、描边字；默认开、字号 22、密度 6 轨、区域 top（6%–46%）、透明 85%、相同合并；设置面板五组芯片（开关/字号/密度/区域 top/middle 30–72%/bottom 55–94%/full 4–94%/透明/合并），持久化；按播放位置分段拉取（首段 0–180s、临近游标 12s 内续拉、每段≤90 条） | 无 | `GET /api/web/hongguo/danmaku?series=&episode=&start=&duration=` → `{items:[{id,text,timeMS}],nextMS,durationMS}`（episode 需数字 episode_id，详情 vids 需换算，后端 stream 侧已有 resolve 逻辑，弹幕接口直接收 episode 参数） | **缺失**（接口现成，纯 UI+渲染工作） |
| 评论 | 右侧滑出只读面板（宽 min(420,45%屏) 横屏/min(430,34%) 等几何、圆角 18、标题 17px）：20 条/页 cursor 续读、触底 80dp 预加载+「加载更多」钮；行卡圆角 12 padding 12/10：作者 12px、时间 11px、正文 13px 行距+2、赞数；无发表/回复/点赞 | 无 | `GET /api/web/hongguo/comments?series=&episode=&cursor=` → `{items:[{id,author,avatar,content,created,likes}],nextCursor,hasMore,total}` | **缺失**（接口现成） |
| 私密模式 | 弹幕/评论钮仅公开模式出现 | — | — | 缺失 |

### 2.9 投屏发送 / 设备互通

| 项 | 安卓 | iOS | 后端接口 | 状态 |
|---|---|---|---|---|
| 投屏发送协议 | **非 DLNA/AirPlay，是自建设备指令通道**：播放器投屏钮→拉同账号设备→只列在线 tv/desktop→面板（宽 286、行高 48、最多露 4 行滚动、深棕黑圆角 12 金描边、右下角弹性弹出 300ms）→下发 cast 指令（只传 source/seriesId/title/cover/episode/position/duration，不传播放地址，电视端自解析）；私密内容禁止投屏并 toast；未登录 toast；无设备 toast 引导 | 无（系统 AirPlay 仅在 AVPlayer 控件里偶然可用，非同协议、电视端收不到） | `GET /api/devices`、`POST /api/devices/cast`（body 见左；离线 409、不在账号 404、集数 1–999 校验） | **缺失**（接口现成） |
| 设备注册/心跳 | 登录后前台循环：先 register（id=Android ID 派生稳定 id、name=厂商+型号、model/brand/platform=android|tv/android 版本/appVersion/lan 局域网媒体服务信息/tasks 本机下载摘要≤20/remotes 远程存储清单）后 poll 领指令；手机 40s 一轮，电视 5→10→15s 退避；领到指令 ack 回执；失败下轮重注册 | 无注册、无轮询（后端设备列表里没有这台 iPhone，电脑/WebUI 也看不到它、不能给它推下载） | `POST /api/devices/register`、`POST /api/devices/poll`（body `{id}`→`{device,commands:[{id,type,payload,createdAt}]}`）、`POST /api/devices/ack`（`{deviceId,id,ok,error}`） | **缺失** |
| 被推送下载 | 收到 download 指令→本地取流下载合并（与手动一致）→toast 提示（私密模式提示切回公开看）→ack | 无 | 同上 poll/ack；指令由 `POST /api/download/dispatch`（target.kind=device）或管理台 `POST /api/admin/device-tasks` 创建 | 缺失 |
| 设备管理 | 下载弹层「下载到其他设备/电脑」列表每行 ⋯ 菜单：改名（≤24 字）、移除设备（输 6 位动态码，移除后该设备退出登录且收不到指令） | 无 | `POST /api/devices/rename`、`DELETE /api/devices/:id`（body/query 带 code） | **缺失** |
| 局域网直连播放 | LanMediaServer：本机成品经局域网 HTTP 给电脑/电视/其他手机直连播，register 时上报 lan 信息 | 无 | register 的 `lan` 字段（后端只透传） | 缺失（iOS 需自起本地 HTTP 服务，可做但优先级低） |

### 2.10 下载

| 项 | 安卓 | iOS | 后端接口 | 状态 |
|---|---|---|---|---|
| 选集弹层 | 详情下载→弹层（z 层、锁背景滚动）：5 列选集网格（max-height 46dvh 内滚、滚动位跨重绘保留）、全选/取消全选、已选 X/Y、下载 N 集按钮；确认后进目标选择 | sheet：自适应网格、默认全选、点选切换、直接提交后端 | — | 部分 |
| 下载目标 | 六选：**手机 / NAS（仅 admin）/ 电脑 / 其他设备 / 远程服务器 / 手机（调试，私密模式：保留 TS+Key 打包导出不合并）**；电脑/其他设备列同账号设备（在线/离线，离线排队上线自动开始）并可管理设备；远程列已配服务器 | 只有后端 NAS 一条路（dispatch target nas），无目标选择 | `POST /api/download/dispatch`（target: `{kind:"nas"}` / `{kind:"device",deviceId}` / `{kind:"storage",storageId}`） | **缺失**（多目标全缺） |
| 手机直下 | 本地逐集解析播放地址（公开带 key、私密并行解析）→DownloadManager 直下：任务池 2、单任务分片并发 10、m3u8 递归展开、AES key 解密、断点复用已下分集（raw-v2）、进度/速度/详情日志、取消/重试/删除（清分集与缓存）、重启中断标记失败可重试 | 无直下 | 直下不经后端（取流地址同播放）；后端等价任务见下行 | **缺失**（iOS 需自研 HLS 下载+解密+合并，见 §5） |
| 本地合并 | 下载完逐集 ffmpeg 解密归一化导出公共 Downloads（第NN集.mp4 文件管理器可见）→合并整剧（MediaExtractor/Muxer sample 拷贝或 ffconcat，PTS 平移）→合并前可选保留分集（默认删分集省空间，勾选保留可追加/重合并）；合并失败留日志可复制 | 后端合并后整文件拉回 Documents/Downloads（仅合并产物、index 0） | `POST /api/download/merge`（body `{id}`，后端侧）、`GET /api/download/files/:id/:index` | 部分（结果有，过程与可选性全无） |
| NAS/后端任务 | 提交后端下载、列表混排显示（手机/NAS/电脑/电视来源角标）、转发模式（手机下完自动传 NAS 并合并、失败重试链）、拉回/在其他设备播放（open-nas-player/open-desktop-player） | 任务列表（标题/状态/集数）+合并+删除+拉回本机；无来源混排、无转发、无跨设备播放 | `POST/GET /api/download/tasks`、`GET/DELETE /api/download/tasks/:id`、`GET /api/download/tasks/:id/episodes`、`POST /api/download/retry-failed`、`POST /api/download/import-local` | 部分 |
| 下载列表操作 | 行操作：播放、合并、重试、重试失败集、取消、删除、传到远程服务器、取消传输、看/复制合并日志、来源角标（手机/NAS/电脑/电视）、进度与状态文案细分 | 合并/拉回/删除三钮 | 同上 | 部分 |
| 远程服务器配置 | 设置「远程服务器」：SMB（445、共享名+目录）/WebDAV（80/443、HTTPS、忽略证书）/FTP（21/990 FTPS、忽略证书）三类，字段：地址/端口/共享名/目录/用户名/密码（不回传、留空不改）/显示名/传完删本地开关；测试连接（显示 ms）、增删改、列表摘要；配置随 register 同步到后端同账号共享 | 无 | `GET/POST /api/storages`、`DELETE /api/storages/:id`、`GET /api/storages/restore`；register 的 `remotes` 同步 | **缺失** |
| 远程投递执行 | 手机直下后由本机传 SMB/FTP/WebDAV（RemoteTransfer，进度/取消、大小校验后按 cleanup 删本地）；后端 dispatch storage 时 WebDAV 后端直传、SMB/FTP 交添加它的设备中转 | 无 | dispatch target storage（见上） | **缺失**（iOS 无 SMB/FTP 系统库，需引第三方或只做 WebDAV+后端中转，见 §5） |

### 2.11 我的 / 片单

| 项 | 安卓 | iOS | 后端接口 | 状态 |
|---|---|---|---|---|
| 结构 | 标题「我的」+未登录引导条+三段分段（观看历史/我的收藏/我的下载，玻璃分段可拖、横滑切）+计数文案（最近观看的 N 部/已收藏 N 部） | 标题「我的」+系统分段（观看历史/收藏/下载） | `GET/PUT /api/library?source=` | 部分（文案差：安卓「我的收藏/我的下载」） |
| 历史卡 | 横卡 min-height 118、圆角 16、padding 10：海报+「继续观看·第 N 集/已看完」+标题+进度条+「已看 X 分钟」；点卡直接续播（已看完进详情） | 列表行（需核对：以 LibraryView 实现为准，形态为系统列表风） | library payload history/progress | 部分 |
| 收藏 | 三列网格海报卡 | 网格 | library bookmarks | 部分 |
| 片单搜索 | 顶栏搜索框在我的页变内搜：历史+收藏同时过滤、分组计数、无匹配文案 | 无 | —（本地过滤） | **缺失** |
| 清空 | 清空历史/收藏（确认弹窗，按钮文案随动作） | 有清空按钮（历史/收藏） | `PUT /api/library` | 部分（确认形态差） |
| 多源隔离 | 只看当前源，私密五源片单互不串门（site 字段过滤） | 按 hongguo/huangguo 两份 payload，未按 site 细分过滤 | library 按 source 分桶 | 部分 |
| 同步 | 登录自动同步、手动立即同步、播放/收藏即时回写、换账号清本地片单 | 同步按钮+回写有 | `GET/PUT /api/library` | 部分 |

### 2.12 设置全集

| 设置项 | 安卓 | iOS | 状态 |
|---|---|---|---|
| 账号管理 | 见 §2.1（头像更换/角色/改密/同步/退出） | 改密/同步/退出，无换头像 | 部分 |
| 取址方式 | 本地优先开关+链路诊断（见 §2.2） | 无 | 缺失 |
| 内容与网络 | 私密模式开关（进出私密、动态码/年龄门/过渡视频全链）+私密内容源选择（五源列表）+代理地址输入+检测+三态模式下拉 | 切源在首页菜单；无私密开关语义、无代理 | 缺失 |
| 远程服务器 | SMB/WebDAV/FTP 配置全套（见 §2.10） | 无 | 缺失 |
| 外观 | 见 §2.13 | 无（强制深色） | **缺失** |
| 关于 Veyra | 当前版本+项目地址（可点开 GitHub）+检查更新按钮+GPL-3.0 说明 | 版本+自签说明，无检查更新、无项目链接 | 部分 |
| 后端地址 | 登录表单内填、登录后不在设置里改（换后端=退出重登语义） | 设置里可改并重连（安卓没有此项；保留无妨但非复刻） | 部分（iOS 多出） |
| 清缓存/日志 | 内容缓存清空、崩溃日志查看/复制（桥接 `clear-content-cache/crash-log/copy-text`，入口在诊断/关于链路） | 无 | 缺失 |

### 2.13 外观设置（appearance.js 单一真源）

| 项 | 安卓默认与范围 | iOS | 状态 |
|---|---|---|---|
| 液态玻璃开关 | 开=液态（折射透镜）/关=模糊；默认开 | 无 | 缺失 |
| 暗色模式 | 开=dark/关=light，默认浅色；无存档时跟随系统明暗落档，之后用户说了算 | 强制深色（`preferredColorScheme(.dark)`） | 缺失 |
| 显示导航文字 | 开/关，默认开（关后 dock 只剩图标居中） | 无 | 缺失 |
| 界面动效 | 开=standard/关=off（WAAPI/View Transition 时长归零），默认开 | 无（可映射系统减弱动态效果） | 缺失 |
| 高光强度 | 滑杆 40–220%，默认 138%（→`--glass-hi` 0.414/`--glass-hi-strong` 0.856） | 无 | 缺失 |
| 模糊程度 | 滑杆 0–24dp 步进 0.1，默认 2.2dp（`--glass-blur`） | 无 | 缺失 |
| 折射强度 | 滑杆 0–200%，默认 158%；仅液态玻璃时显示，模糊档整条隐藏 | 无 | 缺失 |
| 实时预览 | 面板内预览区（真实 dock 四项克隆+背景图）随滑杆即时变；改动即时生效、无完成按钮、点遮罩/返回关闭 | 无 | 缺失 |
| 旧四维兼容 | material=soft/color=veyra/corner=default 无 UI 入口，仅消费老存档（sunny-theme 仍含 16 材质×26 配色×3 圆角令牌） | 无 | 不适用（iOS 只需实现当前 UI 暴露的 7 项+默认令牌） |

### 2.14 更新 / 热更新

| 项 | 安卓 | iOS | 后端接口 | 状态 |
|---|---|---|---|---|
| 应用更新检查 | 启动自动查（节流）+关于页手动查：先问自建后端缓存包、再 GitHub Release，按渠道挑包（手机/Pad/TV/老TV 隔离）、已忽略版本不再弹、弹窗（发现新版本/版本号/更新说明 max-height 180 内滚/下载进度条/取消·立即下载）、断点续传、digest 校验、包名校验、后台下载完成弹安装、安装权限引导 | 无任何更新检查（自签 7 天续签靠 AltStore） | `GET /api/app/latest?platform=ios`（已支持 ios 平台）、`POST /api/update/check?channel=ios`、`GET /api/update/progress`、`GET /api/client-download/ios`（IPA）、`GET /api/app-download/:channel/:file` | **缺失**（iOS 不能自装 IPA，但可做「发现新版→提示去 AltStore/下载 IPA」等价弹窗） |
| 热更新（资源包） | GitHub `HuangguoAPP-HotUpdates` 索引：ECDSA 验签信封+SHA256+12MB 上限+zip 白名单扩展名、5 分钟节流、下载不扰当前会话、首页空闲自动启用（pending）、trial 首启健康确认（hot-ready，15s 超时回滚并 blocked）、桥接版本/版本区间兼容校验、CSP 注入；含 UI 资源+site 规则+theme（含 campaign 运营位） | 无 | 无后端接口（直连 GitHub） | **替代**（iOS 原生代码不能热更；可热更的只有配置类：site 规则/运营位/文案——需后端下发配置接口，现无） |
| 版本展示 | 登录页底部、关于页 | 设置页 | — | 部分 |


---

## 3. 后端接口总表（iOS 实现直接照此对接）

鉴权：`Authorization: Bearer <token>`；公开内容接口多为匿名可取。安卓本地链承担的部分，iOS 走后端等价接口。

| 域 | 接口 | 用途/备注 |
|---|---|---|
| 健康/账号 | `GET /api/health`；`POST /api/register`；`POST /api/login`；`GET /api/me`；`POST /api/logout`；`POST /api/change-password`；`POST /api/avatar`；`GET /api/avatar/:name` | 登录 body `{username,password,device}`；注册加 `code` |
| 动态码 | `POST /api/otp/verify` | 私密解锁/注册校验（管理员侧 `GET /api/otp`、`POST /api/otp/check|unbind` 不归客户端） |
| 扫码登录 | `POST /api/qr/start`；`GET /api/qr/image`；`GET /api/qr/poll`；`POST /login?t=` | 前三为「本机被扫」，后者为「扫别人回传 token」 |
| 公开内容 | `GET /api/web/hongguo/home`；`/category?type=&slug=&page=`；`/tags`；`/search?q=`；`/detail?id=`；`/cast?id=`；`/cast-works?uid=&encId=`；`/cover?url=`；`/comments?series=&episode=&cursor=`；`/danmaku?series=&episode=&start=&duration=`；`/stream?vid=&series=&episode=&title=&album=` | stream 为后端解密转封装明文 MP4（Range 可拖）；comments/danmaku 的 episode 需数字 id |
| 联想 | `GET /api/suggest?q=` | 公开联想；私密用源搜索代 |
| 私密源 | `GET /api/sources`；`GET /api/sources/:source/categories|home|category?slug=&page=|search?q=&page=|detail?id=|episode?id=&episode=&net=`；`GET /api/sources/:source/cover?url=`；`GET /api/sources/stream?t=`；`GET /api/sources/play.m3u8?t=`；`GET /api/sources/diag` | episode 返回带令牌的 stream/play 地址；net 对应代理三态 |
| 黄果代理 | `GET/POST /api/huangguo-proxy` | 走后端转发档的通道 |
| 片单 | `GET /api/library?source=hongguo|huangguo`；`PUT /api/library`（`{source,payload}`） | payload 原样保留回写，不丢其他端字段 |
| 预约 | `GET/POST/DELETE /api/reservations`；`POST /api/reservations/check` | check 返回 `{available:[...]}` 且置 notifiedAt，只提醒一次 |
| 下载（后端） | `POST /api/download/dispatch`（target 三 kind）；`POST/GET /api/download/tasks`；`GET/DELETE /api/download/tasks/:id`；`GET /api/download/tasks/:id/episodes`；`GET /api/download/files/:id/:index`；`POST /api/download/merge`；`POST /api/download/retry-failed`；`POST /api/download/import-local` | files index 0 为合并产物（约定） |
| 远程存储 | `GET/POST /api/storages`；`DELETE /api/storages/:id`；`GET /api/storages/restore` | 与 register.remotes 同步互通 |
| 设备互通 | `POST /api/devices/register`；`POST /api/devices/poll`；`POST /api/devices/ack`；`GET /api/devices`；`POST /api/devices/rename`；`DELETE /api/devices/:id`（带动态码）；`POST /api/devices/cast` | cast 指令 payload 见 §2.9；poll 指令 type=cast/download |
| 更新 | `GET /api/app/latest?platform=ios`；`POST /api/update/check?channel=ios`；`GET /api/update/progress`；`GET /api/client-download/ios`；`GET /api/app-download/:channel/:file`；`GET /api/app-update?channel=`；`GET /api/update/apk?channel=` | iOS 通道已在后端名单内 |
| 静态 | `GET /intro.mp4`；`GET /login-poster-:n.jpg`（n=0–6）；`GET /logo.png` | 切源过渡与登录海报可直接取或打包 |

**后端缺口**（iOS 复刻需要、现无）：①刷剧随机流接口；②配置热下发（site 规则/运营位）接口；③弹幕/评论 episode_id 换算若详情只给 vid，需后端在 comments/danmaku 内做 resolve（stream 已有同逻辑可复用）；④首页 hero/精选/热门漫剧的后端 home 字段与安卓本地 home 结构对齐确认（featured/homepageRecommend/homepageNewest）。

## 4. UI 参数表（安卓数值，iOS 照抄；单位 px≈pt）

### 4.1 令牌（默认档：material=soft、color=veyra、corner=default→--corner-scale:1、浅色）

| 令牌 | 浅色 | 深色 |
|---|---|---|
| --bg / --surface | soft: `color-mix(accent 3%,#eef0f4)` / `color-mix(accent 2%,#eef0f5)`（基底 #eceff4/#ffffff） | `color-mix(accent 3%,#24232c)` / `color-mix(accent 3%,#302e3a)`（基底 #12171f/#1a212b） |
| --text / --text-2 / --muted | #18212e / #465468 / #6c7a8d | #e9eef6 / #bcc7d6 / #93a1b4 |
| --line / --line-strong | #e1e6ee / #ccd4e0 | #2b3542 / #3a4757 |
| --accent / --accent-2 / --accent-3 | **#d9a441 品牌金** / #12b8a6 / #b98a32 | 同左（veyra 档深色不换色） |
| --accent-ink | #1a1e26 | #0f1620 |
| --mat-radius / --r-panel | 22px（soft 沿用基底） | 同 |
| 阴影 raised / raised-sm | `10px 10px 24px rgba(26,42,68,.10),-8px -8px 20px rgba(255,255,255,.92)` / `5px 5px 12px …,-4px -4px 10px …` | `10px 10px 26px rgba(0,0,0,.45),-8px -8px 20px rgba(124,146,178,.07)` / 小号同理 |
| 页面背景 soft | 双径向渐变（accent 11% 左上 1100×620、accent-2 9% 右上 900×560）+ --bg | 同结构 |
| 字体 | PingFang SC / Noto Sans CJK SC / Microsoft YaHei | 同 |
| 缓动 --ease | `cubic-bezier(.22,.61,.36,1)` | 同 |
| 玻璃默认 | blur 2.2px、saturate .85、底色 surface 4%、边框 text 9%、内高光 inset 0 1px 0 rgba(255,255,255,.28)（深色 .34 起的四边 1.5px 渐变描边）、外影 0 10px 26px rgba(8,14,24,.12)；折射边缘 18px 内 SDF 位移 | 底色同 4%、描边高光降至 .34/.20/.18/.10 |
| 暖色点缀（app.css 写死） | 标签/继续观看钮底 #fff6dc、边 #f0dfb4、字 #493a1d；hero 标签 #ffbd43 底 #33210fe8；详情播放钮 #a8c8f7/#1a3a5c；当前集 #e9c46a/#2b1d04；播放器黄 #FFD45B、面板描边 #796D53、面板底 rgba(36,35,32,.97) | 详情/播放器恒深色，不随主题 |

iOS 现状对照：`Theme.bg #0e1116`、card 约 #171c24、主色 teal #12b8a6（安卓只是 accent-2）、gold 约 #d9a640 但很少用、强制深色、系统字号（.headline/.subheadline/.caption）。**结论：配色体系需整体换成上表，浅色为默认。**

### 4.2 布局密度（关键尺寸）

| 部件 | 安卓数值 |
|---|---|
| 顶栏 | 高 58+状态栏，padding 7/18/8，gap 12；搜索框高 43、圆角 15、padding 0 13、图标 18、输入字 13、扫码钮 30×30 圆角 9 图标 17 金色；内容区 padding-top 60、底部留白 110+安全区 |
| dock | left/right 14、bottom 12+安全区、高 64、圆角 22、padding 0 5；钮高 49、图标 19、字 10、图标区 37×25 圆角 12；未选字 #4f4b42（深 #d9d2c3）、选中 #20180a/700（深 accent）；blob top 5、高 calc(100%-10)、宽 25%、圆角 17、底 6%、高光 inset .62、拖动撑大 +16/+22 margin -12/-8/-10 圆角 22 |
| 刷剧 FAB | 52×52 圆、right 16、bottom 96+安全区、图标 22、玻璃同 dock、z12 |
| hero | 高 235、margin 4/16/0、圆角 15；图 object-position 72% 28%；遮罩横向渐变（0% 全→80% 透明，取封面色板 tint，浅 #b5a08b/深 #49332f 兜底）；文案 left17 bottom17 right15；标签 11px/700 padding 3/6 圆角 4；标题 26px/1.13 字距 -.04em max-width 170；简介 11px 两行 max-width 170 margin-bottom 17；按钮金底 padding 9/13 圆角 9 12px/700 图标 14；序号 right17 bottom19 10px（当前数 18px）；圆点区高 29、点 5px、激活宽 20 金色 |
| 首页标签栏 | margin 2/16/0、min-height 42、gap 9；胶囊高 36、min-width 58、padding 0 13、圆角 20、12px、暖底 #fff6dc 边 #f0dfb4 |
| 继续观看 | 板块 margin 18/0/24；卡 margin 0 18、padding 9/12、圆角 14、gap 10；海报 50×66 圆角 8；标题 14、副文 11、时间 10；按钮 min-height 32、padding 0 12、圆角 16、12px/700 暖底 |
| 板块/横滑行 | 板块 margin 18/0/29；标题行 padding 0 18、margin-bottom 13、标题 20px 字距 -.025em、「更多」11px 图标 14；行 gap 10、padding 0 18/5 |
| 海报卡 | 宽 106、海报高 143、圆角 10；评分标 left5 bottom5 底 #fff8e6 字 #7a5500 11px/700 padding 3/5 圆角 4；标题 12px/700 行高 1.35 最多 3 行 min-height 两行、margin-top 8；副文 10px muted margin-top 4 |
| 网格（分类/搜索/收藏/相关） | 3 列、gap 17/9（相关 16/10）、左右 padding 18（相关在详情内边距内）；海报比例 114/153 |
| 分段控件 | 高 51、padding 4、gap 3、圆角 19、边 1px line、底 panel；选中玻璃 blob 同 dock 配方；分类页分段 margin 12/0/19（flow 形态另有紧凑版） |
| 详情 | 背景 fixed inset -80、blur16 sat1.4 bright1.05 scale1.14、底 #171210；封面 left18 top 状态栏+16、150×208、圆角 12、影 0 8px 24px rgba(0,0,0,.4)；文案 padding 状态栏+16/20/0、字 #f5f1ea；标题 27/800/1.25 三行；按钮行 margin 18/0/20；播放钮 13px/700；选集 8 列 gap8、钮高 38、圆角 9、12.5px/600、底白 10% 边白 14%、当前 #e9c46a；演员卡 66、头像 62 圆、gap13、名/角色 12/11；板块标题 17–20 档、间距 16 |
| 我的 | 页 padding 0/17、顶 20；历史卡 min-height 118、padding 10、圆角 16、gap12；计数文案 12 档 muted |
| 设置 | 页 padding 10/17/24、标题大字；行标题 16、副文 12 muted、箭头图标；输入高 43、圆角 10、13px |
| 登录 | 顶 padding 安全区+72、左右 26；品牌标题 22/600、logo+字标；扇形海报区 280×112、海报 58×88 圆角 8 影 0 10px 26px rgba(0,0,0,.6)；卖点 gap18；表单 label 12/700、输入高 45 圆角 10 14px margin-bottom 15、提交高 46 圆角 11 14px/700 金底 |
| 弹窗通用 | 遮罩 rgba(16,16,16,.66)；面板宽 min(100%,390)（下载 400、演员 430、出品方 min(560,92vw)）、padding 25/20/20（确认 24/20/19）、圆角 20、影 0 16px 40px rgba(0,0,0,.33)；标题 21–22、字距 -.025em；正文 13/1.55 muted；按钮行 gap10、钮 min-height 44–45、圆角 11、13px/700（左 panel 底、右金底） |
| 搜索联想浮层 | top 58+状态栏、left/right 18、底 surface 88%、blur28 sat1.15、边 text 9%；条 padding 9/14、标题 13/1.35 两行、集数标 10px muted |
| Toast | padding 10/15、圆角 8、13px/600、影 0 5px 16px |
| 刷剧卡 | margin 0 70/92/14、padding 12、圆角 10、玻璃同 dock（刷剧态 --dock=surface 52%）；标题 16/700/1.25、简介 12/1.5 两行 70% 字色；按钮 gap9 margin-top11、padding 8/15、圆角 8、13px/700（详情玻璃 46%、全集金底） |
| 预约气泡 | fixed top62 right12、max-width min(340,86vw)、入场 .25s |
| 年龄门 | 面板宽 min(100%,400)、padding 26、圆角 21、居中 |
| 下载选集 | 网格 5 列 gap8、max-height 46dvh 内滚、margin-bottom 16 |
| 播放器 | 见 §2.7；补充：顶栏高 70 top margin24、标题区高 42、返回钮 padding8；中心播放钮 62 圆、边白 60%（tv 40%）、影 elevation10；消息条 padding 16/10；控件罩 padding 15/38/15/16；时间线高 37（条 34）、按钮条高 52（横屏 56）、钮区 padding 0 5→横屏 0 10、图标钮 flex 均分 padding2（横屏 52 宽 padding11）；进度/音量条黄 #FFD45B；倍速面板 padding 10/9/10/10、底边距 导航+90、钮 67×39 margin2；投屏面板宽 286、padding 18/18/18/16、标题 20/700、副文 12 #C9C4B8、行高 48 圆角 10 底 #373D40、行题 14、标 11 #9AA3AC、bottom 导航+88 right13；弹幕面板 bottom 导航+96、行高 32、标题宽 44、芯片高 30 padding 0 10；评论面板 padding 16/14/16/12、圆角 18、标题 17、状态 12、行卡 padding 12/10 圆角 12、作者 12/时间 11/正文 13/赞 11；seek 预览 136×105、padding 5/5/5/3、时间 12 高 22 |
| 字号阶梯 | 9/10/10.5/11/11.5/12/12.5/13/14/15/16/17/18/19/20/21/22/26/27/30/31/33/38/58；正文以 12–14 为主、标题 20/26/27 |
| 圆角阶梯 | 4（小标）/8/9/10（海报、输入）/11（按钮）/12（卡片、面板内）/14/15（搜索、hero）/16/17（blob）/19（分段）/20（弹窗）/22（dock）/999（胶囊）；全部乘 --corner-scale |
| 层级 z | 内容 0–6（搜索框 6）/刷剧海报垫 7/刷剧层 8/dock 9/FAB 12/刷剧顶栏 14/联想 20/下拉菜单 30/设置弹窗 68/外观等 scrim 70/登录·动态码 72/确认·合并 73/演员 74/出品方 75/更新 80/toast 90/预约 120/切源视频 2147483647 |

### 4.3 图标语义（底栏与关键钮）

| 位置 | 安卓图标（24 viewBox、stroke 1.9 圆头） | iOS 现状 |
|---|---|---|
| 首页 | 房子（屋顶+门） | house.fill（实心，语义近） |
| 剧场 | 场记板（矩形+顶部斜纹条） | 无 |
| 漫剧 | 四角星芒+小星（html 原 AI 图标，改名漫剧后沿用） | 无 |
| 我的 | 人物（圆头+肩弧） | person.crop.circle.fill（语义近） |
| 搜索框 | 放大镜（圆+斜柄）+右侧扫码框（四角+横线）金色 | 系统搜索+扫码钮在导航栏 |
| 刷剧 FAB | 双向横箭头（换一换）⇄房子 | 无 |
| 播放器 | 自绘 drawable：play/pause/next/back/bookmark(+selected)/cast/danmaku/comment/fullscreen/shrink/volume/mute/pip | 系统图标 |

## 5. 交互逻辑对照（手势与行为细节）

| 交互 | 安卓规则 | iOS 现状 | 状态 |
|---|---|---|---|
| 底栏切换 | 点按（图标 pop 动画、同 tab 连点回顶/刷新语义见 tapDock 防抖）+按住拖 blob 跨项松手切换+整页横滑三路一致，blob 位置三路同步 | 点按 | 缺失 |
| 整页横滑 | 根页+子 tab 全可滑、双页跟随、阈值 40px 快甩/22% 慢拖/900ms、目标页快照秒出、取消零副作用；详情页/弹窗/刷剧横向不触发 | 无 | 缺失 |
| 侧滑返回 | 预测性返回跟手预览（上一页快照、滚动位/横滑位原样）、逐层关弹窗、根列退出；详情卡拖拽返回（海报飞回卡位） | 系统左滑返回一层 | 部分 |
| hero 滑动 | 左右滑跟手双图平移、330ms 落位、自动 3s、点图/按钮进详情、圆点可点 | 无 hero | 缺失 |
| 搜索联想 | 见 §2.5（300ms/6s/8 条/历史 20 条/浮层不抢焦点：面板内滑动不 blur、点外才关、blur 后 200ms 关） | 300ms 防抖、页内列表 | 部分 |
| 播放器滑控 | 见 §2.7（横滑进度全宽=1/5 时长+预览窗、竖滑切集阈值、长按 2×+下滑锁定、双击暂停、单击显隐、3s 自动隐、边缘让行） | 无 | 缺失 |
| 刷剧滑动 | 见 §2.4（22% 屏高/780px/s、边界三折、拖动时摘 backdrop-filter 保帧率、松手 260ms 后恢复） | 无 | 缺失 |
| 弹窗层级 | z 序见 §4.2；点遮罩关（确认/合并/外观/账号/代理/关于/远程/演员）、返回逐层关、打开时锁背景滚动、设置二级弹窗叠在设置弹窗上 | sheet/alert 系统层级 | 部分 |
| 分段拖动 | 分段 blob 可按住拖跨项（同 dock 机制，seg-glass.js），点按亦可 | 系统分段点按 | 缺失 |
| 按压反馈 | 全局按钮 active scale(.985) opacity .86、dock scale(.96)、分段 scale(.98)+金晕；动效关时全停 | 系统默认 | 部分 |
| 骨架/空态/错误 | 首页/网格骨架屏、空态文案分场景、错误页重试、列表页脚状态机 | 菊花+文案+重试 | 部分 |
| 回前台刷新 | hgResume：热更新检查、封面重试、转发推进、我的页刷新、首页继续观看刷新、详情进度/收藏刷新、预约 check | 无统一回前台逻辑 | 缺失 |
| 键盘/输入 | 输入聚焦放行长按复制粘贴、点非输入区强制失焦收键盘（联想面板内除外）、搜索提交收键盘 | 系统默认 | 部分 |

## 6. 平台差异与替代方案（做不到原样时怎么办）

| 项 | 限制 | 建议替代 |
|---|---|---|
| 热更新 UI 代码 | iOS 禁止下载执行代码（自签亦然，系统层面） | 只下发配置（运营位/文案/site 规则），需后端新增配置接口；UI 改动走发版+更新提示 |
| 应用内更新安装 | 不能自装 IPA | 检查新版弹窗（同安卓形态）→跳 AltStore/SideStore 或下载 IPA 引导；接口 `platform=ios` 已有 |
| 本地签名直连（取址本地优先） | 逻辑可移植 Swift，但签名链跟上游变、维护成本与安卓双份 | 默认接受后端转发；「取址方式」页做成后端链路诊断（测后端/上游经后端耗时）或整项隐藏并在报告中声明与安卓的差异——**需 Gy 拍板** |
| 手机直下合并 | 无 ffmpeg/MediaMuxer 等价物；HLS 解密合并需自研（AVAssetDownloadTask 只下系统 HLS 且产物不可导出合并） | 路线 A：后端下+合并+拉回（现状，体验差一截但可用）；路线 B：引 ffmpeg-kit 类库做本地解密合并（包体积/授权/上架无关，自签可用）——**需 Gy 拍板** |
| SMB/FTP 客户端 | 系统无 SMB/FTP 库 | WebDAV 用 URLSession 即可；SMB/FTP 引第三方库或走后端中转（dispatch storage 已支持设备中转语义，iOS 做中转端仍需协议库） |
| 解码档位 | AVPlayer 无软解开关 | 不做档位；异常片源靠后端转封装 |
| 折射液态玻璃 | 无 SVG backdrop 位移滤镜等价物 | 用 SwiftUI material/blur+高光描边近似，参数按 §4.1；blob 拖动与弹性动画可完整复刻 |
| 预测性返回预览 | 系统左滑返回自带上一页预览（NavigationStack） | 用 NavigationStack 吃系统预览，层级拓扑按安卓 hgBack 顺序建模；详情共享元素转场用 matchedGeometryEffect 近似 |
| 后台轮询领指令 | iOS 后台挂起，40s 轮询只能前台跑 | 前台轮询（同安卓前台节奏）+回前台立即 poll；被推下载/投屏接收在 iOS 本就非主场景，发送端不受影响 |
| 公共 Downloads 目录 | 沙盒无公共目录 | Documents/Downloads+文件 App 共享（UIFileSharingEnabled）近似「文件管理器可见」 |

## 7. 补齐优先级建议（按「用起来一模一样」的感知排序）

1. **P0 骨架复刻**：底栏四项（首页/剧场/漫剧/我的，私密两项）+悬浮玻璃 dock+blob 拖动；顶栏搜索框+头像进设置；浅色默认+令牌表；首页 hero/标签/继续观看/双板块；剧场/漫剧榜单页。——不做这步，永远是两个 App。
2. **P0 播放器复刻**：全屏自绘控件+滑控/切集/长按 2×/双击/选集抽屉/倍速六档/收藏；弹幕+评论（接口现成）；投屏发送（接口现成）。
3. **P1 刷剧**：需后端补随机流接口（或 iOS 用 category 随机页自拼+已看去重，零后端改动可先行）；FAB+信息卡+上下滑+记忆恢复。
4. **P1 设置全集**：外观七项+预览、内容与网络（私密开关/切源/代理三态+检测）、账号换头像、关于+更新检查弹窗、预约上线气泡、搜索历史、年龄门+切源过渡视频、本机二维码被扫登录。
5. **P2 设备互通**：register/poll/ack 前台循环、被推下载、设备改名/移除、下载多目标（电脑/其他设备/远程选择 UI）。
6. **P2 下载深化**：远程服务器配置（先 WebDAV）+投递、下载列表来源混排与行操作补全；手机直下路线待拍板。
7. **P3**：整页横滑、卡片转场、骨架屏、链路诊断、清缓存/日志、局域网直连。

## 8. 附：安卓桥接动作清单（iOS 功能面自查用）

`app.js` 经 `AndroidHost.request` 调用的动作（iOS 需逐项有等价实现或明确不做）：
account, app-version, apply-hot-update, avatar, binge-append, binge-exit, binge-full, binge-pause, binge-random, binge-resume, binge-start, bookmark, bookmark-state, cached, cached-update, cast, cast-works, category, change-password, check-hot-update, check-update, choose-avatar, clear-content-cache, confirm-private-age, content-status, copy-text, cover, crash-log, desktop-download-list, detail, device-rename, device-revoke, download-discard, download-dispatch, download-forward-fail, download-forward-partial, download-forward-prepare, download-forward-pull, download-list, download-merge, download-retry, download-start, download-targets, download-update, enter-private, episode, get-link-route, get-proxy, get-proxy-mode, home, hot-update-status, input-edit, latest-progress, leave-private, library, link-diagnose, logout, nas-download-cancel, nas-download-episodes, nas-download-list, nas-download-retry-failed, nas-download-start, open-desktop-player, open-local-player, open-nas-player, open-player, open-url, prewarm, private-site, private-sites, refresh-account, related, remote-delete, remote-list, remote-save, remote-test, remote-transfer-cancel, remote-transfer-list, remote-transfer-start, reservation-check, reservation-list, screen-corners, search, server-base, set-link-route, set-proxy, set-proxy-mode, sync, tag-list, tags, test-proxy, theme, verify-otp-public, verify-session, window-insets, window-safe-insets。
（原生侧另有：register, login, comments, danmaku, producer/producer-works 已废弃勿用, recommend, newest, get-progress, clear-history, clear-bookmarks, quit, age-status, confirm-age, hot-ready, download-files, download-cancel, download-delete, download-forward-pull-merged, nas-download-merge, device-download-list, open-binge, binge-next, binge-prev, binge-detail。）
