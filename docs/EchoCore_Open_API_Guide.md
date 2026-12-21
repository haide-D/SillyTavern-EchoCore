# EchoCore 4.0｜卡作者与开发者接入指南

想让角色开口，先试一句台词。想让门外的敲门声先于回答响起，再加一条舞台指令。音乐、音效和环境音可以逐个加入。

| 你在做什么 | 建议从哪里开始 |
| --- | --- |
| 写角色卡、世界书或预设 | [给角色一句台词](#给角色一句台词) |
| 让音乐、雨声和对白配合 | [四轨声音演出](#四轨声音演出) |
| 给快捷回复加按钮 | [酒馆命令](#酒馆命令) |
| 写酒馆页面上的插件 | [同页脚本](#同页脚本) |
| 从外部应用合成语音 | [后端接口](#后端接口) |

## 给角色一句台词

1. 启动 EchoCore 后端，在酒馆向导里试听一个音色。打开消息声音栏的「更多 → 本卡声音」，给 **林夏** 绑定它。
2. 把下方这一行写进角色卡开场白，或放入一条 AI 消息。复制标签本身，去掉代码围栏。
3. 点击语音气泡，或选「更多 → 对白连播」。听见“你也在等雨停吗？”就说明角色名和音色已经连通。

```html
<echo-say speaker="林夏" emotion="default">你也在等雨停吗？</echo-say>
```

**让后续回复沿用同一格式。** 把这段规则放进实际发送给主模型的预设、作者注释或世界书，替换其中的角色名。

```text
旁白和动作按普通正文书写。每句说出口的话各用一对标签，写完一句就闭合。
角色名固定用“林夏”和“周远”。旁白不要放入对白标签。
对白格式示例
<echo-say speaker="林夏" emotion="default">你也在等雨停吗？</echo-say>
只输出正文和标签，不要包裹代码围栏。
```

普通单人新回复开启「朗读设置 → 即时跟读（实验）」后，闭合的对白可提前合成。旧式 `[林夏, happy] “台词”` 在回复完成后播放。情绪效果取决于玩家选用的引擎和音色，先用 `default` 验证。

### 给玩家留下配音提示

将下面的声明放在角色描述、创作者备注或卡内启用的世界书条目中。本卡声音面板会读取角色名、别名和提示，音色由玩家在本机绑定。别名精确匹配，同名冲突时使用完整角色名。

```html
<echo-voice speaker="林夏" aliases="夏夏、林小姐" hint="清冷，语速偏慢" />
<echo-voice speaker="周远" aliases="老周" hint="低沉，语气平稳" />
```

**随卡发布时**，列出要绑定的角色名、可选素材文件名和推荐开关。卡里只写逻辑名称，密钥、服务地址和个人文件路径留在玩家本机。

## 四轨声音演出

在消息的音乐栏导入本地音频。音乐、循环环境音、一次性音效共用浏览器曲库，按 ID 或不含扩展名的完整文件名匹配，忽略大小写。重名时优先使用先导入的素材。声场标签不下载远程文件。

```html
<echo-stage bgm="night" fade_ms="600" />
<echo-stage ambience="rain" volume="0.3" fade_ms="500" />
<echo-say speaker="林夏" pan="-0.5" pause_ms="300">你听到了吗？</echo-say>
<echo-stage sfx="knock" pan="0.7" volume="0.6" />
<echo-say speaker="周远" pan="0.45" offset_ms="700">门外有人。</echo-say>
<echo-stage ambience="stop" bgm="stop" fade_ms="500" />
```

- 舞台标签以紧随其后的语音段就绪为时间起点。同一位置可写多个标签。简写支持 `[bgm: night]`、`[ambience: rain]`、`[sfx: knock]`。循环轨使用 `stop` 结束。短音效最多同时播放 8 个。
- `volume` 为 0～1，音乐音量相对本机音乐滑块。环境音默认 0.25，音效默认 0.65。人声自动压低音乐和环境音。
- `pan` 为 -1 到 1，左负右正。声像依赖 Web Audio，跨域直链人声保留原声道。
- `offset_ms` 为 0～10000 毫秒，分别设置音效触发或对白开口延迟。`pause_ms` 为对白后的停顿。`fade_ms` 为 0～5000 毫秒，控制音乐淡入和停止淡出、环境音切换及音效淡入。
- 用「更多 → 播放声音演出」按剧本播放。连续听剧时循环轨可以跨楼延续。暂停冻结待执行的指令，停止、切卡和重抽会取消旧演出。完整 WAV 单独保留人声。
- 同页脚本可用 `EchoCore.stage.playAmbience('rain', { volume: 0.3 })`、`EchoCore.stage.playSfx('knock', { pan: 0.5 })` 和 `EchoCore.stage.playAmbience('stop')`。事件包括 `stage:ambience`、`stage:bgm`、`stage:sfx`。事件表示指令已触发，缺失素材会跳过。音效处理器如已自行播放，注意同名本机音效也会响。

## 酒馆命令

在聊天输入框或 Quick Reply 中执行。先绑定下表里的角色，来电功能需要完整模式及对应配置。

| 命令 | 说明 | 返回到管道 `{{pipe}}` |
| :--- | :--- | :--- |
| `/echo-say speaker="林夏" emotion="happy" play=true 你好呀` | 合成并播放指定角色语音 | 音频 `audioUrl` |
| `/echo-play id=last` | 朗读最新（或指定楼层）AI 消息 | 播放状态摘要 |
| `/echo-direct id=last` | 对消息运行协议解析 / AI 自动导演 | 标准 `AudioScript` JSON |
| `/echo-stop` | 立即停止当前语音与朗读 | `stopped` |
| `/echo-bgm action=play track="rain_night"` | 播放/暂停/调音量控制 BGM | 匹配曲目名或状态 |
| `/echo-sfx knock` | 播放本机音效并触发事件 | 音效 ID |
| `/echo-call speaker="林夏" scene="midnight"` | 触发角色主动来电 | 后端触发结果 JSON |

### Quick Reply 实战组合示例

**示例 A：一键朗读最新回复**
```text
/echo-play id=last
```

**示例 B：角色卡交互按钮（播放音效 + 台词配音并拿到音频 URL）**
```text
/echo-sfx knock |
/echo-say speaker="林夏" emotion="whisper" play=true 你终于回来了。 |
/echo 已生成语音：{{pipe}}
```

**示例 C：切换雨夜背景音并调低音量**
```text
/echo-bgm action=volume volume=0.25 |
/echo-bgm action=play track="rain_night"
```

---

## 同页脚本

在酒馆主页面加载扩展后调用 `window.EchoCore`。隔离的 iframe 优先使用正文标签或宿主提供的命令入口。下面的代码适合放在同页扩展中。先检查版本与事件，再把播放绑定到用户点击。

```js
const echo = window.EchoCore;
if (echo) console.log(echo.getCapabilities());
```

```html
<button id="btn-greet">听林夏打招呼</button>
<script>
  const echo = window.EchoCore;

  // 1. 语音开始时切换立绘，结束时恢复待机
  const unsubscribeStart = echo.on('speech:start', ({ speaker, emotion, text }) => {
    console.log(`[立绘联动] ${speaker} 开始说话 (${emotion}):`, text);
    // updatePortrait(speaker, emotion, { talking: true });
  });

  const unsubscribeEnd = echo.on('speech:end', ({ speaker }) => {
    // updatePortrait(speaker, 'default', { talking: false });
  });

  // 组件卸载时调用 unsubscribeStart() 和 unsubscribeEnd()。
  // 2. 点击单句发声
  document.getElementById('btn-greet').addEventListener('click', async () => {
    await echo.speak({
      speaker: '林夏',
      emotion: 'happy',
      text: '早安，今天的咖啡已经泡好了。',
      play: true,
    });
  });

  // 3. 脱离消息 DOM，直接播放多角色有声剧本 (AudioScript)
  async function playIntroScene() {
    await echo.playScript({
      scene: { bgm: 'rain_night', mood: 'calm' },
      segments: [
        { speaker: '旁白', text: '清晨的阳光洒在窗台上。', emotion: 'default', pause_ms: 250 },
        { speaker: '林夏', text: '再不起来就要迟到啦。', emotion: 'happy', sfx: 'cup_clink' },
      ],
    });
  }
</script>
```

`echo.pause()`、`echo.resume()`、`echo.stop()` 可控制播放。用 `script:segment` 跟随分段，读取事件里的 `segment`、`index` 和 `total`。整楼 WAV 只保留人声，想同步演出请走分段播放。

## 后端接口

外部应用根据后端音色映射合成。返回的 `audio_url` 是相对路径，由调用方拼接后端地址并播放。需要当前卡的本地绑定或本机曲库时，使用上面的同页 SDK。

后端默认运行在 `http://127.0.0.1:3000`。如开启了鉴权 Token，在请求头加上 `Authorization: Bearer <YOUR_TOKEN>` 或 `X-Api-Token: <YOUR_TOKEN>` 即可。

### 1. `curl` 快速测试

**健康检查与能力探测**
```bash
curl http://127.0.0.1:3000/api/v1/health
```

**查询当前可用音色与角色映射**
```bash
curl http://127.0.0.1:3000/api/v1/voices
```

**直接合成角色语音**
```bash
curl -X POST http://127.0.0.1:3000/api/v1/tts/speak \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -d '{
    "speaker": "林夏",
    "emotion": "whisper",
    "text": "别出声，门外好像有人。"
  }'
```

**调用 AI 自动导演生成标准 `AudioScript`**
```bash
curl -X POST http://127.0.0.1:3000/api/v1/director/plan \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -d '{
    "raw_text": "门外突然传来敲门声。林夏压低声音说：“别出声……”",
    "known_speakers": ["林夏", "周远"],
    "narrator": "旁白"
  }'
```

### 剧本身份和修订

调用 `POST /api/v1/director/plan` 时传入 `chat_id`、`message_id`、`swipe_id` 和 `raw_text`。后续查询或保存修订请使用返回的 `script_id` 调用 `/api/v1/director/scripts/{script_id}`。只提供正文的请求按正文复用剧本。

后端配置的模型和酒馆模型共用标注校验。酒馆模式先取 `/api/v1/director/segment` 的提示词，再将模型返回的字符串作为 `llm_output` 提交给 `/plan`。此步不再调用后端模型。模型失败时返回 `fallback: true`，已有修订继续保留。

### 2. Python 桌面伴侣脚本示例

```python
import requests

BASE_URL = "http://127.0.0.1:3000"
HEADERS = {
    "Content-Type": "application/json",
    # 如未开启鉴权可移除下行
    # "Authorization": "Bearer YOUR_TOKEN",
}

# 1. 合成单句语音，取得播放地址
resp = requests.post(
    f"{BASE_URL}/api/v1/tts/speak",
    headers=HEADERS,
    json={"speaker": "林夏", "emotion": "happy", "text": "欢迎回来！"},
    timeout=30,
)
resp.raise_for_status()
data = resp.json()
audio_url = f"{BASE_URL}{data['audio_url']}"
print("合成成功:", audio_url, "命中缓存:", data.get("cache_hit"))

# 2. 对一段纯小说/对话文本运行 AI 自动导演
plan = requests.post(
    f"{BASE_URL}/api/v1/director/plan",
    headers=HEADERS,
    json={
        "raw_text": "雨声敲打着玻璃。林夏轻叹道：“今晚就到这里吧。”",
        "known_speakers": ["林夏"],
        "narrator": "旁白",
    },
    timeout=60,
).json()

for seg in plan.get("segments", []):
    print(f"[{seg['id']}] {seg['speaker']}({seg['emotion']}): {seg['text']}")
```

---

## 扩展注册

扩展可以调用 `registerProvider(id, factory)` 和 `registerParser(formatId, handler)`。手机应用通过 `registerApp(appConfig)` 注册，请等完整模式的主题引擎就绪。用 `getCapabilities().registered` 核对注册结果。

## 发卡前自测

- **角色串音**　先用角色全名测试，再检查「本卡声音」的别名和单句覆盖。
- **听见台词，没听见雨**　确认当前浏览器已导入 `rain`，开启「朗读设置 → 沉浸式声音导演」，使用「更多 → 播放声音演出」。
- **只在回复结束后开口**　检查是否为单人新回复，模型是否逐句闭合 `</echo-say>`，并确认即时跟读已开启。
- **缺素材时的体验**　用一个未导入的音效名试播，确认对白仍能推进。重要剧情线索也要写在正文里。

[返回安装指南](../README.md) · [4.0 更新说明](../RELEASE_NOTES_V4.0.0.md) · [非商业许可与署名](../LICENSE)
