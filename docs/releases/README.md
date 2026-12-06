# 发布说明存档

每个对外版本一份 Markdown，文件名 `v<版本>.md`，正文直接作为 GitHub Release 的说明。

**为什么要进版本库**：2026-12-05 那版说明原先放在 `scratch/`（被 git 忽略），
换安装包时随手重写，钱六润色过的那份就被覆盖了、找不回来。从此说明跟代码一起提交。

发布后用它更新 Release：

```bash
gh release edit v0.1.1 --notes-file docs/releases/v0.1.1.md
```
