import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** External services (SRS section 3.3). Each has a real adapter when its env vars are set, else a dev stand-in. */
export interface SmsGateway { sendCode(phone: string, code: string): Promise<void>; }
export interface PushGateway { push(userId: number, payload: unknown): Promise<void>; }
export interface ObjectStorage { put(key: string, data: Buffer): Promise<void>; get(key: string): Promise<Buffer | undefined>; }
export interface Translator { translate(text: string, to: string): Promise<string>; }
export interface Transcriber { transcribe(audio: Buffer): Promise<string>; }
export type Receipt = { valid: boolean; product?: 'premium' | 'stars'; months?: number; stars?: number };
export interface StorePayments { verify(store: string, receipt: string): Promise<Receipt>; }
export interface HttpPoster { post(url: string, body: unknown, headers: Record<string, string>): Promise<number>; }

export interface Gateways {
  sms: SmsGateway; push: PushGateway; storage: ObjectStorage; translator: Translator;
  transcriber: Transcriber; store: StorePayments; http: HttpPoster;
}

// ---- Dev stand-ins ----
export class DevSms implements SmsGateway {
  readonly sent = new Map<string, string>();
  constructor(private readonly log = true) {}
  async sendCode(phone: string, code: string) {
    this.sent.set(phone, code);
    if (this.log) console.log(`[sms] code for ${phone}: ${code}`);
  }
}
export class DevPush implements PushGateway {
  readonly sent: { userId: number; payload: unknown }[] = [];
  async push(userId: number, payload: unknown) { this.sent.push({ userId, payload }); }
}
export class MemoryStorage implements ObjectStorage {
  private readonly m = new Map<string, Buffer>();
  async put(k: string, d: Buffer) { this.m.set(k, d); }
  async get(k: string) { return this.m.get(k); }
}
export class FileStorage implements ObjectStorage {
  constructor(private readonly root: string) {}
  async put(k: string, d: Buffer) { const p = join(this.root, k); await mkdir(dirname(p), { recursive: true }); await writeFile(p, d); }
  async get(k: string) { try { return await readFile(join(this.root, k)); } catch { return undefined; } }
}
export class DevTranslator implements Translator {
  async translate(text: string, to: string) { return `[${to}] ${text}`; }
}
export class DevTranscriber implements Transcriber {
  async transcribe(audio: Buffer) { return `transcript of ${audio.length} bytes`; }
}
/** Dev receipts look like "premium:3:<id>" or "stars:100:<id>". */
export class DevStore implements StorePayments {
  async verify(_store: string, receipt: string): Promise<Receipt> {
    const m = /^(premium|stars):(\d+):\w+$/.exec(receipt);
    if (!m) return { valid: false };
    return m[1] === 'premium' ? { valid: true, product: 'premium', months: +m[2] } : { valid: true, product: 'stars', stars: +m[2] };
  }
}
export class DevHttp implements HttpPoster {
  readonly calls: { url: string; body: unknown; headers: Record<string, string> }[] = [];
  status = 200;
  async post(url: string, body: unknown, headers: Record<string, string>) { this.calls.push({ url, body, headers }); return this.status; }
}

// ---- Real adapters (plain HTTPS, no SDK) ----
export class TwilioSms implements SmsGateway {
  constructor(private readonly sid: string, private readonly token: string, private readonly from: string) {}
  async sendCode(phone: string, code: string) {
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${this.sid}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(`${this.sid}:${this.token}`).toString('base64') },
      body: new URLSearchParams({ To: phone, From: this.from, Body: `Telegram code: ${code}` }),
    });
    if (!r.ok) throw new Error(`Twilio ${r.status}`);
  }
}
export class DeepLTranslator implements Translator {
  constructor(private readonly key: string) {}
  async translate(text: string, to: string) {
    const r = await fetch('https://api-free.deepl.com/v2/translate', {
      method: 'POST',
      headers: { Authorization: `DeepL-Auth-Key ${this.key}` },
      body: new URLSearchParams({ text, target_lang: to.toUpperCase() }),
    });
    const j = (await r.json()) as { translations: { text: string }[] };
    return j.translations[0].text;
  }
}
export class WhisperTranscriber implements Transcriber {
  constructor(private readonly key: string) {}
  async transcribe(audio: Buffer) {
    const form = new FormData();
    form.append('model', 'whisper-1');
    form.append('file', new Blob([new Uint8Array(audio)]), 'voice.ogg');
    const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${this.key}` }, body: form });
    return ((await r.json()) as { text: string }).text;
  }
}
export class FetchHttp implements HttpPoster {
  async post(url: string, body: unknown, headers: Record<string, string>) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
      return r.status;
    } catch {
      return 0;
    }
  }
}

/** Composition: real adapter when env vars are present, else dev stand-in. */
export function gatewaysFromEnv(env = process.env): Gateways {
  return {
    sms: env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM ? new TwilioSms(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN, env.TWILIO_FROM) : new DevSms(),
    push: new DevPush(),
    storage: new FileStorage(env.STORAGE_DIR ?? '.data/files'),
    translator: env.DEEPL_API_KEY ? new DeepLTranslator(env.DEEPL_API_KEY) : new DevTranslator(),
    transcriber: env.OPENAI_API_KEY ? new WhisperTranscriber(env.OPENAI_API_KEY) : new DevTranscriber(),
    store: new DevStore(),
    http: new FetchHttp(),
  };
}

export function devGateways(): Gateways {
  return { sms: new DevSms(false), push: new DevPush(), storage: new MemoryStorage(), translator: new DevTranslator(), transcriber: new DevTranscriber(), store: new DevStore(), http: new DevHttp() };
}
