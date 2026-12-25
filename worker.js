// rajjjfx Running Tracker — Cloudflare Worker for OpenRouter AI
// Secret required in Cloudflare Worker Settings -> Variables and Secrets:
//   OPENROUTER_API_KEY = your OpenRouter API key (from https://openrouter.ai/keys)
// Optional variables:
//   OPENROUTER_MODEL        = "openrouter/free"   (auto-picks a free model for coach & PDF analysis)
//   OPENROUTER_VISION_MODEL = "openrouter/free"   (auto-picks a free vision model for screenshot OCR)

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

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

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => (typeof part === 'string' ? part : part && part.text ? part.text : ''))
      .join('');
  }
  return '';
}

function extractRunsJson(raw) {
  const cleaned = stripThink(raw)
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.runs)) return parsed.runs;
  } catch (_) {}

  const m = cleaned.match(/\[[\s\S]*\]/);
  if (m) {
    try {
      const arr = JSON.parse(m[0]);
      if (Array.isArray(arr)) return arr;
    } catch (_) {}
  }
  return [];
}

async function callOpenRouter(apiKey, payload) {
  return fetch(OPENROUTER_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
      'HTTP-Referer': 'https://micalolise-cpu.github.io/rajjjfx/',
      'X-Title': 'rajjjfx Running Tracker',
    },
    body: JSON.stringify(payload),
  });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    const textModel = env.OPENROUTER_MODEL || 'openrouter/free';
    const visionModel = env.OPENROUTER_VISION_MODEL || 'openrouter/free';

    if (request.method === 'GET') {
      return jsonRes({
        ok: true,
        service: 'rajjjfx-openrouter-coach',
        hasKey: !!env.OPENROUTER_API_KEY,
        textModel,
        visionModel,
      });
    }

    if (request.method !== 'POST') {
      return jsonRes({ error: 'method_not_allowed' }, 405);
    }

    const apiKey = env.OPENROUTER_API_KEY;
    if (!apiKey) {
      return jsonRes({ error: 'missing_key', message: 'OPENROUTER_API_KEY is not set' }, 500);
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
      // Mode 1: Screenshot OCR (Vision via openrouter/free auto-router)
      if (images.length > 0) {
        const content = [{ type: 'text', text: prompt }];
        for (const url of images) {
          content.push({ type: 'image_url', image_url: { url } });
        }

        const res = await callOpenRouter(apiKey, {
          model: visionModel,
          messages: [{ role: 'user', content }],
          temperature: 0.1,
          max_tokens: 1500,
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          return jsonRes(
            {
              error: res.status === 429 ? 'rate_limited' : 'openrouter_error',
              detail: (data.error && data.error.message) || res.statusText,
            },
            res.status
          );
        }

        const rawText = extractText(
          data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content
        );
        const runs = extractRunsJson(rawText);
        return jsonRes({ text: stripThink(rawText), runs, model: data.model || visionModel });
      }

      // Mode 2: Text Coach & PDF Analysis
      const res = await callOpenRouter(apiKey, {
        model: textModel,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.5,
        max_tokens: 1024,
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return jsonRes(
          {
            error: res.status === 429 ? 'rate_limited' : 'openrouter_error',
            detail: (data.error && data.error.message) || res.statusText,
          },
          res.status
        );
      }

      const rawText = extractText(
        data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content
      );
      return jsonRes({ text: stripThink(rawText), model: data.model || textModel });
    } catch (e) {
      return jsonRes({ error: 'network_error', detail: String((e && e.message) || e) }, 502);
    }
  },
};
