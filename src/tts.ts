import type { ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { Config } from './config.ts';

/** Which TTS engine is actually usable: the configured one if its key is present, else the browser's own voice. */
export function effectiveTts(cfg: Config): Config['voice']['tts'] {
  const t = cfg.voice.tts;
  if (t === 'elevenlabs' && !process.env.ELEVENLABS_API_KEY) return 'browser';
  if (t === 'openai' && !process.env.OPENAI_API_KEY) return 'browser';
  return t;
}

/** Proxy a TTS request to the cloud engine and stream the mp3 back, so API keys never reach the browser. */
export async function streamTts(cfg: Config, text: string, res: ServerResponse) {
  const engine = effectiveTts(cfg);
  let upstream: Response;
  if (engine === 'elevenlabs') {
    upstream = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${cfg.voice.elevenlabsVoiceId}/stream?output_format=mp3_44100_128`, {
      method: 'POST',
      headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY!, 'content-type': 'application/json' },
      body: JSON.stringify({ text, model_id: 'eleven_flash_v2_5' }),
    });
  } else if (engine === 'openai') {
    upstream = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: cfg.voice.openaiVoice, input: text, response_format: 'mp3' }),
    });
  } else {
    res.writeHead(400).end('Browser TTS is in use; nothing to proxy.');
    return;
  }
  if (!upstream.ok || !upstream.body) {
    res.writeHead(502).end(`TTS failed: ${upstream.status} ${await upstream.text().catch(() => '')}`);
    return;
  }
  res.writeHead(200, { 'content-type': 'audio/mpeg', 'cache-control': 'no-store' });
  Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream).pipe(res);
}
