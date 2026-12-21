import os
import wave
from config import load_json, save_json, MAX_CACHE_SIZE_MB

def safe_print(msg):
    """安全输出日志,兼容各种终端编码"""
    try:
        print(msg)
    except UnicodeEncodeError:
        try:
            print(msg.encode('ascii', 'replace').decode('ascii'))
        except Exception:
            pass

def _mp3_duration_fallback(file_path):
    """不依赖外部 ffmpeg 时，尝试基于 pydub 或轻量 CBR/VBR 帧估算 MP3 时长。"""
    try:
        from pydub import AudioSegment
        audio = AudioSegment.from_file(file_path)
        if len(audio) > 0:
            return len(audio) / 1000.0
    except Exception:
        pass

    # 轻量解析 MPEG1 Layer III 帧头（支持无 ffmpeg 环境下的常见 MP3 参考音频）
    try:
        bitrates_v1_l3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
        rates_v1 = [44100, 48000, 32000]
        file_size = os.path.getsize(file_path)
        with open(file_path, "rb") as f:
            head = f.read(65536)
        offset = 0
        if head[:3] == b"ID3" and len(head) >= 10:
            tag_size = (
                ((head[6] & 0x7F) << 21)
                | ((head[7] & 0x7F) << 14)
                | ((head[8] & 0x7F) << 7)
                | (head[9] & 0x7F)
            )
            offset = 10 + tag_size
            if offset >= len(head):
                with open(file_path, "rb") as f:
                    f.seek(offset)
                    head = f.read(8192)
                offset = 0
        for i in range(offset, max(offset, len(head) - 4)):
            b1, b2, b3 = head[i], head[i + 1], head[i + 2]
            if b1 == 0xFF and (b2 & 0xE0) == 0xE0:
                version_bits = (b2 >> 3) & 0x03
                layer_bits = (b2 >> 1) & 0x03
                bitrate_idx = (b3 >> 4) & 0x0F
                rate_idx = (b3 >> 2) & 0x03
                if version_bits == 3 and layer_bits == 1 and 0 < bitrate_idx < 15 and rate_idx < 3:
                    bitrate_bps = bitrates_v1_l3[bitrate_idx] * 1000
                    audio_bytes = max(0, file_size - (offset if head[:3] != b"ID3" else offset))
                    if bitrate_bps > 0 and audio_bytes > 0:
                        return (audio_bytes * 8.0) / float(bitrate_bps)
    except Exception:
        pass
    return None


def get_audio_duration(file_path):
    """获取音频文件时长(秒)，支持 WAV 与 MP3"""
    ext = os.path.splitext(str(file_path))[1].lower()
    if ext == '.mp3':
        duration = _mp3_duration_fallback(file_path)
        if duration is not None:
            return duration
    try:
        with wave.open(file_path, 'r') as audio:
            frames = audio.getnframes()
            rate = audio.getframerate()
            duration = frames / float(rate)
            return duration
    except Exception as e:
        if ext != '.mp3':
            fallback = _mp3_duration_fallback(file_path)
            if fallback is not None:
                return fallback
        safe_print(f"[Audio] 无法读取音频时长: {file_path}, 错误: {e}")
        return None

def pad_audio_to_duration(input_path, target_duration=3.0):
    """将音频填充到指定时长(在末尾添加静音)"""
    try:
        # 创建临时备份
        backup_path = input_path + ".tmp_backup"
        import shutil
        shutil.copy2(input_path, backup_path)
        
        # 读取原始音频
        with wave.open(backup_path, 'r') as audio:
            params = audio.getparams()
            frames = audio.readframes(audio.getnframes())
            current_duration = audio.getnframes() / audio.getframerate()
            
            if current_duration >= target_duration:
                os.remove(backup_path)
                return False
            
            # 计算需要添加的静音帧数
            silence_duration = target_duration - current_duration
            silence_frames = int(silence_duration * audio.getframerate())
            silence = b'\x00' * (silence_frames * params.sampwidth * params.nchannels)
        
        # 写入新文件
        with wave.open(input_path, 'w') as output:
            output.setparams(params)
            output.writeframes(frames + silence)
        
        # 删除备份
        os.remove(backup_path)
        safe_print(f"[Audio] 音频已自动填充: {os.path.basename(input_path)} ({current_duration:.2f}s -> {target_duration:.2f}s)")
        return True
        
    except Exception as e:
        safe_print(f"[Audio] 音频填充失败: {input_path}, 错误: {e}")
        # 恢复备份
        if os.path.exists(backup_path):
            import shutil
            shutil.move(backup_path, input_path)
        return False

