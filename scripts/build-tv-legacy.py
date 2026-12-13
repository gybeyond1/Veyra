"""生成电视端的「老内核」样式：tv.css -> tv-legacy.css

为什么要有这一份
----------------
tv.css 是照着 Chromium 61+ 写的（电视盒子里 System WebView 的常态）：
用 CSS 变量做主题、用 grid 排版。Android 5.x 那批 2015 年前后的电视
（创维 Hi3751、海思 MT 系列）系统 WebView 还停在 Chromium 37~43：
  · var()      —— 49 才有，不支持时整条声明失效，颜色和尺寸全丢
  · display:grid —— 57 才有，不支持时所有网格塌成一列
页面上不会报任何错，用户看到的就是白屏 / 一坨没有间距的东西。

这里做几件纯机械的事，不改任何设计判断：
  1. 把 :root 里的变量值内联进去（主题切换在老内核上失效，但颜色是对的；
     tv.js 在老内核会隐藏主题入口、有效主题强制回主题黑，见 legacyKernel）
  2. 在末尾补一段 flex 兜底，覆盖原来 grid 的那几个容器
  3. flex 容器的 gap（Chromium 84 才有）在老内核整段失效，逐个用 margin 补间距
  4. 关掉老 GPU 吃不消的全屏 filter / mask（详情海报模糊、#stage 渐隐）

生成的 tv-legacy.css 只进老电视包（src/tvlegacy/assets），正式 tv 包不受影响；
老电视包的 tv.html 在解析期用 CSS.supports 选其中一份。改 tv.css 之后重跑本脚本。
"""
from pathlib import Path
import re

APP = Path(__file__).resolve().parents[1] / "app"
SRC = APP / "src/tv/assets/tv.css"
OUT = APP / "src/tvlegacy/assets/tv-legacy.css"

