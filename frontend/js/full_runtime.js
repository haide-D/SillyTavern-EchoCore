import { LLM_Client } from './llm_client.js';
import { TTS_Mobile } from './mobile_ui.js';
import { ChatEventListener } from './chat_event_listener.js';
export { ThemeTesterUI } from './theme_tester_ui.js';

export async function startMobile() {
    window.LLM_Client = LLM_Client;
    ChatEventListener.init();
    await TTS_Mobile.init();
}
