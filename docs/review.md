# 推送前的分支审查（可选）

`pnpm review` 检查格式、Lint 和类型。如需在推送前同时跑单元测试和审查已提交的改动，先确认本地分支可信、工作区干净，且补丁不含订阅地址、密钥或私人配置。

```sh
git fetch origin smart_core
pnpm review:branch
```

Throng 将相对 `origin/smart_core` 分叉点的文本补丁（需有新增行，小于 80 KB）分别交给已登录的 Claude Code 和 Codex。两次调用可能产生费用。一个检查逻辑和边界条件，另一个检查回归、错误处理和遗漏的校验。Vitest 同时在本地运行。终端的 JSON 报告按新增行汇总问题，并列出测试结果。

如果主仓库的远程名为 `upstream`，且只使用 Codex，可改用：

```sh
git fetch upstream smart_core
pnpm exec throng-review --base upstream/smart_core --agent codex -- node node_modules/vitest/vitest.mjs run
```

只想在本地跑单元测试时，使用 `pnpm test`。