FALLBACK = """

/* ===================================================================
   老内核兜底：grid 从 Chromium 57 才有，这里全部换成 flex。
   规则写在最后，display 覆盖前面的 grid；grid-* 属性老内核直接忽略。
   =================================================================== */
.grid{display:flex;flex-wrap:wrap;margin-left:-1.6rem}
.grid > *{width:calc(12.5% - 1.6rem);margin-left:1.6rem;margin-bottom:2rem}
.detail-hero{display:flex}
.detail-hero > *:first-child{width:36rem;flex:0 0 36rem;margin-right:4.8rem}
.detail-hero > *:last-child{flex:1 1 0;min-width:0}
.eps{display:flex;flex-wrap:wrap;margin-left:-1.2rem}
.eps > *{width:calc(10% - 1.2rem);margin-left:1.2rem;margin-bottom:1.2rem}
.account-actions{display:flex;flex-wrap:wrap;margin-left:-1.4rem}
.account-actions > *{width:calc(50% - 1.4rem);margin-left:1.4rem;margin-bottom:1.4rem}
.account-actions #account-logout,.account-actions .btn.ghost{width:calc(100% - 1.4rem)}
/* 私密模式二级页三项并列一行（tv.css 里 repeat(3,1fr)，且已没有返回按钮） */
.privacy-box .account-actions > *{width:calc(33.333% - 1.4rem)}
.otp-keys{display:flex;flex-wrap:wrap;margin-left:-1.2rem}
.otp-keys > *{width:calc(33.333% - 1.2rem);margin-left:1.2rem;margin-bottom:1.2rem}
.theme-grid{display:flex;flex-wrap:wrap;margin-left:-1.4rem}
.theme-grid > *{width:calc(33.333% - 1.4rem);margin-left:1.4rem;margin-bottom:1.4rem}
.season-grid{display:flex;flex-wrap:wrap;margin-left:-1.2rem}
.season-grid > *{width:calc(25% - 1.2rem);margin-left:1.2rem;margin-bottom:1.2rem}
.season-grid.ep-card-grid > *{width:calc(20% - 1.2rem)}
.producer-grid > *{width:calc(16.666% - 1.2rem)}
/* 演员作品 / 合集各季：5 列、间距 1.6rem。这里不用上面那套负 margin 技巧：
   展开合集时 .cast-series-seasons 本身是 .cast-works 的子项，负 margin 嵌套
   会把左右缘错开一截。改成卡宽扣掉均摊的间距（4 条缝 / 5 张 = 1.28rem），
   每行第 5 张不留右边距，左右缘跟 grid 版严丝合缝。 */
.cast-works.has-works{display:flex;flex-wrap:wrap}
.cast-works.has-works > *{width:calc(20% - 1.28rem);margin:0 1.6rem 1.6rem 0}
.cast-works.has-works > *:nth-child(5n){margin-right:0}
/* 展开合集：返回条与各季容器各占整行（grid 版靠 grid-column:1/-1） */
.cast-works.has-works > .cast-series-head{width:100%;margin:0 0 2rem}
.cast-works.has-works > .cast-series-seasons{width:100%;margin:0}
.cast-series-seasons{display:flex;flex-wrap:wrap}
.cast-series-seasons > *{width:calc(20% - 1.28rem);margin:0 1.6rem 1.6rem 0}
.cast-series-seasons > *:nth-child(5n){margin-right:0}
/* #0008 这种四位十六进制 alpha 是 Chromium 62 才认的，老内核整条 box-shadow
   作废 —— 面板没投影还能忍，.is-focused 的焦点环跟着一起丢就没法用了。换 rgba。 */
.cast-panel{box-shadow:0 2rem 5rem rgba(0,0,0,.53)}
.cast-panel.is-focused{box-shadow:0 2rem 5rem rgba(0,0,0,.53),0 0 0 .4rem #FFFFFF}
.diag-row{display:flex;flex-wrap:wrap;align-items:baseline}
.diag-row > *{margin-right:1.2rem}
/* 九宫格 T9 搜索页：grid 在老内核塌成一列，改 flex 三列 */
.t9-top{display:flex}
.t9-grid{display:flex;flex-wrap:wrap;height:auto}
/* 键宽按 grid 版算：3 列、列距 .9rem，均摊每键扣 .6rem，右边距 .9rem、
   每行第 3 键不留，整行正好铺满（旧兜底 30.33%+1.5% 右边空出一截） */
.t9-grid > .t9-key{width:calc(33.333% - .6rem);height:10.6rem;margin:0 .9rem 1rem 0}
.t9-grid > .t9-key:nth-child(3n){margin-right:0}
.t9-kp-wrap,.t9-qr-wrap{min-height:0}
.t9-cand-list{height:auto}
.t9-cand{min-height:5.6rem;flex:none}

/* ===================================================================
   flex gap 兜底：flex 的 gap 是 Chromium 84 才有的，本文件服务的
   Chromium < 57 上整段失效，间距全丢。下面逐个容器用 margin 补回
   tv.css 里写的 gap 值（只补这一份生成文件，不动 tv.css 源头，
   新 TV 的排版一像素不变）。
   不用 @supports not (gap:1px) 包裹：@supports 本身要 Chromium 49，
   37~48 那批最老的电视会把整段规则丢掉，等于没兜底。而叠加问题
   在当前选样式逻辑下不存在 —— tv.html 只在 var/grid 不过关
   （即 < 57）时才加载本文件，那批内核必然没有 flex gap；
   tvlegacy 包装到新电视上加载的是 tv.css，不会走到这里。
   ⚠ 若将来把选样式的阈值放宽到 < 84，这段 margin 要重新评估。
   =================================================================== */
/* 登录门海报墙：6 列，格宽已扣 1rem，右边距补回、每行末格不留 */
.login-bg .hg-wall > i{margin:0 1rem 1rem 0}
.login-bg .hg-wall > i:nth-child(6n){margin-right:0}
.login-stage > *:not(:last-child){margin-right:5.6rem}
.login-brand-title > *:not(:last-child){margin-right:1.8rem}
/* 特性行可换行：子项自带下边距当行距，容器 margin-bottom 由 2rem
   改成 -.8rem 抵掉最后一行的下边距，单行时总高与 gap 版一致 */
.login-feats{margin-bottom:-.8rem}
.login-feats > *{margin:0 2.8rem 2.8rem 0}
/* 图标 + 文字：文字是匿名 flex 子项，>* 选不到，只能给 svg 加右边距 */
.login-feat svg{margin-right:.9rem}
.login-scan > *:not(:last-child){margin-right:3rem}
/* 纵向容器一律给「非末项」加下边距，子项自带的 margin-top
   （如 .lc-primary 的 .4rem）原样保留，总间距与 gap 版一致 */
.lc-pane > *:not(:last-child){margin-bottom:1.4rem}
.source-list > *:not(:last-child){margin-bottom:1.6rem}
.source-item > *:not(:last-child){margin-bottom:.8rem}
/* .btn 自带 margin-right:1.4rem，gap 版两键间距是 1.4+1.2=2.6rem；
   这里给后一键加 margin-left 补 gap 那份，改 margin-right 会把自带值覆盖掉 */
.reserve-actions > * + *{margin-left:1.2rem}
.t9-top > *:not(:last-child){margin-right:2.4rem}
.t9-cand-list > *:not(:last-child){margin-bottom:.8rem}
.t9-cand > *:not(:last-child){margin-right:1rem}
.t9-results-head > *:not(:last-child){margin-right:1.4rem}
.cast-panel-head > *:not(:last-child){margin-right:2rem}

/* ===================================================================
   老 GPU 性能：全屏 filter / mask 是逐帧合成，老电视上就是掉帧源。
   =================================================================== */
/* 详情页海报底图不再 blur/saturate：海报变清晰，左边与底部仍有 .veil
   遮罩压着，标题可读性不受影响。!important 是必须的 —— tv.js 的
   applyHero 会给 #tv-bg-img 写内联 filter，普通声明压不过内联样式。 */
#tv-bg #tv-bg-img{-webkit-filter:none !important;filter:none !important}
/* #stage 的渐隐 mask 关掉：海报滚到顶栏下不再淡出，改靠下面顶栏实底遮住 */
#stage{-webkit-mask-image:none;mask-image:none}
/* 没有 mask 就没有渐隐：顶栏改成实底，别让海报从标题下面透出来（默认黑主题） */
#topbar{background:#17181A}
"""


