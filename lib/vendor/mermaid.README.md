# Mermaid（第三方，MIT License）

手机上看 Mermaid 图用。页面里第一次出现 `mermaid` 代码块才加载，平时不下载这 3.5 MB。

- 来源：<https://github.com/mermaid-js/mermaid>，npm 包 `mermaid@11.17.2` 的 `dist/mermaid.min.js`
  （文件内嵌版本号 11.17.2，构建为 esbuild 产物；以 `.min.js` 形式随包发出，不是本仓库改写的代码）。
- 许可：MIT，全文见同目录的 `mermaid.LICENSE`。
- 由 `/mini/asset/mermaid.js` 这条路由发出（只发这一个文件）。
- 升级：换掉 `lib/vendor/mermaid.min.js` 即可，不用改代码；换文件后需要重启 DSH。
