// static/js/api.js
export class BackendError extends Error {
    constructor(title, hint) {
        super(`${title}。${hint}`);
        this.title = title;
        this.hint = hint;
    }
}

export function requestError(base, status) {
    if (status) {
        const title = `TTS 后端返回 HTTP ${status}`;
        if (status === 401 || status === 403) {
            return new BackendError(title, '访问被拒绝。请核对 API Token 和反向代理的访问权限。');
        }
        if (status === 404) {
            return new BackendError(title, '找不到 /get_data。请填写后端根地址，去掉末尾的 /admin，并检查反代路径。');
        }
        return new BackendError(title, '请检查后端和反向代理日志中的 /get_data 请求。');
    }

    let url;
    try {
        url = new URL(base);
    } catch {
        return new BackendError('TTS 地址格式有误', '请填写电脑 IP 或完整的反向代理网址。');
    }
    const loopback = /^(127\.|localhost$|.*\.localhost$|\[::1\]$)/i.test(url.hostname);
    if (window.location?.protocol === 'https:' && url.protocol === 'http:' && !loopback) {
        return new BackendError('浏览器可能拦截了 HTTP 请求',
            '酒馆使用 HTTPS，直接打开管理面板时可以访问 HTTP，但酒馆内的请求可能被拦截。请为后端配置 HTTPS 反代，再填写完整的 https:// 地址。');
    }
    return new BackendError('无法连接 TTS 后端', loopback
        ? '当前地址指向浏览器所在设备。手机访问请填写运行后端的电脑 IP 或反代网址。本机使用请检查服务和端口。'
        : '请在同一浏览器打开下方接口地址。打不开请检查组网、端口和后端服务，能打开请检查跨域或浏览器访问权限。');
}

