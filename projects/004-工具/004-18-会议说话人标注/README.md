# 会议说话人标注

本机离线运行的会议语音转写与说话人校对工具。使用 FunASR Paraformer 完成中文转写，使用 ERes2NetV2 生成匿名说话人预分组，再在本地 HTML 中试听、命名、批量修正和导出。

## 1. 启动

```bash
cd projects/004-工具/004-18-会议说话人标注
bash scripts/start.sh
```

浏览器打开：`http://127.0.0.1:8765/`

启动脚本默认使用：

- Python：`/Users/robo/Documents/deepseek-harness/default-workspace/.venv/bin/python`
- 模型缓存：`/Users/robo/Documents/deepseek-harness/default-workspace/work/ms_cache`

可通过 `PYTHON_BIN` 和 `MEETING_CONFIG` 覆盖。配置格式见 `config.example.json`。模型缺失时，健康检查和任务创建会直接报告缺失路径，不会联网下载。

## 2. 使用流程

1. 在置顶的新建任务区选择音频，设置说话人数（`auto` 或 2–8 人）、分人灵敏度（标准/敏感/保守）并开始离线转写。
2. 当前任务卡片会自动关注进行中的任务，展示：
   - 上传与解码的真实百分比；
   - 转写/聚类等无可信百分比阶段的不确定动画、总用时、当前阶段用时和最近日志；
   - 有声纹提取进度时，显示已处理数量和**当前阶段**估算剩余时间（明确标注「估算」）。
3. 环境检查摘要位于页面底部，点击「详情」才展开解释器、依赖和模型缓存明细。
4. 打开标注页（单栏布局，无左侧重复侧栏）：
   - 点击顶部工具栏「👥 说话人管理 / 改名」统一修改姓名（时间线折叠时也可用）；也可在时间线每行点「✎ 改名」或直接点击姓名行内修改，或在转写下拉框选「✎ 重命名当前说话人…」；点击时间线行内「⋯」可试听、合并或删除该说话人；
   - 若不同声音被混在同一说话人，点击该行「拆分」：可按质心余弦阈值自动拆分（保守 `<0.55` / 标准 `<0.70` / 敏感 `<0.82`），也可强制拆成 2~4 人或拆出选中片段；
   - 用单句下拉框修改归属，或用 Shift / Command / Ctrl 选择后批量指派、拆分为新说话人；
   - 全局「重新分组」支持 `自动·保守 / 自动·标准 / 自动·敏感` 或手动 2~12 人，也可在人工修正后点击「按我的标注校准」。
5. 使用「发言时间线」把握整段发言分布并快速定位：
   - 每位说话人一行，显示句数、发言总时长、占整段音频比例与占有效语音比例（不含静音）；
   - 点击轨道色块定位到对应转写行（合并显示下自动定位所属段）、选中并从该句开始播放；点击说话人姓名筛选该人；
   - 白色竖线为实时播放头；长音频可用 `1x~16x`、`＋/－`、`⌘/Ctrl + 滚轮` 缩放，「全段适配」恢复完整视图，横向滚动查看任意时段；
   - 悬停色块可查看起止时间、时长与文本摘要。
6. 导出 TXT、Markdown、SRT 或标注 JSON。文件名默认按任务创建日期命名（如 `2026-12-15.txt`、`2026-12-15_标注备份.json`），下载前可在导出窗口中直接修改文件名；标注 JSON 可再次导入恢复。

浏览器本地修改按 `jobId` 隔离保存，避免不同会议互相覆盖。

## 3. 直接预加载本地音频

不经过 HTTP 上传，也可以直接生成同样的任务：

```bash
/Users/robo/Documents/deepseek-harness/default-workspace/.venv/bin/python -B \
  scripts/preload_job.py \
  --audio /path/to/meeting.ogg \
  --start 600 \
  --duration 180 \
  --k auto
```

`--start` 与 `--duration` 可省略；省略时处理完整音频。长音频在本机 CPU 上可能耗时较长，建议先用短片段检查转写和分人效果。

## 4. 音频格式与隐私

- 当前已验证 OGG/OPUS；运行环境同时支持 WAV、FLAC、MP3、AIFF、CAF、AU 等 libsndfile 可读格式。
- 当前环境不支持直接读取 M4A/MP4/AAC/WebM；请先转换为 WAV、OGG 或 FLAC。
- 音频和转写结果只写入 `data/runtime/<jobId>/`，不会上传到外部服务。
- 运行目录可能包含敏感会议内容，分享项目前不要附带该目录。

## 5. 已知限制

- 自动说话人数是启发式估计，可能高估或低估；远场混响、重叠发言和短插话尤其需要人工复核。
- 转写可能含人名、术语和数字错误，本工具不保证识别准确率。
- 「按我的标注校准」只根据当前片段声纹重新分配归属，不识别真实姓名，也不建立声纹身份库。
- 不修改旧 `faster-whisper-small` 模型；该模型仍保留用于兼容旧离线管线，详见 `docs/模型评估.md`。

## 6. 代码来源说明

标注页的交互基础参考了用户本机 `/Users/robo/Documents/deepseek-harness/default-workspace/work/editor_template.html`，本项目已将其改为按任务加载数据、分离 CSS/JS，并修复本地存储隔离、说话人试听和部分导出边界问题。来源工作区的模型、脚本和历史产物均未被修改。

## 7. 跨机维护与阿里云方案

- 当前实现、后续「阿里云入口 + 加密隧道 + mini 处理」方案及 M1 交接步骤，统一记录在 [`docs/架构与交接.md`](docs/架构与交接.md)。
- 004-18 已纳入 Git 白名单（运行时数据与 `deploy/*.local.*` 仍被忽略），不要随源码复制 `data/runtime/`。

## 8. 阿里云部署（妙计）

- 正式入口：`http://139.196.23.48/mj/`（`ops.dinoraid.com` 因阿里云 ICP 拦截暂用 IP；测试入口为 `/mj-test/`）。
- 架构：阿里云 Nginx → 现有 EasyTier 加密内网 → Mac mini 本地推理。
- **mini 运行目录**：`/Users/robo/services/meeting-speaker/`（内置盘）。因 macOS TCC 拦截 launchd 访问 `/Volumes` 与 `~/Documents`，修改代码后须执行 `bash scripts/deploy_local.sh` 同步并重启常驻服务（重启前先确认无进行中任务）。
- Nginx 部署：`python3 scripts/deploy_nginx.py test`；正式环境须用户显式授权后执行 `python3 scripts/deploy_nginx.py prod --confirm`。
- 日志：`/Users/robo/Library/Logs/com.dinoisland.meeting-speaker.log`；密钥在 `deploy/keys.local.json`（不入库）。详细运维与回滚见 `docs/架构与交接.md` §3。
