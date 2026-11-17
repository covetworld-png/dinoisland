# 素材替换指南 (ASSET_GUIDE)

> 所有视觉素材当前为**灰色占位图**，文件位于 `assets/placeholder/`。
> 生成图片后按**同名文件**覆盖，无需修改任何代码。
> 每个占位图上已用水印标注文件名，方便对照。

## 使用方法

1. 在下表中找到对应位置的提示词（复制整行，含统一风格后缀）
2. 用 AI 生图工具生成，导出为对应尺寸
3. 覆盖 `assets/placeholder/` 下的同名文件
4. 刷新页面即可看到效果

---

## 统一风格后缀

**场景图后缀**（jpg 类，直接追加到每条提示词后）：
```
cinematic prehistoric jungle, deep dark atmosphere #080a0f, teal mist #4a9a8a, warm golden accents #d4a843, photorealistic game-render quality, high detail
```

**图标后缀**（icon 类，透明底 png，直接追加）：
```
prehistoric jungle game UI icon, dark background, gold #d4a843 metallic, teal #4a9a8a glow, clean silhouette, centered, no text, 512x512
```

---

## 一、index-v2.html 场景图（27 项）

| 文件名 | 尺寸 | 位置 | 提示词主体 |
|--------|------|------|-----------|
| `hero-poster.jpg` | 1920×1080 | Hero 视频加载前背景 | 史前丛林河流俯瞰，薄雾晨光，远处巨型雷龙饮水剪影 |
| `logo-main.png` | 800×400 透明 | Hero 主 Logo | 游戏 LOGO，"ĐẢO KHỦNG LONG" 金色衬线字体，环绕蕨类花纹与恐龙爪痕，深色透明底 |
| `evolution-1.jpg` | 1200×800 | 进化拼图1 | 幼龙破壳特写，湿润蛋壳裂纹，丛林地面苔藓 |
| `evolution-2.jpg` | 1200×800 | 进化拼图2 | 幼年恐龙第一次捕猎小型蜥蜴，紧张对峙瞬间 |
| `evolution-3.jpg` | 1600×1200 | 进化主图 | 成年霸王龙仰天长啸，雨夜闪电，进化光环粒子 |
| `evolution-4.jpg` | 1600×1200 | 进化拼图4 | 恐龙在水边饮水，水面倒影，阳光穿透树叶 |
| `battle-1.jpg` | 1600×1200 | 战斗主图 | 两只高棘龙为领地搏斗，尘土飞扬，低角度仰拍 |
| `battle-2.jpg` | 1200×800 | 战斗拼图2 | 恐龙群遭遇战全景，爆炸技能光效，史诗构图 |
| `territory.jpg` | 1920×1080 | 领地全宽背景 | 山顶巢穴俯瞰整片丛林河谷，云雾缭绕，金色夕阳 |
| `social-1.jpg` | 1600×1200 | 社交主图 | 恐龙群聚水潭边和平共处，幼龙嬉戏 |
| `social-2.jpg` | 1200×800 | 社交拼图2 | 玩家角色与恐龙并肩站立眺望远方，冒险感 |
| `social-3.jpg` | 1200×800 | 社交拼图3 | 夜晚篝火旁恐龙围坐，温暖光晕 |
| `social-4.jpg` | 1200×800 | 社交拼图4 | 恐龙家族护送幼崽穿越花海 |
| `social-5.jpg` | 1200×800 | 社交拼图5 | 两只恐龙鼻尖相触的温情瞬间 |
| `scene-1.jpg` | 1200×675 | Gallery 轮播 | 丛林瀑布，彩虹水雾 |
| `scene-2.jpg` | 1200×675 | Gallery 轮播 | 熔岩峡谷，红色岩流 |
| `scene-3.jpg` | 1200×675 | Gallery 轮播 | 雪山之巅，冰霜恐龙足迹 |
| `scene-4.jpg` | 1200×675 | Gallery 轮播 | 沼泽湿地，雾气弥漫 |
| `scene-5.jpg` | 1200×675 | Gallery 轮播 | 月夜平原，巨大月亮与群龙剪影 |
| `scene-6.jpg` | 1200×675 | Gallery 轮播 | 遗迹神庙，藤蔓缠绕的石柱 |
| `dino-tyrannosaurus.png` | 800×800 透明 | 图鉴卡 | 霸王龙全身立绘，侧面战斗姿态 |
| `dino-spinosaurus.png` | 800×800 透明 | 图鉴卡 | 棘龙全身立绘，背帆耸立 |
| `dino-brachiosaurus.png` | 800×800 透明 | 图鉴卡 | 腕龙全身立绘，长颈高昂 |
| `dino-triceratops.png` | 800×800 透明 | 图鉴卡 | 三角龙全身立绘，低头备战姿态 |
| `dino-nanotyrannus.png` | 800×800 透明 | 图鉴卡 | 矮暴龙全身立绘，敏捷奔跑姿态 |
| `dino-ankylosaurus.png` | 800×800 透明 | 图鉴卡 | 甲龙全身立绘，尾锤抬起 |
| `dino-quetzalcoatlus.png` | 800×800 透明 | 图鉴卡 | 风神翼龙展翅立绘 |
| `dino-acrocanthosaurus.png` | 800×800 透明 | 图鉴卡 | 高棘龙全身立绘，背部高脊 |
| `dino-herrerasaurus.png` | 800×800 透明 | 图鉴卡 | 埃雷拉龙全身立绘，原始掠食者姿态 |
| `cs-zalo.png` | 400×400 | Footer 客服二维码 | ⚠️ 非 AI 生成：使用真实 Zalo 客服 QR 码截图 |
| `video-thumb-trailer.jpg` | 640×360 | 预告片封面 | 建议从 `trailer.mp4` 截取精彩帧 |
| `video-thumb-h1.jpg` | 640×360 | 高光视频1封面 | 建议从 `highlight-0611.mp4` 截帧（战斗场景） |
| `video-thumb-h2.jpg` | 640×360 | 高光视频2封面 | 建议从 `highlight-0611-2.mp4` 截帧（进化场景） |
| `video-thumb-h3.jpg` | 640×360 | 高光视频3封面 | 建议从 `highlight-0611-3.mp4` 截帧（社交场景） |

