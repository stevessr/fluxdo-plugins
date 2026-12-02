# FluxDO 元宇宙市场（StevesSR）

本仓库维护 StevesSR 生成器与它的市场目录，是 [FluxDO](https://github.com/stevessr/fluxdo) 的插件来源之一。FluxDO 默认同时收录官方目录与本仓目录，用户可在「元宇宙 → 市场 → 市场源」停用、移除或添加其他来源。

索引地址：`https://raw.githubusercontent.com/stevessr/fluxdo-plugins/main/index.json`

## 仓库内容

| 路径 | 作用 |
| --- | --- |
| `packages/stevessr_generator` | StevesSR 表情包生成器 Flutter 包、角色素材与打包工具 |
| `entries/` | 市场条目源文件 |
| `index.json` | 由条目生成的目录，客户端读取此文件 |
| `tools/` | 目录生成与校验脚本 |

FluxDO 主仓通过 git 标签依赖 `packages/stevessr_generator`，不再保留该包源码；生成器代码与素材只在本仓维护。

## 生成器与资源包

生成器资源由 `packages/stevessr_generator/resource_plugin`（清单）和 `assets/images/avater`（图片与差分）组成，用包内脚本打包为确定性的存储 ZIP：

```sh
cd packages/stevessr_generator
dart pub get
dart run tool/pack_resources.dart
sha256sum build/stevessr-resources.fluxplugin
```

打包器固定条目时间戳，不同时区与机器重建的摘要一致。生成器 APK 与资源包一起发布到专用 Release：

- 标签：`stevessr-generator-v<版本>`
- 附件：`stevessr-generator-android-arm64-v8a.apk`、`stevessr-resources.fluxplugin`

由「构建并发布 StevesSR 表情包生成器」工作流构建。它先跑包分析与 example 测试，再构建 APK，校验插件清单、ABI 与签名，最后核对资源包摘要与 `entries/` 条目一致才上传。

独立构建与素材维护说明见 [包 README](packages/stevessr_generator/README.md)。

## 收录流程

条目保存为 `entries/<插件ID>.json`，字段与限制见[市场格式](catalog-format.md)。资源插件条目同时声明 `type: "resources"`，`sha256` 使用完整 `.fluxplugin` ZIP 的摘要。

1. 发布 Release 并上传 `.fluxplugin` 附件。
2. 新建或更新 `entries/<插件ID>.json`。
3. 运行 `node tools/catalog.mjs` 生成 `index.json`。
4. 提交条目与索引。

```sh
node --test tools/*.test.mjs
node tools/catalog.mjs --check
node tools/catalog.mjs --check --verify-packages
```

`--verify-packages` 会下载公开 Release 附件，核对大小、SHA-256、清单、版本与资源结构；条目指向的 Release 需先公开，否则校验会失败。

## 脚本插件

目录同样接受脚本插件条目（`manifest` + `files` 的 UTF-8 JSON 包）。插件作者的源码可在各自仓库维护，通过 Releases 分发 `.fluxplugin`，再向本仓或官方目录提交收录。包内清单声明 schema、apiVersion 与必需的宿主能力，缺少能力时应用要求升级。发布后更新条目中的版本、摘要、能力要求与更新说明，再重新生成索引。

```sh
node tools/package.mjs plugins/<目录> dist/<目录>.fluxplugin
```

正式版条目为 `entries/<ID>.json`，测试版为 `entries/<ID>.preview.json`，渠道须与对应 Release 的预发布标记一致。撤回时在条目设置 `withdrawn: true` 并写明 `reason`；已安装的插件不会因此被远程删除。

## 签名

`publisher-key.json` 是上游官方目录的作者公钥，仅用于核对由对应私钥签署的脚本插件。资源包当前不带签名，客户端按市场摘要与包内清单校验。签名不能代替市场来源和权限审查。