def root_vars(text: str) -> dict:
    """只取 :root{...} 里的变量。body[data-tv-theme] 的覆盖故意不取。"""
    match = re.search(r":root\s*\{([^}]*)\}", text)
    if not match:
        return {}
    out = {}
    for name, value in re.findall(r"(--[\w-]+)\s*:\s*([^;]+);", match.group(1)):
        out[name.strip()] = value.strip()
    return out


def inline_vars(text: str, table: dict) -> str:
    """把 var(--x) / var(--x, 兜底值) 换成 :root 里的值（或兜底值）。

    不能用正则 [^)]* 抓兜底值：var(--halo,rgba(18,227,200,.35)) 这种
    兜底值里带括号，正则会在 rgba 的右括号处提前收尾，多留一个 ')'
    在生成文件里，整条 box-shadow 因此作废（演员卡 / 作品卡 / T9 键的
    焦点环就是这么丢的）。这里按括号配平逐字扫，兜底值里再嵌 var()
    也一并展开。
    """
    out = []
    i = 0
    while True:
        start = text.find("var(", i)
        if start < 0:
            out.append(text[i:])
            return "".join(out)
        depth = 0
        end = start + 3  # 指向 '('
        while end < len(text):
            if text[end] == "(":
                depth += 1
            elif text[end] == ")":
                depth -= 1
                if depth == 0:
                    break
            end += 1
        if end >= len(text):  # 括号不配平：原样保留，别把文件改坏
            out.append(text[i:])
            return "".join(out)
        inner = text[start + 4:end]
        # 第一个顶层逗号分开变量名与兜底值（兜底值里的逗号不算）
        name, fallback, depth = inner, None, 0
        for pos, ch in enumerate(inner):
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
            elif ch == "," and depth == 0:
                name, fallback = inner[:pos], inner[pos + 1:]
                break
        name = name.strip()
        out.append(text[i:start])
        if name in table:
            out.append(table[name])
        elif fallback is not None:
            out.append(inline_vars(fallback.strip(), table))
        # 变量不在 :root 且没有兜底值：整段删掉（与旧行为一致）
        i = end + 1


def main():
    text = SRC.read_text(encoding="utf-8")
    table = root_vars(text)
    legacy = inline_vars(text, table)
    header = (
        "/* 由 scripts/build-tv-legacy.py 从 tv.css 生成，不要手改。\n"
        "   供 Chromium < 57 的电视内核使用：变量已内联、grid 换成 flex。 */\n"
    )
    OUT.write_text(header + legacy + FALLBACK, encoding="utf-8")
    print(f"tv-legacy.css: {len(table)} 个变量内联，{OUT.stat().st_size} 字节")


if __name__ == "__main__":
    main()