export const TTS_API = {
    baseUrl: "",
    apiToken: "",

    init: function (url, token = "") {
        this.baseUrl = url || "";
        this.apiToken = token || "";
        console.log("🔵 [API] 服务地址已设定:", this.baseUrl, this.apiToken ? "(已携带访问 Token)" : "(免密模式)");
    },

    reconfigure: function (url, wsUrl = "", token = "") {
        this.init(url, token);
    },

    getBaseUrl: function () {
        if (window.TTS_Utils && typeof window.TTS_Utils.getLatestRemoteConfig === 'function') {
            const cfg = window.TTS_Utils.getLatestRemoteConfig();
            const resolved = window.TTS_Utils.resolveBackendUrls(cfg);
            if (resolved && resolved.httpUrl) {
                this.baseUrl = resolved.httpUrl;
                this.apiToken = cfg.token || '';
                return this.baseUrl;
            }
        }
        return this.baseUrl || "http://127.0.0.1:3000";
    },

    _headers: function (extra = {}) {
        const headers = { ...extra };
        const token = this.apiToken || (window.TTS_Utils?.getLatestRemoteConfig?.()?.token || '');
        if (token) {
            headers["Authorization"] = `Bearer ${token}`;
            headers["X-Api-Token"] = token;
        }
        return headers;
    },

    _url: function (endpoint) {
        const base = this.getBaseUrl();
        let url = `${base}${endpoint}`;
        const token = this.apiToken || (window.TTS_Utils?.getLatestRemoteConfig?.()?.token || '');
        if (token) {
            const separator = url.includes('?') ? '&' : '?';
            url = `${url}${separator}token=${encodeURIComponent(token)}`;
        }
        return url;
    },

    async getData() {
        // 创建 AbortController 用于超时控制
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 3000); // 3 秒超时

        try {
            const res = await fetch(this._url('/get_data'), {
                signal: controller.signal,
                headers: this._headers()
            });
            clearTimeout(timeoutId);

            if (!res.ok) throw requestError(this.baseUrl, res.status);
            const data = await res.json();
            if (!data?.models || !data.mappings) throw new SyntaxError('Invalid /get_data response');
            return data;
        } catch (error) {
            if (error.name === 'AbortError') {
                throw new BackendError('TTS 请求超时（3 秒）', '请稍后重试。若反复超时，请检查网络延迟和后端响应速度。');
            }
            if (error instanceof SyntaxError) {
                throw new BackendError('TTS 接口返回的数据格式有误', '请检查 /get_data 是否被重定向到登录页或管理页面，并核对前后端版本。');
            }
            if (error instanceof TypeError) throw requestError(this.baseUrl);
            throw error;
        } finally {
            clearTimeout(timeoutId);
        }
    },

    async updateSettings(payload) {
        await fetch(this._url('/update_settings'), {
            method: 'POST',
            headers: this._headers({ 'Content-Type': 'application/json' }),
            body: JSON.stringify(payload)
        });
    },

    async getMinimaxVoices(timeoutMs = 4000) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(this._url('/api/tts/minimax/voices'), {
                signal: controller.signal,
                headers: this._headers()
            });
            clearTimeout(timeoutId);
            if (!res.ok) throw new Error(`获取 MiniMax 音色列表失败 (${res.status})`);
            return await res.json();
        } catch (error) {
            clearTimeout(timeoutId);
            if (error.name === 'AbortError') {
                throw new Error("获取 MiniMax 音色列表超时 (4秒)");
            }
            throw error;
        }
    },

    async addMinimaxVoice(voice, timeoutMs = 8000) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(this._url('/api/tts/minimax/voices'), {
                signal: controller.signal,
                method: 'POST',
                headers: this._headers({ 'Content-Type': 'application/json' }),
                body: JSON.stringify(voice)
            });
            clearTimeout(timeoutId);
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                throw new Error(err.detail || `添加声线失败 (${res.status})`);
            }
            return await res.json();
        } catch (error) {
            clearTimeout(timeoutId);
            if (error.name === 'AbortError') {
                throw new Error("保存声线请求超时 (8秒)");
            }
            throw error;
        }
    },

    async deleteMinimaxVoice(voiceId, timeoutMs = 8000) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(this._url(`/api/tts/minimax/voices/${encodeURIComponent(voiceId)}`), {
                signal: controller.signal,
                method: 'DELETE',
                headers: this._headers()
            });
            clearTimeout(timeoutId);
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                throw new Error(err.detail || `删除声线失败 (${res.status})`);
            }
            return await res.json();
        } catch (error) {
            clearTimeout(timeoutId);
            if (error.name === 'AbortError') {
                throw new Error("删除声线请求超时 (8秒)");
            }
            throw error;
        }
    },

    async previewMinimaxVoice(voiceId, text = "主人，您好！这是我的MiniMax语音合成试听效果。", timeoutMs = 15000) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(this._url('/api/tts/minimax/preview'), {
                signal: controller.signal,
                method: 'POST',
                headers: this._headers({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ voice_id: voiceId, text: text })
            });
            clearTimeout(timeoutId);
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                throw new Error(err.detail || `试听生成失败 (${res.status})`);
            }
            return await res.blob();
        } catch (error) {
            clearTimeout(timeoutId);
            if (error.name === 'AbortError') {
                throw new Error("试听生成请求超时 (15秒)");
            }
            throw error;
        }
    },

    // === Fish.audio 接口 ===
    async testFishAudio(apiKey, apiUrl = "https://api.fish.audio/v1/tts", model = "s2.1-pro", timeoutMs = 12000) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(this._url('/api/tts/fish_audio/test'), {
                signal: controller.signal,
                method: 'POST',
                headers: this._headers({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ api_key: apiKey, api_url: apiUrl, model: model })
            });
            clearTimeout(timeoutId);
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                throw new Error(err.detail || `连通性测试请求失败 (${res.status})`);
            }
            return await res.json();
        } catch (error) {
            clearTimeout(timeoutId);
            if (error.name === 'AbortError') {
                throw new Error("Fish.audio 连通性测试超时 (12秒)");
            }
            throw error;
        }
    },

    async getFishAudioVoices(timeoutMs = 6000) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(this._url('/api/tts/fish_audio/voices'), {
                signal: controller.signal,
                headers: this._headers()
            });
            clearTimeout(timeoutId);
            if (!res.ok) throw new Error(`获取 Fish.audio 音色列表失败 (${res.status})`);
            return await res.json();
        } catch (error) {
            clearTimeout(timeoutId);
            if (error.name === 'AbortError') {
                throw new Error("获取 Fish.audio 音色列表超时 (6秒)");
            }
            throw error;
        }
    },

    async syncFishAudioRemoteVoices(apiKey, timeoutMs = 20000) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(this._url('/api/tts/fish_audio/sync_remote'), {
                signal: controller.signal,
                method: 'POST',
                headers: this._headers({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ api_key: apiKey })
            });
            clearTimeout(timeoutId);
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                throw new Error(err.detail || `同步远程音色失败 (${res.status})`);
            }
            return await res.json();
        } catch (error) {
            clearTimeout(timeoutId);
            if (error.name === 'AbortError') {
                throw new Error("同步 Fish.audio 远程音色超时 (20秒)");
            }
            throw error;
        }
    },

    async addFishAudioVoice(voice, timeoutMs = 8000) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(this._url('/api/tts/fish_audio/voices'), {
                signal: controller.signal,
                method: 'POST',
                headers: this._headers({ 'Content-Type': 'application/json' }),
                body: JSON.stringify(voice)
            });
            clearTimeout(timeoutId);
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                throw new Error(err.detail || `添加声线失败 (${res.status})`);
            }
            return await res.json();
        } catch (error) {
            clearTimeout(timeoutId);
            if (error.name === 'AbortError') {
                throw new Error("保存声线请求超时 (8秒)");
            }
            throw error;
        }
    },

    async deleteFishAudioVoice(voiceId, name = null, timeoutMs = 8000) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const query = name ? `?name=${encodeURIComponent(name)}` : '';
            const res = await fetch(this._url(`/api/tts/fish_audio/voices/${encodeURIComponent(voiceId)}${query}`), {
                signal: controller.signal,
                method: 'DELETE',
                headers: this._headers()
            });
            clearTimeout(timeoutId);
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                throw new Error(err.detail || `删除声线失败 (${res.status})`);
            }
            return await res.json();
        } catch (error) {
            clearTimeout(timeoutId);
            if (error.name === 'AbortError') {
                throw new Error("删除声线请求超时 (8秒)");
            }
            throw error;
        }
    },

    async previewFishAudioVoice(voiceId, text = "主人，您好！这是我的Fish.audio语音合成试听效果。", model = "s2.1-pro", timeoutMs = 20000) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(this._url('/api/tts/fish_audio/preview'), {
                signal: controller.signal,
                method: 'POST',
                headers: this._headers({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ voice_id: voiceId, text: text, model: model })
            });
            clearTimeout(timeoutId);
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                throw new Error(err.detail || `试听生成失败 (${res.status})`);
            }
            return await res.blob();
        } catch (error) {
            clearTimeout(timeoutId);
            if (error.name === 'AbortError') {
                throw new Error("试听生成请求超时 (20秒)");
            }
            throw error;
        }
    },
    //TODO 修改为V2端口
    async checkCache(params) {
        const queryParams = { ...params, check_only: "true" };
        const query = new URLSearchParams(queryParams).toString();
        const res = await fetch(this._url(`/tts_proxy?${query}`), {
            cache: 'no-store'
        });

        if (!res.ok) {
            // 尝试解析后端返回的详细错误信息
            let errorMsg = `缓存检查失败 (${res.status})`;
            try {
                const errorData = await res.json();
                if (errorData.detail) {
                    errorMsg = errorData.detail;
                }
            } catch (parseError) {
                // JSON 解析失败,使用默认错误信息
                console.warn("无法解析错误响应:", parseError);
            }
            throw new Error(errorMsg);
        }

        const data = await res.json();
        return {
            cached: data.cached === true,
            filename: data.filename
        };
    },
    //TODO 修改为V2端口
    async generateAudio(params) {
        const queryParams = { ...params, streaming_mode: "false" };
        const query = new URLSearchParams(queryParams).toString();
        const res = await fetch(this._url(`/tts_proxy?${query}`), {
            cache: 'no-store'
        });

        if (!res.ok) {
            // 尝试解析后端返回的详细错误信息
            let errorMsg = `TTS 生成失败 (${res.status})`;
            try {
                const errorData = await res.json();
                if (errorData.detail) {
                    errorMsg = errorData.detail;
                }
            } catch (parseError) {
                // JSON 解析失败,使用默认错误信息
                console.warn("无法解析错误响应:", parseError);
            }
            throw new Error(errorMsg);
        }

        const filename = res.headers.get("X-Audio-Filename");
        return {
            blob: await res.blob(),
            filename: filename
        };
    },

    async switchWeights(endpoint, path) {
        const res = await fetch(this._url(`/${endpoint}?weights_path=${path}`));

        if (!res.ok) {
            // 尝试解析后端返回的详细错误信息
            let errorMsg = `权重切换失败 (${res.status})`;
            try {
                const errorData = await res.json();
                if (errorData.detail) {
                    errorMsg = errorData.detail;
                }
            } catch (parseError) {
                // JSON 解析失败,使用默认错误信息
                console.warn("无法解析错误响应:", parseError);
            }
            throw new Error(errorMsg);
        }
    },

    // === 缓存管理 ===
    async deleteCache(filename) {
        // 构造查询参数 ?filename=xxx
        const query = new URLSearchParams({ filename: filename }).toString();

        // 发送请求
        const res = await fetch(this._url(`/delete_cache?${query}`));
        return await res.json();
    },

    // === 收藏夹管理 ===
    async getFavorites() {
        const res = await fetch(this._url('/get_favorites'));
        return await res.json();
    },

    async addFavorite(payload) {
        // payload 格式: { text, audio_url, char_name, context: [...] }
        const res = await fetch(this._url('/add_favorite'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        return await res.json();
    },

    async deleteFavorite(id) {
        await fetch(this._url('/delete_favorite'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: id })
        });
    },

    async getMatchedFavorites(payload) {
        const res = await fetch(this._url('/get_matched_favorites'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        return await res.json();
    },
    // ===========================================
    // 【新增】管理类 API (原本散落在 ui_legacy.js 里)
    // ===========================================

    /**
     * 绑定角色到模型文件夹
     */
    async bindCharacter(charName, modelFolder) {
        const res = await fetch(this._url('/bind_character'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ char_name: charName, model_folder: modelFolder })
        });
        if (!res.ok) throw new Error("Bind failed");
        window.TTS_PromptInjector?.unskipSpeaker?.(charName);
    },

    /**
     * 解绑角色
     */
    async unbindCharacter(charName) {
        const res = await fetch(this._url('/unbind_character'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ char_name: charName })
        });
        if (!res.ok) throw new Error("Unbind failed");
    },

    /**
     * 创建新的模型文件夹
     */
    async createModelFolder(folderName) {
        const res = await fetch(this._url('/create_model_folder'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ folder_name: folderName })
        });
        if (!res.ok) throw new Error("Create folder failed");
    },

    // ===========================================
    // 【新增】说话人管理 API
    // ===========================================

    /**
     * 获取指定对话的所有说话人
     */
    async getSpeakers(chatBranch) {
        const res = await fetch(this._url(`/api/speakers/${encodeURIComponent(chatBranch)}`));
        if (!res.ok) throw new Error("Get speakers failed");
        return await res.json();
    },

    /**
     * 更新对话的说话人列表
     */
    async updateSpeakers(payload) {
        // payload 格式: { chat_branch, speakers, mesid }
        const res = await fetch(this._url('/api/speakers/update'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        if (!res.ok) throw new Error("Update speakers failed");
        return await res.json();
    },

    /**
     * 批量初始化说话人记录 (用于旧对话扫描)
     */
    async batchInitSpeakers(speakersData) {
        // speakersData 格式: [{ chat_branch, speakers, mesid }, ...]
        const res = await fetch(this._url('/api/speakers/batch_init'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ speakers_data: speakersData })
        });
        if (!res.ok) throw new Error("Batch init speakers failed");
        return await res.json();
    },

    // ===========================================
    // 【新增】自动来电管理 API
    // ===========================================

    /**
     * 获取角色最新的自动来电记录
     */
    async getLatestAutoCall(charName) {
        const res = await fetch(this._url(`/api/phone_call/auto/latest/${encodeURIComponent(charName)}`));
        if (!res.ok) throw new Error("Get latest auto call failed");
        return await res.json();
    },

    /**
     * 获取角色的来电历史记录
     */
    async getAutoCallHistory(charName, limit = 50) {
        const res = await fetch(this._url(`/api/phone_call/auto/history/${encodeURIComponent(charName)}?limit=${limit}`));
        if (!res.ok) throw new Error("Get auto call history failed");
        return await res.json();
    },

    /**
     * 根据对话分支获取来电历史记录
     */
    async getAutoCallHistoryByChatBranch(chatBranch, limit = 50) {
        const res = await fetch(this._url(`/api/phone_call/auto/history_by_branch/${encodeURIComponent(chatBranch)}?limit=${limit}`));
        if (!res.ok) throw new Error("Get auto call history by branch failed");
        return await res.json();
    },

    /**
     * 根据指纹列表获取来电历史记录（支持跨分支匹配）
     */
    async getAutoCallHistoryByFingerprints(fingerprints, limit = 50) {
        const res = await fetch(this._url('/api/phone_call/auto/history_by_fingerprints'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fingerprints, limit })
        });
        if (!res.ok) throw new Error("Get auto call history by fingerprints failed");
        return await res.json();
    }
};
