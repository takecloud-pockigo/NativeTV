[English](README.md)

# 口袋电视单端口局域网服务

**在 `server.mjs` 所在的仓库根目录运行命令。** 频道配置改这里的 `channels.txt`；`channels.example.txt` 只是首次使用的模板，不要用它覆盖已有配置。

面向 PockiGo 原生电视播放器的轻量自建服务。同一个 TCP 端口（默认 `8088`）
同时提供 Node HTTP 频道目录（`/channels.tsv`、`/healthz`）和 FAV1 播放流。
FFmpeg 把你自己的本地媒体或 HTTP(S) 源转成播放器需要的格式：320×180
MJPEG 视频和 16 kHz 单声道 IMA ADPCM 音频，封装在 24 字节 FAV1 包头中。

- Node.js 标准库实现，无 npm 依赖，不需要 `npm install`。
- 只需要本机 `ffmpeg` 可执行文件；不依赖 Python 包或私有运行库。
- 默认支持局域网访问；仅本机使用时可指定 `--bind 127.0.0.1`。
- 没有鉴权，仅限可信局域网使用。
- 频道目录只广告实际监听端口，目录与播放始终共用一个端口。

```
                 单个 TCP 端口（默认 8088）
设备 ──GET /channels.tsv──────────────▶ ┌──────────────────────────┐
设备 ──FAV1 HELLO / JPEG+ADPCM────────▶ │ Node 服务（本目录）      │
设备 ──GET /healthz───────────────────▶ │ 前 4 字节分类            │
                                        └────────────┬─────────────┘
ffmpeg ◀── HTTP(S) 或本地文件 ───────────────────────┘
ffmpeg ── 两个临时 127.0.0.1 socket ──▶ 服务（MJPEG + PCM）
```

## 依赖

- Node.js 18.3 或更高（已在 Node 23 验证）。
- `PATH` 中的 FFmpeg（或用 `--ffmpeg /path/to/ffmpeg` 指定；已在 FFmpeg
  7.1 验证）。本服务不调用 `ffprobe`。
- FFmpeg 需要能解码你的源并编码 `mjpeg` 和 `pcm_s16le`。
- 源文件必须包含一路视频和一路音频；服务会把画面统一为 320×180、24 fps。

检查环境：

```sh
node --version
ffmpeg -version
```

## 快速开始（可复现的中性示例）

用 FFmpeg 生成一段带音频的合成测试视频，创建频道文件，然后启动服务：

```sh
ffmpeg -y -f lavfi -i testsrc=size=320x180:rate=24 \
  -f lavfi -i sine=frequency=440:sample_rate=48000 -t 10 \
  -c:v mpeg4 -q:v 5 -pix_fmt yuv420p -c:a aac -b:a 64k -shortest demo.mp4

[ -e channels.txt ] || cp channels.example.txt channels.txt
node server.mjs --channels ./channels.txt --loop
```

示例频道文件内容：

```text
demo | Demo | ./demo.mp4
```

默认监听所有 IPv4 网卡（`0.0.0.0:8088`）。在本机另开一个终端验证两个 HTTP 接口：

```sh
curl -sS http://127.0.0.1:8088/healthz
# {"ok":true,"channels":1}

curl -sS http://127.0.0.1:8088/channels.tsv
# 8088	demo	Demo
```

TSV 第一列是实际监听端口（使用任意 `--port` 时也正确），后面是频道 ID 和标题。

### 给局域网设备使用

直接运行 `node server.mjs`，无需 `--bind`。找到电脑的局域网 IPv4（例如
`192.168.1.20`），在设备上填写这个地址，而不是 `0.0.0.0`。如需只监听一张网卡，
可用 `--bind` 指定该网卡的 IP；仅本机访问时用 `--bind 127.0.0.1`。

在口袋电视频道列表短按 B 进入「服务器设置」，选择「自定义配置」，填入电脑的
局域网 IPv4 和相同的 `--port` 值，再选择「保存」。播放器请求 `/channels.tsv`，
并按目录公布的端口连接 FAV1 播放；在本服务中，两者默认都是 `8088`。

只在可信局域网运行服务，不要在路由器上转发此端口。服务会拒绝来自回环和 RFC 1918
私网（`10/8`、`172.16/12`、`192.168/16`）以外的连接，但没有鉴权和加密。

## 频道文件

UTF-8 文本，每行一个频道：

```text
id | title | source
```

- 空行和 `#` 开头的行忽略。
- `id`：`[A-Za-z0-9_.-]{1,31}`，不能重复。
- `title`：1–72 个 UTF-8 字节，不含控制字符或制表符；显示在设备频道目录中。
- `source` 可以是：
  - `http://` 或 `https://` 地址（直播流、HLS 或自己托管的文件）；
  - 本地文件路径（绝对路径，或相对频道文件目录的路径）；
  - `file://` URL。
- 最多 32 个频道。服务不开放 `/media/` 等媒体接口，本地文件直接交给 FFmpeg 读取。
- 源必须包含一路视频和一路音频。

请使用自己拥有相应权利的媒体或源。媒体文件、生成的频道和抓包文件已被
`.gitignore` 忽略。

## 选项

