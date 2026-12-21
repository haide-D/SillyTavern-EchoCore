"""EchoCore 4.0 AI 自动导演与确定性剧本生成服务。

核心原则：
1. 原文 100% 保真：由纯代码确定性清洗并切分为原子句段，LLM 仅输出编号对应的角色/情绪/舞台标注，绝不改写原文。
2. 零配置也能用：原生支持声明式协议（<echo-say>、[角色, 情绪] “...”、<echo-stage>、[sfx:]、[bgm:]）与上下文规则推断，
   无 LLM 配置或 LLM 调用/解析失败时自动平滑降级为规则剧本。
3. LLM 配置三级回退：请求 llm_config -> settings.director.llm -> settings.analysis_engine.llm -> settings.phone_call.llm。
"""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import re
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

from config import init_settings
from database import DatabaseManager
from services.llm_service import LLMService

DEFAULT_EXCLUDE_TAGS = "think,thinking,analysis,status,options,system"
_ALWAYS_EXCLUDED_HTML_TAGS = (
    "script", "style", "iframe", "object", "embed", "svg", "canvas", "template", "details",
    "code", "pre", "button", "select", "textarea", "input",
)
DEFAULT_NARRATOR = "旁白"
DEFAULT_MAX_NARRATION_CHARS = 240
MIN_CONFIDENCE_THRESHOLD = 0.4

_VOID_TAGS = set("area base br col embed hr img input link meta param source track wbr".split())
_HTML_TOKEN = re.compile(r"""<!--[\s\S]*?(?:-->|$)|<(/?)([a-z][\w-]*)\b(?:[^>"']|"[^"]*"|'[^']*')*>""", re.I)
_HIDDEN_ATTR = re.compile(
    r"""\s(?:hidden\b|aria-hidden\s*=\s*["']?true|"""
    r"""(?:id|class)\s*=\s*["']?[^>"']*(?:\b|_)(?:status|options|thinking|analysis)(?:\b|_)|"""
    r"""style\s*=\s*["']?[^>"']*(?:display\s*:\s*none|visibility\s*:\s*hidden))""",
    re.I,
)

_NARRATOR_ALIASES = {"旁白", "narration", "narrator"}
_NON_SPEAKER_STOPWORDS = {
    "他", "她", "它", "我", "你", "您", "我们", "你们", "他们", "她们", "大家", "有人",
    "声音", "突然", "忽然", "此时", "这时", "门外", "窗外", "空气", "四周", "里面", "外面",
    "心中", "心里", "脑海", "手机", "电话", "广播", "屏幕", "对方", "来人", "那人", "这人",
    "一个人", "声音里", "低声", "轻声", "笑着", "冷冷", "淡淡", "沉默",
}

_STAGE_DIRECTIVE_RE = re.compile(
    r"<echo-stage\b([^>]*)/?>"
    r"|\[(?:(bgm|ambience|mood|sfx)\s*[:：]\s*([^\]]+))\]",
    re.IGNORECASE,
)
_ECHO_VOICE_RE = re.compile(r"<echo-voice\b[^>]*/?>(?:</echo-voice>)?", re.IGNORECASE)
_ATTR_RE = re.compile(r'([a-zA-Z_][\w-]*)\s*=\s*(?:"([^"]*)"|\'([^\']*)\'|([^\s/>]+))')

# 段内有序扫描：舞台指令 | <echo-say> | [角色, 情绪]“台词” | [旁白, 情绪] | 普通引号对白
_INLINE_TOKEN_RE = re.compile(
    r"(?P<stage><echo-stage\b[^>]*?/?>|\[(?:bgm|ambience|mood|sfx)\s*[:：]\s*[^\]]+\])"
    r"|(?P<echo_say><echo-say\b(?P<es_attrs>[^>]*)>(?P<es_body>[\s\S]*?)</echo-say>)"
    r"|(?P<tagged_dialogue>[\[【](?P<td_speaker>[^\],，:：【】\[\]\n]{1,30})\s*[,，]\s*(?P<td_emotion>[^\]】\n]{1,30})[\]】]\s*(?:“(?P<td_q1>[^”]+)”|「(?P<td_q2>[^」]+)」|『(?P<td_q3>[^』]+)」|『(?P<td_q4>[^』]+)』|\"(?P<td_q5>[^\"\n]+)\"))"
    r"|(?P<tagged_narrator>[\[【](?P<tn_speaker>旁白|narration|narrator)\s*[,，]\s*(?P<tn_emotion>[^\]】\n]{1,30})[\]】])"
    r"|(?P<quote>“(?P<q1>[^”]+)”|「(?P<q2>[^」]+)」|『(?P<q3>[^』]+)』|\"(?P<q4>[^\"\n]+)\")",
    re.IGNORECASE,
)

_CN_SPEECH_VERBS = (
    r"(?:轻声|低声|小声|冷冷地?|淡淡地?|微笑着?|笑着|怒|急忙|连忙|缓缓地?|轻轻地?|冷笑着?|沉声|厉声|颤声|哽咽着?)?"
    r"(?:说道|问道|笑道|喊道|叫道|低语道?|叹道|答道|回道|嘀咕道?|喃喃道?|开口道?|喝道|骂道|冷哼道?|吼道|追问道?|说|道|问|笑|喊|叫|叹|回|答)"
)
_EN_SPEECH_VERBS = r"(?:said|asked|whispered|shouted|replied|muttered|yelled|murmured|cried|laughed|answered|exclaimed)"

