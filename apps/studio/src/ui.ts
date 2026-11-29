import stylesCss from "./web/styles.css?raw";
import appJs from "./web/app.js?raw";

export function renderStudioHtml(siteDomain: string): string {
	return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>新闻公众号发布站 · ${siteDomain}</title>
  <script>
    (function(){
      var t = localStorage.getItem("mp_theme") || "auto";
      var r = t === "auto" ? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : t;
      document.documentElement.setAttribute("data-theme", r);
    })();
  </script>
  <style>${stylesCss}</style>
</head>
<body>
  <header class="topbar">
    <div class="tb-left">
      <span class="brand-mark">M</span>
      <span class="brand-name">新闻公众号发布站</span>
      <select id="circle-select" class="circle-select" aria-label="切换圈子"></select>
    </div>

    <div class="tb-center">
      <nav class="nav-seg" aria-label="主导航">
        <button id="nav-feed" class="active">情报流</button>
        <button id="nav-articles">稿件与预览</button>
      </nav>
    </div>

    <div class="tb-right">
      <div class="search-box">
        <span class="search-icon">🔍</span>
        <input id="search-input" type="search" placeholder="搜索新闻与事件..." />
      </div>
      <button id="btn-theme" class="icon-btn" title="切换浅色/暗色模式">◐</button>
      <button id="btn-settings" class="icon-btn" title="来源、任务与 MCP 设置">⚙</button>
      <span class="status-dot" title="已连接 ${siteDomain}"></span>
    </div>
  </header>

  <main class="container">
    <!-- 主视图 1：情报流 -->
    <section id="view-feed">
      <div class="filter-bar">
        <div class="pills-group">
          <button class="pill-btn" data-range="today">今天</button>
          <button class="pill-btn" data-range="3d">近 3 天</button>
          <button class="pill-btn" data-range="7d">近 7 天</button>
          <button class="pill-btn active" data-range="all">全部</button>
          <span class="pill-divider"></span>
          <button class="pill-btn active" data-kind="all">全部来源</button>
          <button class="pill-btn" data-kind="official">官方发布</button>
          <button class="pill-btn" data-kind="x">X 平台</button>
          <button class="pill-btn" data-kind="releases">开源更新</button>
        </div>
        <select id="sort-basis" class="circle-select" aria-label="排序方式">
          <option value="published">按发布时间</option>
          <option value="discovered">按发现时间</option>
        </select>
      </div>

      <div class="feed-layout">
        <div id="feed-list"></div>
        <aside id="reader-drawer" class="reader-drawer mobile-closed"></aside>
      </div>
    </section>

    <!-- 主视图 2：稿件与微信预览 -->
    <section id="view-articles" class="hidden">
      <div id="articles-index-view">
        <div class="row between" style="margin-bottom:14px">
          <div>
            <strong style="font-size:16px">稿件与审阅</strong>
            <span class="muted"> · 默认展示微信排版预览，Hermes / Dot 写好后自动同步至此</span>
          </div>
        </div>
        <div id="articles-grid" class="articles-grid"></div>
      </div>

      <div id="article-review-view" class="hidden">
        <div class="review-header">
          <div class="row">
            <button id="btn-back-articles" class="btn sm">← 稿件列表</button>
            <strong id="rev-title" style="font-size:15px"></strong>
            <span id="rev-ver" class="badge ok">v1</span>
          </div>
          <div class="nav-seg">
            <button id="seg-preview" class="active">微信预览</button>
            <button id="seg-edit">轻编辑</button>
          </div>
          <div class="row">
            <button id="btn-sync-wechat" class="btn wechat">存入微信草稿箱</button>
          </div>
        </div>

        <div id="candidate-strip" class="cand-strip hidden"></div>
        <div id="conflict-banner" class="cand-strip hidden" style="border-color:rgba(239,68,68,.4);background:var(--err-bg);"></div>

        <div class="review-layout">
          <div id="review-main-pane"></div>
          <aside id="review-side-pane"></aside>
        </div>
      </div>
    </section>
  </main>

  <!-- 手机端审稿底栏 -->
  <div id="mobile-review-bar" class="mobile-review-bar hidden">
    <button id="mbtn-sources" class="btn">原文依据</button>
    <button id="mbtn-edit" class="btn">轻编辑</button>
    <button id="mbtn-sync" class="btn wechat">存草稿箱</button>
  </div>

  <!-- 底部悬浮选题篮 -->
  <div id="tray-wrap" class="tray-wrap hidden">
    <div class="tray-capsule">
      <span id="tray-count" style="font-size:13px;font-weight:600;white-space:nowrap;">已选 0 条素材</span>
      <div class="row" style="gap:6px;flex-wrap:nowrap;">
        <button id="btn-tray-clear" class="tray-ghost" title="清空已选">清空</button>
        <button id="btn-tray-copy" class="tray-ghost">复制 Markdown</button>
        <button id="btn-tray-compose" class="tray-primary">交给 Hermes / Dot →</button>
      </div>
    </div>
  </div>

  <dialog id="wechat-handoff" class="modal-card handoff-dialog" aria-labelledby="wechat-handoff-title">
    <div class="row between">
      <strong id="wechat-handoff-title">微信草稿任务提示词</strong>
      <form method="dialog"><button class="btn sm">关闭</button></form>
    </div>
    <p class="muted">复制后自行交给有权限的 Agent。打开、复制或关闭不提交任务，也不调用微信。</p>
    <label for="wechat-handoff-text">任务提示词（也可手动选择复制）</label>
    <textarea id="wechat-handoff-text" class="field" rows="10" readonly></textarea>
    <div class="row between">
      <span id="wechat-handoff-status" class="muted" role="status"></span>
      <button id="btn-copy-wechat-handoff" class="btn primary" type="button" disabled>一键复制</button>
    </div>
  </dialog>

  <!-- 冻结选题弹窗 -->
  <div id="compose-modal" class="overlay hidden">
    <div class="modal-card">
      <div class="row between" style="margin-bottom:14px">
        <strong style="font-size:16px">冻结素材并交办写稿</strong>
        <button id="btn-close-compose" class="btn sm">关闭</button>
      </div>

      <div id="compose-form-box">
        <div id="compose-picked-preview" style="margin-bottom:12px"></div>
        <div class="row between" style="margin-bottom:6px">
          <span class="muted">写一句角度想法（可选点右侧让 AI 给参考）</span>
          <button id="btn-suggest-angles" class="btn sm">✨ AI 给 3 个角度</button>
        </div>
        <div id="compose-suggestions" style="margin-bottom:10px"></div>

        <div style="display:grid;gap:10px;margin-bottom:16px;">
          <input id="compose-angle" class="field" placeholder="例如：老用户值得升级吗？对比官方公告与 X 平台实测" />
          <div class="row">
            <input id="compose-audience" class="field" style="flex:1;min-width:180px" value="关注 AI 产品与工程实践的一线读者" />
            <select id="compose-type" class="field" style="width:130px">
              <option value="analysis">事件解读</option>
              <option value="roundup">多事件早报</option>
              <option value="deep_dive">深度拆解</option>
            </select>
          </div>
          <div class="compose-writing-requirements">
            <label for="compose-writing-requirements">写作要求 <span class="muted">选填</span></label>
            <textarea id="compose-writing-requirements" class="field" rows="3" placeholder="例如，开头先给结论，全文约 1200 字，封面用简洁示意图。"></textarea>
          </div>
        </div>

        <div class="row between">
          <button id="btn-submit-wf" class="btn">站内 Workflows 直接生成</button>
          <button id="btn-submit-agent" class="btn primary">冻结快照，交给 Hermes / Dot →</button>
        </div>
      </div>

      <div id="compose-result-box" class="hidden">
        <div class="badge ok" style="margin-bottom:10px">✓ 选题与原文快照已冻结</div>
        <div class="muted" style="margin-bottom:8px">复制下方指令贴给 ChatGPT Dot 或 Hermes，即可自动读取素材并回传成稿：</div>
        <div id="compose-agent-prompt" class="code-box" style="margin-bottom:14px"></div>
        <div class="row between">
          <button id="btn-goto-created-art" class="btn">前往稿件页查看</button>
          <button id="btn-copy-agent-prompt" class="btn primary">一键复制 Agent 指令</button>
        </div>
      </div>
    </div>
  </div>

  <!-- 设置与来源抽屉 -->
  <div id="settings-overlay" class="drawer-overlay hidden">
    <div class="settings-drawer">
      <div class="row between" style="margin-bottom:14px">
        <strong style="font-size:16px">来源、任务与 MCP 设置</strong>
        <button id="btn-close-settings" class="btn sm">关闭</button>
      </div>
      <div class="nav-seg settings-tabs">
        <button data-stab="sources" class="active">订阅来源</button>
        <button data-stab="guide">采集指南</button>
        <button data-stab="jobs">历史采集日志</button>
        <button data-stab="mcp">MCP 接入</button>
      </div>
      <div id="settings-body"></div>
    </div>
  </div>

  <!-- 干净的居中登录卡（取代顶部裸露密码框） -->
  <div id="login-modal" class="overlay hidden">
    <div class="modal-card" style="max-width:400px;text-align:center;">
      <div class="brand-mark" style="width:38px;height:38px;font-size:18px;margin:0 auto 12px;">M</div>
      <h2 style="margin:0 0 6px;font-size:18px;">新闻公众号发布站</h2>
      <p class="muted" style="margin:0 0 18px;">请输入 Editor Token 登录（配置 Cloudflare Access 后将自动免密进入）</p>
      <input id="login-token-input" class="field" type="password" placeholder="粘贴 EDITOR_API_TOKEN..." style="margin-bottom:12px;" />
      <button id="btn-login-submit" class="btn primary" style="width:100%;justify-content:center;padding:10px;">进入情报台</button>
    </div>
  </div>

  <div id="toast" class="toast hidden"></div>
  <script>${appJs}</script>
</body>
</html>`;
}
