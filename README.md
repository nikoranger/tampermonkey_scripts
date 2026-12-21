# Tampermonkey Scripts

个人使用的油猴（Tampermonkey）脚本合集。每个脚本放在独立目录中，包含脚本本体与使用说明。

## 脚本列表

| 脚本 | 说明 | 文档 |
|---|---|---|
| 图片验证码自动识别 | 自动识别页面图片验证码并填入输入框；内置 ddddocr ONNX 与 Tesseract.js 双引擎，可在油猴菜单切换 | [使用说明](autofill_authcode/README.md) |
| B 站游客播放增强 | 自动关闭登录弹层，可选隐藏登录与 App 提示；仅优化无需登录的公开内容，不绕过会员或付费限制 | [使用说明](bilibili_guest_view/README.md) |
| B 站大会员每月 B 币券自动领取并投喂 | 按卡券包权益周期为年度大会员自动领取 5 B 币券，并以「充电」方式投喂给指定用户，仅扣 B 币券/余额 | [使用说明](bilibili_vip_bcoin/README.md) |
| NodeSeek 每日自动签到 | 访问 NodeSeek 时自动签到，可在油猴菜单选择正常签到（固定 5 个鸡腿）或碰碰运气（随机鸡腿） | [使用说明](nodeseek_daily_checkin/README.md) |
| V2EX 每日自动签到 | 访问 V2EX 时自动领取每日登录奖励，支持同日去重、失败冷却与手动检查 | [使用说明](v2ex_daily_checkin/README.md) |
| YouTube 视频直链解析与下载 | 在 YouTube 视频页解析播放器下发的格式列表，按分辨率/编码/大小列出直链，提供下载、复制与打开入口；音视频分离格式给出 ffmpeg 合并命令 | [使用说明](youtube_downloader/README.md) |

## 安装脚本

1. 浏览器安装 [Tampermonkey](https://www.tampermonkey.net/) 扩展；
2. 打开下表中的脚本文件，点击 GitHub 页面右上角的 **Raw**（或直接访问 raw 链接），Tampermonkey 会自动弹出安装页；
3. 确认安装即可。

常用脚本的 raw 链接：

- 图片验证码自动识别：[captcha-ocr.user.js](https://raw.githubusercontent.com/nikoranger/tampermonkey_scripts/main/autofill_authcode/captcha-ocr.user.js)
- B 站游客播放增强：[guest-view.user.js](https://raw.githubusercontent.com/nikoranger/tampermonkey_scripts/main/bilibili_guest_view/guest-view.user.js)
- B 站大会员 B 币券自动领取并投喂：[vip-bcoin.user.js](https://raw.githubusercontent.com/nikoranger/tampermonkey_scripts/main/bilibili_vip_bcoin/vip-bcoin.user.js)
- NodeSeek 每日自动签到：[nodeseek-daily-checkin.user.js](https://raw.githubusercontent.com/nikoranger/tampermonkey_scripts/main/nodeseek_daily_checkin/nodeseek-daily-checkin.user.js)
- V2EX 每日自动签到：[v2ex-daily-checkin.user.js](https://raw.githubusercontent.com/nikoranger/tampermonkey_scripts/main/v2ex_daily_checkin/v2ex-daily-checkin.user.js)
- YouTube 视频直链解析与下载：[youtube-downloader.user.js](https://raw.githubusercontent.com/nikoranger/tampermonkey_scripts/main/youtube_downloader/youtube-downloader.user.js)

也可以手动新建脚本，把 `.user.js` 的全部内容粘贴进去保存。

## 目录结构

```
.
├── LICENSE
├── autofill_authcode/          # 图片验证码自动识别
│   ├── captcha-ocr.user.js
│   ├── README.md
│   └── THIRD_PARTY_NOTICES.md
├── bilibili_guest_view/        # B 站游客播放增强
│   ├── guest-view.user.js
│   └── README.md
├── bilibili_vip_bcoin/         # 大会员 B 币券自动领取并投喂
│   ├── vip-bcoin.user.js
│   └── README.md
├── nodeseek_daily_checkin/     # NodeSeek 每日自动签到
│   ├── nodeseek-daily-checkin.user.js
│   └── README.md
├── v2ex_daily_checkin/         # V2EX 每日自动签到
    ├── v2ex-daily-checkin.user.js
    └── README.md
└── youtube_downloader/         # YouTube 视频直链解析与下载
    ├── youtube-downloader.user.js
    └── README.md
```

## 说明

- 脚本仅供学习与个人使用，请仅在你有权操作的站点上使用，并遵守目标站点的使用条款。
- 第三方组件的许可证与来源见各脚本目录下的 `THIRD_PARTY_NOTICES.md`。

## License

本项目以 [MIT License](LICENSE) 发布，Copyright (c) 2026 niko。

> AI生成