_CN_BEFORE_SPEAKER_RE = re.compile(
    rf"([\u4e00-\u9fa5A-Za-z0-9_]{{1,12}}?)\s*{_CN_SPEECH_VERBS}\s*[:：，,]?\s*$"
)
_CN_AFTER_SPEAKER_RE = re.compile(
    rf"^\s*[，,]?\s*([\u4e00-\u9fa5A-Za-z0-9_]{{1,12}}?)\s*{_CN_SPEECH_VERBS}"
)
_EN_BEFORE_SPEAKER_RE = re.compile(
    rf"\b([A-Z][A-Za-z0-9_-]{{1,20}})\s+{_EN_SPEECH_VERBS}\b[^\"“「『\n]{{0,20}}$"
)
_EN_AFTER_SPEAKER_RE = re.compile(
    rf"^\s*[,]?\s*(?:{_EN_SPEECH_VERBS}\s+([A-Z][A-Za-z0-9_-]{{1,20}})|([A-Z][A-Za-z0-9_-]{{1,20}})\s+{_EN_SPEECH_VERBS})\b"
)

_EMOTION_RULES = (
    ("whisper", ("低声", "轻声", "耳语", "悄声", "小声", "压低声音", "凑近耳边", "whisper", "murmur")),
    ("angry", ("怒", "咆哮", "吼", "厉声", "冷哼", "拍案", "愤怒", "生气", "angry", "shout", "yell", "furious")),
    ("sad", ("哭", "哽咽", "泣", "泪", "悲伤", "失落", "难过", "哀叹", "低落", "sad", "sob", "cried", "tear")),
    ("happy", ("笑", "开心", "高兴", "欣喜", "欢快", "雀跃", "愉悦", "happy", "laugh", "smile", "cheer")),
    ("fear", ("颤声", "颤抖", "恐惧", "害怕", "慌张", "发抖", "紧张", "不安", "fear", "trembl", "nervous", "tense")),
    ("surprise", ("惊讶", "震惊", "愕然", "惊呼", "吃惊", "不可置信", "surprise", "gasp", "shock")),
    ("excited", ("激动", "兴奋", "振奋", "热血", "excited", "exclaim")),
)

_VALID_EMOTION_RE = re.compile(r"^[\u4e00-\u9fa5A-Za-z0-9_-]{1,32}$")


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def compute_message_hash(raw_text: str) -> str:
    return hashlib.sha256((raw_text or "").encode("utf-8")).hexdigest()


def _parse_attrs(attr_str: str) -> Dict[str, str]:
    attrs: Dict[str, str] = {}
    if not attr_str:
        return attrs
    for match in _ATTR_RE.finditer(attr_str):
        key = match.group(1).lower()
        val = match.group(2) if match.group(2) is not None else (
            match.group(3) if match.group(3) is not None else (match.group(4) or "")
        )
        attrs[key] = val.strip()
    return attrs


def _parse_stage_token(token: str) -> Dict[str, str]:
    result: Dict[str, str] = {}
    if token.lower().startswith("<echo-stage"):
        m = re.match(r"<echo-stage\b([^>]*)/?>", token, re.IGNORECASE)
        if m:
            attrs = _parse_attrs(m.group(1))
            for k in ("bgm", "ambience", "mood", "sfx"):
                if attrs.get(k):
                    result[k] = attrs[k]
    else:
        m = re.match(r"\[(bgm|ambience|mood|sfx)\s*[:：]\s*([^\]]+)\]", token, re.IGNORECASE)
        if m:
            k = m.group(1).lower()
            v = m.group(2).strip()
            if v:
                result[k] = v
    return result


def _parse_exclude_tags(exclude_tags: Optional[Any]) -> List[str]:
    if exclude_tags is None:
        raw_list = DEFAULT_EXCLUDE_TAGS.split(",")
    elif isinstance(exclude_tags, str):
        raw_list = re.split(r"[,，\s]+", exclude_tags)
    elif isinstance(exclude_tags, Iterable):
        raw_list = [str(item) for item in exclude_tags]
    else:
        raw_list = DEFAULT_EXCLUDE_TAGS.split(",")

    tags = []
    seen = set()
    for item in (*raw_list, *DEFAULT_EXCLUDE_TAGS.split(","), *_ALWAYS_EXCLUDED_HTML_TAGS):
        t = item.strip().lower()
        if t and re.fullmatch(r"[a-z][\w-]*", t) and t not in seen:
            seen.add(t)
            tags.append(t)
    return tags