```text
node server.mjs [选项]

  --bind <地址>          监听地址，默认 0.0.0.0（所有 IPv4 网卡）
  --port <端口>          HTTP 与 FAV1 共用的单一 TCP 端口，默认 8088
  --channels <文件>      频道文件，默认 ./channels.txt
  --channel <id>         默认频道（排在首位），默认第一行
  --max-sessions <n>     同时 FAV1 播放会话上限，默认 4（1-32）
  --ffmpeg <路径>        ffmpeg 可执行文件，默认 PATH 中的 ffmpeg
  --loop                 循环读取每个频道的源
  --check                只校验频道文件并打印，不启动服务
  -h, --help             显示帮助
```

`--check` 会在启动前校验频道文件并解析本地路径，不启动 FFmpeg、不监听端口。

## HTTP 接口

- `GET /channels.tsv`（也支持 `HEAD`）：目录行
  `<推流端口>\t<id>\t<title>\n`，类型
  `text/tab-separated-values; charset=utf-8`，`Cache-Control: no-store`。
  端口是实际绑定的监听端口，程序内用端口 `0` 启动时也一样。
- `GET /healthz`（也支持 `HEAD`）：JSON `{"ok":true,"channels":N}`，只表示
  已配置频道数，不代表上游源可播。
- 其他路径返回 `404`；除 `GET`/`HEAD` 外的方法返回 `405`。HTTP 响应使用
  `Connection: close`，并设置较短的头部/请求超时。

## 单端口原理

单个监听器接受 TCP 连接时先暂停读取，最多等 3 秒凑齐前 4 个字节：

- `FAV1` 进入 FAV1 播放会话：客户端先发 HELLO（`version: 1`，可选
  `channel`）；服务返回 CONFIG（会话 ID、320×180、24 fps、16 kHz 单声道、
  40 ms IMA ADPCM 块）、PALETTE，然后按节奏发送视频（JPEG，类型 4）和音频
  （ADPCM，类型 3）包。序号连续递增；视频 PTS 严格递增；音频 PTS 从 0 开始
  每块加 40 ms。源结束时服务发送 END。
- HTTP 方法前缀（`GET `、`HEAD` 等）：把已经窥探的 4 个字节放回连接，再交给
  Node 自己的 HTTP 解析器处理 `/channels.tsv` 和 `/healthz`。
- 其他前缀、静默连接或截断的 HELLO 会被提前关闭；HELLO 必须在 2 秒内到达。

无论首个 TCP 分段只包含部分前缀，还是同时包含前缀和后续请求/HELLO 内容，
窥探的字节都不会丢失。每个播放会话使用自己的 FFmpeg 进程和两个只监听
`127.0.0.1:0` 的临时回环端口接收 FFmpeg 的 MJPEG/PCM 输出；FFmpeg 连上后
立即关闭监听，局域网无法访问这些内部端口。有界队列、单包写入 2.5 秒超时、
1 秒预缓冲、400 KB/s 限速、握手超时和 `--max-sessions` 限制资源占用。设备
断开、收到 FAV1 END、源结束、源损坏或服务退出都会终止 FFmpeg 并释放 socket。

## 故障排查

- **`EADDRINUSE` / 地址已被占用**：端口被占用。用
  `lsof -nP -iTCP:8088 -sTCP:LISTEN` 找到旧进程后停止，或换一个 `--port`
  （设备端也要使用同一个目录端口）。
- **`EADDRNOTAVAIL`**：`--bind` 不是本机地址。本机验证用 `127.0.0.1`，给设备
  用网络设置里的实际局域网 IPv4。
- **设备拉不到 `/channels.tsv`**：确认设备填写的是电脑的局域网 IPv4 和服务端口，
  服务未限制为仅本机访问，设备与电脑在同一可信子网，且 Wi-Fi 未开启客户端隔离、
  主机防火墙已放行该 TCP 端口。
- **目录能拉取但播放失败**：客户端必须使用 TSV 给出的端口（单端口模式），
  而不是写死的第二个端口。查看服务日志、`curl http://<IP>:<port>/healthz`，
  并运行 `--check`；确认源同时有视频和音频且 FFmpeg 能解码。
- **连接立即关闭**：非私网对端会被拒绝；首个字节无效或超时会被断开；超过
  `--max-sessions` 的 FAV1 会话会被拒绝；或 FFmpeg 启动/连接失败。查看服务
  日志中的会话 reason。
- **找不到 `ffmpeg`**：安装 FFmpeg 或用 `--ffmpeg` 传绝对路径。先执行
  `node server.mjs --check`，并手动运行上面的合成视频命令确认 FFmpeg 正常。
- **访问 `/media/...` 或 `/` 返回 404**：只提供 `/channels.tsv` 和 `/healthz`；
  本地媒体只由服务启动的 FFmpeg 子进程读取。
- **没有声音**：源里没有音频流，或 FFmpeg 的 `-map 0:a:0` 失败；请给源补上
  音频轨或重新封装。

## 文件说明

```text
./
├── server.mjs              # 命令行入口
├── node/
│   ├── server.mjs          # 单端口分类、HTTP、FAV1 会话与 FFmpeg
│   ├── protocol.mjs        # 24 字节 FAV1 包头、包读写
│   ├── adpcm.mjs           # IMA ADPCM 编码器（324 字节块）
│   ├── ffmpeg.mjs          # FFmpeg 命令、JPEG 切分、stderr 尾部
│   ├── palette.mjs         # 512 字节默认 RGB565 调色板
│   └── channels.mjs        # 频道文件解析与目录渲染
├── channels.example.txt    # 中性示例频道
└── package.json
```