---

## 二、招聘图标（9 项，透明底，加图标后缀）

| 文件名 | 位置 | 提示词主体 |
|--------|------|-----------|
| `icon-anchor.png` | Hero"成为主播"按钮 | 金色麦克风与恐龙头骨结合 |
| `icon-pay.png` | Teaser 卡片1 带薪培训 | 装满金币的远古钱袋 |
| `icon-home.png` | Teaser 卡片2 居家直播 | 小屋内直播摄像头与 PC 屏幕，暖金光晕 |
| `icon-growth.png` | Teaser 卡片3 收入无上限 | 金色上升箭头穿过金币云层 |
| `icon-salary.png` | Benefits 1 带薪底薪 | 金币堆叠配沙漏 |
| `icon-bonus.png` | Benefits 2 收入激励 | 火箭拖金币尾焰上升 |
| `icon-training.png` | Benefits 3 免费培训 | 恐龙戴学士帽叼卷轴 |
| `icon-career.png` | Benefits 4 职业发展 | 通往山顶旗帜的金色石阶 |
| `icon-mail.png` | 招聘页投递区 | 金色信封配恐龙爪印火漆 |

---

## 三、招聘页专属图（2 项）

| 文件名 | 尺寸 | 位置 | 提示词主体 |
|--------|------|------|-----------|
| `recruit-hero.jpg` | 1920×1080 | 招聘页头部背景 | 恐龙对着镜头"直播"的幽默场景：霸王龙坐于直播设备前，环形补光灯，丛林背景虚化 |
| `recruit-office.jpg` | 1200×800 | ABOUT 办公室配图 | 现代简约办公室内景，落地窗透出胡志明市景色，桌前游戏设备 |

---

## 快捷命令：视频截帧

```bash
# trailer 封面（第 30 秒）
ffmpeg -ss 00:00:30 -i assets/trailer.mp4 -frames:v 1 -q:v 2 assets/placeholder/video-thumb-trailer.jpg -y

# 高光封面
ffmpeg -ss 00:00:15 -i assets/highlight-0611.mp4   -frames:v 1 -q:v 2 assets/placeholder/video-thumb-h1.jpg -y
ffmpeg -ss 00:00:15 -i assets/highlight-0611-2.mp4 -frames:v 1 -q:v 2 assets/placeholder/video-thumb-h2.jpg -y
ffmpeg -ss 00:00:15 -i assets/highlight-0611-3.mp4 -frames:v 1 -q:v 2 assets/placeholder/video-thumb-h3.jpg -y
```

> 截帧后用占位图同款尺寸（640×360）resize 即可。
