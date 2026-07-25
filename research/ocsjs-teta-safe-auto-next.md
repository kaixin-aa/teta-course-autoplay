# OCSJS 与 TETA 安全自动下一节调研

调研日期：2026-07-24

## 结论

建议先做一个独立 Tampermonkey/脚本猫 userscript，只负责一件事：**当前课时已被网站明确标为“已完成/100%”，且“下一节”按钮已由网站启用时，自动点击一次**。不要修改播放时间、伪造完成状态、调用进度接口、自动答题或处理验证码。只有这一项功能时，独立脚本比修改完整 OCS 更简单，也更容易审查。

## OCSJS 中值得了解的内容

OCS 官方组织将项目分为三个主体：`ocsjs` 是脚本主仓库，`ocs-desktop` 是桌面端/用户脚本启动器，`ocs-docs` 是官方文档。[官方组织页](https://github.com/ocsjs)

主仓库是 TypeScript monorepo，主要包含 `packages/core`、`packages/scripts`、`packages/utils`；官方文档说明各学习平台的核心代码放在 `packages/scripts/src/projects/`。[官方开发文档](https://docs.ocsjs.com/docs/other/api) 平台扩展方式很清楚：

1. 新建一个平台适配文件，例如 `projects/teta.ts`。
2. 用 `Project.create({ name, domains, scripts })` 声明域名和功能；每项功能用 `new Script({ matches, namespace, oncomplete/... })` 匹配页面并执行。[智慧职教示例](https://github.com/ocsjs/ocsjs/blob/890686a5e54f9a6d52d1169bae9ea5971e0863c7/packages/scripts/src/projects/icve.ts#L54-L99)
3. 在 `packages/scripts/src/index.ts` 中导入并加入 `definedProjects()`。[注册入口](https://github.com/ocsjs/ocsjs/blob/890686a5e54f9a6d52d1169bae9ea5971e0863c7/packages/scripts/src/index.ts#L1-L36)

可借鉴的机制包括：用 `domains`/`matches` 限定运行范围；单页应用路由变化时用 `onhistorychange` 重新检查；用带超时的 `waitForElement` 等待异步 DOM；把“完成信号”和“跳转动作”分开。[路由调度示例](https://github.com/ocsjs/ocsjs/blob/890686a5e54f9a6d52d1169bae9ea5971e0863c7/packages/scripts/src/projects/zjy.ts#L98-L155)；[等待工具](https://github.com/ocsjs/ocsjs/blob/890686a5e54f9a6d52d1169bae9ea5971e0863c7/packages/scripts/src/utils/study.ts#L1-L75)

不要照搬所有 OCS 逻辑。例如超星适配调用内部“下一节”函数时，源码注释说明没有传递用于检查未完成任务的参数；这不符合本需求的严格完成判定。[相关源码](https://github.com/ocsjs/ocsjs/blob/890686a5e54f9a6d52d1169bae9ea5971e0863c7/packages/scripts/src/projects/cx.ts#L1411-L1431) 官方文档还说明只公开部分二次开发 API，因此个人小功能更适合先写独立 userscript。[官方开发文档](https://docs.ocsjs.com/docs/other/api)

## TETA 当前能确认的范围

- 公共入口 [https://teta.ncet.edu.cn/](https://teta.ncet.edu.cn/) 在普通浏览器中会由页面脚本转到 `/neweduc/login/login.do`。
- [公开登录页](https://teta.ncet.edu.cn/neweduc/login/login.do) 标题为“全国教师网络研修平台”，公开源码使用 `.do` 路由并加载 jQuery。
- 本次没有登录、提交表单或访问课程接口。登录后的课程 DOM 不公开，因此不能给出可验证的精确 CSS 选择器；自动化 HTTP 客户端还会收到 403，不应尝试绕过。

## 合规 userscript 设计

登录后需人工确认四个稳定选择器：课程页根节点、当前课时、当前课时完成标记、下一节按钮。优先使用稳定的 `id`、`data-*`、`aria-*`，避免 `nth-child` 和随机类名。

核心流程：

```text
仅匹配 https://teta.ncet.edu.cn/neweduc/*
若 URL 是 login/captcha/exam/test/quiz/homework → 立即退出
等待课程 DOM 出现
收到 video/audio ended 或 DOM 更新 → 只触发“重新核验”
核验当前课时标记包含“已完成”或“100%”
核验下一节按钮可见，且无 disabled/aria-disabled/禁用类
间隔 1.5 秒再次核验；两次结果一致 → 点击一次
用 sessionStorage 记录课时，禁止重复点击
未知状态、弹窗、验证或点击后未跳转 → 停止并人工处理
```

重要：媒体 `ended` 只能触发检查，不能单独作为完成证据；必须等网站自己的当前课时状态更新且下一节按钮启用。脚本不应设置 `currentTime`、更改倍速、触发伪造事件、改进度 DOM、请求“完成课时”接口，也不应在答题、考试、验证码、人脸识别或风控页面运行。

上线前至少测试：未完成时不点；视频结束但平台未记账时不点；已完成但按钮禁用时不点；两个条件稳定满足时只点一次；选择器失效或任务未知时停止。

## 一手资料

- [OCS 官方组织](https://github.com/ocsjs)
- [OCS 主仓库](https://github.com/ocsjs/ocsjs)
- [OCS 官方开发文档](https://docs.ocsjs.com/docs/other/api)
- [TETA 公共入口](https://teta.ncet.edu.cn/)
- [TETA 公开登录页](https://teta.ncet.edu.cn/neweduc/login/login.do)
