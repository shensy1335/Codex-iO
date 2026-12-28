# Codex iO

用雷鸟 iO 眼镜查看和操作 Mac 上的 Codex 会话。安卓手机运行雷鸟 AI rApp，眼镜负责显示和拾音，Mac 通过私网 WSS 接收音频，使用 SenseVoice 本地转写，再把已确认的文字交给本机 Codex App Server。

![Mac 控制台，图中使用示例地址](docs/console-example.png)

这是社区开发的实验项目，与设备厂商、OpenAI 和语音组件作者无隶属关系。手机开发包版本为 0.2.6，Mac 控制台版本为 1.0。文档中的图使用模拟状态。

## 用眼镜操作

| 操作 | 结果 |
| --- | --- |
| 单击波轮或右转头再回正 | 开始说话，静音后自动停录 |
| 出现语音稿 | 按稿长倒计时，到零会自动发送到当前会话 |
| 倒计时中按下波轮或轻点头回正 | 立即发送，手机端可以关闭点头确认 |
| 倒计时中左转波轮或左转头回正 | 取消发送 |
| 浏览时左右歪头 | 切换上一个或下一个任务，方向可以反转 |
| 30 秒无操作 | 镜片隐藏内容，抬头唤醒，Mac 任务继续 |

首次使用先在手机上校准，进入「试头控」确认方向。试用期间不录音、不发送。不同固件和宿主对运动传感器的支持可能不同。运行中的会话可以继续排队。请先用无敏感内容的测试项目熟悉自动发送。

## 从源码构建

需要 Apple Silicon Mac、macOS 14 或更新系统、Xcode 命令行工具、Python 3、Node.js 22.18+（22.x）或 24.11+、npm，以及已登录且支持会话队列的 Codex CLI。手机需要支持开发包导入的安卓雷鸟 AI、眼镜及可达 Mac 的可信私网。无须 Windows 服务。

先在仓库根目录创建临时构建副本。示例使用 192.168.1.100，请换成 Mac 的实际私网 IPv4 地址并保持固定。配置脚本会改写副本中的白名单、配对地址和服务参数。不要把配置后的文件提交到 Git。

```sh
workdir="$(mktemp -d)"
git archive HEAD | tar -x -C "$workdir"
cd "$workdir"
node configure.mjs 192.168.1.100
npm ci
npm test
npm run test:isolated
```

测试先构建兼容性测试包，再构建并校验 Mac 专用包。安装时只选 `build/Codex-iO-Mac-0.2.6.rpk`。Mac 包禁用手机语音识别回退。隔离测试使用临时 Codex 目录和回环模拟服务。单独重建 Mac 包用 `npm run build:mac`。

### 语音组件

自行准备有权使用的 Apple Silicon 动态库和模型。构建脚本默认从本机用户目录中的 MyRemote 安装和模型缓存读取。也可以通过环境变量指定来源。目录需含以下文件。

- `SENSE_LIB_DIR` 下的 `libsherpa-onnx-c-api.dylib` 和 `libonnxruntime.dylib`
- `SENSE_MODEL_DIR` 下的 `model.int8.onnx` 和 `tokens.txt`

脚本校验 `sensevoice-assets.sha256` 的四个摘要，识别器要求 sherpa-onnx 2.0.1。缺少匹配资源时，仍可构建控制台和手机包，完整语音部署需要这些资源。请勿跳过校验。可选的识别回归测试需将 `SENSE_TEST_DIR` 指向构建后的识别目录，将 `SENSE_TEST_PCM` 指向包含「检查任务状态」的 16 kHz、16 位小端单声道裸 PCM 样本。

```sh
npm run build:sensevoice
./console/make.sh
```

控制台构建会渲染头控演示、嵌入本次构建的手机包、写入安装包校验值并做本机临时签名。首次渲染需要可用的图形环境。此构建未做 Apple 公证。

### 安装和配对

1. 确认当前用户下的 `node` 和 `codex` 可直接执行，在上述副本运行 `./deploy-local.sh`。脚本创建用户级 LaunchAgent 和独立的运行目录，发现同名配置或目录时停止。不要覆盖原有安装。
2. 运行 `open "build/Codex iO.app"`，也可以将这个 App 复制到个人「应用程序」目录。它控制已经安装的服务，单独复制 App 无法安装后端。
3. 在「安装小程序」生成下载码，用手机相机扫码下载，在雷鸟 AI 开发模式导入。这个码只用于下载。也可直接传输本地 RPK。
4. 切到「手机配对」，点「显示配对码」，从小程序内「扫码配对」扫描。授权后会保存设备凭据。主动断开会保留凭据，「忘记」用于解除配对。
5. 确认状态、麦克风、头控与语音稿。关掉控制台后后台服务继续工作。临时停止用「停止服务」，长期停用还需关闭登录自启。服务运行时使用 `caffeinate -i` 防止空闲睡眠，手动休眠会中断连接。

服务使用 TCP 7446。网络不通时先检查手机到 Mac 的私网路由和白名单。没有必要做公网端口映射。有关凭据、端口和撤销权限的说明见 [SECURITY.md](SECURITY.md)。

## 许可

项目原创部分使用 [MIT + NO CLAUDE License 1.0](LICENSE)（`LicenseRef-MITNC-1.0`），按源码可用项目发布。第 2 条排除 Anthropic 及其中列明的相关方，第 2(c) 条保留独立用户为自身目的选择工具的空间。复制及再分发时须保留声明和排除条款。第三方组件按[各自许可](THIRD_PARTY_NOTICES.md)处理。