def _has_readable_content(text: str) -> bool:
    if not text:
        return False
    return bool(re.search(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7afA-Za-z0-9]", text))


def _clean_markdown_and_tags(raw_text: str, exclude_tags: Optional[Any] = DEFAULT_EXCLUDE_TAGS) -> str:
    """确定性清洗代码块、排除标签、<tts-body> 包装与 Markdown 修饰，同时保留 Echo 声明协议标签。"""
    text = (raw_text or "").replace("\r\n", "\n").replace("\r", "\n")

    # 1. 移除围栏代码块 (```...``` / ~~~...~~~，含未闭合尾部)
    text = re.sub(r"```[\s\S]*?(?:```|$)", "", text)
    text = re.sub(r"~~~[\s\S]*?(?:~~~|$)", "", text)

    # 先过滤隐藏内容，避免隐藏区里的 tts-body 被提升为整条正文。
    text = re.sub(r"&lt;(/?[a-z][\w-]*\b(?:(?!&lt;)[^<>])*?)&gt;", r"<\1>", text, flags=re.I)
    excluded = set(_parse_exclude_tags(exclude_tags))
    depth = []
    output = []
    cursor = 0
    for match in _HTML_TOKEN.finditer(text):
        closing, name = match.groups()
        tag = (name or "").lower()
        token = match.group()
        if depth:
            if closing and tag == depth[-1]:
                depth.pop()
                if not depth:
                    cursor = match.end()
            elif tag and not closing and tag not in _VOID_TAGS and not token.endswith("/>"):
                depth.append(tag)
            continue
        if tag in excluded or not tag or (not closing and _HIDDEN_ATTR.search(token)):
            output.append(text[cursor:match.start()])
            cursor = match.end()
            if tag and not closing and tag not in _VOID_TAGS and not token.endswith("/>"):
                depth.append(tag)
    if not depth:
        output.append(text[cursor:])
    text = "".join(output)

    # 2. 提取/剥离 <tts-body> 包装
    body_blocks = re.findall(r"<tts-body\b[^>]*>([\s\S]*?)</tts-body>", text, flags=re.IGNORECASE)
    if body_blocks:
        text = "\n\n".join(block.strip() for block in body_blocks if block.strip())
    else:
        text = re.sub(r"</?tts-body\b[^>]*>", "", text, flags=re.IGNORECASE)

    # 3. 移除 <echo-voice ... /> 元声明标签（不进入正文）
    text = _ECHO_VOICE_RE.sub("", text)

    # 4. 将常见 HTML 换行/块标签替换为换行，清理常见装饰 HTML 标签（保留 <echo-say>/<echo-stage>）
    text = re.sub(r"<br\s*/?>", "\n", text, flags=re.IGNORECASE)
    text = re.sub(r"</(?:p|div|li|h[1-6]|blockquote)\s*>", "\n", text, flags=re.IGNORECASE)
    text = re.sub(
        r"</?(?:p|div|span|small|font|b|i|em|strong|u|s|del|mark|hr|img|a|li|ul|ol|h[1-6]|blockquote)\b[^>]*>",
        "",
        text,
        flags=re.IGNORECASE,
    )

    # 5. 清理 Markdown 修饰符（保留文字本体与 Echo 协议标签）
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", text)
    text = re.sub(r"\[([^\]]+)\]\(https?://[^)]*\)", r"\1", text)
    text = re.sub(r"^\s{0,3}#{1,6}\s+", "", text, flags=re.MULTILINE)
    text = re.sub(r"^\s*>\s?", "", text, flags=re.MULTILINE)
    text = re.sub(r"^\s*([-*_]){3,}\s*$", "", text, flags=re.MULTILINE)
    text = re.sub(r"\*\*\*([^*\n]+)\*\*\*", r"\1", text)
    text = re.sub(r"___([^_\n]+)___", r"\1", text)
    text = re.sub(r"\*\*([^*\n]+)\*\*", r"\1", text)
    text = re.sub(r"__([^_\n]+)__", r"\1", text)
    text = re.sub(r"~~([^~\n]+)~~", r"\1", text)
    text = re.sub(r"`([^`\n]+)`", r"\1", text)
    text = re.sub(r"\*([^*\n]+)\*", r"\1", text)

    return text.strip()


def _split_long_narration(text: str, max_chars: int = DEFAULT_MAX_NARRATION_CHARS) -> List[str]:
    """将过长纯旁白段按句末标点安全细分，保证原文逐字无损。"""
    rest = text.strip()
    if not rest:
        return []
    if len(rest) <= max_chars:
        return [rest]

    chunks: List[str] = []
    min_cut = max(20, max_chars // 3)

    while len(rest) > max_chars:
        head = rest[:max_chars]
        # 优先在句号/问号/感叹号/省略号/分号处断句
        sentence_cuts = [m.end() for m in re.finditer(r"[。！？!?；;…]+|\.(?=\s)", head)]
        cut = next((pos for pos in reversed(sentence_cuts) if pos >= min_cut), 0)
        if not cut:
            clause_cuts = [m.end() for m in re.finditer(r"[，,、：:]|\s+", head)]
            cut = next((pos for pos in reversed(clause_cuts) if pos >= min_cut), 0)
        if not cut:
            cut = max_chars

        piece = rest[:cut].strip()
        if piece:
            chunks.append(piece)
        rest = rest[cut:].strip()

    if rest:
        chunks.append(rest)
    return chunks


def segment_text(
    raw_text: str,
    exclude_tags: Optional[Any] = DEFAULT_EXCLUDE_TAGS,
    max_narration_chars: int = DEFAULT_MAX_NARRATION_CHARS,
) -> Dict[str, Any]:
    """纯代码确定性清洗与分句器。

    Returns:
        {
            "message_hash": str,
            "clean_text": str,
            "segments": [{"id": "s1", "index": 0, "type": "narration|dialogue", "text": "..."}],
            "scene": {"bgm": ..., "ambience": ..., "mood": ...},
            "meta": [...],  # 每段对应的内部解析元信息（协议标注、前后文提示、sfx 等）
        }
    """
    message_hash = compute_message_hash(raw_text)
    cleaned = _clean_markdown_and_tags(raw_text, exclude_tags=exclude_tags)

    scene_hints: Dict[str, Optional[str]] = {"bgm": None, "ambience": None, "mood": None}
    segments: List[Dict[str, Any]] = []
    meta_list: List[Dict[str, Any]] = []
    pending_sfx: Optional[str] = None

    def _append_segment(
        seg_type: str,
        text_val: str,
        *,
        explicit: bool = False,
        speaker: Optional[str] = None,
        emotion: Optional[str] = None,
        tone_hint: str = "",
        sfx: Optional[str] = None,
        pause_ms: Optional[int] = None,
        context_before: str = "",
        context_after: str = "",
    ) -> None:
        nonlocal pending_sfx
        piece = (text_val or "").strip()
        if not _has_readable_content(piece):
            return
        idx = len(segments)
        seg_id = f"s{idx + 1}"
        eff_sfx = sfx or pending_sfx
        pending_sfx = None
        segments.append({
            "id": seg_id,
            "index": idx,
            "type": seg_type,
            "text": piece,
        })
        meta_list.append({
            "explicit": explicit,
            "speaker": speaker,
            "emotion": emotion,
            "tone_hint": tone_hint,
            "sfx": eff_sfx,
            "pause_ms": pause_ms,
            "context_before": context_before,
            "context_after": context_after,
        })

    paragraphs = [p.strip() for p in re.split(r"\n+", cleaned) if p.strip()]

    for para in paragraphs:
        cursor = 0
        current_narration_emotion: Optional[str] = None
        narration_explicit = False

        for match in _INLINE_TOKEN_RE.finditer(para):
            before_chunk = para[cursor:match.start()].strip()
            if before_chunk:
                for sub in _split_long_narration(before_chunk, max_chars=max_narration_chars):
                    _append_segment(
                        "narration",
                        sub,
                        explicit=narration_explicit,
                        emotion=current_narration_emotion,
                    )

            if match.group("stage"):
                directives = _parse_stage_token(match.group("stage"))
                for key in ("bgm", "ambience", "mood"):
                    if directives.get(key):
                        scene_hints[key] = directives[key]
                if directives.get("sfx"):
                    pending_sfx = directives["sfx"]
            elif match.group("echo_say"):
                attrs = _parse_attrs(match.group("es_attrs") or "")
                body_text = (match.group("es_body") or "").strip()
                es_speaker = attrs.get("speaker") or None
                es_emotion = attrs.get("emotion") or "default"
                es_tone = attrs.get("tone_hint") or attrs.get("tone") or ""
                es_sfx = attrs.get("sfx") or None
                es_pause: Optional[int] = None
                if attrs.get("pause_ms"):
                    try:
                        es_pause = int(attrs["pause_ms"])
                    except ValueError:
                        es_pause = None
                is_nar = bool(es_speaker and es_speaker.lower() in _NARRATOR_ALIASES)
                seg_type = "narration" if is_nar else "dialogue"
                _append_segment(
                    seg_type,
                    body_text,
                    explicit=True,
                    speaker=es_speaker,
                    emotion=es_emotion,
                    tone_hint=es_tone,
                    sfx=es_sfx,
                    pause_ms=es_pause,
                )
            elif match.group("tagged_dialogue"):
                td_speaker = (match.group("td_speaker") or "").strip()
                td_emotion = (match.group("td_emotion") or "default").strip()
                if td_emotion.lower() == "new":
                    td_emotion = "default"
                td_text = (
                    match.group("td_q1")
                    or match.group("td_q2")
                    or match.group("td_q3")
                    or match.group("td_q4")
                    or match.group("td_q5")
                    or ""
                ).strip()
                is_nar = td_speaker.lower() in _NARRATOR_ALIASES
                _append_segment(
                    "narration" if is_nar else "dialogue",
                    td_text,
                    explicit=True,
                    speaker=td_speaker,
                    emotion=td_emotion,
                )
            elif match.group("tagged_narrator"):
                tn_emotion = (match.group("tn_emotion") or "default").strip()
                current_narration_emotion = "default" if tn_emotion.lower() == "new" else tn_emotion
                narration_explicit = True
            elif match.group("quote"):
                q_text = (
                    match.group("q1")
                    or match.group("q2")
                    or match.group("q3")
                    or match.group("q4")
                    or ""
                ).strip()
                ctx_before = para[max(0, match.start() - 48):match.start()].strip()
                ctx_after = para[match.end():min(len(para), match.end() + 48)].strip()
                _append_segment(
                    "dialogue",
                    q_text,
                    explicit=False,
                    context_before=ctx_before,
                    context_after=ctx_after,
                )

            cursor = match.end()

        tail = para[cursor:].strip()
        if tail:
            for sub in _split_long_narration(tail, max_chars=max_narration_chars):
                _append_segment(
                    "narration",
                    sub,
                    explicit=narration_explicit,
                    emotion=current_narration_emotion,
                )

    # 若文末还有悬空的 sfx，挂到最后一个句段
    if pending_sfx and meta_list and not meta_list[-1].get("sfx"):
        meta_list[-1]["sfx"] = pending_sfx

    clean_text = "\n".join(seg["text"] for seg in segments)
    return {
        "message_hash": message_hash,
        "clean_text": clean_text,
        "segments": segments,
        "scene": scene_hints,
        "meta": meta_list,
    }


def _infer_emotion_from_context(context_text: str, allowed_emotions: Optional[Sequence[str]] = None) -> str:
    if not context_text:
        return "default"
    lowered = context_text.lower()
    for emotion_name, keywords in _EMOTION_RULES:
        if any(kw in context_text or kw in lowered for kw in keywords):
            if not allowed_emotions or emotion_name in allowed_emotions:
                return emotion_name
    return "default"


def _infer_speaker_from_context(
    context_before: str,
    context_after: str,
    known_speakers: Sequence[str],
    narrator: str,
) -> Tuple[str, float]:
    """根据对话前后文确定性规则推断说话人。"""
    # 1. 优先精准匹配已知角色列表（按名称长度降序，防止短名误命中）
    sorted_known = sorted(
        [s.strip() for s in known_speakers if s and s.strip() and s.strip() != narrator],
        key=len,
        reverse=True,
    )
    for name in sorted_known:
        escaped = re.escape(name)
        if context_before and re.search(rf"{escaped}[^。！？!?\n]{{0,12}}$", context_before):
            return name, 0.85
        if context_after and re.search(rf"^[，,\s]*{escaped}\s*{_CN_SPEECH_VERBS}", context_after):
            return name, 0.85
        if context_after and re.search(rf"^[\s,]*(?:{_EN_SPEECH_VERBS}\s+{escaped}|{escaped}\s+{_EN_SPEECH_VERBS})\b", context_after, re.IGNORECASE):
            return name, 0.85

    # 2. 中文前后文常见说话动词模式提取（如“林夏说：”“周远道”）
    if context_before:
        m = _CN_BEFORE_SPEAKER_RE.search(context_before)
        if m:
            candidate = m.group(1).strip()
            if 1 < len(candidate) <= 8 and candidate not in _NON_SPEAKER_STOPWORDS:
                return candidate, 0.7
        m_en = _EN_BEFORE_SPEAKER_RE.search(context_before)
        if m_en:
            candidate = m_en.group(1).strip()
            if candidate not in _NON_SPEAKER_STOPWORDS:
                return candidate, 0.7

    if context_after:
        m = _CN_AFTER_SPEAKER_RE.search(context_after)
        if m:
            candidate = m.group(1).strip()
            if 1 < len(candidate) <= 8 and candidate not in _NON_SPEAKER_STOPWORDS:
                return candidate, 0.7
        m_en = _EN_AFTER_SPEAKER_RE.search(context_after)
        if m_en:
            candidate = (m_en.group(1) or m_en.group(2) or "").strip()
            if candidate and candidate not in _NON_SPEAKER_STOPWORDS:
                return candidate, 0.7

    return narrator, 0.4


def build_director_prompts(
    segments: List[Dict[str, Any]],
    known_speakers: Optional[List[str]] = None,
    speaker_emotions: Optional[Dict[str, List[str]]] = None,
    narrator: str = DEFAULT_NARRATOR,
) -> Dict[str, str]:
    """构造紧凑低 Token 的 AI 自动导演提示词（严禁 LLM 改写或复述原文）。"""
    eff_narrator = (narrator or DEFAULT_NARRATOR).strip() or DEFAULT_NARRATOR
    speakers = [s.strip() for s in (known_speakers or []) if isinstance(s, str) and s.strip()]
    emotions_map = speaker_emotions if isinstance(speaker_emotions, dict) else {}

    system_prompt = (
        "你是 EchoCore 广播剧自动导演。你的唯一任务是为已切分好的编号句段分配说话人、情绪、语调提示和音效。\n"
        "严格规则：\n"
        "1. 严禁修改、删减、合并或复述任何原文，JSON 中不要包含 text 字段。\n"
        "2. 仅输出一个严格合法的 JSON 对象，不要附加任何解释或 Markdown 以外的多余文字。\n"
        f"3. 旁白句段（narration）原则上分配给 \"{eff_narrator}\"；对白句段（dialogue）优先从已知角色列表中选出精确名字，或填写正文中明确出现的人名；无法判断时填 \"{eff_narrator}\" 并将 confidence 设为 <= 0.35。\n"
        "4. 每个角色的 emotion 必须尽量从其允许情绪列表中选取，不确定时使用 \"default\"。\n"
        "5. JSON 结构严格如下：\n"
        "{\n"
        '  "scene": {"bgm": null, "ambience": null, "mood": "neutral"},\n'
        '  "assignments": [\n'
        '    {"id": "s1", "speaker": "旁白", "emotion": "default", "tone_hint": "", "sfx": null, "pause_ms": 200, "confidence": 0.9}\n'
        "  ]\n"
        "}"
    )

    lines = [f"旁白角色名: {eff_narrator}"]
    if speakers:
        lines.append(f"已知角色列表: {', '.join(speakers)}")
    else:
        lines.append("已知角色列表: (未提供，请依据上下文人名或旁白标注)")

    if emotions_map:
        em_parts = []
        for spk, ems in emotions_map.items():
            if isinstance(ems, list) and ems:
                em_parts.append(f"{spk}: [{', '.join(str(e) for e in ems)}]")
        if em_parts:
            lines.append("各角色可用情绪: " + "; ".join(em_parts))
    else:
        lines.append("推荐情绪标签: default, happy, sad, angry, fear, whisper, surprise, tense, excited")

    lines.append("\n待标注句段（严格按 id 返回 assignments）：")
    for seg in segments:
        seg_id = seg.get("id", "")
        seg_type = seg.get("type", "narration")
        seg_text = seg.get("text", "")
        lines.append(f"[{seg_id}][{seg_type}] {seg_text}")

    return {
        "system_prompt": system_prompt,
        "user_prompt": "\n".join(lines),
    }


def extract_json_object(raw_output: Any) -> Optional[Dict[str, Any]]:
    """容错解析 LLM 输出 JSON：支持剥离 ```json 围栏与提取最外层 JSON 对象。"""
    if isinstance(raw_output, dict):
        return raw_output
    if not isinstance(raw_output, str):
        return None

    text = raw_output.strip()
    if not text:
        return None

    # 剥离 ```json ... ``` 或 ``` ... ``` 围栏
    fenced = re.search(r"```(?:json)?\s*([\s\S]*?)```", text, flags=re.IGNORECASE)
    if fenced:
        candidate = fenced.group(1).strip()
        try:
            parsed = json.loads(candidate)
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            text = candidate

    # 直接尝试整体解析
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass

    # 提取最外层平衡大括号对象
    start = text.find("{")
    while start != -1:
        depth = 0
        in_string = False
        escaped = False
        for i in range(start, len(text)):
            ch = text[i]
            if in_string:
                if escaped:
                    escaped = False
                elif ch == "\\":
                    escaped = True
                elif ch == '"':
                    in_string = False
            else:
                if ch == '"':
                    in_string = True
                elif ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
                    if depth == 0:
                        snippet = text[start:i + 1]
                        try:
                            parsed = json.loads(snippet)
                            if isinstance(parsed, dict):
                                return parsed
                        except json.JSONDecodeError:
                            break
        start = text.find("{", start + 1)

    return None


def _sanitize_emotion(
    raw_emotion: Any,
    speaker: str,
    speaker_emotions: Optional[Dict[str, List[str]]],
) -> str:
    if not isinstance(raw_emotion, str):
        return "default"
    val = raw_emotion.strip()
    if not val or not _VALID_EMOTION_RE.fullmatch(val):
        return "default"
    if speaker_emotions and speaker in speaker_emotions:
        allowed = [str(e).strip() for e in (speaker_emotions.get(speaker) or []) if str(e).strip()]
        if allowed:
            if val in allowed:
                return val
            lower_map = {e.lower(): e for e in allowed}
            if val.lower() in lower_map:
                return lower_map[val.lower()]
            return "default" if "default" in allowed else allowed[0]
    return val


def _clamp_pause_ms(value: Any, default: int = 200) -> int:
    try:
        iv = int(value)
        return max(0, min(3000, iv))
    except (TypeError, ValueError):
        return default


def _clamp_confidence(value: Any, default: float = 0.85) -> float:
    try:
        fv = float(value)
        if fv != fv:  # NaN
            return default
        return round(max(0.0, min(1.0, fv)), 4)
    except (TypeError, ValueError):
        return default


def merge_assignments(
    raw_text: str,
    segments: List[Dict[str, Any]],
    llm_output: Any = None,
    *,
    message_hash: Optional[str] = None,
    chat_id: str = "",
    message_id: Optional[int] = None,
    known_speakers: Optional[List[str]] = None,
    speaker_emotions: Optional[Dict[str, List[str]]] = None,
    narrator: str = DEFAULT_NARRATOR,
    meta: Optional[List[Dict[str, Any]]] = None,
    scene_hints: Optional[Dict[str, Optional[str]]] = None,
    source: Optional[str] = None,
) -> Dict[str, Any]:
    """将 LLM 返回的标注安全合并到确定性分句结果上，严格锁死原文，并自动兜底缺失/低置信度段。"""
    eff_hash = message_hash or compute_message_hash(raw_text)
    eff_narrator = (narrator or DEFAULT_NARRATOR).strip() or DEFAULT_NARRATOR
    eff_known = [s.strip() for s in (known_speakers or []) if isinstance(s, str) and s.strip()]
    eff_emotions = speaker_emotions if isinstance(speaker_emotions, dict) else {}

    parsed_llm = extract_json_object(llm_output) if llm_output is not None else None
    assignments_by_id: Dict[str, Dict[str, Any]] = {}
    if isinstance(parsed_llm, dict):
        raw_assignments = parsed_llm.get("assignments")
        if isinstance(raw_assignments, list):
            for item in raw_assignments:
                if isinstance(item, dict) and item.get("id"):
                    assignments_by_id[str(item["id"]).strip()] = item

    # 合并场景信息（显式舞台指令 > LLM 建议 > 默认值）
    llm_scene = parsed_llm.get("scene") if isinstance(parsed_llm, dict) and isinstance(parsed_llm.get("scene"), dict) else {}
    hints = scene_hints if isinstance(scene_hints, dict) else {}
    scene = {
        "bgm": hints.get("bgm") or (str(llm_scene["bgm"]).strip() if llm_scene.get("bgm") else None),
        "ambience": hints.get("ambience") or (str(llm_scene["ambience"]).strip() if llm_scene.get("ambience") else None),
        "mood": hints.get("mood") or (str(llm_scene["mood"]).strip() if llm_scene.get("mood") else "neutral"),
    }

    merged_segments: List[Dict[str, Any]] = []
    explicit_count = 0

    for idx, seg in enumerate(segments):
        seg_id = str(seg.get("id") or f"s{idx + 1}")
        seg_type = "dialogue" if seg.get("type") == "dialogue" else "narration"
        # 原文绝对锁定，严禁受 llm_output 影响
        original_text = str(seg.get("text") or "")
        seg_meta = meta[idx] if (meta and idx < len(meta)) else {}
        is_explicit = bool(seg_meta.get("explicit"))
        if is_explicit:
            explicit_count += 1

        llm_item = assignments_by_id.get(seg_id)

        # 1. 决定 speaker 与 confidence
        if is_explicit and seg_meta.get("speaker"):
            raw_spk = str(seg_meta["speaker"]).strip()
            speaker = eff_narrator if raw_spk.lower() in _NARRATOR_ALIASES else raw_spk
            confidence = 0.98
        elif is_explicit and seg_type == "narration":
            speaker = eff_narrator
            confidence = 0.98
        elif llm_item is not None:
            llm_conf = _clamp_confidence(llm_item.get("confidence"), default=0.85)
            llm_spk = str(llm_item.get("speaker") or "").strip()
            if llm_conf < MIN_CONFIDENCE_THRESHOLD or not llm_spk:
                if seg_type == "dialogue":
                    rule_spk, rule_conf = _infer_speaker_from_context(
                        seg_meta.get("context_before", ""),
                        seg_meta.get("context_after", ""),
                        eff_known,
                        eff_narrator,
                    )
                    speaker = rule_spk
                    confidence = min(llm_conf, rule_conf) if rule_spk == eff_narrator else rule_conf
                else:
                    speaker = eff_narrator
                    confidence = llm_conf
            else:
                speaker = eff_narrator if llm_spk.lower() in _NARRATOR_ALIASES else llm_spk
                confidence = llm_conf
        else:
            # 无 LLM 输出或该段缺失 -> 规则推断兜底
            if seg_type == "dialogue":
                speaker, confidence = _infer_speaker_from_context(
                    seg_meta.get("context_before", ""),
                    seg_meta.get("context_after", ""),
                    eff_known,
                    eff_narrator,
                )
            else:
                speaker = eff_narrator
                confidence = 0.9

        # 2. 决定 emotion
        if is_explicit and seg_meta.get("emotion"):
            raw_em = seg_meta["emotion"]
        elif llm_item is not None and llm_item.get("emotion") and _clamp_confidence(llm_item.get("confidence"), 0.85) >= MIN_CONFIDENCE_THRESHOLD:
            raw_em = llm_item.get("emotion")
        else:
            ctx = f"{seg_meta.get('context_before', '')} {seg_meta.get('context_after', '')}".strip()
            raw_em = _infer_emotion_from_context(ctx, eff_emotions.get(speaker))
        emotion = _sanitize_emotion(raw_em, speaker, eff_emotions)

        # 3. 决定 tone_hint / sfx / pause_ms
        tone_hint = (
            str(seg_meta.get("tone_hint") or "").strip()
            or (str(llm_item.get("tone_hint") or "").strip() if llm_item else "")
        )
        sfx_val = seg_meta.get("sfx") or (
            str(llm_item.get("sfx")).strip() if (llm_item and llm_item.get("sfx")) else None
        )
        default_pause = 200 if seg_type == "narration" else 250
        pause_ms = _clamp_pause_ms(
            seg_meta.get("pause_ms") if seg_meta.get("pause_ms") is not None else (
                llm_item.get("pause_ms") if llm_item else default_pause
            ),
            default=default_pause,
        )

        merged_segments.append({
            "id": seg_id,
            "index": idx,
            "type": seg_type,
            "speaker": speaker,
            "source_speaker": speaker,
            "text": original_text,
            "emotion": emotion,
            "tone_hint": tone_hint,
            "sfx": sfx_val,
            "pause_ms": pause_ms,
            "confidence": confidence,
            "voice_override": None,
            "audio_key": None,
            "audio_url": None,
        })

    if source:
        eff_source = source
    elif parsed_llm is not None and assignments_by_id:
        eff_source = "ai_director"
    elif explicit_count > 0 and explicit_count == len(merged_segments):
        eff_source = "protocol"
    else:
        eff_source = "rule"

    return {
        "version": "1.0",
        "script_id": eff_hash,
        "source": eff_source,
        "chat_id": chat_id or "",
        "message_id": message_id,
        "narrator": eff_narrator,
        "scene": scene,
        "segments": merged_segments,
        "updated_at": utc_now_iso(),
    }


def resolve_llm_config(request_llm_config: Optional[Dict[str, Any]] = None) -> Optional[Dict[str, Any]]:
    """LLM 配置三级回退：请求传入 -> settings.director.llm -> settings.analysis_engine.llm -> settings.phone_call.llm。"""
    if isinstance(request_llm_config, dict) and str(request_llm_config.get("api_url") or "").strip():
        return dict(request_llm_config)

    settings = init_settings()
    for section in ("director", "analysis_engine", "phone_call"):
        cfg = settings.get(section, {})
        if isinstance(cfg, dict):
            llm_cfg = cfg.get("llm")
            if isinstance(llm_cfg, dict) and str(llm_cfg.get("api_url") or "").strip():
                return dict(llm_cfg)
    return None


def _stage_mix(item: Dict[str, Any]) -> Dict[str, Any]:
    result = {}
    for key, low, high in (("pan", -1, 1), ("volume", 0, 1), ("fade_ms", 0, 5000), ("offset_ms", 0, 10000)):
        value = item.get(key)
        if isinstance(value, (int, float)):
            result[key] = max(low, min(high, value))
    for key in ("bgm", "ambience", "sfx"):
        if isinstance(item.get(key), str) and item[key].strip():
            result[key] = item[key].strip()
    return result


def normalize_user_script(
    message_hash: str,
    payload: Dict[str, Any],
    default_source: str = "user_edited",
) -> Dict[str, Any]:
    """校验并规范化外部/前端提交的 AudioScript（用于 PUT /scripts/{message_hash}）。"""
    raw_segments = payload.get("segments")
    if not isinstance(raw_segments, list) or len(raw_segments) == 0:
        raise ValueError("segments 必须为非空数组")

    narrator = str(payload.get("narrator") or DEFAULT_NARRATOR).strip() or DEFAULT_NARRATOR
    normalized_segments: List[Dict[str, Any]] = []

    for idx, item in enumerate(raw_segments):
        if not isinstance(item, dict):
            raise ValueError(f"第 {idx} 个片段必须是对象")
        seg_id = str(item.get("id") or "").strip()
        speaker = str(item.get("speaker") or "").strip()
        text = str(item.get("text") or "")
        if not seg_id or not speaker or not text.strip():
            raise ValueError(f"第 {idx} 个片段必须包含非空的 id、speaker 和 text 字段")

        seg_type = "dialogue" if item.get("type") == "dialogue" else (
            "narration" if item.get("type") == "narration" else (
                "narration" if speaker == narrator else "dialogue"
            )
        )
        normalized_segments.append({
            "id": seg_id,
            "index": idx,
            "type": seg_type,
            "speaker": speaker,
            "source_speaker": str(item.get("source_speaker") or speaker).strip() or speaker,
            "text": text,
            "emotion": _sanitize_emotion(item.get("emotion"), speaker, None),
            "tone_hint": str(item.get("tone_hint") or "").strip(),
            "sfx": None,
            **_stage_mix(item),
            **{key: [_stage_mix(cue) for cue in item[key] if isinstance(cue, dict)]
               for key in ("cues", "after") if isinstance(item.get(key), list)},
            "pause_ms": _clamp_pause_ms(item.get("pause_ms"), default=200),
            "confidence": _clamp_confidence(item.get("confidence"), default=1.0),
            "voice_override": str(item["voice_override"]).strip() if item.get("voice_override") else None,
            # 试听地址仅在当前页面有效，重开后由调度器按声音参数复用。
            "audio_key": None,
            "audio_url": None,
        })

    raw_scene = payload.get("scene") if isinstance(payload.get("scene"), dict) else {}
    scene = {
        "bgm": str(raw_scene["bgm"]).strip() if raw_scene.get("bgm") else None,
        "ambience": str(raw_scene["ambience"]).strip() if raw_scene.get("ambience") else None,
        "mood": str(raw_scene["mood"]).strip() if raw_scene.get("mood") else "neutral",
    }

    source = str(payload.get("source") or default_source).strip() or default_source
    chat_id = str(payload.get("chat_id") or "")
    message_id = payload.get("message_id")
    if message_id is not None:
        try:
            message_id = int(message_id)
        except (TypeError, ValueError):
            raise ValueError("message_id 必须为整数")

    return {
        "version": str(payload.get("version") or "1.0"),
        "script_id": message_hash,
        "source": source,
        "chat_id": chat_id,
        "message_id": message_id,
        "narrator": narrator,
        "scene": scene,
        "segments": normalized_segments,
        "updated_at": utc_now_iso(),
    }


async def plan_script(
    raw_text: str,
    *,
    message_hash: Optional[str] = None,
    chat_id: str = "",
    message_id: Optional[int] = None,
    known_speakers: Optional[List[str]] = None,
    speaker_emotions: Optional[Dict[str, List[str]]] = None,
    narrator: str = DEFAULT_NARRATOR,
    exclude_tags: Optional[Any] = DEFAULT_EXCLUDE_TAGS,
    force_reanalyze: bool = False,
    llm_config: Optional[Dict[str, Any]] = None,
    db: Optional[DatabaseManager] = None,
    swipe_id: Optional[int] = None,
    llm_output: Optional[str] = None,
) -> Dict[str, Any]:
    """执行完整 AI 自动导演流程（支持 SQLite 缓存命中、LLM 标注、降级兜底与持久化落盘）。"""
    eff_hash = (message_hash or "").strip() or compute_message_hash(raw_text)
    if chat_id or message_id is not None or swipe_id is not None:
        identity = ["director-v2", chat_id or "", message_id, swipe_id, raw_text]
        eff_hash = compute_message_hash(json.dumps(identity, ensure_ascii=False, separators=(",", ":")))
    db_mgr = db or DatabaseManager()

    # 1. SQLite 缓存命中直接返回
    if not force_reanalyze and llm_output is None:
        cached_script = db_mgr.get_audio_script(eff_hash)
        if cached_script and cached_script.get("source") != "rule":
            result = dict(cached_script)
            result["cached"] = True
            result["fallback"] = False
            result["warning"] = None
            return result

    # 2. 确定性正文清洗与分句
    seg_info = segment_text(raw_text, exclude_tags=exclude_tags)
    segments = seg_info["segments"]
    meta = seg_info["meta"]
    scene_hints = seg_info["scene"]

    if not segments:
        empty_script = {
            "version": "1.0",
            "script_id": eff_hash,
            "source": "rule",
            "chat_id": chat_id or "",
            "message_id": message_id,
            "narrator": (narrator or DEFAULT_NARRATOR).strip() or DEFAULT_NARRATOR,
            "scene": scene_hints,
            "segments": [],
            "updated_at": utc_now_iso(),
        }
        return {
            **empty_script,
            "cached": False,
            "fallback": True,
            "warning": "清洗后未检测到可朗读正文内容",
        }

    # 3. 若全文所有段均已通过声明式协议显式标注，直接直出零延迟剧本
    all_explicit = all(bool(m.get("explicit")) for m in meta)
    fallback = False
    warning = None
    explicit_source = "protocol" if all_explicit else None
    assignments = None
    if not all_explicit:
        if llm_output is None:
            resolved_llm = resolve_llm_config(llm_config)
            if not resolved_llm:
                warning = "未配置可用 LLM，已自动降级为确定性规则剧本"
            else:
                prompts = build_director_prompts(segments, known_speakers=known_speakers,
                                                speaker_emotions=speaker_emotions, narrator=narrator)
                try:
                    llm_output = await LLMService.call(
                        resolved_llm, prompts["system_prompt"] + "\n\n" + prompts["user_prompt"])
                except Exception as err:
                    warning = f"LLM 自动导演调用失败 ({type(err).__name__})，已降级为规则剧本"
        if not warning:
            parsed = extract_json_object(llm_output)
            valid_ids = {seg["id"] for seg in segments}
            if parsed and isinstance(parsed.get("assignments"), list) and any(
                isinstance(item, dict) and str(item.get("id")) in valid_ids and item.get("speaker")
                for item in parsed["assignments"]
            ):
                assignments = parsed
            else:
                warning = "LLM 返回内容非合法导演 JSON，已降级为规则剧本"
        fallback = bool(warning)

    # 4. 合并标注（严格保真原文）并持久化到 SQLite
    script = merge_assignments(
        raw_text,
        segments,
        assignments,
        message_hash=eff_hash,
        chat_id=chat_id,
        message_id=message_id,
        known_speakers=known_speakers,
        speaker_emotions=speaker_emotions,
        narrator=narrator,
        meta=meta,
        scene_hints=scene_hints,
        source=explicit_source,
    )

    if fallback:
        return {**script, "cached": False, "fallback": True, "warning": warning}

    saved = db_mgr.save_audio_script(
        eff_hash,
        script,
        chat_id=chat_id or "",
        message_id=message_id,
        source=script["source"],
        preserve_edits=not force_reanalyze,
    )

    return {
        **saved,
        "cached": saved["source"] == "user_edited",
        "fallback": fallback,
        "warning": warning,
    }