def scan_audio_files(directory):
    """扫描目录下的音频文件,跳过不符合时长要求的文件"""
    refs = []
    warnings = []
    
    if not os.path.exists(directory): 
        return refs
    
    for f in os.listdir(directory):
        if f.lower().endswith(('.wav', '.mp3')):
            full_path = os.path.join(directory, f)
            
            # 检查音频时长
            duration = get_audio_duration(full_path)
            
            if duration is None:
                warnings.append(f"[WARN] 无法读取: {f}")
                continue
            
            # 检查时长范围 (3-10秒)
            if duration < 2.99:  # 使用 2.99 避免浮点数精度问题
                warnings.append(f"[WARN] 音频过短 ({duration:.2f}s < 3s): {f}")
                print(f"[WARN] 跳过过短音频: {f} ({duration:.2f}秒)")
                continue
            elif duration > 10.01:  # 使用 10.01 避免浮点数精度问题
                warnings.append(f"[WARN] 音频过长 ({duration:.2f}s > 10s): {f}")
                print(f"[WARN] 跳过过长音频: {f} ({duration:.2f}秒)")
                continue
            
            # 正常音频,添加到列表
            name = os.path.splitext(f)[0]
            parts = name.split('_', 1) if "_" in name else ["default", name]
            refs.append({
                "emotion": parts[0], 
                "text": parts[1], 
                "path": full_path,
                "duration": duration
            })
    
    # 如果有警告,打印汇总
    if warnings:
        print(f"\n[WARN] 发现 {len(warnings)} 个不合格的参考音频:")
        for warning in warnings[:5]:  # 只显示前5个
            print(f"  {warning}")
        if len(warnings) > 5:
            print(f"  ... 还有 {len(warnings) - 5} 个")
        print("[INFO] 提示: 请在管理页面重新上传这些音频,系统会自动处理时长问题\n")
    
    return refs

def maintain_cache_size(cache_dir, max_size_mb=None, extensions=('.wav', '.mp3', '.ogg', '.opus')):
    """按修改时间 LRU 清理指定缓存目录以限制磁盘占用"""
    limit_mb = MAX_CACHE_SIZE_MB if max_size_mb is None else max_size_mb
    deleted_count = 0
    freed_bytes = 0
    try:
        if not cache_dir or not os.path.exists(cache_dir):
            return {"deleted": 0, "freed_bytes": 0, "remaining_bytes": 0}
        files = []
        total_size = 0
        ext_tuple = tuple(e.lower() for e in extensions)
        for root, _, filenames in os.walk(cache_dir):
            for name in filenames:
                if ext_tuple and not name.lower().endswith(ext_tuple):
                    continue
                full_path = os.path.join(root, name)
                try:
                    stat = os.stat(full_path)
                    files.append({"path": full_path, "size": stat.st_size, "mtime": stat.st_mtime})
                    total_size += stat.st_size
                except OSError:
                    continue

        if (total_size / (1024 * 1024)) < limit_mb:
            return {"deleted": 0, "freed_bytes": 0, "remaining_bytes": total_size}

        # 按修改时间升序删除最久未使用的文件，回收至配额 90% 以下
        files.sort(key=lambda x: x["mtime"])
        for f in files:
            try:
                os.remove(f["path"])
                total_size -= f["size"]
                freed_bytes += f["size"]
                deleted_count += 1
                if (total_size / (1024 * 1024)) < (limit_mb * 0.9):
                    break
            except OSError:
                pass
        return {"deleted": deleted_count, "freed_bytes": freed_bytes, "remaining_bytes": total_size}
    except Exception:
        return {"deleted": deleted_count, "freed_bytes": freed_bytes, "remaining_bytes": 0}


def maintain_multi_dir_cache(dir_limits_mb: dict):
    """批量对多个缓存目录执行独立配额 LRU 清理，返回汇总报告。"""
    summary = {}
    for directory, limit_mb in (dir_limits_mb or {}).items():
        summary[str(directory)] = maintain_cache_size(directory, max_size_mb=limit_mb)
    return summary
