// rajjjfx Running Tracker — Cloudflare Worker for Groq AI
// Secret required in Cloudflare Worker Settings -> Variables and Secrets:
//   GROQ_API_KEY = your Groq API key (from https://console.groq.com/keys)
// Optional variables:
//   GROQ_MODEL        = "openai/gpt-oss-120b"   (text coach & PDF analysis)
//   GROQ_VISION_MODEL = "qwen/qwen3.8-27b"      (screenshot OCR, max 3 images/req)

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function jsonRes(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function stripThink(s) {
  return String(s || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

function extractRunsJson(raw) {
  const cleaned = stripThink(raw)
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  // Try direct parse first
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.runs)) return parsed.runs;
  } catch (_) {}

  // Fallback: locate the first JSON array in the text
  const m = cleaned.match(/\[[\s\S]*\]/);
  if (m) {
    try {
      const arr = JSON.parse(m[0]);
      if (Array.isArray(arr)) return arr;
    } catch (_) {}
  }
  return [];
}

async function callGroq(apiKey, payload) {
  return fetch(GROQ_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
  });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (request.method === 'GET') {
      return jsonRes({
        ok: true,
        service: 'rajjjfx-groq-coach',
        hasKey: !!env.GROQ_API_KEY,
        textModel: env.GROQ_MODEL || 'openai/gpt-oss-120b',
        visionModel: env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b',
      });
    }

    if (request.method !== 'POST') {
      return jsonRes({ error: 'method_not_allowed' }, 405);
    }

    const apiKey = env.GROQ_API_KEY;
    if (!apiKey) {
      return jsonRes({ error: 'missing_key', message: 'GROQ_API_KEY is not set' }, 500);
    }

    let body;
    try {
      body = await request.json();
    } catch (_) {
      return jsonRes({ error: 'invalid_json' }, 400);
    }

    const prompt = String(body && body.prompt ? body.prompt : '').trim();
    if (!prompt) {
      return jsonRes({ error: 'missing_prompt' }, 400);
    }

    const images = Array.isArray(body.images)
      ? body.images.filter(u => typeof u === 'string' && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(u)).slice(0, 3)
      : [];

    try {
      // Mode 1: Screenshot OCR (Vision)
      if (images.length > 0) {
        const visionModel = env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b';
        const content = [{ type: 'text', text: prompt }];
        for (const url of images) {
          content.push({ type: 'image_url', image_url: { url } });
        }

        const res = await callGroq(apiKey, {
          model: visionModel,
          messages: [{ role: 'user', content }],
          temperature: 0.1,
          max_completion_tokens: 1500,
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          return jsonRes(
            { error: res.status === 429 ? 'rate_limited' : 'groq_error', detail: data.error && data.error.message || res.statusText },
            res.status
          );
        }

        const rawText = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content || '[]';
        const runs = extractRunsJson(rawText);
        return jsonRes({ text: stripThink(rawText), runs });
      }

      // Mode 2: Text Coach & PDF Analysis
      const textModel = env.GROQ_MODEL || 'openai/gpt-oss-120b';
      const fallbackModel = env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b';

      let res = await callGroq(apiKey, {
        model: textModel,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.5,
        max_completion_tokens: 1024,
      });

      // Fallback once if primary model is retired/unavailable
      if (!res.ok && (res.status === 404 || res.status === 400) && textModel !== fallbackModel) {
        res = await callGroq(apiKey, {
          model: fallbackModel,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.5,
          max_completion_tokens: 1024,
        });
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return jsonRes(
          { error: res.status === 429 ? 'rate_limited' : 'groq_error', detail: data.error && data.error.message || res.statusText },
          res.status
        );
      }

      const rawText = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content || '';
      return jsonRes({ text: stripThink(rawText) });
    } catch (e) {
      return jsonRes({ error: 'network_error', detail: String(e && e.message || e) }, 502);
    }
  },
};
