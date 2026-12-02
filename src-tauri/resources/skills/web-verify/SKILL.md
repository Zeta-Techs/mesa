---
name: web-verify
description: 用浏览器 MCP（Playwright / Chrome DevTools）对本地网页、前端应用或本地 HTML 报告做真机交互验证与验收时使用。先核对端口就绪，再查控制台报错与失败网络请求、执行关键交互并截屏留证；遇到登录、验证码或外网高风险操作立即停下交给人处理。
outputs: [verify/]
provides: [web-verify]
---

# 网页验证与验收（Playwright / Chrome DevTools MCP）

## 一、适用范围与前置检查

1. **先确认目标可达**：验证本机开发服务（`localhost` / `127.0.0.1`）前，先确认对应端口已在监听；端口未起时不要反复重试失败跳转，先说明或按项目命令拉起服务。
2. **工具选择**：优先使用已挂载的 Playwright MCP（`browser_navigate` / `browser_snapshot` / `browser_click` / `browser_fill_form` / `browser_console_messages` / `browser_network_requests` / `browser_take_screenshot`）或 Chrome DevTools MCP（`navigate_page` / `list_console_messages` / `list_network_requests` / `take_screenshot`）。若两者均未挂载，如实告知用户到 Mesa「MCP 页 → 添加 MCP → 预设」开启 Playwright 或 Chrome DevTools 后新开对话，不得假装已完成浏览器验收。

## 二、标准验收步骤

1. **打开页面并检查运行错误**：
   - 打开目标地址（指定窄屏 / 手机视口时先调整视口尺寸，如 `375×812`）。
   - 立即拉取控制台日志与网络请求清单，记录所有 `error` 级报错、未捕获异常以及 `4xx / 5xx` 或失败请求。
2. **走完核心交互路径**：
   - 先用页面结构快照定位真实控件，再逐步点击、输入、切换标签或提交本地表单，核对界面状态变化是否符合预期。
   - 发现问题并改完代码后，刷新页面重跑同一验证步骤确认修复生效，不凭代码改动脑补「已修好」。
3. **截屏留证（让 Mesa 在对话里直接显示）**：
   - 对关键正常态与发现问题的异常态分别截屏保存（Playwright MCP 启用了 `PLAYWRIGHT_MCP_OUTPUT_DIR` 时直接保存即可；需要落项目内时优先写进项目临时/验证目录）。
   - 在最终回复里**写出截图的完整文件路径**，以便 Mesa 直接在对话中渲染可放大的实拍缩略图供人工核验。

## 三、安全与人工接管边界

- **严禁绕过验证码或反机器人校验**：遇到 CAPTCHA、登录页、双因素认证、支付页或需要个人账号授权的页面，立即停止自动化，说明停在哪一步并请用户手动处理。
- **聚焦本机与明确指定的目标**：未经用户明确要求，不访问无关外部网站，不在外网执行删除、发布、支付或上传本地文件等不可逆动作。
- **如实汇报，不夸大覆盖面**：收尾按「已通过项 / 发现并修复的问题 / 未验证或需人工确认项 / 验收截图路径」四点简洁汇报；未测到的流程如实标明未验证。
